"""Inventory movements. The CLI owns the enclosing transaction."""
import json
import re
import secrets
from pathlib import Path

from .colors import normalize_color_identity
from .config import VaultError, BUCKETS, CATEGORIES, GC, filename, safe_stem, DECK_ID_RE, DECK_PREFIX_RE
from .db import meta, set_meta, now, one, put, rows
from .catalog import catalog
from .formats import infer_bucket, normalize_slot_note, txt_entries
from .queries import deck, lookup, resolve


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
               merge_mode="add", cost="", replace=False, collector_number=None):
    qty = positive(qty)
    if verified is not None and verified not in (True, False):
        raise ValueError("核验状态须为布尔值")
    if verified is not None:
        verified = bool(verified)
    elif at_least:
        verified = False
    old = item(conn, "binder_items", name)
    c = card(conn, name)
    bucket = bucket or old.get("bucket") or c["binder_bucket"] or infer_bucket(
        c["primary_category"], c["mana_cost"])
    if merge_mode not in ("add", "keep-verified", "max") or bucket not in BUCKETS:
        raise ValueError("无效合并策略或卡本分区")
    if old and not replace:
        keep = verified is False and old["qty_verified"] and merge_mode == "keep-verified"
        if keep:
            qty = old["qty"]
        elif merge_mode == "max":
            qty = max(old["qty"], qty)
        else:
            qty += old["qty"]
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
    values = dict(bucket=bucket, qty=qty, qty_at_least=int(at_least), qty_verified=int(verified),
                  collector_number=cn,
                  cost_or_color=cost or old.get("cost_or_color") or c["mana_cost"], source=merge_text(old.get("source", ""), source),
                  notes=merge_text(old.get("notes", ""), notes), updated_at=now())
    if old:
        update(conn, "binder_items", values, "en_name=?", (name,))
    else:
        order = conn.execute(
            "SELECT coalesce(max(sort_order),-1)+1 FROM binder_items WHERE bucket=?", (bucket,)).fetchone()[0]
        put(conn, "binder_items", dict(en_name=name, sort_order=order, **values))
    conn.execute("DELETE FROM precon_maybe_items WHERE en_name=?", (name,))


def update(conn, table, values, where, params):
    conn.execute(f"UPDATE {table} SET "+",".join(k+"=?" for k in values) +
                 " WHERE "+where, (*values.values(), *params))


def consume(conn, table, name, qty):
    qty = positive(qty)
    old = item(conn, table, name)
    avail = old.get("qty", 0)
    if avail < qty:
        data = lookup(conn, name)
        raise ValueError(f"{name} {table} 可用 {avail}，需要 {qty}；套牌持有 "
                         f"{[(r['deck_id'], r['qty'], r['physical_status']) for r in data['deck_cards']]}；"
                         f"预组可能存在 {bool(data['precon_maybe_items'])}")
    if avail == qty:
        conn.execute(f"DELETE FROM {table} WHERE en_name=?", (name,))
    else:
        update(conn, table, dict(qty=avail-qty, updated_at=now()), "en_name=?", (name,))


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
            remaining -= take
            if not remaining:
                break
        if target_id is not None:
            update(conn, "in_transit_items", dict(target_deck_id=did, qty=qty,
                   note=merge_text(existing.get("note", ""), note), updated_at=now()), "id=?", (target_id,))
            return target_id
    put(conn, "in_transit_items", dict(en_name=name, qty=qty, target_deck_id=did, note=note,
        updated_at=now(), **origin))
    return conn.execute("SELECT last_insert_rowid()").fetchone()[0]


def slot(conn, did, name):
    found = one(conn, "SELECT * FROM deck_cards WHERE deck_id=? AND en_name=?", (did, name))
    if not found:
        raise ValueError(f"{did} 没有槽位 {name}")
    return found


def release(conn, d, s, q, dest, reason):
    name, status = s["en_name"], s["physical_status"]
    if not d["is_owner_deck"]:
        return
    if status == "unowned":
        if dest not in (None, "remove"):
            raise ValueError(f"{status} 不能流向 {dest}")
        return
    if status == "genuine" and dest == "remove" and not reason.strip():
        raise ValueError("移除正版槽位需要 --reason")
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
        add_binder(conn, name, q, source=f"从 {d['deck_id']} {d['binder_short_label']} 撤出")
    else:
        raise ValueError(f"{status} 不能流向 {dest}")


