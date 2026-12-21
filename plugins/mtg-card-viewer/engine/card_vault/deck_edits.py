"""Revision-checked slot edits and swaps within the CLI's vault transaction."""
import hashlib
import json
import re
import sys
import unicodedata
from collections import defaultdict

from . import binders, db, operations as ops, printings, tags as vault_tags
from .colors import CANONICAL_IDENTITY
from .config import BASICS, CATEGORIES, VaultError
from .formats import (canonical_reversible_name, is_reversible_duplicate_name, normalize_dfc_slash,
                      normalize_slot_note)

DECK_TABLES = ("decks", "deck_cards", "deck_card_printings")
SHARED_TABLES = ("cards", "card_printings", "binders", "binder_entries", "binder_items",
                 "idle_proxies", "in_transit_items", "item_printings", "precon_maybe_items")
SOURCES = {"genuine": ("binder", "new"), "proxy": ("idle_proxy", "proxy_new"),
           "in_transit": ("in_transit",), "unowned": ("unowned",)}
DESTINATIONS = {"genuine": ("binder", "remove"), "proxy": ("idle_proxy", "remove"),
                "in_transit": ("binder", "remove"), "unowned": (None, "remove")}
SOURCE_STATUS = {source: status for status, sources in SOURCES.items() for source in sources}
CARD_TEXT = {"zh_name", "mana_cost", "primary_category", "color_identity", "scryfall_uri"}
CARD_FLAGS = {"is_mdfc", "is_enchantment", "is_saga"}


def compute_deck_edit_revision(conn, deck_id):
    snapshot = {}
    for table in DECK_TABLES + SHARED_TABLES:
        where, params = "", ()
        if table in DECK_TABLES:
            where, params = " WHERE deck_id=?", (deck_id,)
        elif table == "in_transit_items":
            where = " WHERE status='ordered'"
        order = ",".join(db.TABLE_KEYS[table])
        snapshot[table] = db.rows(conn, f"SELECT * FROM {table}{where} ORDER BY {order}", params)
    snapshot["deck_tags"] = db.rows(
        conn,
        "SELECT * FROM vault_tags WHERE entity_type='deck' AND entity_id=? ORDER BY sort_order, tag",
        (deck_id,),
    )
    snapshot["stock_tags"] = db.rows(
        conn,
        "SELECT * FROM vault_tags WHERE entity_type IN ('binder', 'entry') "
        "ORDER BY entity_type, entity_id, sort_order, tag",
    )
    encoded = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _read_payload():
    try:
        data = json.load(sys.stdin)
    except (ValueError, OSError) as exc:
        raise VaultError("INVALID_INPUT", f"无法读取套牌编辑 JSON：{exc}") from exc
    if not isinstance(data, dict) or data.get("op") not in ("update_slot", "transit_arrive", "swap", "update_tags"):
        raise VaultError("INVALID_INPUT", "无效套牌编辑操作")
    for key in ("deck_id", "expected_revision"):
        data[key] = binders.string(data.get(key), key, required=True, normalize=False)
    if not re.fullmatch("[0-9a-fA-F]{64}", data["expected_revision"]):
        raise VaultError("INVALID_INPUT", "角色或修订号无效")
    data["expected_revision"] = data["expected_revision"].lower()
    if data["op"] == "update_tags":
        unknown = set(data) - {"op", "deck_id", "expected_revision", "tags", "reason", "skip_enrich"}
        if unknown:
            raise VaultError("INVALID_INPUT", "update_tags 包含无效字段", fields=sorted(unknown))
        if not isinstance(data.get("tags"), list):
            raise VaultError("INVALID_INPUT", "tags 必须是字符串数组")
        data["tags"] = vault_tags.normalize_tags(data["tags"])
        if "reason" in data:
            if not isinstance(data["reason"], str):
                raise VaultError("INVALID_INPUT", "reason 必须为文本")
            data["reason"] = binders.string(data["reason"], "reason", 200).strip()
        return data
    if data["op"] == "swap":
        return data
    for key in ("en_name", "role"):
        data[key] = binders.string(data.get(key), key, required=True, normalize=False)
    if data["role"] not in ("commander", "main"):
        raise VaultError("INVALID_INPUT", "角色或修订号无效")
    if data["op"] == "transit_arrive":
        binders.integer(data.get("order_id"), "order_id")
    if "slot_note" in data:
        try:
            data["slot_note"] = normalize_slot_note(data["slot_note"])
        except ValueError as exc:
            raise VaultError("INVALID_INPUT", str(exc)) from exc
    return data


def _normalize_printing(raw, qty, *, whole):
    try:
        spec = binders.checked_printing(raw)
        spec.update(printings.attributes(spec))
    except VaultError:
        raise
    except ValueError as exc:
        raise VaultError("INVALID_PRINTING_ATTR", str(exc)) from exc
    amount = raw.get("qty", qty)
    if type(amount) is not int or not 1 <= amount <= qty or (whole and amount != qty):
        raise VaultError("INVALID_PRINTING_QTY", "印次张数无效，切换状态时必须覆盖整槽")
    return dict(spec, qty=amount)


