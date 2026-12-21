"""Inventory movements. The CLI owns the enclosing transaction."""
import json
import re
import secrets
from collections import Counter
from pathlib import Path

from . import binders, printings, tags as vault_tags
from .colors import normalize_color_identity
from .config import VaultError, BUCKETS, CATEGORIES, GC, filename, safe_stem, DECK_ID_RE, DECK_PREFIX_RE
from .db import meta, set_meta, now, one, put, rows
from .catalog import catalog
from .formats import canonical_reversible_name, infer_bucket, normalize_dfc_slash, normalize_slot_note, txt_entries
from .queries import deck, exact_cards, lookup, resolve, reversible_cards


def positive(value):
    if isinstance(value, bool) or not re.fullmatch(r"[1-9]\d*", str(value)):
        raise ValueError(f"需要正整数张数，收到 {value!r}")
    return int(value)


def merge_text(current, new):
    return "＋".join(dict.fromkeys(s for s in (current+"＋"+new).split("＋") if s))


def card(conn, name):
    return one(conn, "SELECT * FROM cards WHERE en_name=?", (resolve(conn, name),))


def register(conn, name, *metadata, color_identity=None, **fields):
    name = resolve(conn, name, allow_new=True)
    catalog(conn, name, *metadata, **fields)
    if color_identity is not None:
        identity = normalize_color_identity(color_identity)
        update(conn, "cards", dict(color_identity=identity, updated_at=now()),
               "en_name=? AND color_identity!=?", (name, identity))
    return name


def item(conn, table, name):
    return one(conn, f"SELECT * FROM {table} WHERE en_name=?", (name,))


def add_binder(conn, name, qty=1, bucket="", source="", notes="", verified=None, at_least=False,
               merge_mode="add", cost="", replace=False, collector_number=None, warnings=None,
               recheck_printings=False, allocations=(), display_zh_override=None):
    qty = positive(qty)
    if verified is not None and verified not in (True, False):
        raise ValueError("核验状态须为布尔值")
    if verified is not None:
        verified = bool(verified)
    elif at_least:
        verified = False
    old = item(conn, "binder_items", name)
    old_qty = binders.binder_totals(conn, [name])[name]
    c = card(conn, name)
    bucket = bucket or old.get("bucket") or c["binder_bucket"] or infer_bucket(
        c["primary_category"], c["mana_cost"])
    if merge_mode not in ("add", "keep-verified", "max") or bucket not in BUCKETS:
        raise ValueError("无效合并策略或卡本分区")
    if old_qty and not replace:
        preserve_count = verified is False or (verified is None and recheck_printings)
        keep = preserve_count and old["qty_verified"] and merge_mode == "keep-verified"
        if keep:
            qty = old_qty
        elif merge_mode == "max":
            qty = max(old_qty, qty)
        else:
            qty += old_qty
        at_least = old["qty_at_least"] or (not keep and at_least)
        if keep:
            verified = True
        elif verified is None:
            verified = old["qty_verified"]
    if verified is None:
        verified = not at_least
    if replace:
        cn = old.get("collector_number", "") if collector_number is None else collector_number.strip()
    else:
        cn = merge_text(old.get("collector_number", ""), (collector_number or "").strip())
    values = dict(bucket=bucket, qty_at_least=int(at_least), qty_verified=int(verified),
                  collector_number=cn,
                  cost_or_color=cost or old.get("cost_or_color") or c["mana_cost"], source=merge_text(old.get("source", ""), source),
                  notes=merge_text(old.get("notes", ""), notes))
    if display_zh_override is not None:
        values["display_zh_override"] = display_zh_override
    if qty < old_qty:
        binders.entries_trim_to_cap(conn, name, qty, warnings)
    # Allocated incoming copies keep their printing and always enter the pool.
    added = qty - old_qty
    for spec, amount in allocations:
        binders.entries_add(conn, name, amount, printing=spec)
        added -= amount
    if added > 0:
        binders.entries_add(conn, name, added)
    binders.update_binder_item_meta(conn, name, qty, values)
    conn.execute("DELETE FROM precon_maybe_items WHERE en_name=?", (name,))
    return old_qty, qty


def assign_binder_printings(conn, name, groups, merge_mode, old_qty, new_qty):
    if merge_mode == "add":
        for group in groups:
            binders.entries_set_printing(conn, name, group, positive(group.get("qty", 1)))
        return

    added_qty = new_qty - old_qty
    rows = binders.printing_groups(conn, name)
    existing = {tuple(row[k] for k in printings.ATTRS): row["qty"] for row in rows}
    remaining = added_qty if added_qty else new_qty - sum(existing.values())
    for group in groups:
        qty = positive(group.get("qty", 1))
        attrs = printings.attributes(group)
        key = tuple(attrs[k] for k in printings.ATTRS)
        if not added_qty and key in existing:
            continue
        if added_qty and merge_mode == "max":
            # A batch can split the requested total for one printing across groups.
            matched = min(qty, existing.get(key, 0))
            existing[key] = existing.get(key, 0) - matched
            qty -= matched
        qty = min(qty, remaining)
        if qty:
            binders.entries_set_printing(conn, name, group, qty)
            remaining -= qty


def update(conn, table, values, where, params):
    conn.execute(f"UPDATE {table} SET "+",".join(k+"=?" for k in values) +
                 " WHERE "+where, (*values.values(), *params))


def consume(conn, table, name, qty, warnings, *, printing=None, transfer=False):
    qty = positive(qty)
    avail = (binders.binder_totals(conn, [name])[name] if table == "binder_items"
             else item(conn, table, name).get("qty", 0))
    if avail < qty:
        data = lookup(conn, name)
        raise ValueError(f"{name} {table} 可用 {avail}，需要 {qty}；套牌持有 "
                         f"{[(r['deck_id'], r['qty'], r['physical_status']) for r in data['deck_cards']]}；"
                         f"预组可能存在 {bool(data['precon_maybe_items'])}")
    if table == "binder_items":
        return binders.entries_consume(conn, name, qty, warnings=warnings, printing=printing, transfer=transfer)
    if avail == qty:
        conn.execute(f"DELETE FROM {table} WHERE en_name=?", (name,))
    else:
        update(conn, table, dict(qty=avail-qty, updated_at=now()), "en_name=?", (name,))

    printings.trim_to_cap(conn, "proxy", name, avail - qty, warnings)


def add_proxy(conn, name, qty, notes=""):
    c = card(conn, name)
    old = item(conn, "idle_proxies", name)
    qty = positive(qty)
    if old:
        update(conn, "idle_proxies", dict(qty=old["qty"]+qty, notes=merge_text(old["notes"], notes),
               updated_at=now()), "en_name=?", (name,))
    else:
        put(conn, "idle_proxies", dict(en_name=name, qty=qty,
            cost_or_color=c["mana_cost"], notes=notes, updated_at=now()))