def acquire(conn, d, name, q, source, note=""):
    if source.startswith("deck:"):
        raise ValueError("跨套牌移出需为另一套牌配对换牌以保持 100 张")
    if not d["is_owner_deck"]:
        return "untracked"
    if source == "unowned":
        return "unowned"
    if source == "binder":
        consume(conn, "binder_items", name, q)
    elif source == "idle_proxy":
        consume(conn, "idle_proxies", name, q)
    elif source == "in_transit":
        order(conn, name, q, d["deck_id"], note)
    elif source not in ("new", "proxy_new"):
        raise ValueError("未知换入来源 "+source)
    return {"idle_proxy": "proxy", "proxy_new": "proxy", "in_transit": "in_transit"}.get(source, "genuine")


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


def swap(conn, args):
    d = deck(conn, args.deck_id)
    incoming = [parse_card_spec(x) for x in args.in_cards]
    if args.in_spec:
        specs = read_json(args.in_spec)
        if not isinstance(specs, list) or not all(isinstance(s, dict) for s in specs):
            raise ValueError("--in-spec 需要 JSON 数组")
        for spec in specs:
            spec["note"] = normalize_slot_note(spec.get("note", ""))
        incoming.extend(specs)
    outgoing = [parse_card_spec(x) for x in args.out]
    if not outgoing or sum(s["qty"] for s in outgoing) != sum(positive(s.get("qty", 1)) for s in incoming):
        raise ValueError("换入换出张数须相等，保持 100 张")
    for spec in outgoing:
        name, q = resolve(conn, spec["name"]), spec["qty"]
        s = slot(conn, d["deck_id"], name)
        if q > s["qty"]:
            raise ValueError(f"槽位张数不足 {name}")
        release(conn, d, s, q, args.out_dest, args.reason)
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
        name, q = c["en_name"], positive(spec.get("qty", 1))
        role = spec.get("role", "main")
        cat = "主将" if role == "commander" else category_for(conn, c, spec.get("category"))
        group = binder_group(conn, d, c, cat)
        status = acquire(conn, d, name, q, spec.get("source", args.source), spec.get("note", ""))
        old = one(conn, "SELECT * FROM deck_cards WHERE deck_id=? AND en_name=? AND role=?",
                  (d["deck_id"], name, role))
        if old:
            if old["physical_status"] != status:
                raise ValueError("同一槽位不能混存不同实体状态")
            cn = merge_text(old.get("collector_number", ""), (spec.get("collector_number") or "").strip())
            conn.execute("UPDATE deck_cards SET qty=qty+?,collector_number=? WHERE deck_id=? AND en_name=? AND role=?",
                         (q, cn, d["deck_id"], name, role))
        else:
            put(conn, "deck_cards", dict(deck_id=d["deck_id"], en_name=name, qty=q, role=role, physical_status=status,
                binder_section_label=group, note_section_label=cat,
                collector_number=(spec.get("collector_number") or "").strip(), note=spec.get("note", "")))
    update(conn, "decks", dict(updated_at=now()), "deck_id=?", (d["deck_id"],))


def set_slot(conn, did, name, status, source, reason="", transit_note="", slot_note=None, collector_number=None):
    d = deck(conn, did)
    did = d["deck_id"]
    if not d["is_owner_deck"]:
        raise ValueError("牌友套牌不管理实体状态")
    s = slot(conn, did, name)
    if s["physical_status"] == status and collector_number is None and slot_note is None:
        raise ValueError("槽位已是目标状态")
    changes = {"physical_status": status}
    if slot_note is not None:
        changes["note"] = normalize_slot_note(slot_note)
    if s["physical_status"] != status:
        if source not in {"genuine": ("binder", "new"), "proxy": ("idle_proxy", "proxy_new"),
                          "in_transit": ("in_transit",), "unowned": ("unowned",)}[status]:
            raise ValueError("来源与槽位状态不符")
        release(conn, d, s, s["qty"], None, reason)
        acquire(conn, d, name, s["qty"], source, transit_note)
    if collector_number is not None:
        changes["collector_number"] = collector_number.strip()
    update(conn, "deck_cards", changes, "deck_id=? AND en_name=?", (did, name))
    update(conn, "decks", dict(updated_at=now()), "deck_id=?", (did,))


