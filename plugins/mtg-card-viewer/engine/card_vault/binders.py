"""Physical binder stock, atomic draft edits, and their legacy inventory rollups."""
import hashlib
import json
import re
import unicodedata
import uuid
from collections import Counter
from contextlib import contextmanager
from contextvars import ContextVar

from . import db, printings, tags as vault_tags
from .colors import CANONICAL_IDENTITY
from .config import BUCKETS, GC, VaultError
from .formats import infer_bucket

EMPTY_PRINTING = dict(set_code=None, collector_number=None, lang="", finish="")
LOCATION = ("binder_id", "page", "pocket")
LIMITS = {"page_rows": (1, 8), "page_cols": (1, 8), "pages": (1, 200),
          "sort_order": (-2**63, 2**63-1)}


def integer(value, field, low=1, high=2**63-1):
    if type(value) is not int or not low <= value <= high:
        raise VaultError("INVALID_INPUT", f"{field} 必须是范围内的整数")
    return value


def string(value, field, maximum=None, *, required=False, normalize=True):
    if not isinstance(value, str) or re.search(r"[\x00-\x1f\x7f]", value) or value.startswith("　") or value.endswith("　"):
        raise VaultError("INVALID_INPUT", f"{field} 文本无效")
    if normalize:
        value = unicodedata.normalize("NFC", value)
    if (maximum is not None and len(value) > maximum) or (required and (not value or value != value.strip())):
        raise VaultError("INVALID_INPUT", f"{field} 长度或空白无效")
    return value


def compute_state_revision(conn):
    data = {table: db.rows(conn, f"SELECT * FROM {table} ORDER BY {key}")
            for table, key in (("binders", "binder_id"), ("binder_entries", "entry_id"), ("binder_items", "en_name"))}
    data["vault_tags"] = db.rows(
        conn,
        "SELECT * FROM vault_tags WHERE entity_type IN ('binder', 'entry') "
        "ORDER BY entity_type, entity_id, sort_order, tag",
    )
    encoded = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def binder_totals(conn, names=None):
    if names is not None:
        return {name: conn.execute("SELECT coalesce(sum(qty),0) FROM binder_entries WHERE en_name=?",
                                   (name,)).fetchone()[0] for name in sorted(set(names))}
    return dict(conn.execute("SELECT en_name,sum(qty) FROM binder_entries GROUP BY en_name"))


def checked_printing(spec):
    if not isinstance(spec, dict):
        raise VaultError("INVALID_PRINTING_ATTR", "印刷版本需要对象")
    return {k: string(spec[k], k) for k in (*printings.ATTRS, *printings.METADATA) if k in spec}


def ensure_card_printing(conn, en_name, spec):
    return printings.ensure_printing(conn, en_name, checked_printing(spec))


def sync_binder_rollups(conn, names, *, pre_totals=None, from_apply=False):
    for name, qty in binder_totals(conn, names).items():
        grouped = printing_groups(conn, name)
        existing = {tuple(r[k] for k in printings.ATTRS): r for r in
                    db.rows(conn, "SELECT * FROM item_printings WHERE location='binder' AND en_name=?", (name,))}
        where = "location='binder' AND en_name=? AND set_code=? AND collector_number=? AND lang=? AND finish=?"
        stamp = db.now()
        for group in grouped:
            key = tuple(group[k] for k in printings.ATTRS)
            old = existing.pop(key, None)
            if old is None:
                ensure_card_printing(conn, name, group)
                created = db.now()
                db.put(conn, "item_printings", dict(location="binder", en_name=name, **group,
                                                   created_at=created, updated_at=created))
            elif old["qty"] != group["qty"]:
                conn.execute("UPDATE item_printings SET qty=?,updated_at=? WHERE " + where,
                             (group["qty"], stamp, name, *key))
        for key in existing:
            conn.execute("DELETE FROM item_printings WHERE " + where, (name, *key))
        old = db.one(conn, "SELECT * FROM binder_items WHERE en_name=?", (name,))
        if not qty:
            if old:
                conn.execute("DELETE FROM binder_items WHERE en_name=?", (name,))
            continue
        fields = dict(qty=qty)
        if from_apply and pre_totals is not None and pre_totals.get(name, 0) != qty:
            fields.update(qty_at_least=0, qty_verified=1)
        if old:
            changes = {k: v for k, v in fields.items() if old[k] != v}
            if changes:
                update_row(conn, "binder_items", "en_name", name, changes)
        else:
            card = db.one(conn, "SELECT * FROM cards WHERE en_name=?", (name,))
            fields.update(bucket=card["binder_bucket"] or infer_bucket(card["primary_category"], card["mana_cost"]),
                          cost_or_color=card["mana_cost"], qty_verified=1, qty_at_least=0)
            order = conn.execute("SELECT coalesce(max(sort_order),-1)+1 FROM binder_items WHERE bucket=?",
                                 (fields["bucket"],)).fetchone()[0]
            db.put(conn, "binder_items", dict(en_name=name, sort_order=order, **fields, updated_at=stamp))
            conn.execute("DELETE FROM precon_maybe_items WHERE en_name=?", (name,))


def update_row(conn, table, key, value, fields):
    fields = dict(fields, updated_at=db.now())
    conn.execute(f"UPDATE {table} SET " + ",".join(k+"=?" for k in fields) + f" WHERE {key}=?",
                 (*fields.values(), value))


def patch_entry(conn, eid, **fields):
    update_row(conn, "binder_entries", "entry_id", eid, fields)


def new_id(prefix):
    return prefix + uuid.uuid4().hex[:8 if prefix == "bd_" else 12]