def order(conn, name, qty, did=None, note=""):
    qty = positive(qty)
    taken = 0
    origin = dict(created_at=now())
    if did is not None:
        existing = one(conn, "SELECT * FROM in_transit_items WHERE en_name=? AND target_deck_id=? AND status='ordered' ORDER BY id",
                       (name, did))
        target_id = existing.get("id")
        remaining = qty
        qty += existing.get("qty", 0)
        for source in rows(conn, "SELECT * FROM in_transit_items WHERE en_name=? "
                           "AND target_deck_id IS NULL AND status='ordered' ORDER BY id", (name,)):
            take = min(remaining, source["qty"])
            note = merge_text(note, source["note"])
            if take < source["qty"]:
                update(conn, "in_transit_items", dict(qty=source["qty"]-take, updated_at=now()), "id=?", (source["id"],))
                origin = dict(created_at=source["created_at"], status_label=source["status_label"])
            elif target_id is None:
                target_id = source["id"]
            else:
                conn.execute("DELETE FROM in_transit_items WHERE id=?", (source["id"],))
            taken += take
            remaining -= take
            if not remaining:
                break
        if target_id is not None:
            update(conn, "in_transit_items", dict(target_deck_id=did, qty=qty,
                   note=merge_text(existing.get("note", ""), note), updated_at=now()), "id=?", (target_id,))
            return taken
    put(conn, "in_transit_items", dict(en_name=name, qty=qty, target_deck_id=did, note=note,
        updated_at=now(), **origin))
    return taken


def slot(conn, did, name):
    found = one(conn, "SELECT * FROM deck_cards WHERE deck_id=? AND en_name=?", (did, name))
    if not found:
        raise ValueError(f"{did} 没有槽位 {name}")
    return found


def release(conn, d, s, q, dest, reason, warnings, explicit=None):
    name, status = s["en_name"], s["physical_status"]
    if not d["is_owner_deck"]:
        return
    if status == "unowned":
        if explicit:
            raise VaultError("UNOWNED_DECK_PRINTING", "未持有槽位不能分配印刷版本")
        if dest not in (None, "remove"):
            raise ValueError(f"{status} 不能流向 {dest}")
        return
    if status == "genuine" and dest == "remove" and not reason.strip():
        raise ValueError("移除正版槽位需要 --reason")
    ref = (d["deck_id"], s["role"])
    target = {"genuine": "binder", "proxy": "proxy", "in_transit": "transit"}[status]
    allocations = []
    if dest == "remove" or (status == "in_transit" and dest is None):
        if q == s["qty"]:
            printings.clear(conn, ref, name)
        elif explicit:
            printings.take_allocation(conn, ref, name, q, s["qty"], warnings, explicit)
        else:
            printings.trim_to_cap(conn, ref, name, s["qty"] - q, warnings)
    elif q == s["qty"] and not explicit:
        for allocation in printings.allocations(conn, ref, name):
            allocations.append((allocation, allocation["qty"]))
        printings.clear(conn, ref, name)
    else:
        moved = printings.take_allocation(conn, ref, name, q, s["qty"], warnings, explicit,
                                         preserve_allocations=q < s["qty"])
        if moved:
            allocations.append((moved, q))
    if target != "binder":
        for spec, amount in allocations:
            printings.assign(conn, target, name, spec, amount)
    if status == "in_transit":
        if dest not in (None, "remove", "binder"):
            raise ValueError("在途牌只能取消或解除绑定")
        orders = rows(conn, "SELECT * FROM in_transit_items WHERE target_deck_id=? AND en_name=? AND status='ordered' ORDER BY id",
                      (d["deck_id"], name))
        for r in orders:
            amount = min(q, r["qty"])
            values = {"target_deck_id": None} if dest == "binder" else {"status": "cancelled"}
            if amount < r["qty"]:
                update(conn, "in_transit_items", dict(
                    qty=r["qty"]-amount, updated_at=now()), "id=?", (r["id"],))
                r.pop("id")
                put(conn, "in_transit_items", {**r, **values, "qty": amount, "updated_at": now()})
            else:
                update(conn, "in_transit_items", {**values, "updated_at": now()}, "id=?", (r["id"],))
            q -= amount
            if not q:
                return
        raise ValueError("在途单数量不足")
    if dest == "remove":
        return
    if status == "proxy" and dest in (None, "idle_proxy"):
        add_proxy(conn, name, q)
    elif status == "genuine" and dest in (None, "binder"):
        add_binder(conn, name, q, source=f"从 {d['deck_id']} {d['binder_short_label']} 撤出", allocations=allocations)
    else:
        raise ValueError(f"{status} 不能流向 {dest}")


def acquire(conn, d, name, q, source, warnings, note="", explicit=None):
    if source.startswith("deck:"):
        raise ValueError("跨套牌移出需为另一套牌配对换牌以保持 100 张")
    if not d["is_owner_deck"]:
        if explicit:
            raise VaultError("FRIEND_DECK_PRINTING", "牌友套牌不能分配版本")
        return "untracked", None
    if source == "unowned":
        if explicit:
            raise VaultError("UNOWNED_DECK_PRINTING", "未持有槽位不能分配印刷版本")
        return "unowned", None
    moved, amount = explicit, q
    if source == "binder":
        moved = consume(conn, "binder_items", name, q, warnings, printing=explicit, transfer=True)
    elif source == "idle_proxy":
        before = printings.capacity(conn, "proxy", name)
        if before >= q:
            moved = printings.take_allocation(conn, "proxy", name, q, before, warnings, explicit)
        consume(conn, "idle_proxies", name, q, warnings)
    elif source == "in_transit":
        before = printings.capacity(conn, "transit", name)
        taken = order(conn, name, q, d["deck_id"], note)
        if taken:
            moved = printings.take_allocation(conn, "transit", name, taken, before, warnings, explicit)
        amount = q if explicit else taken
    elif source not in ("new", "proxy_new"):
        raise ValueError("未知换入来源 "+source)
    status = {"idle_proxy": "proxy", "proxy_new": "proxy", "in_transit": "in_transit"}.get(source, "genuine")
    return status, (moved, amount) if moved else None


def credit(conn, did, name, role, allocation):
    if allocation:
        spec, qty = allocation
        printings.assign(conn, (did, role), name, spec, qty)


def printing_spec(fields):
    if fields.get("set_code") is not None:
        return printings.attributes(fields)
    if fields.get("lang") or fields.get("finish"):
        raise ValueError("指定语言或工艺需要 --set 与 --collector-number")
    return None


def parse_card_spec(value):
    match = re.fullmatch(r"(\d+)[ x]+(.+)", value)
    if match:
        return {"name": match[2], "qty": positive(match[1])}
    suffix = re.fullmatch(r"(.+):(\d+)", value)
    if suffix:
        return {"name": suffix[1], "qty": positive(suffix[2])}
    return {"name": value, "qty": 1}


def read_json(value):
    if value.lstrip().startswith(("[", "{")):
        return json.loads(value)
    return json.loads(Path(value).read_text(encoding="utf-8"))


BATCH_PRINTING_KEYS = ("en_name", "name", "qty", "role", "replace", *printings.ATTRS, *printings.METADATA)


def deck_printing_ref(conn, location, name, role):
    """Resolve a deck location for printing set, rejecting slots that cannot carry a printing."""
    d = deck(conn, location[5:])
    if not d["is_owner_deck"]:
        raise VaultError("FRIEND_DECK_PRINTING", "牌友套牌不能分配版本")
    s = one(conn, "SELECT physical_status FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?",
            (d["deck_id"], name, role))
    if not s:
        raise ValueError(f"{d['deck_id']} 没有 {role} 槽位 {name}")
    if s["physical_status"] == "untracked":
        raise VaultError("FRIEND_DECK_PRINTING", "未追踪槽位不能分配版本")
    if s["physical_status"] == "unowned":
        raise VaultError("UNOWNED_DECK_PRINTING", "未持有槽位不能分配印刷版本")
    return (d["deck_id"], role)