def _attrs(row):
    return {k: row[k] for k in printings.ATTRS}


def _allocations(conn, ref, name):
    return [dict(_attrs(r), qty=r["qty"]) for r in printings.allocations(conn, ref, name)]


def _distribution(allocations, total):
    groups = [(r, r["qty"]) for r in allocations]
    unmarked = total - sum(qty for _, qty in groups)
    if unmarked:
        groups.append((None, unmarked))
    return groups


def _require_stock(name, rows, spec, qty):
    attrs = _attrs(spec)
    matches = [r for r in rows if _attrs(r) == attrs]
    available = sum(r["qty"] for r in matches)
    if available < qty:
        raise VaultError("PRINTING_STOCK_INSUFFICIENT", f"{name} 指定印次库存不足",
                         en_name=name, printing=attrs, available=available, required=qty)
    return matches


def _take_binder(conn, name, qty, spec, summary):
    # The binder rollups still describe the start of the transaction.
    stock = db.rows(conn, """SELECT e.*, b.name binder_name FROM binder_entries e
        LEFT JOIN binders b USING(binder_id) WHERE e.en_name=?
        ORDER BY e.binder_id IS NOT NULL,b.sort_order,b.binder_id,e.page,e.pocket,e.slot_order,e.entry_id""",
        (name,))
    if spec:
        stock = _require_stock(name, stock, spec, qty)
    elif sum(r["qty"] for r in stock) < qty:
        raise VaultError("INVALID_INPUT", f"{name} 卡本可用张数不足")
    moved = []
    draft = binders.Draft(conn)
    for row in stock:
        take = min(qty, row["qty"])
        attrs = _attrs(row) if row["set_code"] is not None else None
        if attrs:
            moved.append(dict(attrs, qty=take))
        position = {k: row[k] for k in ("entry_id", "binder_name", *binders.LOCATION)}
        summary["binder_movements"].append(dict(position, action="take", en_name=name, qty=take, printing=attrs))
        if take == row["qty"]:
            draft.entry_op("delete_entry", dict(entry_id=row["entry_id"]))
        else:
            draft.entry_op("update_entry", dict(entry_id=row["entry_id"], qty=row["qty"] - take))
        qty -= take
        if not qty:
            break
    binders.finish_stock(conn, name, sync=True)
    return moved


def _take_allocations(conn, location, name, rows, total, qty, spec):
    if spec:
        moved = [dict(_attrs(spec), qty=qty)]
    elif total == qty or not rows:
        moved = rows
    elif len(rows) == 1 and rows[0]["qty"] == total:
        moved = [dict(rows[0], qty=qty)]
    else:
        candidates = [dict(printing=_attrs(r) if r else None, qty=q) for r, q in _distribution(rows, total)]
        raise VaultError("AMBIGUOUS_PRINTING", f"{name} 部分取用需要指定印次",
                         en_name=name, side="source", qty=qty, candidates=candidates)
    for row in moved:
        printings.deduct(conn, location, name, row, row["qty"])
    return moved


def _take_proxy(conn, name, qty, spec):
    rows = _allocations(conn, "proxy", name)
    if spec:
        _require_stock(name, rows, spec, qty)
    total = printings.capacity(conn, "proxy", name)
    if total < qty:
        raise VaultError("INVARIANT_VIOLATION", f"{name} 闲置代牌不足", available=total, required=qty)
    moved = _take_allocations(conn, "proxy", name, rows, total, qty, spec)
    if qty == total:
        conn.execute("DELETE FROM idle_proxies WHERE en_name=?", (name,))
    else:
        conn.execute("UPDATE idle_proxies SET qty=?,updated_at=? WHERE en_name=?", (total - qty, db.now(), name))
    return moved


def _general_printings(conn, name):
    return _allocations(conn, "transit", name)


def _take_transit(conn, did, name, qty, spec, note):
    orders = db.rows(conn, """SELECT * FROM in_transit_items
        WHERE target_deck_id IS NULL AND en_name=? AND status='ordered' ORDER BY id""", (name,))
    total = sum(r["qty"] for r in orders)
    reuse = min(qty, total)
    moved = []
    if reuse:
        if spec and spec["qty"] != qty:
            raise VaultError("INVALID_PRINTING_QTY", "复用在途库存时印次须覆盖全部换入张数")
        rows = _general_printings(conn, name)
        if len(orders) > 1:
            partial = reuse < total
            mixed = len(_distribution(rows, total)) > 1
            different_notes = len({r["note"] for r in orders}) > 1
            # Transit allocations have no order ID to identify a partial withdrawal.
            if (different_notes and (partial or mixed)) or (partial and mixed):
                raise VaultError("TRANSIT_MULTI_ORDER", "多笔通用在途无法唯一对应印次或备注")
        if spec:
            _require_stock(name, rows, spec, reuse)
        moved = _take_allocations(conn, "transit", name, rows, total, reuse, spec)
    if spec and qty > reuse:
        moved.append(dict(spec, qty=spec["qty"] - reuse))
    ops.order(conn, name, qty, did, note)
    return moved, reuse


