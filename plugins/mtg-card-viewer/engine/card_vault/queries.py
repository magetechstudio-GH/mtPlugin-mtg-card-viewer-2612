"""Structured, read-only views of the vault."""
import json
from collections import Counter
from pathlib import Path
from . import db, printings, tags as vault_tags
from .colors import normalize_color_identity
from .config import VaultError
from .db import one, rows
from .formats import canonical_reversible_name, normalize_dfc_slash, txt_entries


def reversible_cards(conn, value):
    canon_cf = canonical_reversible_name(value).casefold()
    if not canon_cf:
        return []
    candidates = rows(conn, "SELECT en_name, zh_name FROM cards WHERE instr(casefold(en_name), '/') > 0 ORDER BY en_name")
    return [row for row in candidates if canonical_reversible_name(row["en_name"]).casefold() == canon_cf]


def exact_cards(conn, value, *, normalize_slash=True):
    # A full English name wins even when a translation or front face has the same name.
    key = value.strip().casefold()
    front = "substr(en_name, 1, instr(en_name, ' // ')-1)"

    def criteria():
        yield "en_name", key
        yield "zh_name", key
        yield "rtrim(zh_name, '*')", key.rstrip("*")
        yield front, key
        if normalize_slash:
            norm = normalize_dfc_slash(value).casefold()
            if norm != key:
                yield "en_name", norm
                yield front, norm

    for expression, expected in criteria():
        if not expected:
            continue
        found = rows(conn, f"SELECT en_name,zh_name FROM cards WHERE casefold({expression})=? ORDER BY en_name",
                     (expected,))
        if found:
            return found
    return []


def resolve(conn, value, *, allow_new=False):
    found = exact_cards(conn, value)
    if not found and allow_new:
        return value
    if len(found) != 1:
        raise ValueError(f"需要唯一牌名 {value!r}：{[r['en_name'] for r in found]}")
    return found[0]["en_name"]


def lookup(conn, value):
    found = exact_cards(conn, value)
    if not found:
        key = value.strip().casefold()
        found = rows(conn, "SELECT en_name,zh_name FROM cards WHERE instr(casefold(en_name),?) "
                     "OR instr(casefold(zh_name),?) ORDER BY en_name", (key, key))
    if not found:
        raise VaultError("CARD_NOT_FOUND", "未知牌名 "+value)
    if len(found) > 1:
        return {"ambiguous": True, "query": value, "candidates": found}
    name = found[0]["en_name"]
    data = {"card": one(conn, "SELECT * FROM cards WHERE en_name=?", (name,))}
    for table in ("binder_items", "idle_proxies", "precon_maybe_items", "in_transit_items"):
        data[table] = rows(conn, f"SELECT * FROM {table} WHERE en_name=? ORDER BY rowid", (name,))
    data["deck_cards"] = rows(conn, """SELECT dc.*, d.is_owner_deck, d.title AS deck_title,
        d.short_name AS deck_short_name, d.author AS deck_author
        FROM deck_cards dc JOIN decks d USING(deck_id) WHERE dc.en_name=? ORDER BY dc.rowid""", (name,))
    for table, ref in (("binder_items", "binder"), ("idle_proxies", "proxy")):
        for row in data[table]:
            row["printings"] = printings.allocations(conn, ref, name)
    data["binder_entries"] = rows(conn, """SELECT e.*,b.name binder_name,b.page_rows,b.page_cols,b.pages
        FROM binder_entries e LEFT JOIN binders b USING(binder_id) WHERE e.en_name=?
        ORDER BY e.binder_id IS NOT NULL,b.sort_order,b.binder_id,e.page,e.pocket,e.slot_order,e.entry_id""", (name,))
    entry_tags = vault_tags.get_tags_map(conn, "entry", [e["entry_id"] for e in data["binder_entries"]])
    for entry in data["binder_entries"]:
        entry["tags"] = entry_tags.get(entry["entry_id"], [])
    deck_tags = vault_tags.get_tags_map(conn, "deck", [r["deck_id"] for r in data["deck_cards"]])
    for row in data["deck_cards"]:
        row["deck_tags"] = deck_tags.get(row["deck_id"], [])
    attach_slot_printings(conn, data["deck_cards"])
    data["unbound_transit_printings"] = printings.allocations(conn, "transit", name)
    data["owned"] = bool(data["binder_items"]) or any(r["physical_status"] == "genuine" for r in data["deck_cards"])
    return data