def printing_set_batch(conn, args):
    """Assign one printing per entry to a single location inside the caller's transaction."""
    if args.card or args.set_code or args.collector_number:
        raise ValueError("--batch-json 不能与牌名、--set 或 --collector-number 同用")
    if not args.location:
        raise ValueError("--batch-json 需要 --location")
    specs = read_json(args.batch_json)
    if not isinstance(specs, list) or not specs or not all(isinstance(s, dict) for s in specs):
        raise ValueError("--batch-json 需要非空对象数组")
    cleared = set()
    for index, spec in enumerate(specs, 1):
        label = f"--batch-json 第 {index} 条"
        unknown = sorted(set(spec) - set(BATCH_PRINTING_KEYS))
        if unknown:
            raise ValueError(f"{label} 含未知字段 {unknown}")
        raw = spec.get("en_name") or spec.get("name")
        if not isinstance(raw, str) or not raw:
            raise ValueError(f"{label} 需要 en_name 或 name")
        if not spec.get("set_code") or not spec.get("collector_number"):
            raise VaultError("INVALID_PRINTING_ATTR", f"{label} 需要 set_code 与 collector_number")
        name = resolve(conn, raw)
        role = spec.get("role", args.role)
        if role not in ("commander", "main"):
            raise ValueError(f"{label} 的 role 无效")
        replace = spec.get("replace", args.replace)
        if not isinstance(replace, bool):
            raise ValueError(f"{label} 的 replace 需要布尔值")
        qty = positive(spec.get("qty", args.qty))
        fields = {**vars(args), **spec}
        for key in (*printings.ATTRS, *printings.METADATA):
            if fields.get(key) is not None and not isinstance(fields[key], str):
                raise VaultError("INVALID_PRINTING_ATTR", f"{label} 的 {key} 需要字符串")
        printing = {k: v for k, v in ((k, fields.get(k)) for k in (*printings.ATTRS, *printings.METADATA))
                    if v is not None}
        if args.location.startswith("deck:"):
            ref = deck_printing_ref(conn, args.location, name, role)
        else:
            ref = args.location
        target_key = (ref, name)
        # Clear existing printings at most once per card/slot in a --replace batch.
        should_replace = replace and target_key not in cleared
        if should_replace:
            cleared.add(target_key)
        if ref == "binder":
            binders.entries_set_printing(conn, name, printing, qty, replace=should_replace)
        else:
            if should_replace:
                printings.clear(conn, ref, name)
            printings.assign(conn, ref, name, printing, qty)
    return {"printing_batch": len(specs)}


def printing_command(conn, args, command):
    if command == "printing set":
        if args.batch_json:
            return printing_set_batch(conn, args)
        missing = [flag for flag, value in (("牌名", args.card), ("--location", args.location),
                                            ("--set", args.set_code), ("--collector-number", args.collector_number))
                   if not value]
        if missing:
            raise ValueError("printing set 需要 " + "、".join(missing) + "，或改用 --batch-json")
    name = resolve(conn, args.card)
    if args.location.startswith("deck:"):
        ref = deck_printing_ref(conn, args.location, name, args.role) if command == "printing set" \
            else (deck(conn, args.location[5:])["deck_id"], args.role)
    else:
        ref = args.location
    qty = positive(args.qty)
    if ref == "binder":
        spec = {k: v for k, v in vars(args).items() if v is not None and k in (*printings.ATTRS, *printings.METADATA)}
        if command == "printing remove":
            return binders.entries_remove_printing(conn, name, spec, qty)
        return binders.entries_set_printing(conn, name, spec, qty, replace=args.replace)
    if command == "printing remove":
        return printings.deduct(conn, ref, name, vars(args), qty)
    if args.replace:
        printings.clear(conn, ref, name)
    return printings.assign(conn, ref, name, vars(args), qty)


def category_for(conn, c, explicit=""):
    category = explicit or c["primary_category"]
    if not category:
        if c["is_basic_land"] or c["binder_bucket"] == "地牌":
            category = "地牌"
        else:
            notes = (item(conn, "binder_items", c["en_name"]) or item(
                conn, "precon_maybe_items", c["en_name"])).get("notes", "")
            category = next((s for s in ("生物", "鹏洛客", "神器", "结界", "战役", "瞬间", "法术") if s in notes), "")
            if category in ("瞬间", "法术"):
                category = "瞬间与法术"
    if category not in CATEGORIES[1:]:
        raise ValueError(f"{c['en_name']} 需要明确 category 或 catalog upsert --category")
    return category


def binder_group(conn, d, c, category):
    groups = [r[0] for r in conn.execute("SELECT DISTINCT binder_section_label FROM deck_cards WHERE deck_id=?",
                                         (d["deck_id"],))]
    prefix = "传记" if d["deck_layout_mode"] == "garnet_saga" and c["is_saga"] and category != "地牌" else category
    return next((g for g in groups if g.split("（")[0] == prefix), prefix)


def _swap_diagnostics(conn, did, outgoing, incoming):
    details = []
    for side, specs in (("换出", outgoing), ("换入", incoming)):
        labels, counts, totals = {}, Counter(), Counter()
        multiple = []
        for spec in specs:
            raw = spec.get("en_name") or spec.get("card") or spec.get("name") or ""
            qty = spec["qty"]
            name = raw.strip() if isinstance(raw, str) else ""
            if name:
                found = exact_cards(conn, name)
                key = (found[0]["en_name"] if len(found) == 1 else normalize_dfc_slash(name)).casefold()
                labels.setdefault(key, name)
                counts[key] += 1
                totals[key] += qty
            if qty > 1:
                multiple.append(f"{name or '未指定牌名'}（{qty} 张）")
        duplicates = [f"{labels[k]}（{count} 条，共 {totals[k]} 张）" for k, count in counts.items() if count >= 2]
        if duplicates:
            details.append(side + "重复：" + "、".join(duplicates))
        if multiple:
            details.append(side + "多张：" + "、".join(multiple))

    required = Counter()
    unresolved, absent, excess = [], [], []
    for spec in outgoing:
        raw = spec["name"]
        try:
            required[resolve(conn, raw)] += spec["qty"]
        except ValueError:
            unresolved.append(raw)
    for name, qty in required.items():
        current = conn.execute("SELECT coalesce(sum(qty),0) FROM deck_cards WHERE deck_id=? AND en_name=?",
                               (did, name)).fetchone()[0]
        if current == 0:
            absent.append(name)
        elif qty > current:
            excess.append(f"{name}（需 {qty}，当前 {current}）")
    for label, items in (("无法唯一解析", unresolved), ("不在套牌", absent), ("换出超量", excess)):
        if items:
            details.append(label + "：" + "、".join(items))
    return details