def _orders(conn, name):
    return {r["id"]: r for r in db.rows(conn, "SELECT * FROM in_transit_items WHERE en_name=? ORDER BY id", (name,))}


def _transit_updates(before, after, did, reused, created):
    updates = []
    for oid in sorted(before.keys() | after.keys()):
        old, new = before.get(oid, {}), after.get(oid, {})
        if old == new:
            continue
        if not new:
            action = "merged"
        elif new["status"] != "ordered":
            action = new["status"]
        elif new["target_deck_id"] is None:
            action = "unbound" if old.get("target_deck_id") else "split"
        elif old.get("target_deck_id") and new["qty"] < old["qty"]:
            action = "split"
        else:
            action = "rebound" if old else "created"
        target = new.get("target_deck_id") == did and new.get("status") == "ordered"
        updates.append(dict(order_id=oid, action=action, en_name=(new or old)["en_name"],
                            qty_before=old.get("qty", 0), qty_after=new.get("qty", 0),
                            target_before=old.get("target_deck_id"), target_after=new.get("target_deck_id"),
                            reused_qty=reused if target else 0, created_qty=created if target else 0,
                            note=(new or old)["note"]))
    return updates


def _release_transit(conn, did, name, total, qty, dest, allocations):
    orders = db.rows(conn, """SELECT * FROM in_transit_items
        WHERE target_deck_id=? AND en_name=? AND status='ordered' ORDER BY id""", (did, name))
    if qty == total:
        if sum(r["qty"] for r in orders) != qty:
            raise VaultError("TRANSIT_MULTI_ORDER", "绑定订单无法对应整槽")
        fields = dict(target_deck_id=None) if dest == "binder" else dict(status="cancelled")
        for order in orders:
            ops.update(conn, "in_transit_items", dict(fields, updated_at=db.now()), "id=?", (order["id"],))
    else:
        order, = orders
        stamp = db.now()
        ops.update(conn, "in_transit_items", dict(qty=total - qty, updated_at=stamp), "id=?", (order["id"],))
        db.put(conn, "in_transit_items", dict(en_name=name, qty=qty, note=order["note"],
               target_deck_id=None if dest == "binder" else did, status="ordered" if dest == "binder" else "cancelled",
               status_label=order["status_label"], created_at=order["created_at"], updated_at=stamp))
    if dest == "binder":
        for row in allocations:
            printings.assign(conn, "transit", name, row, row["qty"])


def _release(conn, slot, dest, allocations, summary, *, qty=None):
    did, name, role = slot["deck_id"], slot["en_name"], slot["role"]
    status = slot["physical_status"]
    if qty is None:
        qty = slot["qty"]
    summary["outgoing"].append(dict(en_name=name, role=role, qty=qty, physical_status=status,
                                    out_dest=dest, printings=allocations))
    if qty == slot["qty"]:
        printings.clear(conn, (did, role), name)
    else:
        for row in allocations:
            printings.deduct(conn, (did, role), name, row, row["qty"])
    if status == "in_transit":
        _release_transit(conn, did, name, slot["qty"], qty, dest, allocations)
    elif dest == "idle_proxy":
        ops.add_proxy(conn, name, qty)
        for row in allocations:
            printings.assign(conn, "proxy", name, row, row["qty"])
    elif dest == "binder":
        for row, amount in _distribution(allocations, qty):
            attrs = _attrs(row) if row else None
            binders.entries_add(conn, name, amount, printing=attrs)
            entry = binders.matching_entry(conn, name, attrs or binders.EMPTY_PRINTING, (None, None, None), "")
            summary["binder_movements"].append(dict(action="return", entry_id=entry["entry_id"], en_name=name,
                                                     binder_id=None, binder_name=None, page=None, pocket=None,
                                                     qty=amount, printing=attrs))


def _acquire(conn, did, name, qty, payload, summary):
    source, spec = payload["source"], payload.get("printing")
    reused = created = 0
    if source == "binder":
        moved = _take_binder(conn, name, qty, spec, summary)
    elif source == "idle_proxy":
        moved = _take_proxy(conn, name, qty, spec)
    elif source == "in_transit":
        note = binders.string(payload.get("transit_note", ""), "transit_note")
        moved, reused = _take_transit(conn, did, name, qty, spec, note)
        created = qty - reused
    else:
        moved = [spec] if spec else []
    return moved, reused, created