def deck_by_id(conn, deck_id):
    key = deck_id.strip().lower()
    if len(key) == 1 and key.isdecimal():
        key = key.zfill(2)
    d = one(conn, "SELECT * FROM decks WHERE deck_id=?", (key,)) if key else None
    if not d:
        raise VaultError("DECK_NOT_FOUND", f"未知套牌 ID {deck_id}")
    d["tags"] = vault_tags.get_tags(conn, "deck", d["deck_id"])
    return d


def deck_list(conn, owner_only=False):
    result = rows(conn, """SELECT d.*,
        (SELECT coalesce(sum(qty),0) FROM deck_cards WHERE deck_id=d.deck_id) AS card_count,
        (SELECT json_group_array(json_object('en_name',en_name,'zh_name',zh_name))
         FROM (SELECT dc.en_name,c.zh_name FROM deck_cards dc JOIN cards c USING(en_name)
               WHERE dc.deck_id=d.deck_id AND dc.role='commander' ORDER BY dc.rowid)) AS commanders
        FROM decks d WHERE (?=0 OR is_owner_deck=1) ORDER BY d.deck_id""", (owner_only,))
    tag_map = vault_tags.get_tags_map(conn, "deck", [d["deck_id"] for d in result])
    for d in result:
        d["commanders"] = json.loads(d["commanders"])
        d["tags"] = tag_map.get(d["deck_id"], [])
    return result


def deck(conn, ref):
    ref = ref.strip()
    try:
        return deck_by_id(conn, ref)
    except VaultError:
        pass
    fields = ("repo_txt_file", "short_name", "binder_short_label", "title")
    condition = " OR ".join(f"casefold({field})=:ref" for field in fields)
    matches = rows(conn, "SELECT * FROM decks WHERE "+condition+" ORDER BY deck_id", {"ref": ref.casefold()})
    if not matches:
        raise ValueError("未知套牌 "+ref)
    if len(matches) > 1:
        raise VaultError("AMBIGUOUS_DECK_REF", f"套牌名称不唯一 {ref!r}：请改用 deck_id",
                         candidates=[{k: d[k] for k in ("deck_id", "title", "author")} for d in matches])
    matches[0]["tags"] = vault_tags.get_tags(conn, "deck", matches[0]["deck_id"])
    return matches[0]


def attach_slot_printings(conn, cards):
    for row in cards:
        row["printings"] = ([] if row["physical_status"] in ("untracked", "unowned") else
                            printings.allocations(conn, (row["deck_id"], row["role"]), row["en_name"]))
    return cards


def attach_slot_binder_entries(conn, cards):
    unowned_names = sorted({row["en_name"] for row in cards if row["physical_status"] == "unowned"})
    by_name = {}
    for start in range(0, len(unowned_names), 500):
        batch = unowned_names[start:start + 500]
        placeholders = ",".join("?" * len(batch))
        entries = rows(conn, f"""SELECT e.entry_id, e.en_name, e.binder_id, b.name AS binder_name,
            e.page, e.pocket, e.qty, e.set_code, e.collector_number, e.lang, e.finish
            FROM binder_entries e LEFT JOIN binders b USING(binder_id)
            WHERE e.en_name IN ({placeholders})
            ORDER BY e.binder_id IS NULL, b.sort_order, b.binder_id, e.page, e.pocket, e.slot_order, e.entry_id""",
            tuple(batch))
        entry_tags = vault_tags.get_tags_map(conn, "entry", [e["entry_id"] for e in entries])
        for entry in entries:
            item = {k: v for k, v in entry.items() if k != "en_name"}
            item["tags"] = entry_tags.get(entry["entry_id"], [])
            by_name.setdefault(entry["en_name"], []).append(item)
    for row in cards:
        row["binder_entries"] = ([dict(entry, tags=list(entry["tags"])) for entry in by_name.get(row["en_name"], ())]
                                 if row["physical_status"] == "unowned" else [])
    return cards


def slots(conn, did):
    cards = rows(conn, "SELECT dc.*, c.primary_category,c.zh_name,c.mana_cost,c.color_identity,c.is_game_changer,c.is_mdfc,c.is_saga,c.is_enchantment "
                "FROM deck_cards dc JOIN cards c USING(en_name) WHERE deck_id=? ORDER BY dc.rowid", (did,))
    attach_slot_printings(conn, cards)
    return attach_slot_binder_entries(conn, cards)