def transit(conn, args, command):
    if command == "add":
        name = resolve(conn, args.card) if args.deck_id else register(conn, args.card)
        if args.deck_id:
            did = deck(conn, args.deck_id)["deck_id"]
            if slot(conn, did, name)["qty"] != positive(args.qty):
                raise ValueError("在途数量须覆盖整个槽位")
            set_slot(conn, did, name, "in_transit", "in_transit", transit_note=args.notes)
        else:
            order(conn, name, args.qty, note=args.notes)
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
            status = acquire(conn, deck(conn, did), name, q, args.source)
        update(conn, "deck_cards", dict(physical_status=status), "deck_id=? AND en_name=?", (did, name))
        update(conn, "decks", dict(updated_at=now()), "deck_id=?", (did,))
    elif command == "arrive":
        add_binder(conn, name, q, source="在途到货", notes=r["note"])
    update(conn, "in_transit_items", dict(status="arrived" if command == "arrive" else "cancelled", updated_at=now()),
           "id=?", (r["id"],))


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
    sources = owner_sources(conn, args, slots) if owner else {}
    fields = {k: getattr(args, k) if getattr(args, k) is not None else src[k]
              for k in ("colors", "bracket", "group_tag", "notes_markdown")}
    put(conn, "decks", dict(**fields, deck_id=did, title=title, author=author, is_owner_deck=owner,
        short_name=(args.short_name or title).strip(), binder_short_label=(args.binder_short_label or label).strip(),
        note_filename=note, repo_txt_file=filename(f"{did}_{safe_stem(title)}.txt", ".txt"),
        deck_layout_mode=src["deck_layout_mode"], num_commanders=src["num_commanders"],
        binder_section_order=next_position(conn) if owner else None, updated_at=now()))
    target = deck(conn, did)
    for s in slots:
        name = s["en_name"]
        status = acquire(conn, target, name, s["qty"], sources[name]) if owner else "untracked"
        put(conn, "deck_cards", {**s, "deck_id": did, "physical_status": status})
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
            release(conn, d, s, s["qty"], dest, args.reason)
        update(conn, "deck_cards", dict(physical_status="untracked"), "deck_id=?", (did,))
        fields.update(is_owner_deck=0, binder_section_order=None)
    if taking:
        sources = owner_sources(conn, args, slots)
        fields.update(is_owner_deck=1, binder_section_order=next_position(conn))
    if not fields:
        raise ValueError("请指定要更新的元数据")
    update(conn, "decks", dict(**fields, updated_at=now()), "deck_id=?", (did,))
    target = deck(conn, did)
    if releasing:
        conn.execute("DELETE FROM meta WHERE key=?", ("binder_order:"+did,))
    if taking:
        for s in slots:
            status = acquire(conn, target, s["en_name"], s["qty"], sources[s["en_name"]])
            update(conn, "deck_cards", dict(physical_status=status), "deck_id=? AND en_name=? AND role=?",
                   (did, s["en_name"], s["role"]))
    args.preserve_binder_date = not (was_owner or owner)
    return {k: target[k] for k in ("deck_id", "title", "author", "is_owner_deck")}