def _update_slot(conn, payload, slot, before, summary):
    did, name, role = slot["deck_id"], slot["en_name"], slot["role"]
    old, qty = slot["physical_status"], slot["qty"]
    status = payload.get("status", payload.get("physical_status", old))
    if not isinstance(status, str) or status not in SOURCES:
        raise VaultError("INVALID_INPUT", "无效槽位状态")
    payload["status"] = status
    source, dest = payload.get("source"), payload.get("out_dest")
    spec = payload.get("printing")
    if old != status and status != "unowned" and "printing" in payload and spec is None:
        raise VaultError("INVALID_PRINTING_SPEC", "切换实体状态时不支持清除印次，请在切换后或同状态调整")
    if spec is not None:
        if status == "unowned":
            raise VaultError("UNOWNED_DECK_PRINTING", "未持有槽位不能分配印刷版本")
        spec = payload["printing"] = _normalize_printing(spec, qty, whole=status != old)
    reused = created = 0
    if old == status:
        if "slot_note" not in payload and "printing" not in payload:
            raise VaultError("INVALID_INPUT", "同状态编辑需要备注或印次")
        if "printing" in payload:
            printings.clear(conn, (did, role), name)
            if spec:
                printings.assign(conn, (did, role), name, spec, spec["qty"])
        return status, reused, created

    if source not in SOURCES[status] or dest not in DESTINATIONS[old]:
        raise VaultError("INVALID_INPUT", "来源或退回去向与槽位状态不符")
    if old != "unowned":
        _release(conn, slot, dest, before, summary)
    moved, reused, created = _acquire(conn, did, name, qty, payload, summary)
    for row in moved:
        printings.assign(conn, (did, role), name, row, row["qty"])
    if status != "unowned":
        summary["incoming"].append(dict(en_name=name, role=role, qty=qty, physical_status=status,
                                        source=source, printings=_allocations(conn, (did, role), name)))
    return status, reused, created


def _bound_orders(slot, orders):
    return [r for r in orders.values() if r["target_deck_id"] == slot["deck_id"] and r["status"] == "ordered"]


def _arrive(conn, slot, orders, oid):
    bound = _bound_orders(slot, orders)
    if (slot["physical_status"] != "in_transit" or len(bound) != 1
            or bound[0]["id"] != oid or bound[0]["qty"] != slot["qty"]):
        raise VaultError("TRANSIT_MULTI_ORDER", "到货需要唯一且覆盖整槽的绑定订单")
    conn.execute("UPDATE in_transit_items SET status='arrived',updated_at=? WHERE id=?", (db.now(), oid))


def _slot(conn, did, name, role, *, required=True):
    slot = db.one(conn, "SELECT * FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?", (did, name, role))
    if required and not slot:
        raise VaultError("SLOT_NOT_FOUND", f"套牌 {did} 没有 {role} 槽位 {name}")
    return slot


def _require_reason(a, payload):
    if not isinstance(payload.get("reason"), str) or not payload["reason"].strip():
        raise VaultError("REASON_REQUIRED", "移除正版牌必须填写业务原因")
    a.reason = payload["reason"] = payload["reason"].strip()


def apply_payload(conn, a):
    payload = _read_payload()
    did = payload["deck_id"]
    deck = db.one(conn, "SELECT * FROM decks WHERE deck_id=?", (did,))
    if not deck:
        raise VaultError("DECK_NOT_FOUND", f"未知套牌 ID {did}")
    if deck["is_owner_deck"] != 1:
        msg = "牌友套牌为只读，无法编辑标签" if payload["op"] == "update_tags" else "牌友套牌为只读，无法编辑"
        raise VaultError("FRIEND_DECK_READONLY", msg)
    previous = compute_deck_edit_revision(conn, did)
    if previous != payload["expected_revision"]:
        raise VaultError("VAULT_CONFLICT", "套牌或牌册库存已被外部修改，请刷新后重试")
    summary = dict(outgoing=[], incoming=[], binder_movements=[], transit_updates=[], proxy_updates=[],
                   printing_changes=[])
    if payload["op"] == "update_tags":
        if payload.get("reason"):
            a.reason = payload["reason"]
        tags_before = vault_tags.get_tags(conn, "deck", did)
        tags_after = payload["tags"]
        vault_tags.replace_tags(conn, "deck", did, tags_after)
        summary["tags_before"] = tags_before
        summary["tags_after"] = tags_after
        tactics_stale = False
    elif payload["op"] == "swap":
        _swap(conn, a, deck, payload, summary)
        tactics_stale = True
    else:
        _edit_one(conn, a, payload, summary)
        tactics_stale = True
    conn.execute("UPDATE decks SET updated_at=? WHERE deck_id=?", (db.now(), did))
    return dict(deck_id=did, op=payload["op"], previous_revision=previous, normalized_payload=payload,
                summary=summary, tactics_stale=tactics_stale)