def insert_entry(conn, name, qty, attrs, loc, note, tags=()):
    normalized_tags = vault_tags.normalize_tags(tags)
    stamp = db.now()
    eid = new_id("be_")
    order = conn.execute("SELECT coalesce(max(slot_order),-1)+1 FROM binder_entries "
                         "WHERE binder_id IS ? AND page IS ? AND pocket IS ?", loc).fetchone()[0]
    db.put(conn, "binder_entries", dict(entry_id=eid, en_name=name, qty=qty, **attrs,
                                       **dict(zip(LOCATION, loc)), slot_order=order, note=note,
                                       created_at=stamp, updated_at=stamp))
    if normalized_tags:
        vault_tags.replace_tags(conn, "entry", eid, normalized_tags)
    return eid


def matching_entry(conn, name, attrs, loc, note, tags=(), *, exclude_id=None):
    target_tags = vault_tags.normalize_tags(tags)
    candidates = db.rows(conn, """SELECT entry_id,qty FROM binder_entries WHERE en_name=? AND
        binder_id IS ? AND page IS ? AND pocket IS ? AND note=? AND set_code IS ? AND
        collector_number IS ? AND lang=? AND finish=? ORDER BY slot_order,entry_id""",
                         (name, *loc, note, *(attrs[k] for k in printings.ATTRS)))
    if not candidates:
        return {}
    tag_map = vault_tags.get_tags_map(conn, "entry", [r["entry_id"] for r in candidates])
    for candidate in candidates:
        if candidate["entry_id"] != exclude_id and tag_map.get(candidate["entry_id"], []) == target_tags:
            return candidate
    return {}


_pending_stock = ContextVar("pending_binder_stock", default=None)


@contextmanager
def defer_stock_rollups(conn):
    """Legacy commands can move the same card repeatedly within one transaction."""
    names = set()
    token = _pending_stock.set((conn, names))
    try:
        yield
        if names:
            sync_binder_rollups(conn, names)
    finally:
        _pending_stock.reset(token)


def update_binder_item_meta(conn, name, qty, fields):
    old = db.one(conn, "SELECT * FROM binder_items WHERE en_name=?", (name,))
    if old:
        changes = {k: v for k, v in fields.items() if old[k] != v}
        if changes:
            update_row(conn, "binder_items", "en_name", name, changes)
    else:
        order = conn.execute("SELECT coalesce(max(sort_order),-1)+1 FROM binder_items WHERE bucket=?",
                             (fields["bucket"],)).fetchone()[0]
        db.put(conn, "binder_items", dict(en_name=name, qty=qty, sort_order=order, updated_at=db.now(), **fields))


def printing_groups(conn, name):
    return db.rows(conn, """SELECT set_code,collector_number,lang,finish,sum(qty) qty
        FROM binder_entries WHERE en_name=? AND set_code IS NOT NULL
        GROUP BY set_code,collector_number,lang,finish ORDER BY min(updated_at),min(slot_order)""", (name,))


def rename_card_stock(conn, old_name, new_name):
    for table in ("binder_items", "binder_entries"):
        conn.execute(f"UPDATE {table} SET en_name=? WHERE en_name=?", (new_name, old_name))
    conn.execute("UPDATE item_printings SET en_name=? WHERE location='binder' AND en_name=?", (new_name, old_name))


def finish_stock(conn, name, sync):
    pending = _pending_stock.get()
    if sync and pending and pending[0] is conn:
        pending[1].add(name)
    elif sync:
        sync_binder_rollups(conn, {name})
        printings.prune_unused_printings(conn)
    return {name}


def entries_add(conn, en_name, qty, *, printing=None, binder_id=None, page=None, pocket=None,
                note="", tags=(), merge_pool=True, sync=True):
    name = require_card(conn, en_name)
    qty = integer(qty, "qty")
    note = string(note, "note", 300)
    normalized_tags = vault_tags.normalize_tags(tags)
    loc = destination(conn, dict(binder_id=binder_id, page=page, pocket=pocket), {})
    if binder_id is not None:
        binder = bind(conn, binder_id)
        if page > binder["pages"] or pocket > binder["page_rows"] * binder["page_cols"]:
            raise VaultError("BINDER_SLOT_OUT_OF_RANGE", "牌册格位越界")
    attrs = EMPTY_PRINTING if printing is None else ensure_card_printing(conn, name, printing)
    match = matching_entry(conn, name, attrs, loc, note, normalized_tags) if merge_pool and binder_id is None else None
    if match:
        patch_entry(conn, match["entry_id"], qty=match["qty"] + qty)
    else:
        insert_entry(conn, name, qty, attrs, loc, note, normalized_tags)
    return finish_stock(conn, name, sync)


def stock_rows(conn, name, *, consume=False):
    order = "b.sort_order,b.binder_id,e.page,e.pocket,e.slot_order,e.entry_id"
    if consume:
        # v4 trims the newest printing allocation first after unspecified pool stock.
        order = """CASE WHEN e.binder_id IS NULL THEN e.set_code IS NOT NULL END,
            CASE WHEN e.binder_id IS NULL THEN coalesce(p.created_at,e.updated_at) END DESC,
            CASE WHEN e.binder_id IS NULL THEN e.set_code END DESC,
            CASE WHEN e.binder_id IS NULL THEN e.collector_number END DESC,
            CASE WHEN e.binder_id IS NULL THEN e.lang END DESC,
            CASE WHEN e.binder_id IS NULL THEN e.finish END DESC,
            b.sort_order DESC,b.binder_id DESC,e.page DESC,e.pocket DESC,e.slot_order DESC,e.entry_id DESC"""
    return db.rows(conn, """SELECT e.*,b.name binder_name FROM binder_entries e
        LEFT JOIN binders b USING(binder_id) LEFT JOIN item_printings p
        ON p.location='binder' AND (p.en_name,p.set_code,p.collector_number,p.lang,p.finish)
          =(e.en_name,e.set_code,e.collector_number,e.lang,e.finish)
        WHERE e.en_name=? ORDER BY e.binder_id IS NOT NULL,""" + order, (name,))