def swap(conn, args):
    d = deck(conn, args.deck_id)
    specs = []
    if args.in_spec:
        specs = read_json(args.in_spec)
        if not isinstance(specs, list) or not all(isinstance(s, dict) for s in specs):
            raise ValueError("--in-spec 需要 JSON 数组")
        for spec in specs:
            spec["note"] = normalize_slot_note(spec.get("note", ""))
    incoming = [parse_card_spec(x) for x in args.in_cards] + specs
    outgoing = [parse_card_spec(x) for x in args.out]
    for spec in incoming:
        spec["qty"] = positive(spec.get("qty", 1))
    out_total = sum(s["qty"] for s in outgoing)
    in_total = sum(s["qty"] for s in incoming)
    if not outgoing or out_total != in_total:
        diff = f"，差 {abs(out_total - in_total)} 张" if out_total else ""
        message = f"换入换出张数须相等，保持 100 张（换出 {out_total} 张，换入 {in_total} 张{diff}）"
        raise ValueError("；".join([message, *_swap_diagnostics(conn, d["deck_id"], outgoing, incoming)]))
    for spec in outgoing:
        name, q = resolve(conn, spec["name"]), spec["qty"]
        s = slot(conn, d["deck_id"], name)
        if q > s["qty"]:
            raise ValueError(f"槽位张数不足 {name}")
        release(conn, d, s, q, args.out_dest, args.reason, args._warnings, printing_spec(vars(args)))
        if q == s["qty"]:
            conn.execute("DELETE FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?",
                         (d["deck_id"], name, s["role"]))
        else:
            conn.execute("UPDATE deck_cards SET qty=qty-? WHERE deck_id=? AND en_name=? AND role=?",
                         (q, d["deck_id"], name, s["role"]))
    for spec in incoming:
        requested = spec.get("en_name") or spec.get("card") or spec["name"]
        if spec.get("source", args.source) in ("new", "proxy_new", "in_transit", "unowned") and spec.get("category"):
            requested = register(conn, requested, spec.get("zh_name", ""), spec.get("mana_cost", ""), spec["category"])
        c = card(conn, requested)
        name, q = c["en_name"], spec["qty"]
        role = spec.get("role", "main")
        cat = "主将" if role == "commander" else category_for(conn, c, spec.get("category"))
        group = binder_group(conn, d, c, cat)
        explicit = printing_spec(spec)
        status, pending = acquire(conn, d, name, q, spec.get("source", args.source), args._warnings,
                                  spec.get("note", ""), explicit)
        free_text = "" if explicit else (spec.get("collector_number") or "").strip()
        old = one(conn, "SELECT * FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?",
                  (d["deck_id"], name, role))
        if old:
            if old["physical_status"] != status:
                raise ValueError("同一槽位不能混存不同实体状态")
            cn = merge_text(old.get("collector_number", ""), free_text)
            conn.execute("UPDATE deck_cards SET qty=qty+?,collector_number=? WHERE deck_id=? AND en_name=? AND role=?",
                         (q, cn, d["deck_id"], name, role))
        else:
            put(conn, "deck_cards", dict(deck_id=d["deck_id"], en_name=name, qty=q, role=role, physical_status=status,
                binder_section_label=group, note_section_label=cat,
                collector_number=free_text, note=spec.get("note", "")))
        credit(conn, d["deck_id"], name, role, pending)
    update(conn, "decks", dict(updated_at=now()), "deck_id=?", (d["deck_id"],))


def set_slot(conn, did, name, status, source, warnings, reason="", *, transit_note="", slot_note=None,
             collector_number=None, explicit=None, consume_binder=False, return_proxy=False):
    d = deck(conn, did)
    did = d["deck_id"]
    if not d["is_owner_deck"]:
        raise ValueError("牌友套牌不管理实体状态")
    s = slot(conn, did, name)
    normalized_note = normalize_slot_note(slot_note) if slot_note is not None else None
    if status == "unowned" and explicit:
        raise VaultError("UNOWNED_DECK_PRINTING", "未持有槽位不能分配印刷版本")
    if source not in {"genuine": ("binder", "new"), "proxy": ("idle_proxy", "proxy_new"),
                      "in_transit": ("in_transit",), "unowned": ("unowned",)}[status]:
        raise ValueError("来源与槽位状态不符")
    if s["physical_status"] == status:
        if slot_note is not None and explicit:
            raise ValueError("同状态修改备注时不能指定 --set，请单独登记印刷版本")
        if consume_binder or return_proxy:
            raise ValueError("同状态槽位不能使用 --consume-binder 或 --return-proxy")
        if collector_number is None and slot_note is None and not explicit:
            raise ValueError("槽位已是目标状态")
    pending = None
    if s["physical_status"] != status:
        release(conn, d, s, s["qty"], None, reason, warnings)
        _, pending = acquire(conn, d, name, s["qty"], source, warnings, transit_note, explicit)
    elif explicit:
        printings.clear(conn, (did, s["role"]), name)
        pending = (explicit, s["qty"])
    changes = {"physical_status": status}
    if normalized_note is not None:
        changes["note"] = normalized_note
    if collector_number is not None and not explicit:
        changes["collector_number"] = collector_number.strip()
    update(conn, "deck_cards", changes, "deck_id=? AND en_name=?", (did, name))
    credit(conn, did, name, s["role"], pending)
    update(conn, "decks", dict(updated_at=now()), "deck_id=?", (did,))


def transit(conn, args, command):
    if command == "add":
        name = resolve(conn, args.card) if args.deck_id else register(conn, args.card)
        explicit = printing_spec(vars(args))
        if args.deck_id:
            did = deck(conn, args.deck_id)["deck_id"]
            if slot(conn, did, name)["qty"] != positive(args.qty):
                raise ValueError("在途数量须覆盖整个槽位")
            set_slot(conn, did, name, "in_transit", "in_transit", args._warnings, transit_note=args.notes, explicit=explicit)
        else:
            order(conn, name, args.qty, note=args.notes)
            if explicit:
                printings.assign(conn, "transit", name, explicit, positive(args.qty))
        return
    ref = args.card
    cond, key = ("id", int(ref)) if ref.isdecimal() else ("en_name", resolve(conn, ref))
    found = rows(conn, f"SELECT * FROM in_transit_items WHERE {cond}=? AND status='ordered'", (key,))
    if len(found) != 1:
        raise ValueError(f"需要唯一未完成订单，请指定 ID：{[r['id'] for r in found]}")
    r = found[0]
    did, name, q = r["target_deck_id"], r["en_name"], r["qty"]
    if did:
        if slot(conn, did, name)["qty"] != q:
            raise ValueError("该槽位含多笔订单，须先整槽换牌以保持状态一致")
        if command == "arrive":
            status = "genuine"
        else:
            if not args.source:
                raise ValueError("取消已绑定订单需要 --source 指明替换实体来源")
            role = slot(conn, did, name)["role"]
            printings.clear(conn, (did, role), name)
            status, pending = acquire(conn, deck(conn, did), name, q, args.source, args._warnings)
            credit(conn, did, name, role, pending)
        update(conn, "deck_cards", dict(physical_status=status), "deck_id=? AND en_name=?", (did, name))
        update(conn, "decks", dict(updated_at=now()), "deck_id=?", (did,))
    elif command == "arrive":
        before = printings.capacity(conn, "transit", name)
        moved = printings.take_allocation(conn, "transit", name, q, before, args._warnings)
        add_binder(conn, name, q, source="在途到货", notes=r["note"], allocations=[(moved, q)] if moved else [])
    update(conn, "in_transit_items", dict(status="arrived" if command == "arrive" else "cancelled", updated_at=now()),
           "id=?", (r["id"],))
    if not did and command == "cancel":
        printings.trim_to_cap(conn, "transit", name, printings.capacity(conn, "transit", name), args._warnings)