def _edit_one(conn, a, payload, summary):
    did, name, role = payload["deck_id"], payload["en_name"], payload["role"]
    slot = _slot(conn, did, name, role)
    if slot["physical_status"] == "genuine" and payload.get("out_dest") == "remove":
        _require_reason(a, payload)
    before = _allocations(conn, (did, role), name)
    orders = _orders(conn, name)
    proxies = printings.capacity(conn, "proxy", name)
    if payload["op"] == "transit_arrive":
        _arrive(conn, slot, orders, payload["order_id"])
        status, reused, created = "genuine", 0, 0
    else:
        status, reused, created = _update_slot(conn, payload, slot, before, summary)
    conn.execute("UPDATE deck_cards SET physical_status=?,note=? WHERE deck_id=? AND en_name=? AND role=?",
                 (status, payload.get("slot_note", slot["note"]), did, name, role))

    _record_changes(conn, did, name, role, summary, before, orders, proxies, reused, created,
                    explicit="printing" in payload)


def _record_changes(conn, did, name, role, summary, before, orders, proxies, reused, created, *, explicit=False):
    after = _allocations(conn, (did, role), name)
    if before != after or explicit:
        summary["printing_changes"].append(dict(en_name=name, role=role, before=before, after=after, cleared=not after))
    remaining = printings.capacity(conn, "proxy", name)
    if proxies != remaining:
        summary["proxy_updates"].append(dict(en_name=name, qty_before=proxies, qty_after=remaining))
    summary["transit_updates"].extend(_transit_updates(orders, _orders(conn, name), did, reused, created))


def _normalized_name(text):
    name = normalize_dfc_slash(" ".join(unicodedata.normalize("NFC", text).split()))
    return re.sub(r" *// *", " // ", name)


def _name(value):
    name = _normalized_name(binders.string(value, "en_name"))
    return binders.string(name, "en_name", 200, required=True)


def _name_keys(name):
    full = _normalized_name(name).casefold()
    return full, full.partition(" // ")[0]


def _same_card(a, b):
    full_a, front_a = _name_keys(a)
    full_b, front_b = _name_keys(b)
    return full_a == full_b or full_a == front_b or full_b == front_a


def _metadata(raw):
    # Validate even for known cards, which must never be passed to the insert path.
    if not isinstance(raw, dict) or raw.keys() - (CARD_TEXT | CARD_FLAGS | {"en_name"}):
        raise VaultError("INVALID_INPUT", "upsert_cards 需要白名单内的卡牌字段")
    card = dict(en_name=_name(raw.get("en_name")))
    for key in raw.keys() & CARD_TEXT:
        card[key] = binders.string(raw[key], key)
    for key in raw.keys() & CARD_FLAGS:
        card[key] = binders.integer(raw[key], key, 0, 1)
    if card.get("primary_category") and card["primary_category"] not in CATEGORIES[1:]:
        raise VaultError("INVALID_INPUT", "primary_category 类别无效")
    if not CANONICAL_IDENTITY.fullmatch(card.get("color_identity", "")):
        raise VaultError("INVALID_INPUT", "color_identity 不是规范标识色")
    if card.get("scryfall_uri") and not re.fullmatch(r"https://scryfall[.]com/[^\s\\]*", card["scryfall_uri"]):
        raise VaultError("INVALID_INPUT", "scryfall_uri 域名无效")
    return card


def _swap_entries(raw, side):
    if not isinstance(raw, list) or not 1 <= len(raw) <= 100:
        raise VaultError("INVALID_INPUT", f"{side} 需要 1 至 100 条换牌记录")
    for item in raw:
        if not isinstance(item, dict):
            raise VaultError("INVALID_INPUT", f"{side} 需要对象")
        role = item.setdefault("role", "main")
        if role == "commander":
            raise VaultError("COMMANDER_EDIT_UNSUPPORTED", "套牌换牌不支持替换或移除主将")
        if role != "main":
            raise VaultError("INVALID_INPUT", "换牌角色无效")
        raw_name = item.get("en_name")
        binders.integer(item.get("qty"), "qty")
        if side == "outgoing":
            name = binders.string(raw_name, "en_name").strip()
            item["en_name"] = binders.string(name, "en_name", 200, required=True)
            continue
        item["en_name"] = _name(raw_name)
        if "printing_allocations" in item:
            raise VaultError("INVALID_PRINTING_SPEC", "换入条目不支持 printing_allocations")
        source = binders.string(item.get("source"), "source", required=True)
        if source.startswith("deck:"):
            raise VaultError("CROSS_DECK_UNSUPPORTED", "套牌换牌不支持跨套牌直接借卡")
        if source not in SOURCE_STATUS:
            raise VaultError("INVALID_INPUT", "换入来源无效")
        if "category" in item and item["category"] not in CATEGORIES[1:]:
            raise VaultError("INVALID_INPUT", "换入类别无效")
        try:
            if "slot_note" in item:
                item.setdefault("note", normalize_slot_note(item.pop("slot_note")))
            if "note" in item:
                item["note"] = normalize_slot_note(item["note"])
        except ValueError as exc:
            raise VaultError("INVALID_INPUT", str(exc)) from exc
        if "transit_note" in item:
            item["transit_note"] = binders.string(item["transit_note"], "transit_note")
        if item.get("printing") is not None:
            if source == "unowned":
                raise VaultError("UNOWNED_DECK_PRINTING", "未持有槽位不能分配印刷版本")
            item["printing"] = _normalize_printing(item["printing"], item["qty"],
                                                    whole=source in ("binder", "idle_proxy"))