def slot_ids(conn, loc):
    return [row[0] for row in conn.execute("SELECT entry_id FROM binder_entries WHERE "
            "binder_id IS ? AND page IS ? AND pocket IS ? ORDER BY slot_order,entry_id", loc)]


def renumber(conn, ids):
    for pos, eid in enumerate(ids):
        conn.execute("UPDATE binder_entries SET slot_order=?,updated_at=? WHERE entry_id=? AND slot_order!=?",
                     (pos, db.now(), eid, pos))


def consume_stock(conn, en_name, qty, printing, warnings, preserve_allocations, sync, *, transfer):
    name = require_card(conn, en_name)
    qty = integer(qty, "qty")
    stock = stock_rows(conn, name, consume=True)
    warnings = [] if warnings is None else warnings
    if sum(row["qty"] for row in stock) < qty:
        raise VaultError("INVALID_INPUT", f"{name} 卡本可用张数不足")
    versions = {tuple(row[k] for k in printings.ATTRS) for row in stock}
    if transfer and printing is None and len(versions) == 1 and stock[0]["set_code"] is not None:
        printing = {k: stock[0][k] for k in printings.ATTRS}
    selected = printings.attributes(checked_printing(printing)) if printing is not None else None
    if selected:
        def matches(row):
            return all(row[k] == v for k, v in selected.items())

        if preserve_allocations:
            stock = [r for r in stock if matches(r)]
            if sum(r["qty"] for r in stock) < qty:
                raise VaultError("INVALID_PRINTING_QTY", "该版本可用张数不足")
        else:
            stock.sort(key=lambda r: not matches(r))
    elif preserve_allocations:
        stock = [r for r in stock if r["set_code"] is None]
        if sum(r["qty"] for r in stock) < qty:
            raise VaultError("AMBIGUOUS_PRINTING", f"{name} 需要指定转出版本")
    if selected and transfer:
        # Keep catalog metadata when the last binder copy moves to another location.
        parent = db.one(conn, "SELECT set_name,rarity,released_at,scryfall_id FROM card_printings "
                        "WHERE en_name=? AND set_code=? AND collector_number=?",
                        (name, selected["set_code"], selected["collector_number"]))
        printing = {**parent, **printing, **selected}
    slots = set()
    trims = Counter()
    for row in stock:
        if not qty:
            break
        take = min(qty, row["qty"])
        if take == row["qty"]:
            vault_tags.delete_tags(conn, "entry", row["entry_id"])
            conn.execute("DELETE FROM binder_entries WHERE entry_id=?", (row["entry_id"],))
            if row["binder_id"]:
                slots.add(tuple(row[k] for k in LOCATION))
        else:
            patch_entry(conn, row["entry_id"], qty=row["qty"]-take)
        if row["binder_id"]:
            warnings.append(f"从牌册《{row['binder_name']}》第 {row['page']} 页第 {row['pocket']} 格取出 {take} 张")
        if row["set_code"] and not (selected and all(row[k] == v for k, v in selected.items())):
            trims[tuple(row[k] for k in printings.ATTRS)] += take
        qty -= take
    for (code, cn, lang, finish), take in trims.items():
        warnings.append(f"{name} binder 裁剪 {code} #{cn} {lang} {finish} ×{take}")
    for loc in slots:
        renumber(conn, slot_ids(conn, loc))
    finish_stock(conn, name, sync)
    return printing


def entries_consume(conn, en_name, qty, *, printing=None, warnings=None, preserve_allocations=False, sync=True, transfer=True):
    """Debit stock and return the printing to credit at the destination, if known."""
    return consume_stock(conn, en_name, qty, printing, warnings, preserve_allocations, sync, transfer=transfer)


def entries_trim_to_cap(conn, en_name, cap, warnings, *, sync=True):
    name = require_card(conn, en_name)
    excess = binder_totals(conn, [name])[name] - integer(cap, "cap", 0)
    if excess > 0:
        consume_stock(conn, name, excess, None, warnings, False, sync, transfer=False)
    return {name}


def split_entry(conn, row, qty, *, printing=None):
    qty = integer(qty, "qty")
    if qty >= row["qty"]:
        raise VaultError("INVALID_INPUT", "拆分张数必须小于来源条目的张数")
    loc = tuple(row[k] for k in LOCATION)
    if printing is None:
        printing = {k: row[k] for k in printings.ATTRS}
    patch_entry(conn, row["entry_id"], qty=row["qty"] - qty)
    ids = slot_ids(conn, loc)
    eid = insert_entry(conn, row["en_name"], qty, printing, loc, row["note"])
    vault_tags.clone_tags(conn, "entry", row["entry_id"], eid)
    ids.insert(ids.index(row["entry_id"]) + 1, eid)
    renumber(conn, ids)
    return eid