def deck_import(conn, args):
    from .deck_input import apply_metadata, metadata_classification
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
    list_names = [n for n, _, _ in args.list_entries]

    def resolve_import(aliases):
        def import_name(name):
            return aliases.get(name.strip().casefold(), name)

        # Active catalog rows stay read-only, including when register would fill missing fields.
        entries = []
        for raw_name, qty, head in args.list_entries:
            name = resolve(conn, import_name(raw_name), allow_new=True)
            if name.casefold() not in aliases:
                catalog(conn, name)
            entries.append((name, qty, head))
        commanders = [resolve(conn, import_name(n)) for n in args.commander] or [n for n, _, head in entries if head]
        if not commanders:
            commanders = [n for n, _, _ in entries[-args.commanders:]]
        names = {n for n, _, _ in entries}
        if len(set(commanders)) != len(commanders) or not 1 <= len(commanders) <= 2 or not set(commanders) <= names:
            raise ValueError("主将必须在牌表内且为一至两张不同的牌")
        slot_notes = {resolve(conn, import_name(name)): normalize_slot_note(value)
                      for name, value in args.raw_slot_notes.items()}
        if len(slot_notes) != len(args.raw_slot_notes):
            raise ValueError("slot-notes-json 中多个名称对应同一槽位")
        if not slot_notes.keys() <= names:
            raise ValueError("slot-notes-json 含牌表以外的牌名")
        raw_sources = {import_name(n): source for n, source in args.sources.items()}
        if len(raw_sources) != len(args.sources):
            raise ValueError("source-json 中多个名称对应同一槽位")
        sources = resolve_sources(conn, raw_sources, names, args.default_source, owner)
        return entries, commanders, slot_notes, sources

    aliases = apply_metadata(conn, args.metadata, list_names, preserve_existing_decks=owner)
    entries, commanders, slot_notes, sources = resolve_import(aliases)
    if owner and not all(v == "unowned" for v in sources.values()):
        aliases = apply_metadata(conn, args.metadata, list_names, preserve_existing_decks=False)
        entries, commanders, slot_notes, sources = resolve_import(aliases)
    args.commanders = len(commanders)
    position = next_position(conn)
    put(conn, "decks", dict(deck_id=did, title=title, short_name=short, note_filename=note,
        repo_txt_file=file, author=args.author, is_owner_deck=int(owner), num_commanders=args.commanders, colors=args.colors,
        bracket=args.bracket, group_tag=args.group_tag, binder_section_order=position if owner else None,
        binder_short_label=short if did.startswith("dk_") else label, notes_markdown=args.notes or "", updated_at=now()))
    quantities = {}
    for name, q, _ in entries:
        quantities[name] = quantities.get(name, 0) + q
    d = deck(conn, did)
    active_metadata = {}
    for record in args.metadata:
        key = (record.get("name") or record["en_name"]).casefold()
        if key in aliases:
            active_metadata[aliases[key]] = record
    for name, q in quantities.items():
        role = "commander" if name in commanders else "main"
        c = card(conn, name)
        if name in active_metadata:
            record = active_metadata[name]
            _, category = metadata_classification(record)
            c["primary_category"] = c["primary_category"] or category
            identity = normalize_color_identity(record.get("color_identity"))
            c["color_identity"] = c["color_identity"] or identity
        if hasattr(args, "metadata_snapshot") and (not c["primary_category"] or not c["color_identity"]):
            raise ValueError(f"{name} 尚缺分类或标识色，请检查元数据快照")
        cat = "主将" if role == "commander" else category_for(conn, c)
        status = acquire(conn, d, name, q, sources[name])
        put(conn, "deck_cards", dict(deck_id=did, en_name=name, qty=q, role=role, note_section_label=cat,
            binder_section_label=cat, physical_status=status, note=slot_notes.get(name, "")))
    result = {"deck_id": did}
    if auto and args.dry_run:
        result["preview_deck_id_ephemeral"] = True
    if hasattr(args, "metadata_snapshot"):
        result["metadata_snapshot"] = args.metadata_snapshot
    if not args.colors:
        result["color_hint"] = "色组未填，可用 deck meta --colors 补充"
        result["commander_color_identity"] = {n: card(conn, n)["color_identity"] for n in commanders}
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
        src = args.source or {"genuine": "binder", "proxy": "idle_proxy",
                              "in_transit": "in_transit", "unowned": "unowned"}[args.status]
        if args.consume_binder and src != "binder":
            raise ValueError("--consume-binder 与来源冲突")
        return set_slot(conn, args.deck_id, resolve(conn, args.card), args.status, src, args.reason,
                        slot_note=args.slot_note, collector_number=args.collector_number)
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
            add_binder(conn, name, qty.rstrip("+"), s.get("bucket", args.bucket), s.get("source", args.source),
                       s.get("notes", args.notes), verified, s.get(
                           "qty_at_least", qty.endswith("+")), args.merge_mode,
                       s.get("cost_or_color", args.cost), replace=command == "binder set",
                       collector_number=s.get("collector_number", args.collector_number))
        return
    if command in ("precon add", "proxy add"):
        name = register(conn, args.card, bucket=getattr(args, "bucket", ""),
                        color_identity=getattr(args, "color_identity", None))
    else:
        name = resolve(conn, args.card)
    if command == "binder remove":
        return consume(conn, "binder_items", name, args.qty)
    if command == "proxy add":
        return add_proxy(conn, name, args.qty, args.notes)
    if command == "proxy remove":
        return consume(conn, "idle_proxies", name, args.qty)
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
        return add_binder(conn, name, args.qty, p["bucket"], merge_text(p["precon_sources"], args.source),
                          merge_text(p["notes"], args.notes), args.verified, cost=p["cost_or_color"],
                          collector_number=args.collector_number)
    if command == "precon remove":
        conn.execute("DELETE FROM precon_maybe_items WHERE en_name=?", (name,))
        return
    raise ValueError(command)