def _resolve_swap(conn, payload):
    for side in ("outgoing", "incoming"):
        _swap_entries(payload.get(side), side)
    raw_cards = payload.get("upsert_cards", [])
    if not isinstance(raw_cards, list):
        raise VaultError("INVALID_INPUT", "upsert_cards 需要数组")
    metadata = {}
    for raw in raw_cards:
        card = _metadata(raw)
        if any(_same_card(existing_name, card["en_name"]) for existing_name in metadata):
            raise VaultError("INVALID_INPUT", "upsert_cards 不能重复指定同一张牌")
        metadata[card["en_name"]] = card

    # Keep original database keys. A full name and its short front share an identity,
    # whereas two distinct full DFC names sharing a front face remain distinct cards.
    by_front = defaultdict(set)
    for name, in conn.execute("SELECT en_name FROM cards"):
        _, front = _name_keys(canonical_reversible_name(name))
        by_front[front].add(name)

    def ambiguous(name, matches):
        raise VaultError("AMBIGUOUS_CARD_ALIAS", "牌库中存在同名双面牌多个别名，请交由 Agent 或 CLI 核对处理",
                         en_name=name, candidates=sorted(matches))

    batch_fulls = defaultdict(set)
    for raw_name in [*(r["en_name"] for r in payload["outgoing"]), *(r["en_name"] for r in payload["incoming"]), *metadata.keys()]:
        full, front = _name_keys(canonical_reversible_name(raw_name))
        if full != front:
            batch_fulls[front].add(_normalized_name(canonical_reversible_name(raw_name)))
    for front, fulls in batch_fulls.items():
        if len({n.casefold() for n in fulls}) > 1:
            legacy_shorts = [m for m in by_front.get(front, ()) if _normalized_name(m).casefold() == front]
            if legacy_shorts:
                ambiguous(legacy_shorts[0], [*legacy_shorts, *fulls])

    def stored(name, *, prefer_canonical=False):
        norm = _normalized_name(name).casefold()
        canon = canonical_reversible_name(name).casefold()
        candidates = by_front.get(_name_keys(canon)[1], ())
        # Keep the existing short/full DFC ambiguity check for distinct faces.
        ordinary = [m for m in candidates if not is_reversible_duplicate_name(m) and _same_card(canon, m)]
        if len(ordinary) > 1:
            ambiguous(name, ordinary)
        raw = name.strip().casefold()
        keys = (canon, raw, norm) if prefer_canonical else (raw, norm, canon)
        for key in dict.fromkeys(keys):
            exact = [m for m in candidates if m.casefold() == key]
            if len(exact) > 1:
                ambiguous(name, exact)
            if exact:
                return exact[0]
        matches = [m for m in candidates if canonical_reversible_name(m).casefold() == canon]
        if not matches:
            matches = [m for m in candidates if _same_card(canon, m)]
        if len(matches) > 1:
            ambiguous(name, matches)
        return next(iter(matches), None)

    removed = {}
    for item in payload["outgoing"]:
        name = item["en_name"] = stored(item["en_name"]) or item["en_name"]
        removed[name, item["role"]] = item["qty"]
    retained_list = []
    retained_main = set()
    for name, role, qty in conn.execute("SELECT en_name,role,qty FROM deck_cards WHERE deck_id=?",
                                        (payload["deck_id"],)):
        if removed.get((name, role), 0) < qty:
            stored(name)
            if role == "main":
                retained_main.add(name)
            for other in retained_list:
                if other != name and _same_card(other, name):
                    ambiguous(name, [other, name])
            retained_list.append(name)

    def find_match(candidates, name):
        exact = [c for c in candidates if _normalized_name(c).casefold() == _normalized_name(name).casefold()]
        if exact:
            return exact[0]
        hits = [c for c in candidates if _same_card(canonical_reversible_name(c), canonical_reversible_name(name))]
        if len(hits) > 1:
            ambiguous(name, hits)
        return hits[0] if hits else None

    incoming_names = []
    used_metadata = set()
    new = {}
    for item in payload["incoming"]:
        name = item["en_name"]
        existing = stored(name, prefer_canonical=True)
        if not existing and is_reversible_duplicate_name(name):
            name = canonical_reversible_name(name)
        retained_hit = find_match(retained_list, name)
        if retained_hit:
            existing = retained_hit
        meta_key = find_match(list(metadata.keys()), name)
        if meta_key:
            used_metadata.add(meta_key)
        card = metadata.get(meta_key, {}) if meta_key else {}
        candidate = card.get("en_name", name)
        if not existing and is_reversible_duplicate_name(candidate):
            candidate = canonical_reversible_name(candidate)
        full_names = {canonical_reversible_name(n).casefold()
                      for n in (name, candidate, _normalized_name(existing or ""))
                      if " // " in canonical_reversible_name(n)}
        if len(full_names) > 1:
            raise VaultError("INVALID_INPUT", "双面牌全名与换入牌或库存不符")
        preferred = name if " // " in name and " // " not in candidate else candidate
        prev_inc = find_match(incoming_names, name)
        canonical = existing or prev_inc or preferred
        item["en_name"] = canonical
        if canonical not in incoming_names:
            incoming_names.append(canonical)
        if not existing:
            if payload.get("skip_enrich") and not card and canonical not in BASICS:
                raise VaultError("CARD_NOT_FOUND", f"未找到牌张 {canonical}", en_name=canonical)
            record = new.setdefault(canonical, dict(card, en_name=canonical))
            record["primary_category"] = item.get("category") or record.get("primary_category", "")
    if set(metadata.keys()) - used_metadata:
        raise VaultError("INVALID_INPUT", "upsert_cards 只能包含本次换入的牌")
    return new, retained_main