def change_printing(conn, name, source, dest, qty):
    stock = [r for r in stock_rows(conn, name) if all(r[k] == v for k, v in source.items())]
    if sum(r["qty"] for r in stock) < qty:
        if source["set_code"] is None:
            raise VaultError("PRINTING_OVERFLOW", f"{name} 可分配张数不足")
        raise VaultError("INVALID_PRINTING_QTY", "该版本可用张数不足")
    for row in stock:
        take = min(qty, row["qty"])
        loc = tuple(row[k] for k in LOCATION)
        row_tags = vault_tags.get_tags(conn, "entry", row["entry_id"])
        match = (matching_entry(conn, name, dest, loc, row["note"], row_tags, exclude_id=row["entry_id"])
                 if dest["set_code"] is None else None)
        if match:
            patch_entry(conn, match["entry_id"], qty=match["qty"] + take)
            if take == row["qty"]:
                vault_tags.delete_tags(conn, "entry", row["entry_id"])
                conn.execute("DELETE FROM binder_entries WHERE entry_id=?", (row["entry_id"],))
                renumber(conn, slot_ids(conn, loc))
            else:
                patch_entry(conn, row["entry_id"], qty=row["qty"] - take)
        elif take == row["qty"]:
            patch_entry(conn, row["entry_id"], **dest)
        else:
            split_entry(conn, row, take, printing=dest)
        qty -= take
        if not qty:
            break


def entries_set_printing(conn, en_name, spec, qty, *, replace=False, sync=True):
    name = require_card(conn, en_name)
    qty = integer(qty, "qty")
    available = conn.execute("SELECT coalesce(sum(qty),0) FROM binder_entries WHERE en_name=? "
                             "AND (? OR set_code IS NULL)", (name, replace)).fetchone()[0]
    if qty > available:
        raise VaultError("PRINTING_OVERFLOW", f"{name} 可分配张数不足")
    attrs = ensure_card_printing(conn, name, spec)
    if replace:
        groups = db.rows(conn, """SELECT set_code,collector_number,lang,finish,sum(qty) qty
            FROM binder_entries WHERE en_name=? AND set_code IS NOT NULL
            GROUP BY set_code,collector_number,lang,finish""", (name,))
        for group in groups:
            change_printing(conn, name, {k: group[k] for k in printings.ATTRS}, EMPTY_PRINTING, group["qty"])
    change_printing(conn, name, EMPTY_PRINTING, attrs, qty)
    return finish_stock(conn, name, sync)


def entries_remove_printing(conn, en_name, spec, qty, *, sync=True):
    name = require_card(conn, en_name)
    attrs = printings.attributes(checked_printing(spec))
    change_printing(conn, name, attrs, EMPTY_PRINTING, integer(qty, "qty"))
    return finish_stock(conn, name, sync)


def binder_fields(op):
    fields = {k: integer(op[k], k, *bounds) for k, bounds in LIMITS.items() if k in op}
    if "name" in op:
        fields["name"] = string(op["name"], "name", 64, required=True)
    if "notes" in op:
        fields["notes"] = string(op["notes"], "notes", 500)
    return fields


def checked_page_size(fields, current=None):
    # Old binders can keep their layout. Only a new layout must fit 12 pockets.
    previous = (current["page_rows"], current["page_cols"]) if current else (3, 3)
    rows = fields.get("page_rows", previous[0])
    cols = fields.get("page_cols", previous[1])
    if rows * cols > 12 and (rows, cols) != previous:
        raise VaultError("INVALID_INPUT", "牌册每页最多 12 格")
    return rows * cols


def required_row(conn, table, key, value, code):
    row = db.one(conn, f"SELECT * FROM {table} WHERE {key}=?", (value,))
    if not row:
        raise VaultError(code, f"找不到 {key} {value!r}")
    return row


def bind(conn, bid):
    return required_row(conn, "binders", "binder_id", bid, "BINDER_NOT_FOUND")


def resolve_binder(conn, ref, *, by_id=False):
    ref = string(ref, "牌册", required=True)
    if by_id:
        return bind(conn, ref)
    row = db.one(conn, "SELECT * FROM binders WHERE binder_id=? OR casefold(name)=? "
                 "ORDER BY (binder_id=?) DESC LIMIT 1", (ref, ref.casefold(), ref))
    if not row:
        raise VaultError("BINDER_NOT_FOUND", f"找不到牌册 {ref!r}")
    return row


def entry(conn, eid):
    return required_row(conn, "binder_entries", "entry_id", eid, "ENTRY_NOT_FOUND")


def require_card(conn, value):
    raw = string(value, "en_name", 200, required=True, normalize=False)
    nfc = unicodedata.normalize("NFC", raw)
    for candidate in dict.fromkeys((raw, nfc)):
        if db.one(conn, "SELECT 1 FROM cards WHERE en_name=?", (candidate,)):
            return candidate
    for card in db.rows(conn, "SELECT en_name FROM cards"):
        if unicodedata.normalize("NFC", card["en_name"]) == nfc:
            return card["en_name"]
    raise VaultError("CARD_NOT_FOUND", f"找不到 en_name {nfc!r}")


def upsert_card(conn, raw):
    if not isinstance(raw, dict):
        raise VaultError("INVALID_INPUT", "upsert_cards 需要卡牌对象")
    name = string(raw.get("en_name"), "en_name", 200, required=True)
    fields = {key: string(raw[key], key) for key in ("zh_name", "mana_cost", "primary_category", "binder_bucket",
              "scryfall_uri", "color_identity") if key in raw}
    uri = fields.get("scryfall_uri", "")
    if uri and not re.fullmatch(r"https://scryfall[.]com/[^\s\\]*", uri):
        raise VaultError("INVALID_INPUT", "scryfall_uri 域名无效")
    if not CANONICAL_IDENTITY.fullmatch(fields.get("color_identity", "")):
        raise VaultError("INVALID_INPUT", "color_identity 不是规范标识色")
    if fields.get("binder_bucket") and fields["binder_bucket"] not in BUCKETS:
        raise VaultError("INVALID_INPUT", "未知卡本分区")
    for key in ("is_mdfc", "is_basic_land", "is_enchantment", "is_saga"):
        if key in raw:
            fields[key] = integer(raw[key], key, 0, 1)
    fields.update(en_name=name, updated_at=db.now(), is_game_changer=int(name in GC))
    conn.execute(f"INSERT OR IGNORE INTO cards ({','.join(fields)}) VALUES ({','.join('?'*len(fields))})",
                 tuple(fields.values()))