IMPORT_SOURCES = ("new", "binder", "proxy_new", "idle_proxy", "in_transit", "unowned")


def generate_deck_id(conn):
    while True:
        did = "dk_" + secrets.token_hex(4)
        if not one(conn, "SELECT deck_id FROM decks WHERE deck_id=?", (did,)):
            return did


def deck_names(did, title):
    if not title:
        raise ValueError("标题不能为空")
    if did.startswith("dk_"):
        return title, title, filename(f"{did}_{safe_stem(title)}.md", ".md")
    label = title.removeprefix(did + " ")
    title = did + " " + label
    return title, label, filename(title + ".md", ".md")


def next_position(conn):
    return conn.execute("SELECT coalesce(max(binder_section_order),0)+1 FROM decks").fetchone()[0]


def resolve_sources(conn, raw, names, default, owner, *, require_all=False):
    if not isinstance(raw, dict):
        raise ValueError("source-json 需要牌名与来源的对象")
    sources = {resolve(conn, n): source for n, source in raw.items()}
    if len(sources) != len(raw):
        raise ValueError("source-json 中多个名称对应同一槽位")
    if sources.keys() - names or any(v not in IMPORT_SOURCES for v in sources.values()):
        raise ValueError("source-json 含无效牌名或来源")
    missing = names - sources.keys()
    if owner and not default and missing:
        overlap = sorted(n for n in missing if item(conn, "binder_items", n))
        if overlap:
            raise VaultError("BINDER_OVERLAP", "请声明卡本重叠牌的来源：" + "、".join(overlap), overlap=overlap)
        if require_all:
            raise ValueError("请提供 --default-source 或用 --source-json 补全：" + "、".join(sorted(missing)))
    return {n: sources.get(n, default or "new") for n in names}


def owner_sources(conn, args, slots):
    raw = json.loads(args.source_json.read_text(encoding="utf-8")) if args.source_json else {}
    return resolve_sources(conn, raw, {s["en_name"] for s in slots}, args.default_source, True, require_all=True)


def target_author(args, default):
    if args.friend is not None:
        if args.friend.strip() in ("", "本人"):
            raise ValueError("--friend 需要牌友姓名")
        return args.friend.strip()
    if args.author is not None and not args.author.strip():
        raise ValueError("--author 不能为空")
    return "本人" if args.owner else (args.author or default).strip()


def deck_rows(conn, did):
    return rows(conn, "SELECT * FROM deck_cards WHERE deck_id=? ORDER BY rowid", (did,))


def deck_copy(conn, args):
    src = deck(conn, args.deck_id)
    slots = deck_rows(conn, src["deck_id"])
    did = args.deck_id = generate_deck_id(conn)
    title, label, note = deck_names(did, (args.title or f"{src['title']}（副本）").strip())
    author = target_author(args, "参考副本" if src["is_owner_deck"] else src["author"])
    owner = int(author == "本人")
    if not owner and (args.default_source or args.source_json):
        raise ValueError("牌友副本不能指定实体来源")
    new_tags = vault_tags.resolve_cli_tags([], args) if vault_tags.has_tag_flags(args) else []
    if not owner and new_tags:
        raise VaultError("FRIEND_DECK_READONLY", "牌友套牌为只读，无法编辑标签")
    sources = owner_sources(conn, args, slots) if owner else {}
    fields = {k: getattr(args, k) if getattr(args, k) is not None else src[k]
              for k in ("colors", "bracket", "group_tag", "notes_markdown")}
    put(conn, "decks", dict(**fields, deck_id=did, title=title, author=author, is_owner_deck=owner,
        short_name=(args.short_name or title).strip(), binder_short_label=(args.binder_short_label or label).strip(),
        note_filename=note, repo_txt_file=filename(f"{did}_{safe_stem(title)}.txt", ".txt"),
        deck_layout_mode=src["deck_layout_mode"], num_commanders=src["num_commanders"],
        binder_section_order=next_position(conn) if owner else None, updated_at=now()))
    if new_tags:
        vault_tags.replace_tags(conn, "deck", did, new_tags)
    target = deck(conn, did)
    for s in slots:
        name = s["en_name"]
        status, pending = acquire(conn, target, name, s["qty"], sources.get(name, "new"), args._warnings)
        put(conn, "deck_cards", {**s, "deck_id": did, "physical_status": status})
        credit(conn, did, name, s["role"], pending)
    if src["deck_id"] not in args.reason:
        args.reason = (args.reason + f" [copy from {src['deck_id']}]").strip()
    args.preserve_binder_date = not owner
    return dict(deck_id=did, source_deck_id=src["deck_id"], title=title, author=author,
                is_owner_deck=owner, preview_deck_id_ephemeral=args.dry_run)


def deck_meta(conn, args):
    d = deck(conn, args.deck_id)
    did = args.deck_id = d["deck_id"]
    slots = deck_rows(conn, did)
    author = target_author(args, d["author"])
    owner = int(author == "本人")
    was_owner = d["is_owner_deck"]
    taking = not was_owner and owner
    releasing = was_owner and not owner
    if (args.release_to and not releasing) or ((args.source_json or args.default_source) and not taking):
        raise ValueError("结算参数与归属变更方向不符")
    tag_supplied = vault_tags.has_tag_flags(args)
    existing_tags = [] if releasing else vault_tags.get_tags(conn, "deck", did)
    new_tags = vault_tags.resolve_cli_tags(existing_tags, args) if tag_supplied else existing_tags
    if not owner and (new_tags or (tag_supplied and not releasing)):
        raise VaultError("FRIEND_DECK_READONLY", "牌友套牌为只读，无法编辑标签")
    fields = {k: getattr(args, k) for k in ("short_name", "binder_short_label", "group_tag", "colors",
              "bracket", "notes_markdown", "binder_intro_note") if getattr(args, k) is not None}
    if args.title is not None:
        title, label, note = deck_names(did, args.title.strip())
        fields.update(title=title, note_filename=note)
        if args.binder_short_label is None and d["binder_short_label"] in (d["title"], d["title"].removeprefix(did+" ")):
            fields["binder_short_label"] = label
    if author != d["author"]:
        fields["author"] = author
        yaml = meta(conn, "yaml:"+did)
        if yaml:
            pattern = r"(?m)^([ \t]*- 作者/)" + re.escape(d["author"]) + r"(?=[ \t]*$)"
            set_meta(conn, "yaml:"+did, re.sub(pattern, lambda m: m[1]+author, yaml))
    if releasing:
        if not args.release_to:
            raise ValueError("转为牌友需要 --release-to")
        if args.release_to == "remove" and not args.reason.strip() and any(s["physical_status"] == "genuine" for s in slots):
            raise ValueError("将本人套牌转为牌友且移除正版槽位需要提供 --reason")
        for s in slots:
            dest = "idle_proxy" if args.release_to == "binder" and s["physical_status"] == "proxy" else args.release_to
            if s["physical_status"] == "unowned":
                dest = "remove"
            release(conn, d, s, s["qty"], dest, args.reason, args._warnings)
        update(conn, "deck_cards", dict(physical_status="untracked"), "deck_id=?", (did,))
        fields.update(is_owner_deck=0, binder_section_order=None)
    if taking:
        sources = owner_sources(conn, args, slots)
        fields.update(is_owner_deck=1, binder_section_order=next_position(conn))
    if not fields and not tag_supplied:
        raise ValueError("请指定要更新的元数据")
    update(conn, "decks", dict(**fields, updated_at=now()), "deck_id=?", (did,))
    if releasing:
        vault_tags.delete_tags(conn, "deck", did)
    elif tag_supplied:
        vault_tags.replace_tags(conn, "deck", did, new_tags)
    target = deck(conn, did)
    if releasing:
        conn.execute("DELETE FROM meta WHERE key=?", ("binder_order:"+did,))
    if taking:
        for s in slots:
            status, pending = acquire(conn, target, s["en_name"], s["qty"], sources[s["en_name"]], args._warnings)
            update(conn, "deck_cards", dict(physical_status=status), "deck_id=? AND en_name=? AND role=?",
                   (did, s["en_name"], s["role"]))
            credit(conn, did, s["en_name"], s["role"], pending)
    args.preserve_binder_date = not (was_owner or owner)
    return {k: target[k] for k in ("deck_id", "title", "author", "is_owner_deck")}