def deck_detail(conn, did):
    cards = slots(conn, did)
    for row in cards:
        if row["physical_status"] == "in_transit":
            row["transit_orders"] = rows(conn, """SELECT id, qty, note FROM in_transit_items
                WHERE target_deck_id=? AND en_name=? AND status='ordered' ORDER BY id""", (did, row["en_name"]))
    return cards


def deck_diff(conn, did, file, other, paths):
    current = deck(conn, did)

    def counts(d):
        return Counter({(r["en_name"], r["role"]): r["qty"] for r in slots(conn, d)})
    did = current["deck_id"]
    a = counts(did)
    if other:
        b = counts(deck(conn, other)["deck_id"])
    else:
        path = Path(file) if file else paths.repo/current["repo_txt_file"]
        b = Counter()
        for name, q, role in txt_entries(path.read_text(encoding="utf-8"), current["num_commanders"]):
            b[resolve(conn, name, allow_new=True), role] += q

    def entries(c):
        return [dict(en_name=n, role=r, qty=q) for (n, r), q in sorted(c.items())]
    missing = entries(b-a)
    for entry in missing:
        entry["availability"] = availability(conn, entry["en_name"], did)
    return {"only_in_vault": entries(a-b), "only_in_comparison": missing}


def availability(conn, name, did):
    stock = one(conn, "SELECT qty,qty_at_least FROM binder_items WHERE en_name=?", (name,))
    others = rows(conn, "SELECT dc.deck_id,d.title,dc.qty,dc.physical_status FROM deck_cards dc "
                  "JOIN decks d USING(deck_id) WHERE en_name=? AND deck_id!=? AND is_owner_deck=1 "
                  "AND dc.physical_status!='unowned' ORDER BY deck_id,role", (name, did))
    proxy = one(conn, "SELECT qty FROM idle_proxies WHERE en_name=?", (name,)).get("qty", 0)
    transit = conn.execute("SELECT coalesce(sum(qty),0) FROM in_transit_items WHERE en_name=? "
                           "AND status='ordered'", (name,)).fetchone()[0]
    precon = bool(one(conn, "SELECT 1 FROM precon_maybe_items WHERE en_name=?", (name,)))
    states = [(stock, "in_binder"), (any(r["physical_status"] == "genuine" for r in others), "in_other_deck"),
              (proxy, "idle_proxy_only"), (precon, "precon_maybe_only")]
    return dict(binder_qty=stock.get("qty", 0), binder_at_least=bool(stock.get("qty_at_least")),
                in_other_decks=others, idle_proxy_qty=proxy, in_transit_qty=transit, in_precon_maybe=precon,
                status=next((state for present, state in states if present), "need_to_buy"))


def status(conn, disk_info=None):
    info = disk_info or db.raw_schema_info(conn)
    counts = {t: conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in
            ("cards", "decks", "deck_cards", "binders", "binder_entries", "binder_items", "precon_maybe_items", "idle_proxies", "in_transit_items")}
    return dict(counts, schema_version=info["schema_version"], schema_family=info["schema_family"],
                migration_required=info["schema_version"] != db.SCHEMA_VERSION)


INVENTORY_TABLES = {"binder": "binder_items", "precon": "precon_maybe_items", "proxy": "idle_proxies",
                    "transit": "in_transit_items", "deck": "deck_cards"}