def printing_patch(conn, name, op, previous):
    if op.get("set_code", "") is None:
        return EMPTY_PRINTING
    attrs = {k: op.get(k, previous[k]) for k in printings.ATTRS}
    if attrs == EMPTY_PRINTING:
        return attrs
    attrs.update({k: op[k] for k in printings.METADATA if k in op})
    return ensure_card_printing(conn, name, attrs)


def resolve_id(value, mapping):
    value = string(value, "ID", required=True)
    return mapping.get(value, value)


def remember_id(op, key, prefix, mapping, value):
    tmp = op.get("tmp_id", op.get(key))
    if "tmp_id" in op or key in op:
        if not isinstance(tmp, str) or not re.fullmatch("tmp_" + prefix + r"[A-Za-z0-9_-]+", tmp) or tmp in mapping:
            raise VaultError("INVALID_INPUT", f"无效或重复的临时 ID {tmp!r}")
        mapping[tmp] = value


def destination(conn, op, ids):
    bid = op.get("binder_id")
    if bid is None:
        if op.get("page") is not None or op.get("pocket") is not None:
            raise VaultError("INVALID_INPUT", "未入册条目不能有坐标")
        return (None, None, None)
    bid = resolve_id(bid, ids)
    bind(conn, bid)
    return (bid, integer(op.get("page"), "page"), integer(op.get("pocket"), "pocket"))


def move(conn, row, dest, position=None):
    source = tuple(row[k] for k in LOCATION)
    eid = row["entry_id"]
    ids = [other for other in slot_ids(conn, dest) if other != eid]
    if position is not None:
        integer(position, "slot_order", 0)
    if source != dest:
        patch_entry(conn, eid, **dict(zip(LOCATION, dest)))
        renumber(conn, slot_ids(conn, source))
    ids.insert(len(ids) if position is None else min(position, len(ids)), eid)
    renumber(conn, ids)


def reflow(conn, bid, size):
    groups = db.rows(conn, "SELECT entry_id,page,pocket FROM binder_entries WHERE binder_id=? "
                     "ORDER BY page,pocket,slot_order,entry_id", (bid,))
    positions = {}
    for row in groups:
        old = row["page"], row["pocket"]
        index = positions.setdefault(old, len(positions))
        page, pocket = divmod(index, size)
        if old != (page+1, pocket+1):
            patch_entry(conn, row["entry_id"], page=page+1, pocket=pocket+1)


def _json_tags(value):
    if not isinstance(value, list):
        raise VaultError("INVALID_INPUT", "tags 必须是字符串数组")
    return vault_tags.normalize_tags(value)