PRINTING_MARKS = {"F": "foil", "E": "etched"}


def import_list_printings(conn, did, args, entries, commanders):
    """Attach printings parsed from the deck list to freshly imported slots.

    Existing attributions inherited from binder / proxy / transit stock are never overwritten;
    only the unallocated remainder of a slot can receive a list printing.
    """
    from .deck_input import mismatch_keys
    stats = {"imported": 0, "skipped": 0}
    inherited = {}
    mismatched = getattr(args, "mismatched_printings", {})
    mismatched_norm = getattr(args, "mismatched_printings_norm", {})
    for (raw_name, _, _), (name, qty, _), hint in zip(args.list_entries, entries, args.printing_hints):
        if not hint:
            continue
        role = "commander" if name in commanders else "main"
        ref = (did, role)
        label = f"{name} ({hint['set_code']})"
        if not hint["collector_number"]:
            args._warnings.append(f"{label} 只有系列没有收藏编号，跳过印次导入")
            stats["skipped"] += 1
            continue
        key, norm_key = mismatch_keys(raw_name, hint["set_code"], hint["collector_number"])
        resolved = name.strip().casefold()
        actual_name = mismatched.get(key)
        if actual_name is None and key[0] != resolved:
            actual_name = mismatched_norm.get(norm_key)
        if actual_name is not None and actual_name.strip().casefold() != resolved:
            args._warnings.append(f"{label} 实为 {actual_name} 的印次，与 {name} 不符，跳过印次导入" if actual_name
                                  else f"{label} 印次与牌名 {name} 不符，跳过印次导入")
            stats["skipped"] += 1
            continue
        mark = (hint["mark"] or "").strip().upper()
        finish = PRINTING_MARKS.get(mark, "")
        if mark and not finish:
            args._warnings.append(f"{label} 的 *{hint['mark']}* 标记无法识别，跳过印次导入")
            stats["skipped"] += 1
            continue
        spec = dict(set_code=hint["set_code"], collector_number=hint["collector_number"],
                    lang=args.default_lang, finish=finish)
        try:
            attrs = printings.attributes(spec)
        except VaultError as error:
            args._warnings.append(f"{label} 印次字段无效（{error}），跳过印次导入")
            stats["skipped"] += 1
            continue
        slot = one(conn, "SELECT physical_status FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?",
                   (did, name, role))
        if slot["physical_status"] in ("untracked", "unowned"):
            args._warnings.append(f"{label} 槽位为{'未追踪' if slot['physical_status'] == 'untracked' else '未持有'}，"
                                  "跳过印次导入")
            stats["skipped"] += 1
            continue
        slot_key = (ref, name)
        if slot_key not in inherited:
            counts = {}
            for row in printings.allocations(conn, ref, name):
                pkey = tuple(row[k] for k in printings.ATTRS)
                counts[pkey] = counts.get(pkey, 0) + row["qty"]
            inherited[slot_key] = counts
        counts = inherited[slot_key]
        pkey = tuple(attrs[k] for k in printings.ATTRS)
        needed = qty
        if counts.get(pkey, 0):
            covered = min(needed, counts[pkey])
            counts[pkey] -= covered
            needed -= covered
        if needed > 0:
            for row_key, avail in counts.items():
                if avail <= 0:
                    continue
                r_set, r_cn, r_lang, r_finish = row_key
                if r_set != attrs["set_code"] or r_cn != attrs["collector_number"]:
                    continue
                if attrs["lang"] and r_lang != attrs["lang"]:
                    continue
                if attrs["finish"]:
                    if r_finish != attrs["finish"]:
                        continue
                elif r_finish not in ("", "nonfoil"):
                    continue
                covered = min(needed, avail)
                counts[row_key] -= covered
                needed -= covered
                if needed <= 0:
                    break
        if needed <= 0:
            continue
        room = printings.capacity(conn, ref, name) - sum(r["qty"] for r in printings.allocations(conn, ref, name))
        if room <= 0:
            args._warnings.append(f"{label} 槽位已继承库存印次，不覆盖既有归属")
            stats["skipped"] += 1
            continue
        take = min(needed, room)
        printings.assign(conn, ref, name, spec, take)
        stats["imported"] += take
        if take < needed:
            args._warnings.append(f"{label} 仅导入 {take}/{needed} 张，其余不覆盖既有归属")
    return stats