def inventory(conn, term, *, bucket=None, gc=False, unverified=False, source=None, scope="all",
              color=None, within_colors=None, include_unowned=False):
    filters = []
    color_params = {}
    for flag, raw in (("--color", color), ("--within-colors", within_colors)):
        if raw is None:
            continue
        identity = normalize_color_identity(raw)
        if not identity:
            raise ValueError(f"{flag} 需要非空标识色")
        if flag == "--color":
            filters.append("c.color_identity=:color")
            color_params["color"] = identity
        elif identity == "C":
            filters.append("c.color_identity='C'")
        else:
            filters.append("(c.color_identity='C' OR (c.color_identity!='' AND c.color_identity NOT GLOB :outside))")
            color_params["outside"] = f"*[^{identity}]*"
    matches = []
    for location, table in INVENTORY_TABLES.items():
        if scope not in ("all", location) or (unverified and location != "binder"):
            continue
        term_expr = "(instr(casefold(i.en_name),:term) OR instr(casefold(c.zh_name),:term)"
        if location in ("binder", "deck"):
            cols = {r["name"] for r in rows(conn, f"PRAGMA table_info({table})")}
            if "collector_number" in cols:
                term_expr += " OR instr(casefold(i.collector_number),:term)"
        clauses = [term_expr + ")", *filters]
        params = {"term": term.casefold(), **color_params}
        if location == "deck" and not include_unowned:
            clauses.append("i.physical_status!='unowned'")
        if gc:
            clauses.append("c.is_game_changer=1")
        if unverified:
            clauses.append("i.qty_verified=0")
        if bucket:
            column = "i.bucket" if location in ("binder", "precon") else "c.binder_bucket"
            clauses.append(column+"=:bucket")
            params["bucket"] = bucket
        if source:
            column = {"binder": "i.source", "precon": "i.precon_sources"}.get(location)
            if not column:
                continue
            clauses.append(f"instr(casefold({column}),:source)")
            params["source"] = source.casefold()
        sql = f"SELECT i.*,c.zh_name,c.color_identity FROM {table} i JOIN cards c USING(en_name) WHERE "
        matches.extend({"location": table, **r} for r in rows(conn, sql+" AND ".join(clauses)+
                       " ORDER BY i.en_name,i.rowid", params))
    return matches


HINT_PRIORITY = ("none", "friend_deck_only", "precon_maybe", "proxy_or_transit", "owned")


def _viewer_hint(row, owner):
    location = row["location"]
    if location == "binder_items":
        return "owned" if row["qty"] >= 1 else "none"
    if location == "idle_proxies":
        return "proxy_or_transit"
    if location == "precon_maybe_items":
        return "precon_maybe"
    if location == "in_transit_items" and row["status"] == "ordered":
        return "proxy_or_transit"
    if location == "deck_cards" and row["physical_status"] != "unowned":
        if owner == 0:
            return "friend_deck_only"
        if owner == 1:
            if row["physical_status"] == "genuine":
                return "owned"
            if row["physical_status"] in ("proxy", "in_transit"):
                return "proxy_or_transit"
    return "none"


def viewer_snapshot(conn):
    decks = deck_list(conn)
    owners = {deck["deck_id"]: deck["is_owner_deck"] for deck in decks}
    items = inventory(conn, "", include_unowned=True)
    game_changers = {row["en_name"] for row in inventory(conn, "", include_unowned=True, gc=True)}
    cards = {}
    own_slots = set()
    for row in items:
        name = row["en_name"]
        if name not in cards:
            cards[name] = dict(en_name=name, zh_name=(row["zh_name"] or "").rstrip("*"),
                               color_identity=row["color_identity"] or "",
                               is_game_changer=name in game_changers, in_vault_hint="none")
        owner = owners.get(row.get("deck_id"))
        if row["location"] == "deck_cards" and row["physical_status"] != "unowned" and owner == 1:
            own_slots.add(name)
        card = cards[name]
        hint = _viewer_hint(row, owner)
        if HINT_PRIORITY.index(hint) > HINT_PRIORITY.index(card["in_vault_hint"]):
            card["in_vault_hint"] = hint
    for name in own_slots:
        if cards[name]["in_vault_hint"] == "friend_deck_only":
            cards[name]["in_vault_hint"] = "none"
    return {"cards": list(cards.values()), "decks": decks}


def history(conn, tx_id, deck_ref, card_ref, limit):
    clauses = []
    params = {"limit": limit}
    if tx_id:
        clauses.append("tx_id=:tx")
        params["tx"] = tx_id
    for ref, fields, param in [(deck_ref, ("deck_id", "target_deck_id"), "deck"),
                               (card_ref, ("en_name",), "card")]:
        if ref:
            params[param] = deck(conn, ref)["deck_id"] if param == "deck" else resolve(conn, ref, allow_new=True)
            # Include both sides of updates, as well as deleted entities.
            clauses.append("("+" OR ".join(f"json_extract({side}, '$.{field}')=:{param}"
                           for side in ("before_json", "after_json") for field in fields)+")")
    where = " WHERE "+" AND ".join(clauses) if clauses else ""
    return rows(conn, "SELECT * FROM audit_log"+where+" ORDER BY seq DESC LIMIT :limit", params)