class Draft:
    def __init__(self, conn):
        self.conn = conn
        self.binder_ids = {}
        self.entry_ids = {}
        self.names = {}
        self.deleted = {}
        self.overflow = {}
        self.affected = set()

    def binder_op(self, kind, op):
        conn = self.conn
        if kind == "create_binder":
            fields = binder_fields(op)
            op_tags = _json_tags(op["tags"]) if "tags" in op else []
            checked_page_size(fields)
            bid = new_id("bd_")
            remember_id(op, "binder_id", "bd_", self.binder_ids, bid)
            self.names[bid] = string(fields.get("name"), "name", 64, required=True)
            fields["name"] = uuid.uuid4().hex
            stamp = db.now()
            db.put(conn, "binders", dict(binder_id=bid, **fields, created_at=stamp, updated_at=stamp))
            if op_tags:
                vault_tags.replace_tags(conn, "binder", bid, op_tags)
            return
        bid = resolve_id(op.get("binder_id"), self.binder_ids)
        current = bind(conn, bid)
        if kind == "delete_binder":
            move_to_pool = op.get("move_to_pool", False)
            if not isinstance(move_to_pool, bool):
                raise VaultError("INVALID_INPUT", "move_to_pool 必须是布尔值")
            self.deleted[bid] = move_to_pool
            return
        fields = binder_fields(op)
        op_tags = _json_tags(op["tags"]) if "tags" in op else None
        size = checked_page_size(fields, current)
        if "name" in fields:
            self.names[bid] = fields["name"]
            fields["name"] = uuid.uuid4().hex
        layout = op.get("layout_mode", "preserve")
        overflow = op.get("overflow", "reject")
        if layout not in ("preserve", "reflow") or overflow not in ("pool", "reject"):
            raise VaultError("INVALID_INPUT", "未知布局或溢出方式")
        if "overflow" in op or any(k in op for k in ("pages", "page_rows", "page_cols")):
            self.overflow[bid] = overflow
        if op_tags is not None:
            vault_tags.replace_tags(conn, "binder", bid, op_tags)
        if fields or op_tags is not None:
            update_row(conn, "binders", "binder_id", bid, fields)
        if layout == "reflow":
            reflow(conn, bid, size)

    def entry_op(self, kind, op):
        conn = self.conn
        if kind in ("add_entry", "create_entry"):
            name = require_card(conn, op.get("en_name"))
            dest = destination(conn, op, self.binder_ids)
            attrs = printing_patch(conn, name, op, EMPTY_PRINTING)
            qty = integer(op.get("qty", 1), "qty")
            note = string(op.get("note", ""), "note", 300)
            op_tags = _json_tags(op["tags"]) if "tags" in op else []
            eid = insert_entry(conn, name, qty, attrs, dest, note, tags=op_tags)
            remember_id(op, "entry_id", "be_", self.entry_ids, eid)
            if "slot_order" in op:
                move(conn, entry(conn, eid), dest, op["slot_order"])
            self.affected.add(name)
            return
        if kind == "reorder_slot":
            dest = destination(conn, op, self.binder_ids)
            raw = op.get("entry_ids")
            if not isinstance(raw, list):
                raise VaultError("BINDER_REORDER_MISMATCH", "需要目标格位和完整条目列表")
            ids = [resolve_id(value, self.entry_ids) for value in raw]
            if sorted(ids) != sorted(slot_ids(conn, dest)):
                raise VaultError("BINDER_REORDER_MISMATCH", "排序条目与目标格位不一致")
            renumber(conn, ids)
            return
        eid = resolve_id(op.get("entry_id"), self.entry_ids)
        row = entry(conn, eid)
        self.affected.add(row["en_name"])
        if kind == "split_entry":
            new_eid = split_entry(conn, row, op["qty"])
            remember_id(op, "entry_id", "be_", self.entry_ids, new_eid)
        elif kind == "move_entry":
            move(conn, row, destination(conn, op, self.binder_ids), op.get("slot_order"))
        elif kind == "delete_entry":
            vault_tags.delete_tags(conn, "entry", eid)
            conn.execute("DELETE FROM binder_entries WHERE entry_id=?", (eid,))
            renumber(conn, slot_ids(conn, tuple(row[k] for k in LOCATION)))
        else:
            op_tags = _json_tags(op["tags"]) if "tags" in op else None
            name = row["en_name"] if "en_name" not in op else require_card(conn, op["en_name"])
            self.affected.add(name)
            fields = dict(en_name=name, **printing_patch(conn, name, op, row))
            if "qty" in op:
                fields["qty"] = integer(op["qty"], "qty")
            if "note" in op:
                fields["note"] = string(op["note"], "note", 300)
            tags_changed = vault_tags.replace_tags(conn, "entry", eid, op_tags) if op_tags is not None else False
            changes = {k: v for k, v in fields.items() if row[k] != v}
            if changes or tags_changed:
                patch_entry(conn, eid, **changes)

    def finish(self):
        conn = self.conn
        # Spill remaining entries only after all explicit moves have been applied.
        pending = db.rows(conn, """SELECT e.*, (page>pages OR pocket>page_rows*page_cols) outside
            FROM binder_entries e JOIN binders b USING(binder_id)
            ORDER BY b.sort_order,b.binder_id,e.page,e.pocket,e.slot_order,e.entry_id""")
        spill = [row for row in pending if self.deleted.get(row["binder_id"])
                 or (row["outside"] and self.overflow.get(row["binder_id"]) == "pool")]
        if spill:
            order = conn.execute("SELECT coalesce(max(slot_order),-1)+1 FROM binder_entries "
                                 "WHERE binder_id IS NULL").fetchone()[0]
            for pos, row in enumerate(spill, order):
                patch_entry(conn, row["entry_id"], binder_id=None, page=None, pocket=None, slot_order=pos)
        for bid in self.deleted:
            if conn.execute("SELECT 1 FROM binder_entries WHERE binder_id=? LIMIT 1", (bid,)).fetchone():
                raise VaultError("BINDER_NOT_EMPTY", "牌册中仍有条目", binder_id=bid)
            vault_tags.delete_tags(conn, "binder", bid)
            conn.execute("DELETE FROM binders WHERE binder_id=?", (bid,))
        invalid = db.one(conn, """SELECT entry_id FROM binder_entries JOIN binders USING(binder_id)
            WHERE page>pages OR pocket>page_rows*page_cols LIMIT 1""")
        if invalid:
            raise VaultError("BINDER_CAPACITY_TOO_SMALL", "最终布局含超界条目", **invalid)
        seen = set()
        for bid, old in conn.execute("SELECT binder_id,name FROM binders"):
            name = self.names.get(bid, old).casefold()
            if name in seen:
                raise VaultError("BINDER_NAME_CONFLICT", "牌册名称重复", name=name)
            seen.add(name)
        for bid, name in self.names.items():
            conn.execute("UPDATE binders SET name=? WHERE binder_id=?", (name, bid))


BINDER_FIELDS = {"name", "notes", "tags", *LIMITS}
ENTRY_FIELDS = {"en_name", "qty", "note", "tags", *printings.ATTRS, *printings.METADATA}
OP_FIELDS = {
    "create_binder": BINDER_FIELDS | {"binder_id", "tmp_id"},
    "update_binder": BINDER_FIELDS | {"binder_id", "layout_mode", "overflow"},
    "delete_binder": {"binder_id", "move_to_pool"},
    "create_entry": ENTRY_FIELDS | {*LOCATION, "slot_order", "entry_id", "tmp_id"},
    "split_entry": {"entry_id", "tmp_id", "qty"},
    "move_entry": {*LOCATION, "entry_id", "slot_order"},
    "update_entry": ENTRY_FIELDS | {"entry_id"},
    "delete_entry": {"entry_id"},
    "reorder_slot": {*LOCATION, "entry_ids"},
}
OP_FIELDS["add_entry"] = OP_FIELDS["create_entry"]