def _register_swap_cards(conn, payload, new, retained_main):
    for card in new.values():
        binders.upsert_card(conn, card)
    payload["upsert_cards"] = list(new.values())
    categories = {}
    missing = []
    for item in payload["incoming"]:
        name = item["en_name"]
        if name in retained_main or name in categories or name in missing:
            continue
        card = db.one(conn, "SELECT * FROM cards WHERE en_name=?", (name,))
        try:
            categories[name] = item.get("category") or card["primary_category"] or ops.category_for(conn, card)
        except ValueError:
            missing.append(name)
    if missing:
        raise VaultError("CATEGORY_REQUIRED", "请为以下牌指定类别", cards=missing)
    return categories


def _validate_swap(conn, a, payload):
    outgoing, incoming = payload["outgoing"], payload["incoming"]
    if sum(r["qty"] for r in outgoing) != sum(r["qty"] for r in incoming):
        raise VaultError("SWAP_QTY_MISMATCH", "换出和换入的总张数必须相等")
    for items in (outgoing, incoming):
        if len({(r["en_name"], r["role"]) for r in items}) != len(items):
            raise VaultError("DUPLICATE_SWAP_ENTRY", "同一侧不能重复指定同一槽位")
    slots = []
    for item in outgoing:
        slot = _slot(conn, payload["deck_id"], item["en_name"], item["role"])
        status = slot["physical_status"]
        if item["qty"] > slot["qty"] or item.get("out_dest") not in DESTINATIONS[status]:
            raise VaultError("INVALID_INPUT", "换出数量或去向与槽位不符")
        if status == "genuine" and item["out_dest"] == "remove":
            _require_reason(a, payload)
        slots.append(slot)
    if "reason" in payload and not isinstance(payload["reason"], str):
        raise VaultError("INVALID_INPUT", "reason 必须为文本")
    payload["reason"] = payload.get("reason", "").strip()
    return slots