def deck_import(conn, args):
    from .deck_input import _canonical_record_name, apply_metadata, metadata_classification
    auto = args.deck_id == "auto"
    did = generate_deck_id(conn) if auto else args.deck_id.lower().zfill(2)
    if not DECK_ID_RE.fullmatch(did) or one(conn, "SELECT deck_id FROM decks WHERE deck_id=?", (did,)):
        raise ValueError("需要未注册的套牌编号")
    args.deck_id = did
    raw = DECK_PREFIX_RE.sub("", Path(args.file).stem).strip() or "deck"
    file = filename(args.repo_txt_file or f"{did}_{safe_stem(raw)}.txt", ".txt")
    base_title = raw if did.startswith("dk_") else DECK_PREFIX_RE.sub("", Path(file).stem)
    title, label, note = deck_names(did, (args.title or base_title).strip())
    short = (args.short_name or title).strip()
    if not file.startswith(did+"_"):
        raise ValueError("套牌文件名必须含相同编号")
    owner = args.author == "本人"
    new_tags = vault_tags.resolve_cli_tags([], args) if vault_tags.has_tag_flags(args) else []
    if not owner and new_tags:
        raise VaultError("FRIEND_DECK_READONLY", "牌友套牌为只读，无法编辑标签")
    list_names = [n for n, _, _ in args.list_entries]

    def resolve_import(aliases):
        def import_name(name):
            key = name.strip().casefold()
            if key in aliases:
                target = aliases[key]
            elif exact_cards(conn, name):
                return name
            else:
                norm = normalize_dfc_slash(name).casefold()
                target = aliases.get(norm, name)
            if target is None:
                raise ValueError(f"需要唯一牌名 {name!r}：元数据别名冲突")
            return target

        def resolve_import_name(raw_name, *, allow_new=False):
            candidate = import_name(raw_name)
            if exact_cards(conn, candidate):
                return resolve(conn, candidate)
            canonical = canonical_reversible_name(candidate)
            if exact_cards(conn, canonical):
                return resolve(conn, canonical)
            rev = reversible_cards(conn, candidate)
            if len(rev) > 1:
                raise ValueError(f"需要唯一牌名 {candidate!r}：{[r['en_name'] for r in rev]}")
            if rev:
                return rev[0]["en_name"]
            return resolve(conn, canonical_reversible_name(normalize_dfc_slash(candidate)), allow_new=allow_new)

        # Active catalog rows stay read-only, including when register would fill missing fields.
        entries = []
        for raw_name, qty, head in args.list_entries:
            name = resolve_import_name(raw_name, allow_new=True)
            if name.casefold() not in aliases:
                catalog(conn, name)
            entries.append((name, qty, head))
        commanders = [resolve_import_name(n) for n in args.commander] or [n for n, _, head in entries if head]
        if not commanders:
            commanders = [n for n, _, _ in entries[-args.commanders:]]
        names = {n for n, _, _ in entries}
        if len(set(commanders)) != len(commanders) or not 1 <= len(commanders) <= 2 or not set(commanders) <= names:
            raise ValueError("主将必须在牌表内且为一至两张不同的牌")
        slot_notes = {resolve_import_name(name): value
                      for name, value in args.raw_slot_notes.items()}
        if len(slot_notes) != len(args.raw_slot_notes):
            raise ValueError("slot-notes-json 中多个名称对应同一槽位")
        if not slot_notes.keys() <= names:
            raise ValueError("slot-notes-json 含牌表以外的牌名")
        raw_sources = {resolve_import_name(n): source for n, source in args.sources.items()}
        if len(raw_sources) != len(args.sources):
            raise ValueError("source-json 中多个名称对应同一槽位")
        sources = resolve_sources(conn, raw_sources, names, args.default_source, owner)
        return entries, commanders, slot_notes, sources

    mapped_flavors = []
    aliases = apply_metadata(conn, args.metadata, list_names, preserve_existing_decks=owner,
                             mapped_flavors=mapped_flavors)
    entries, commanders, slot_notes, sources = resolve_import(aliases)
    if owner and not all(v == "unowned" for v in sources.values()):
        mapped_flavors.clear()
        aliases = apply_metadata(conn, args.metadata, list_names, preserve_existing_decks=False,
                                 mapped_flavors=mapped_flavors)
        entries, commanders, slot_notes, sources = resolve_import(aliases)
    flavors = {}
    for flavor, target in mapped_flavors:
        flavors.setdefault((normalize_dfc_slash(flavor).casefold(), target), flavor)
    for (raw_name, _, _), (resolved_name, _, _) in zip(args.list_entries, entries):
        raw = raw_name.strip().casefold()
        if raw == resolved_name.strip().casefold():
            continue
        norm = normalize_dfc_slash(raw)
        if aliases.get(raw, aliases.get(norm)) == resolved_name:
            flavor = flavors.pop((norm, resolved_name), None)
            if flavor is not None:
                args._warnings.append(f"跨界异名已映射为规范名：{flavor} -> {resolved_name}")

    quantities = {}
    for name, q, _ in entries:
        quantities[name] = quantities.get(name, 0) + q
    active_metadata = {}
    for record in args.metadata:
        key = (record.get("name") or record["en_name"]).casefold()
        target = aliases.get(_canonical_record_name(record).casefold(), aliases.get(key))
        if target is not None:
            fields = active_metadata.setdefault(target, {})
            _, category = metadata_classification(record)
            identity = normalize_color_identity(record.get("color_identity"))
            if category:
                fields.setdefault("primary_category", category)
            if identity:
                fields.setdefault("color_identity", identity)
    commander_colors = {}
    categories = {}
    missing_meta = []
    category_errors = {}
    snapshot = hasattr(args, "metadata_snapshot")
    for name in quantities:
        c = card(conn, name)
        for field, value in active_metadata.get(name, {}).items():
            c[field] = c[field] or value
        if snapshot and (not c["primary_category"] or not c["color_identity"]):
            missing_meta.append(name)
            continue
        if name in commanders:
            commander_colors[name] = c["color_identity"]
            categories[name] = "主将"
        else:
            try:
                categories[name] = category_for(conn, c)
            except ValueError as exc:
                category_errors[name] = exc
    if missing_meta:
        raise ValueError(f"以下 {len(missing_meta)} 张牌尚缺分类或标识色，请检查牌名或元数据快照：" + "、".join(missing_meta))
    if category_errors:
        if len(category_errors) == 1 or snapshot:
            raise next(iter(category_errors.values()))
        raise ValueError(f"以下 {len(category_errors)} 张牌尚缺分类，请明确 category 或 catalog upsert --category：" +
                         "、".join(category_errors))

    args.commanders = len(commanders)
    position = next_position(conn)
    put(conn, "decks", dict(deck_id=did, title=title, short_name=short, note_filename=note,
        repo_txt_file=file, author=args.author, is_owner_deck=int(owner), num_commanders=args.commanders, colors=args.colors,
        bracket=args.bracket, group_tag=args.group_tag, binder_section_order=position if owner else None,
        binder_short_label=short if did.startswith("dk_") else label, notes_markdown=args.notes or "", updated_at=now()))
    if new_tags:
        vault_tags.replace_tags(conn, "deck", did, new_tags)
    d = deck(conn, did)
    for name, q in quantities.items():
        role = "commander" if name in commanders else "main"
        cat = categories[name]
        status, pending = acquire(conn, d, name, q, sources[name], args._warnings)
        put(conn, "deck_cards", dict(deck_id=did, en_name=name, qty=q, role=role, note_section_label=cat,
            binder_section_label=cat, physical_status=status, note=slot_notes.get(name, "")))
        credit(conn, did, name, role, pending)
    result = {"deck_id": did}
    if getattr(args, "import_printings", False):
        result["imported_printings"] = import_list_printings(conn, did, args, entries, commanders)
    if auto and args.dry_run:
        result["preview_deck_id_ephemeral"] = True
    if hasattr(args, "metadata_snapshot"):
        result["metadata_snapshot"] = args.metadata_snapshot
    if not args.colors:
        result["color_hint"] = "色组未填，可用 deck meta --colors 补充"
        result["commander_color_identity"] = commander_colors
    return result


def sync_colors(conn, args):
    colors, missing = args.color_snapshot
    not_found = set(missing)
    updated = unchanged = 0
    condition = "" if args.all else " WHERE color_identity=''"
    candidates = conn.execute("SELECT en_name,color_identity FROM cards" + condition).fetchall()
    for name, previous in candidates:
        if name not in colors:
            not_found.add(name)
        elif previous == colors[name]:
            unchanged += 1
        else:
            update(conn, "cards", dict(color_identity=colors[name], updated_at=now()), "en_name=?", (name,))
            updated += 1
    result = dict(updated=updated, unchanged=unchanged, not_found=sorted(not_found))
    if args.saved_json is not None:
        result["saved_json"] = str(args.saved_json)
    return result


