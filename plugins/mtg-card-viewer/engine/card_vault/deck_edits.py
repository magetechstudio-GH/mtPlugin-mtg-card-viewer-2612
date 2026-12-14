"""Revision-checked whole-slot edits within the CLI's vault transaction."""
import hashlib
import json
import re
import sys

from . import binders, db, operations as ops, printings
from .config import VaultError
from .formats import normalize_slot_note

DECK_TABLES = ("decks", "deck_cards", "deck_card_printings")
SHARED_TABLES = ("cards", "card_printings", "binders", "binder_entries", "binder_items",
                 "idle_proxies", "in_transit_items", "item_printings", "precon_maybe_items")
SOURCES = {"genuine": ("binder", "new"), "proxy": ("idle_proxy", "proxy_new"),
           "in_transit": ("in_transit",), "unowned": ("unowned",)}
DESTINATIONS = {"genuine": ("binder", "remove"), "proxy": ("idle_proxy", "remove"),
                "in_transit": ("binder", "remove"), "unowned": (None, "remove")}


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
    encoded = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _read_payload():
    try:
        data = json.load(sys.stdin)
    except (ValueError, OSError) as exc:
        raise VaultError("INVALID_INPUT", f"无法读取套牌编辑 JSON：{exc}") from exc
    if not isinstance(data, dict) or data.get("op") not in ("update_slot", "transit_arrive"):
        raise VaultError("INVALID_INPUT", "无效套牌编辑操作")
    for key in ("deck_id", "en_name", "role", "expected_revision"):
        data[key] = binders.string(data.get(key), key, required=True, normalize=False)
    if data["role"] not in ("commander", "main") or not re.fullmatch("[0-9a-fA-F]{64}", data["expected_revision"]):
        raise VaultError("INVALID_INPUT", "角色或修订号无效")
    data["expected_revision"] = data["expected_revision"].lower()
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
        moved.append(dict(spec, qty=qty - reuse))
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
            action = "unbound" if old["target_deck_id"] else "split"
        else:
            action = "rebound" if old else "created"
        target = new.get("target_deck_id") == did and new.get("status") == "ordered"
        updates.append(dict(order_id=oid, action=action, en_name=(new or old)["en_name"],
                            qty_before=old.get("qty", 0), qty_after=new.get("qty", 0),
                            target_before=old.get("target_deck_id"), target_after=new.get("target_deck_id"),
                            reused_qty=reused if target else 0, created_qty=created if target else 0,
                            note=(new or old)["note"]))
    return updates


def _release(conn, slot, dest, allocations, summary):
    did, name, role = slot["deck_id"], slot["en_name"], slot["role"]
    status, qty = slot["physical_status"], slot["qty"]
    if status == "unowned":
        return
    summary["outgoing"].append(dict(en_name=name, role=role, qty=qty, physical_status=status,
                                    out_dest=dest, printings=allocations))
    printings.clear(conn, (did, role), name)
    if status == "in_transit":
        orders = db.rows(conn, """SELECT id,qty FROM in_transit_items
            WHERE target_deck_id=? AND en_name=? AND status='ordered' ORDER BY id""", (did, name))
        if sum(r["qty"] for r in orders) != qty:
            raise VaultError("TRANSIT_MULTI_ORDER", "绑定订单无法对应整槽")
        fields = dict(target_deck_id=None) if dest == "binder" else dict(status="cancelled")
        for order in orders:
            ops.update(conn, "in_transit_items", dict(fields, updated_at=db.now()), "id=?", (order["id"],))
        if dest == "binder":
            for row in allocations:
                printings.assign(conn, "transit", name, row, row["qty"])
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
    _release(conn, slot, dest, before, summary)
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
    for row in moved:
        printings.assign(conn, (did, role), name, row, row["qty"])
    if status != "unowned":
        summary["incoming"].append(dict(en_name=name, role=role, qty=qty, physical_status=status,
                                        source=source, printings=_allocations(conn, (did, role), name)))
    return status, reused, created


def _arrive(conn, slot, orders, oid):
    bound = [r for r in orders.values() if r["target_deck_id"] == slot["deck_id"] and r["status"] == "ordered"]
    if (slot["physical_status"] != "in_transit" or len(bound) != 1
            or bound[0]["id"] != oid or bound[0]["qty"] != slot["qty"]):
        raise VaultError("TRANSIT_MULTI_ORDER", "到货需要唯一且覆盖整槽的绑定订单")
    conn.execute("UPDATE in_transit_items SET status='arrived',updated_at=? WHERE id=?", (db.now(), oid))


def apply_payload(conn, a):
    payload = _read_payload()
    did, name, role = payload["deck_id"], payload["en_name"], payload["role"]
    deck = db.one(conn, "SELECT is_owner_deck FROM decks WHERE deck_id=?", (did,))
    if not deck:
        raise VaultError("DECK_NOT_FOUND", f"未知套牌 ID {did}")
    if deck["is_owner_deck"] != 1:
        raise VaultError("FRIEND_DECK_READONLY", "牌友套牌为只读，无法编辑")
    previous = compute_deck_edit_revision(conn, did)
    if previous != payload["expected_revision"]:
        raise VaultError("VAULT_CONFLICT", "套牌或牌册库存已被外部修改，请刷新后重试")
    slot = db.one(conn, "SELECT * FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?", (did, name, role))
    if not slot:
        raise VaultError("SLOT_NOT_FOUND", f"套牌 {did} 没有 {role} 槽位 {name}")
    if slot["physical_status"] == "genuine" and payload.get("out_dest") == "remove":
        if not isinstance(payload.get("reason"), str) or not payload["reason"].strip():
            raise VaultError("REASON_REQUIRED", "移除正版牌必须填写业务原因")
        a.reason = payload["reason"] = payload["reason"].strip()

    summary = dict(outgoing=[], incoming=[], binder_movements=[], transit_updates=[], proxy_updates=[],
                   printing_changes=[])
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
    conn.execute("UPDATE decks SET updated_at=? WHERE deck_id=?", (db.now(), did))

    after = _allocations(conn, (did, role), name)
    if before != after or "printing" in payload:
        summary["printing_changes"].append(dict(en_name=name, role=role, before=before, after=after, cleared=not after))
    remaining = printings.capacity(conn, "proxy", name)
    if proxies != remaining:
        summary["proxy_updates"].append(dict(en_name=name, qty_before=proxies, qty_after=remaining))
    summary["transit_updates"] = _transit_updates(orders, _orders(conn, name), did, reused, created)
    return dict(deck_id=did, op=payload["op"], previous_revision=previous, normalized_payload=payload,
                summary=summary, tactics_stale=True)