def _outgoing_printings(item, slot, before):
    name, qty = slot["en_name"], item["qty"]
    whole = qty == slot["qty"]
    groups = _distribution(before, slot["qty"])
    if "printing" in item:
        if "printing_allocations" in item or not isinstance(item["printing"], dict):
            raise VaultError("INVALID_PRINTING_SPEC", "换出印次只能使用一种指定方式")
        item["printing_allocations"] = [{"qty": qty, **item.pop("printing")}]
    if "printing_allocations" not in item:
        if whole:
            return before
        if len(groups) == 1:
            return [dict(before[0], qty=qty)] if before else []
        candidates = [dict(_attrs(r) if r else {"unassigned": True}, available=n) for r, n in groups]
        raise VaultError("AMBIGUOUS_PRINTING", "该槽位包含多个印刷版本，请分配要换出的版本数量",
                         en_name=name, side="outgoing", qty=qty, candidates=candidates)

    raw = item["printing_allocations"]
    if not isinstance(raw, list):
        raise VaultError("INVALID_PRINTING_SPEC", "换出印次分配需要数组")
    selected = {}
    for spec in raw:
        if not isinstance(spec, dict):
            raise VaultError("INVALID_PRINTING_SPEC", "换出印次分配需要对象")
        amount = spec.get("qty")
        if type(amount) is not int or amount <= 0:
            raise VaultError("INVALID_PRINTING_QTY", "换出印次张数必须为正整数")
        if "unassigned" in spec:
            if spec["unassigned"] is not True or spec.keys() != {"unassigned", "qty"}:
                raise VaultError("INVALID_PRINTING_SPEC", "未标注张数不能同时指定印次")
            key, normalized = None, spec
        else:
            normalized = _normalize_printing(spec, qty, whole=False)
            key = tuple(_attrs(normalized).values())
        if key in selected:
            raise VaultError("INVALID_PRINTING_SPEC", "换出印次不能重复")
        selected[key] = normalized
    if sum(r["qty"] for r in selected.values()) != qty:
        raise VaultError("INVALID_PRINTING_QTY", "换出印次分配总数与换出张数不符")
    available = {tuple(_attrs(r).values()) if r else None: n for r, n in groups}
    for key, spec in selected.items():
        if spec["qty"] > available.get(key, 0):
            if whole:
                raise VaultError("INVALID_PRINTING_SPEC", "换出印次与整槽实际分布不符")
            raise VaultError("PRINTING_STOCK_INSUFFICIENT", f"{name} 指定印次库存不足",
                             en_name=name, printing=_attrs(spec) if key else {"unassigned": True},
                             available=available.get(key, 0), required=spec["qty"])
    item["printing_allocations"] = list(selected.values())
    return before if whole else [dict(_attrs(r), qty=r["qty"]) for k, r in selected.items() if k]


def _swap_out(conn, slot, item, before, orders, summary):
    qty = item["qty"]
    if qty < slot["qty"] and slot["physical_status"] == "in_transit":
        bound = _bound_orders(slot, orders)
        if len(bound) != 1 or bound[0]["qty"] != slot["qty"]:
            raise VaultError("TRANSIT_MULTI_ORDER", "部分换出需要唯一且覆盖整槽的绑定订单")
    moved = _outgoing_printings(item, slot, before)
    _release(conn, slot, item.get("out_dest"), moved, summary, qty=qty)
    keys = slot["deck_id"], slot["en_name"], slot["role"]
    if qty == slot["qty"]:
        conn.execute("DELETE FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?", keys)
    else:
        conn.execute("UPDATE deck_cards SET qty=qty-? WHERE deck_id=? AND en_name=? AND role=?", (qty, *keys))


def _swap_in(conn, deck, item, summary, categories):
    did, name, role = deck["deck_id"], item["en_name"], item["role"]
    qty, source = item["qty"], item["source"]
    status = SOURCE_STATUS[source]
    slot = _slot(conn, did, name, role, required=False)
    if slot and slot["physical_status"] != status:
        raise VaultError("STATUS_MISMATCH", "同一槽位不能混存不同实体状态")
    moved, reused, created = _acquire(conn, did, name, qty, item, summary)
    note = item.get("note", "")
    if slot:
        conn.execute("UPDATE deck_cards SET qty=qty+?,note=? WHERE deck_id=? AND en_name=? AND role=?",
                     (qty, note or slot["note"], did, name, role))
    else:
        card = db.one(conn, "SELECT * FROM cards WHERE en_name=?", (name,))
        category = categories[name]
        db.put(conn, "deck_cards", dict(deck_id=did, en_name=name, role=role, qty=qty, physical_status=status,
               note=note, note_section_label=category, binder_section_label=ops.binder_group(conn, deck, card, category)))
    for row in moved:
        printings.assign(conn, (did, role), name, row, row["qty"])
    summary["incoming"].append(dict(en_name=name, role=role, qty=qty, physical_status=status,
                                    source=source, printings=moved))
    return reused, created


def _swap(conn, a, deck, payload, summary):
    new, retained_main = _resolve_swap(conn, payload)
    categories = _register_swap_cards(conn, payload, new, retained_main)
    slots = _validate_swap(conn, a, payload)
    did = deck["deck_id"]
    names = dict.fromkeys(r["en_name"] for r in payload["outgoing"] + payload["incoming"])
    before = {name: _allocations(conn, (did, "main"), name) for name in names}
    orders = {name: _orders(conn, name) for name in names}
    proxies = {name: printings.capacity(conn, "proxy", name) for name in names}
    for slot, item in zip(slots, payload["outgoing"]):
        name = slot["en_name"]
        _swap_out(conn, slot, item, before[name], orders[name], summary)
    transit = {}
    for item in payload["incoming"]:
        transit[item["en_name"]] = _swap_in(conn, deck, item, summary, categories)
    for name in names:
        reused, created = transit.get(name, (0, 0))
        _record_changes(conn, did, name, "main", summary, before[name], orders[name], proxies[name], reused, created)