def mutate(conn, args, command):
    if command == "deck swap":
        return swap(conn, args)
    if command == "deck import":
        return deck_import(conn, args)
    if command == "deck copy":
        return deck_copy(conn, args)
    if command == "deck meta":
        return deck_meta(conn, args)
    if command == "deck set-slot":
        if args.slot_note is not None:
            normalize_slot_note(args.slot_note)
        src = args.source or {"genuine": "binder", "proxy": "idle_proxy",
                              "in_transit": "in_transit", "unowned": "unowned"}[args.status]
        if args.consume_binder and src != "binder":
            raise ValueError("--consume-binder 与来源冲突")
        return set_slot(conn, args.deck_id, resolve(conn, args.card), args.status, src, args._warnings, args.reason,
                        collector_number=args.collector_number, explicit=printing_spec(vars(args)),
                        slot_note=args.slot_note, consume_binder=args.consume_binder, return_proxy=args.return_proxy)
    if command.startswith("transit "):
        return transit(conn, args, command.split()[1])
    if command == "catalog sync-colors":
        return sync_colors(conn, args)
    if command == "catalog sync-gc":
        for row in rows(conn, "SELECT en_name,is_game_changer FROM cards"):
            flag = int(row["en_name"] in GC)
            if flag != row["is_game_changer"]:
                update(conn, "cards", dict(is_game_changer=flag,
                       updated_at=now()), "en_name=?", (row["en_name"],))
        return
    if command == "catalog upsert":
        name = register(conn, args.card)
        fields = {k: getattr(args, k) for k in ("zh_name", "mana_cost", "primary_category", "binder_bucket",
                                                "is_saga", "is_mdfc", "is_enchantment", "scryfall_uri") if getattr(args, k) is not None}
        if args.color_identity is not None:
            fields["color_identity"] = normalize_color_identity(args.color_identity)
        return update(conn, "cards", dict(**fields, updated_at=now()), "en_name=?", (name,))
    if command in ("binder create", "binder update", "binder delete", "binder apply"):
        if command == "binder apply":
            stats = binders.apply_batch(conn, args.payload, warnings=args._warnings)
        elif command == "binder delete":
            stats = binders.delete_binder(conn, args.binder_id, move_to_pool=args.move_to_pool,
                                          expected_revision=args.expected_revision)
        else:
            fields = {k: v for k, v in vars(args).items() if v is not None and k in
                      {"page_rows", "page_cols", "pages", "sort_order", "notes", "layout_mode", "overflow"}}
            if command == "binder create":
                if vault_tags.has_tag_flags(args):
                    fields["tags"] = vault_tags.resolve_cli_tags([], args)
                stats = binders.create_binder(conn, args.name, expected_revision=args.expected_revision, **fields)
            else:
                if args.name is not None:
                    fields["name"] = args.name
                if vault_tags.has_tag_flags(args):
                    existing = (vault_tags.get_tags(conn, "binder", args.binder_id)
                                if isinstance(args.binder_id, str) else [])
                    fields["tags"] = vault_tags.resolve_cli_tags(existing, args)
                stats = binders.update_binder(conn, args.binder_id, expected_revision=args.expected_revision, **fields)
        args.preserve_binder_date = not stats["total_qty_changed"]
        return stats
    if command in ("binder add", "binder set"):
        specs = read_json(args.batch_json) if args.batch_json else [dict(en_name=args.card, qty=args.qty)]
        if not isinstance(specs, list) or not specs or not all(isinstance(s, dict) for s in specs):
            raise ValueError("需要非空入册批次")
        for s in specs:
            name = s.get("en_name") or s.get("name")
            if not name:
                raise ValueError("入册需要牌名")
            name = register(conn, name, s.get("zh_name", args.zh_name), s.get(
                "mana_cost", args.cost), bucket=s.get("bucket", args.bucket),
                color_identity=s.get("color_identity", args.color_identity))
            qty = str(s.get("qty", 1))
            verified = s.get("qty_verified", s.get("verified", args.verified))
            spec = {**vars(args), **s}
            explicit = printing_spec(spec)
            groups = s.get("printings", [])
            if not isinstance(groups, list):
                raise ValueError("printings 需要数组")
            requested_qty = positive(qty.rstrip("+"))
            if explicit:
                groups = [dict(explicit, qty=requested_qty), *groups]
            printing_qty = sum(positive(group.get("qty", 1)) for group in groups)
            if printing_qty > requested_qty:
                raise VaultError("PRINTING_OVERFLOW", f"{name} 版本合计 {printing_qty} 张，超过本条入册的 {requested_qty} 张")
            if command == "binder set" and groups:
                for group in binders.printing_groups(conn, name):
                    binders.entries_remove_printing(conn, name, group, group["qty"])
            old_qty, new_qty = add_binder(
                conn, name, requested_qty, s.get("bucket", args.bucket), s.get("source", args.source),
                s.get("notes", args.notes), verified, s.get("qty_at_least", qty.endswith("+")), args.merge_mode,
                s.get("cost_or_color", args.cost), replace=command == "binder set",
                collector_number=None if explicit else spec.get("collector_number"), warnings=args._warnings,
                recheck_printings=bool(groups), display_zh_override=s.get("display_zh_override"))
            if groups:
                mode = args.merge_mode if command == "binder add" else "add"
                assign_binder_printings(conn, name, groups, mode, old_qty, new_qty)
        return
    if command.startswith("printing "):
        return printing_command(conn, args, command)
    if command in ("precon add", "proxy add"):
        name = register(conn, args.card, bucket=getattr(args, "bucket", ""),
                        color_identity=getattr(args, "color_identity", None))
    else:
        name = resolve(conn, args.card)
    if command == "binder remove":
        return consume(conn, "binder_items", name, args.qty, args._warnings)
    if command == "proxy add":
        add_proxy(conn, name, args.qty, args.notes)
        explicit = printing_spec(vars(args))
        if explicit:
            printings.assign(conn, "proxy", name, explicit, positive(args.qty))
        return
    if command == "proxy remove":
        return consume(conn, "idle_proxies", name, args.qty, args._warnings)
    if command == "precon add":
        if item(conn, "binder_items", name):
            raise ValueError("已入卡本，不能登记为可能存在")
        c = card(conn, name)
        return put(conn, "precon_maybe_items", dict(en_name=name, bucket=args.bucket or c["binder_bucket"] or
                                                    infer_bucket(c["primary_category"], c["mana_cost"]), precon_sources=args.source, notes=args.notes,
                                                    cost_or_color=c["mana_cost"], updated_at=now()))
    p = item(conn, "precon_maybe_items", name)
    if not p:
        raise ValueError("预组可能清单无此卡")
    if command == "precon promote":
        explicit = printing_spec(vars(args))
        add_binder(conn, name, args.qty, p["bucket"], merge_text(p["precon_sources"], args.source),
                          merge_text(p["notes"], args.notes), args.verified, cost=p["cost_or_color"],
                          collector_number=None if explicit else args.collector_number,
                          allocations=[(explicit, positive(args.qty))] if explicit else [])
        return
    if command == "precon remove":
        conn.execute("DELETE FROM precon_maybe_items WHERE en_name=?", (name,))
        return
    raise ValueError(command)