def apply_batch(conn, payload, *, warnings=None):
    if not isinstance(payload, dict):
        raise VaultError("INVALID_INPUT", "批处理需要对象")
    # SAVEPOINT also makes the engine API atomic for non-CLI callers.
    conn.execute("SAVEPOINT binder_apply")
    try:
        revision = compute_state_revision(conn)
        if payload.get("expected_revision") != revision:
            raise VaultError("VAULT_CONFLICT", "牌册版本不匹配", current_revision=revision)
        operations = payload.get("operations")
        if not isinstance(operations, list) or not 1 <= len(operations) <= 500:
            raise VaultError("INVALID_INPUT", "需要 1 至 500 个操作")
        cards = payload.get("upsert_cards", [])
        if not isinstance(cards, list):
            raise VaultError("INVALID_INPUT", "upsert_cards 需要数组")
        for raw in cards:
            upsert_card(conn, raw)
        before = binder_totals(conn)
        draft = Draft(conn)
        for op in operations:
            kind = op.get("op", op.get("type")) if isinstance(op, dict) else None
            if not isinstance(kind, str) or kind not in OP_FIELDS:
                raise VaultError("INVALID_INPUT", f"未知牌册操作 {kind!r}")
            if kind == "split_entry":
                # All split fields are required, and the source supplies every card attribute.
                invalid = op.keys() ^ (OP_FIELDS[kind] | {"op"})
            else:
                invalid = op.keys() - (OP_FIELDS[kind] | {"op", "type"})
            if invalid:
                raise VaultError("INVALID_INPUT", f"{kind} 包含无效字段", fields=sorted(invalid))
            if "slot_order" in op:
                integer(op["slot_order"], "slot_order", 0)
            if kind in ("create_binder", "update_binder", "delete_binder"):
                draft.binder_op(kind, op)
            else:
                draft.entry_op(kind, op)
        draft.finish()
        sync_binder_rollups(conn, sorted(draft.affected), pre_totals=before, from_apply=True)
        printings.prune_unused_printings(conn)
        result = dict(binder_id_map=draft.binder_ids, entry_id_map=draft.entry_ids,
                      state_revision=compute_state_revision(conn), warnings=list(warnings or []),
                      total_qty_changed=any(qty != before.get(name, 0) for name, qty in
                                            binder_totals(conn, draft.affected).items()))
    except BaseException:
        conn.execute("ROLLBACK TO binder_apply")
        raise
    finally:
        conn.execute("RELEASE binder_apply")
    return result


def single(conn, op, expected_revision):
    revision = compute_state_revision(conn) if expected_revision is None else expected_revision
    return apply_batch(conn, dict(expected_revision=revision, operations=[op]))


def create_binder(conn, name, *, expected_revision=None, **fields):
    if isinstance(fields.get("tags"), tuple):
        fields["tags"] = list(fields["tags"])
    result = single(conn, dict(op="create_binder", tmp_id="tmp_bd_new", name=name, **fields), expected_revision)
    result["binder_id"] = result["binder_id_map"]["tmp_bd_new"]
    return result


def update_binder(conn, binder_id, *, expected_revision=None, **fields):
    if isinstance(fields.get("tags"), tuple):
        fields["tags"] = list(fields["tags"])
    return single(conn, dict(op="update_binder", binder_id=binder_id, **fields), expected_revision)


def delete_binder(conn, binder_id, *, move_to_pool=False, expected_revision=None):
    return single(conn, dict(op="delete_binder", binder_id=binder_id, move_to_pool=move_to_pool), expected_revision)


_SLOT_FIELDS = "dc.deck_id, dc.en_name, dc.role, dc.qty, dc.physical_status, dc.note"
_OWNER_STOCK = "WHERE d.is_owner_deck=1 AND dc.physical_status IN ('genuine','proxy','in_transit')"
_SLOT_ORDER = "ORDER BY dc.deck_id, CASE dc.role WHEN 'commander' THEN 0 ELSE 1 END, dc.en_name"
_ALLOCATION_QUERY = f"""SELECT a.deck_id, a.en_name, a.role, a.set_code, a.collector_number,
    a.lang, a.finish, a.qty, p.set_name, p.rarity, p.released_at, p.scryfall_id
    FROM deck_card_printings a JOIN decks d USING(deck_id)
    JOIN deck_cards dc USING(deck_id, en_name, role)
    LEFT JOIN card_printings p ON p.en_name=a.en_name AND p.set_code=a.set_code
        AND p.collector_number=a.collector_number
    {_OWNER_STOCK}
    ORDER BY a.deck_id, a.en_name, a.role, a.created_at, a.set_code, a.collector_number, a.lang, a.finish"""


def deck_pool_revision(conn):
    data = {
        "decks": db.rows(conn, "SELECT deck_id, title, short_name FROM decks WHERE is_owner_deck=1 ORDER BY deck_id"),
        "deck_cards": db.rows(conn, f"""SELECT {_SLOT_FIELDS}, c.zh_name, c.mana_cost, c.primary_category,
            c.color_identity, c.is_game_changer, c.is_mdfc, c.scryfall_uri, c.binder_bucket, i.bucket
            FROM deck_cards dc JOIN decks d USING(deck_id) JOIN cards c USING(en_name)
            LEFT JOIN binder_items i USING(en_name) {_OWNER_STOCK} {_SLOT_ORDER}"""),
        "deck_card_printings": db.rows(conn, _ALLOCATION_QUERY),
        "deck_tags": db.rows(
            conn,
            "SELECT entity_id AS deck_id, tag, sort_order FROM vault_tags "
            "WHERE entity_type='deck' ORDER BY entity_id, sort_order, tag",
        ),
    }
    encoded = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def deck_pool_entries(conn):
    slots = db.rows(conn, f"""SELECT {_SLOT_FIELDS}, d.title AS deck_title, d.short_name AS deck_short_name,
        c.zh_name, c.mana_cost, c.primary_category, c.color_identity, c.is_game_changer, c.is_mdfc,
        c.scryfall_uri, c.binder_bucket AS card_bucket, i.bucket AS item_bucket
        FROM deck_cards dc JOIN decks d USING(deck_id) JOIN cards c USING(en_name)
        LEFT JOIN binder_items i USING(en_name) {_OWNER_STOCK} {_SLOT_ORDER}""")
    deck_tags = vault_tags.get_tags_map(conn, "deck", [s["deck_id"] for s in slots])
    by_slot = {}
    for allocation in db.rows(conn, _ALLOCATION_QUERY):
        key = (allocation["deck_id"], allocation["en_name"], allocation["role"])
        by_slot.setdefault(key, []).append(allocation)

    unspecified = {**EMPTY_PRINTING, **dict.fromkeys(printings.METADATA)}
    result = []
    for slot in slots:
        key = (slot["deck_id"], slot["en_name"], slot["role"])
        allocations = by_slot.get(key, [])
        remaining = slot["qty"]
        item_bucket, card_bucket = slot.pop("item_bucket"), slot.pop("card_bucket")
        d_tags = deck_tags.get(slot["deck_id"], [])
        base = dict(slot, entry_kind="deck", read_only=True, binder_id=None, binder_name=None,
                    page=None, pocket=None, qty_at_least=0, qty_verified=1,
                    bucket=item_bucket or card_bucket or infer_bucket(slot["primary_category"], slot["mana_cost"]),
                    over_allocated=sum(a["qty"] for a in allocations) > remaining)
        for printing in [*allocations, unspecified]:
            if remaining == 0:
                break
            take = min(printing.get("qty", remaining), remaining)
            identity = (slot["deck_id"], slot["role"], slot["en_name"], *(printing[k] or "" for k in printings.ATTRS))
            eid = "de_" + hashlib.sha256("\0".join(identity).encode("utf-8")).hexdigest()[:16]
            result.append({**base, **printing, "qty": take, "entry_id": eid, "slot_order": len(result),
                           "tags": [], "deck_tags": list(d_tags)})
            remaining -= take
    return result


def list_binders(conn, *, migration_required=False):
    records = db.rows(conn, """SELECT b.*,count(entry_id) entry_count,coalesce(sum(qty),0) total_qty
        FROM binders b LEFT JOIN binder_entries e USING(binder_id) GROUP BY b.binder_id
        ORDER BY b.sort_order,b.binder_id""")
    binder_tags = vault_tags.get_tags_map(conn, "binder", [r["binder_id"] for r in records])
    for record in records:
        record["tags"] = binder_tags.get(record["binder_id"], [])
    pool = db.one(conn, "SELECT count(*) entry_count,coalesce(sum(qty),0) total_qty FROM binder_entries "
                  "WHERE binder_id IS NULL")
    deck_rows = deck_pool_entries(conn)
    return dict(binders=records, pool=pool, migration_required=migration_required,
                deck_pool=dict(entry_count=len(deck_rows), total_qty=sum(r["qty"] for r in deck_rows),
                               deck_count=len({r["deck_id"] for r in deck_rows})),
                deck_pool_revision=None if migration_required else deck_pool_revision(conn),
                state_revision=None if migration_required else compute_state_revision(conn))


def physical_entries(conn, where, params):
    entries = db.rows(conn, """SELECT e.*,b.name binder_name,c.zh_name,c.mana_cost,c.primary_category,
        c.color_identity,c.is_game_changer,c.is_mdfc,c.scryfall_uri,i.bucket,i.qty_at_least,i.qty_verified,
        p.set_name,p.rarity,p.released_at,p.scryfall_id FROM binder_entries e
        JOIN cards c USING(en_name) LEFT JOIN binders b USING(binder_id) LEFT JOIN binder_items i USING(en_name)
        LEFT JOIN card_printings p USING(en_name,set_code,collector_number) """ + where +
        " ORDER BY b.sort_order,e.binder_id,e.page,e.pocket,e.slot_order,e.entry_id", params)
    entry_tags = vault_tags.get_tags_map(conn, "entry", [r["entry_id"] for r in entries])
    for row in entries:
        row["tags"] = entry_tags.get(row["entry_id"], [])
    return entries


def show_binder(conn, ref=None, *, pool=False, decks=False, all_entries=False, by_id=False, migration_required=False):
    if int(pool) + int(decks) + int(all_entries) + int(ref is not None) != 1 or (by_id and ref is None):
        raise VaultError("INVALID_INPUT", "需要指定一个牌册、--pool、--decks 或 --all")
    binder = None
    where, params = "", ()
    if ref is not None:
        binder = resolve_binder(conn, ref, by_id=by_id)
        binder["tags"] = vault_tags.get_tags(conn, "binder", binder["binder_id"])
        where, params = "WHERE e.binder_id=?", (binder["binder_id"],)
    elif pool:
        where = "WHERE e.binder_id IS NULL"
    records = [] if decks else [dict(row, entry_kind="binder", read_only=False)
                                for row in physical_entries(conn, where, params)]
    revision = None
    if decks or all_entries:
        records.extend(deck_pool_entries(conn))
        if not migration_required:
            revision = deck_pool_revision(conn)
    return dict(binder=binder, entries=records, deck_pool_revision=revision, migration_required=migration_required,
                state_revision=None if migration_required else compute_state_revision(conn))
