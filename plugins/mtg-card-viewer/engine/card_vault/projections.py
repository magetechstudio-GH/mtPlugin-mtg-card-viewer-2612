"""Build deterministic UTF-8 documents and publish checked file replacements."""
import hashlib
import json
import os
import re
import time
import shutil
from urllib.parse import quote
import sqlite3
import subprocess
import sys
import tempfile
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from . import db, printings, tags as vault_tags
from .config import VaultError, CONFIG_NAME, ROOT, assert_not_redirected, guard_location, BUCKETS, CATEGORIES, filename
from .db import initialized_at, meta, rows
from .formats import frontmatter, read_registry, sections, slot_note_cell, table
from .queries import slots


def yaml_block(original, values, default_tags):
    raw = original or "tags:\n"+"\n".join("  - "+t for t in default_tags)
    for key, value in values.items():
        line = key+": "+json.dumps(value, ensure_ascii=False)
        pattern = rf"^{key}:.*$"
        if re.search(pattern, raw, re.M):
            raw = re.sub(pattern, lambda _: line, raw, flags=re.M)
        else:
            raw += "\n"+line
    return "---\n"+raw+"\n---"


def md_table(headers, records):
    def line(values):
        return "| "+" | ".join(str(v).replace("|", "\\|") for v in values)+" |"
    return "\n".join([line(headers), line(["---"]*len(headers)), *(line(r) for r in records)])


def code_cell(value):
    return f"`{value}`" if value else ""


LANG_LABELS = {"en": "EN", "zhs": "简中", "zht": "繁中", "ja": "日文", "ko": "韩文",
               "de": "德文", "fr": "法文", "it": "意文", "pt": "葡文", "es": "西文",
               "ru": "俄文", "ph": "非瑞克西亚"}
FINISH_LABELS = {"nonfoil": "平", "foil": "闪", "etched": "蚀刻闪", "glossy": "亮面"}


def format_printings_cell(groups, total_qty, fallback_cn=""):
    if not groups:
        return code_cell(fallback_cn)
    cells = []
    numbers = set()
    for r in sorted(groups, key=lambda r: tuple(r[k] for k in ("created_at", *printings.ATTRS))):
        number = f"{r['set_code'].upper()} #{r['collector_number']}"
        numbers.add(number.casefold())
        label = "·".join(filter(None, (LANG_LABELS.get(r["lang"], r["lang"].upper()),
                                      FINISH_LABELS.get(r["finish"], ""))))
        if r["qty"] > 1:
            label = f"({r['qty']}×{label})" if label else f"(×{r['qty']})"
        cells.append(" ".join(filter(None, (code_cell(number), label))))
    if fallback_cn and fallback_cn.casefold() not in numbers and sum(r["qty"] for r in groups) < total_qty:
        cells.append(code_cell(fallback_cn))
    return " / ".join(cells)


def document(parts, *, binder_locations=False):
    text = "\n\n".join(str(p) for p in parts if p).rstrip()+"\n"
    # Leave code spans (including existing collector numbers) and fenced English lists intact.
    front, separator, body = text.partition("\n---\n")
    spans = r"```.*?```|`[^`\n]*`|\]\([^\n)]*\)|https?://[^\s)>]+"
    if binder_locations:
        spans += r"|P\d+-#\d+"
    chunks = re.split(f"({spans})", body, flags=re.S)
    for i in range(0, len(chunks), 2):
        chunks[i] = re.sub(r"#(\d+)", r"`#\1`", chunks[i])
    return front + separator + "".join(chunks)


def english(cards):
    def line(r):
        return f"{r['qty']} {r['en_name']}"
    main = sorted((r for r in cards if r["role"] == "main"), key=lambda r: r["en_name"].casefold())
    return "\n".join(map(line, main))+"\n\n"+"\n".join(line(r) for r in cards if r["role"] == "commander")+"\n"


def status_text(s, label, binder):
    if s == "unowned":
        return f"规划：{label}（未持有）" if binder else "未持有"
    if s == "proxy":
        return f"**在用：{label}（代牌）**"
    if s == "in_transit":
        return f"在用：{label}（在途）"
    return f"在用：{label}" if binder else "正版实体"


def deck_groups(d, cards, binder=True):
    groups = defaultdict(list)
    for r in cards:
        groups[r["binder_section_label" if binder else "note_section_label"]].append(r)
    categories = ("主将", "传记", *CATEGORIES[1:])
    rank = {name: i for i, name in enumerate(categories)}

    def group_key(label):
        base = label.split("（", 1)[0].removeprefix("非传记")
        return rank.get(base, len(rank)), label

    order = sorted(groups, key=group_key)
    headers = ["数量", "中文名", "英文名", "编号", "标识色", "费用", "GC"]
    if d["is_owner_deck"]:
        headers.append("状态" if binder else "实体状态")
    for group in order:
        group_headers = headers.copy()
        with_notes = not binder and any(r["note"] for r in groups[group])
        if with_notes:
            group_headers.append("槽位备注")
        group_rows = groups[group]
        yield f"### {group}（{sum(r['qty'] for r in group_rows)}）"
        records = []
        for r in group_rows:
            code = format_printings_cell(r.get("printings"), r["qty"], r.get("collector_number"))
            row = [r["qty"], r["zh_name"] or "—", f"`{r['en_name']}`", code, code_cell(r["color_identity"]),
                   f"`{r['mana_cost'] or '—'}`",
                   "GC" if r["is_game_changer"] else "—"]
            if d["is_owner_deck"]:
                row.append(status_text(r["physical_status"], d["binder_short_label"], binder))
            if with_notes:
                row.append(slot_note_cell(r["note"]))
            records.append(row)
        yield md_table(group_headers, records)


def md_link(target_path, from_dir, paths=None):
    if not target_path.is_absolute() or not from_dir.is_absolute() or target_path.anchor != from_dir.anchor:
        raise ValueError("链接跨文件系统根目录")
    if paths:
        for path in (target_path, from_dir):
            if not any(path.resolve().is_relative_to(root) for root in (paths.repo, paths.docs)):
                raise ValueError("链接越出项目目录")
    else:
        def project_root(path):
            return next((root for root in (path, *path.parents) if (root / CONFIG_NAME).is_file()), None)
        if project_root(target_path.resolve()) != project_root(from_dir.resolve()):
            raise ValueError("链接跨项目目录")
    rel = Path(os.path.relpath(target_path, from_dir))
    return "/".join(quote(seg, safe="") for seg in rel.parts)


def note_link(paths, note, label=None):
    path = paths.docs / "套牌" / filename(note, ".md")
    label = (path.stem if label is None else label).replace("[", r"\[").replace("]", r"\]")
    return f"[{label}]({md_link(path, paths.docs, paths)})"


def deck_note(conn, d, cards, combos, paths):
    commanders = [r["en_name"] for r in cards if r["role"] == "commander"]
    gc = sorted(r["en_name"] for r in cards if r["is_game_changer"])
    true_lands = sum(r["qty"] for r in cards if r["note_section_label"] == "地牌")
    mdfc = sum(r["qty"] for r in cards if r["is_mdfc"] and r["note_section_label"] != "地牌")
    lands = true_lands+mdfc
    land_text = str(lands)+(f"（含 {mdfc} MDFC）" if mdfc else "")
    title, did, author = d["title"], d["deck_id"], d["author"]
    source = paths.repo/d["repo_txt_file"]
    fields = {k: d[k] for k in ("title", "deck_id", "author", "colors", "bracket")}
    fields.update(commander=" + ".join(commanders), gc_count=len(gc), lands=lands, true_lands=true_lands,
                  mdfc_lands=mdfc, source_repo_file=source.relative_to(paths.repo).as_posix(), updated=d["updated_at"][:10])
    cmds = " + ".join(f"`{n}`" for n in commanders)
    deck_tags = vault_tags.get_tags(conn, "deck", did) if d["is_owner_deck"] else []
    detail_lines = [f"- **作者**：{author}", f"- **主将**：{cmds}", f"- **色组**：{d['colors']}",
                    f"- **强度分档**：{d['bracket']}", f"- **地牌数**：{land_text}",
                    "- **Game Changers（2026-02-09 官方 53 张表）**："
                    + str(len(gc))+" 张"+("（"+"、".join(f"`{n}`" for n in gc)+"）" if gc else "")]
    if deck_tags:
        detail_lines.append(f"- **标签**：{'、'.join(code_cell(t) for t in deck_tags)}")
    details = "\n".join(detail_lines)
    parts = [yaml_block(meta(conn, "yaml:"+did), fields, ["MTG", "EDH", "牌表", "作者/"+author]), "# "+title,
             f"> 返回：[套牌总览](../套牌总览.md) ｜ [我的牌册](../我的牌册.md) ｜ [{source.name}]({md_link(source, paths.docs / '套牌', paths)})",
             "## 基本信息", details, "## 核心思路与备注", d["notes_markdown"]]
    if combos:
        parts.extend([f"## Commander Spellbook 命中组合技（{len(combos)} 条）",
                      "\n".join(f"- [{c['id']}]({c['url']}) "+" + ".join(x["card"] for x in c["uses"]) for c in combos)])
    parts.extend(["## 完整 100 张分类牌表", *deck_groups(d, cards, False), "## 纯英文牌表（可直接复制导入 Moxfield / 模拟器）",
                  "```text\n"+english(cards)+"```"])
    overview = [did]+([] if d["is_owner_deck"] else [author])+[
        note_link(paths, d["note_filename"], d["title"]), cmds, d["colors"], d["bracket"], len(gc), land_text, len(combos)]
    return document(parts), overview


def inventory_sections(conn, offset, named):
    def load(table, order):
        return rows(conn, f"SELECT i.*,c.zh_name,c.color_identity,c.is_game_changer FROM {table} i JOIN cards c USING(en_name) ORDER BY {order}")
    binder = load("binder_items", "sort_order,i.en_name")
    precon = load("precon_maybe_items", "i.en_name")

    locations = defaultdict(list)
    entry_tags_map = vault_tags.get_tags_map(conn, "entry")
    pool_card_tags = defaultdict(list)
    if named:
        entry_rows = rows(conn, """SELECT e.entry_id,e.binder_id,b.name,e.page,e.pocket,e.en_name,e.qty
            FROM binder_entries e LEFT JOIN binders b USING(binder_id)
            ORDER BY e.binder_id IS NULL,b.sort_order,e.binder_id,e.page,e.pocket,e.slot_order,e.entry_id""")
        occupied = defaultdict(set)
        quantities = defaultdict(int)
        cell_groups = {}
        cell_order = []
        for entry in entry_rows:
            bid = entry["binder_id"]
            if bid is not None:
                occupied[bid].add((entry["page"], entry["pocket"]))
            quantities[bid] += entry["qty"]
            cell_key = (bid, entry["name"], entry["page"], entry["pocket"], entry["en_name"])
            if cell_key not in cell_groups:
                cell_groups[cell_key] = {}
                cell_order.append(cell_key)
            tag_tuple = tuple(entry_tags_map.get(entry["entry_id"], ()))
            cell_groups[cell_key][tag_tuple] = cell_groups[cell_key].get(tag_tuple, 0) + entry["qty"]
        for bid, b_name, page, pocket, en_name in cell_order:
            label = "未入册" if bid is None else f"{b_name} P{page}-#{pocket}"
            for tag_tuple, qty in cell_groups[(bid, b_name, page, pocket, en_name)].items():
                piece = f"{label} ×{qty}"
                if tag_tuple:
                    piece += f"（{'、'.join(tag_tuple)}）"
                locations[en_name].append(piece)
    else:
        for entry in rows(conn, "SELECT entry_id,en_name FROM binder_entries ORDER BY slot_order,entry_id"):
            for tag in entry_tags_map.get(entry["entry_id"], ()):
                if tag not in pool_card_tags[entry["en_name"]]:
                    pool_card_tags[entry["en_name"]].append(tag)

    def display(r):
        return [r.get("display_zh_override") or r["zh_name"] or "—", f"`{r['en_name']}`",
                code_cell(r["color_identity"]), r["cost_or_color"],
                "**GC**" if r["is_game_changer"] else "—"]

    def bucket_tables(items, stock):
        for bucket in BUCKETS:
            found = [r for r in items if r["bucket"] == bucket]
            yield f"### {bucket}（{len(found)}）"
            if stock:
                headers = ["数量", "中文名", "英文名", "编号", "标识色", "费用/色组", "GC", "来源", "备注"]
                explicit = any(bool(r["qty_verified"]) != (
                    "待核" not in r["source"] and not r["qty_at_least"]) for r in found)
                if explicit:
                    headers.append("张数核验")
                if named:
                    headers.append("位置")
                with_tags = not named and any(pool_card_tags.get(r["en_name"]) for r in found)
                if with_tags:
                    headers.append("标签")
                records = []
                for r in found:
                    zh, en, ci, cost, gc = display(r)
                    code = format_printings_cell(printings.allocations(conn, "binder", r["en_name"]),
                                                 r["qty"], r["collector_number"])
                    record = [str(r["qty"])+("+" if r["qty_at_least"] else ""),
                              zh, en, code, ci, cost, gc, r["source"], r["notes"]]
                    if explicit:
                        record.append("已核" if r["qty_verified"] else "待核")
                    if named:
                        record.append(" / ".join(locations[r["en_name"]]))
                    if with_tags:
                        record.append(" ".join(code_cell(t) for t in pool_card_tags.get(r["en_name"], ())))
                    records.append(record)
                yield md_table(headers, records)
            else:
                yield md_table(["预组出处", "中文名", "英文名", "标识色", "费用/色组", "GC", "备注"],
                               [[r["precon_sources"], *display(r), r["notes"]] for r in found])
    yield f"## {number(offset+1)}、卡本现货（共 {len(binder)} 种）"
    if named:
        binder_tags = vault_tags.get_tags_map(conn, "binder", [b["binder_id"] for b in named])
        any_binder_tags = any(binder_tags.get(b["binder_id"]) for b in named)
        directory = []
        for b in named:
            bid = b["binder_id"]
            size = b["page_rows"] * b["page_cols"] * b["pages"]
            tag_cell = " ".join(code_cell(t) for t in binder_tags.get(bid, ()))
            directory.append([b["name"], *([tag_cell] if any_binder_tags else []),
                              f"{b['page_rows']}×{b['page_cols']}，{b['pages']} 页",
                              f"{len(occupied[bid])}/{size}", quantities[bid], b["notes"]])
        if quantities[None]:
            directory.append(["未入册牌仓", *([""] if any_binder_tags else []), "—", "—", quantities[None], ""])
        yield "### 牌册目录"
        yield md_table(["牌册", *(["标签"] if any_binder_tags else []), "规格", "格位占用", "张数", "备注"], directory)
    yield from bucket_tables(binder, True)
    yield f"## {number(offset+2)}、在途备忘"
    orders = rows(
        conn, "SELECT i.*,c.zh_name,c.color_identity FROM in_transit_items i JOIN cards c USING(en_name) WHERE status='ordered' ORDER BY id")
    headers = ["数量", "中文名", "英文名", "标识色", "目标套牌", "状态", "备注"]
    transit_versions = dict(conn.execute("SELECT en_name,sum(qty) FROM item_printings WHERE location='transit' GROUP BY en_name"))
    show_versions = bool(transit_versions)
    if show_versions:
        headers.append("版本")
    records = []
    for r in orders:
        name = r["en_name"]
        record = [r["qty"], r["zh_name"] or "—", f"`{r['en_name']}`", code_cell(r["color_identity"]),
                  r["target_deck_id"] or "", f"**{r['status_label']}**", r["note"]]
        if show_versions:
            cell = ""
            if not r["target_deck_id"] and transit_versions.pop(name, None):
                cell = "未绑定合计 " + format_printings_cell(printings.allocations(conn, "transit", name),
                                                     printings.capacity(conn, "transit", name))
            record.append(cell)
        records.append(record)
    yield md_table(headers, records) if orders else "当前无在途单卡"
    yield f"## {number(offset+3)}、预组「可能存在」清单（共 {len(precon)} 种）"
    yield meta(conn, "precon_intro")
    yield from bucket_tables(precon, False)
    proxies = load("idle_proxies", "sort_order,i.en_name")
    yield f"## {number(offset+4)}、闲置代牌清单（共 {sum(r['qty'] for r in proxies)} 张｜与正版现货分列）"
    headers = ["数量", "中文名", "英文名", "标识色", "费用/色组", "GC", "状态", "备注"]
    records = [[r["qty"], *display(r), r["status_label"], r["notes"]] for r in proxies]
    if conn.execute("SELECT 1 FROM item_printings WHERE location='proxy' LIMIT 1").fetchone():
        headers.append("版本")
        for record, r in zip(records, proxies):
            record.append(format_printings_cell(printings.allocations(conn, "proxy", r["en_name"]), r["qty"]))
    yield md_table(headers, records)


def number(n):
    return "一二三四五六七八九十"[n-1] if 1 <= n <= 10 else str(n)


def render(conn, paths, tactics=None, target="all"):
    result = {}
    owners = []
    overview = {0: [], 1: []}
    decks = rows(conn, "SELECT * FROM decks ORDER BY deck_id")
    date = meta(conn, "updated_date") or initialized_at(conn)[:10]
    for d in decks:
        file = filename(d["repo_txt_file"], ".txt")
        cards = slots(conn, d["deck_id"])
        if target != "docs":
            result[paths.repo/file] = english(cards)
        if target == "repo":
            continue
        note = filename(d["note_filename"], ".md")
        path = paths.repo/"tactics"/(Path(file).stem+".tactics.json")
        db.state_key(path, paths)
        raw = (tactics or {}).get(path)
        if raw is None and path.exists():
            raw = path.read_bytes()
        combos = json.loads(raw)["spellbook_combos"] if raw else []
        text, row = deck_note(conn, d, cards, combos, paths)
        result[paths.docs/"套牌"/note] = text
        overview[d["is_owner_deck"]].append(row)
        if d["is_owner_deck"]:
            owners.append((d, cards))
    if target != "docs":
        source = meta(conn, "registry_source")
        registry, node = read_registry(source)
        fields = ("repo_txt_file", "short_name", "author", "num_commanders", "group_tag")
        new_registry = [tuple(d[k] for k in fields) for d in decks]
        if new_registry != list(map(tuple, registry)):
            lines = source.splitlines(keepends=True)
            literal = "[\n"+"".join("    ("+", ".join(json.dumps(v, ensure_ascii=False)
                                    for v in r)+"),\n" for r in new_registry)+"]"
            start = lines[node.lineno-1].encode()[:node.col_offset].decode()
            end = lines[node.end_lineno-1].encode()[node.end_col_offset:].decode()
            source = "".join(lines[:node.lineno-1])+start+literal+end+"".join(lines[node.end_lineno:])
        result[paths.repo/"deck_lists.py"] = source
    if target == "repo":
        return {path: value.encode() for path, value in result.items()}
    title = f"MTG 指挥官套牌总览（共 {len(decks)} 套）"
    parts = [yaml_block(meta(conn, "overview_yaml"), dict(title=title, updated=date), ["MTG", "EDH", "牌表", "MOC"]),
             "# "+title, "> 实体牌册与现货见 [我的牌册](我的牌册.md)。"]
    for owner, label in ((1, "一、本人名下在组套牌"), (0, "二、牌友套牌")):
        parts.extend([f"## {label}（{len(overview[owner])} 套）", md_table(["编号"]+([] if owner else ["作者"]) +
                     ["套牌笔记", "主将", "色组", "强度分档", "GC 数", "地牌数", "Spellbook 组合"], overview[owner])])
    parts.extend(["## 三、快捷入口", meta(conn, "overview_links")])
    result[paths.docs/"套牌总览.md"] = document(parts)
    owners.sort(key=lambda entry: entry[0]["binder_section_order"])
    summaries = []
    body = []
    for i, (d, cards) in enumerate(owners, 1):
        original_order = json.loads(meta(conn, "binder_order:"+d["deck_id"], "[]"))
        rank = {name: i for i, name in enumerate(original_order)}
        cards = sorted(cards, key=lambda r: rank.get(r["en_name"], len(rank)))

        def total(predicate):
            return sum(r["qty"] for r in cards if predicate(r))
        gc = total(lambda r: r["is_game_changer"])
        proxies = total(lambda r: r["physical_status"] == "proxy")
        orders = total(lambda r: r["physical_status"] == "in_transit")
        unowned = total(lambda r: r["physical_status"] == "unowned")
        count = total(lambda r: True)
        heading = "规划" if unowned and unowned == count else "在用"
        summaries.append(f"{d['binder_short_label']} {proxies} 张代牌、{orders} 张在途")
        summary = f"{gc} GC｜{proxies} 张代牌｜{orders} 张在途"
        if unowned:
            summaries[-1] += f"、{unowned} 张未持有"
            summary += f"｜{unowned} 张未持有"
        if d["deck_layout_mode"] == "garnet_saga":
            sagas = total(lambda r: r["is_saga"])
            enchant = total(lambda r: r["is_enchantment"] or r["is_saga"] or r["note_section_label"] == "结界")
            summary = f"{sagas} 传记 / {enchant} 结界 / "+summary
        body.extend([f"## {number(i)}、{heading}：{note_link(paths, d['note_filename'], d['title'])}（共 {count} 张｜{summary}）",
                     "牌册备注（保留记录时的状态）" if d["binder_intro_note"] else "", d["binder_intro_note"], *deck_groups(d, cards, True)])
    raw = meta(conn, "binder_yaml")
    title = frontmatter("---\n"+raw+"\n---")[1]["title"]
    named = rows(conn, "SELECT * FROM binders ORDER BY sort_order,binder_id")
    result[paths.docs/"我的牌册.md"] = document([yaml_block(raw, dict(updated=meta(conn, "binder_updated_date", date)), ["MTG", "EDH", "牌册"]), "# "+title,
                                           f"> [套牌总览](套牌总览.md) · 本人在组 {len(owners)} 套，共 {sum(r['qty'] for _, cs in owners for r in cs)} 张。"
                                            + "；".join(summaries), *body, *inventory_sections(conn, len(owners), named)],
                                           binder_locations=bool(named))
    return {path: value.encode() for path, value in result.items()}


def tactics_outputs(paths, outputs, files, *, offline=False):
    if not files:
        return {}
    with tempfile.TemporaryDirectory(prefix="mtg-tactics-") as temp:
        root = Path(temp)
        for src in (paths.repo/"tactics").glob("*"):
            if src.suffix in (".md", ".json", ".txt"):
                db.state_key(src, paths)
                (root/"tactics").mkdir(exist_ok=True)
                shutil.copyfile(src, root/"tactics"/src.name)
        for path, data in outputs.items():
            if path.parent == paths.repo and data is not None:
                (root/path.name).write_bytes(data)
        options = ["--rebuild-local"] if offline else []
        call = subprocess.run([sys.executable, "-B", str(ROOT/"sync_spellbook_tactics.py"), *options, *files],
                              cwd=root, capture_output=True, text=True)
        if call.returncode:
            raise ValueError("战术同步失败 "+call.stderr[-2000:])
        names = ["index.json"]+[Path(f).stem+s for f in files for s in (".tactics.json", ".tactics.md")]
        return {paths.repo/"tactics"/n: (root/"tactics"/n).read_bytes() for n in names}


def digest(data):
    return hashlib.sha256(data).hexdigest() if data is not None else None


DIRECTORY_MARKER = b"directory\0"


def disk(path):
    if path.is_dir():
        return DIRECTORY_MARKER
    return path.read_bytes() if path.exists() else None


def changes(conn, paths, outputs, force=False, check=False, check_unrendered=True, *, read_file=disk):
    result = {}
    issues = []
    tracked = db.load_state(conn, paths)
    seen = {db.state_key(path, paths).casefold(): path for path in tracked}
    for path, desired in outputs.items():
        key = db.state_key(path, paths).casefold()
        if seen.setdefault(key, path) != path:
            raise ValueError(f"投影文件名冲突 {path}")
        actual = read_file(path)
        drift = digest(actual) != tracked.get(path)
        if drift:
            issues.append({"code": "EXTERNAL_DRIFT", "path": str(path)})
        if desired != actual:
            result[path] = (actual, desired)
            if check and not drift:
                issues.append({"code": "PROJECTION_DIFF", "path": str(path)})
    if check and check_unrendered:
        for path in tracked.keys() - outputs.keys():
            if digest(read_file(path)) != tracked[path]:
                issues.append({"code": "EXTERNAL_DRIFT", "path": str(path)})
    if issues and not (force or check):
        raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(Path(issues[0]["path"]), paths))
    return result, issues


def atomic(path, data, *, temp=None):
    guard_location(path)
    if data is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    if temp is None:
        f = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
        temp = Path(f.name)
    else:
        f = os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb")
    try:
        with f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if path.exists():
            os.chmod(temp, path.stat().st_mode & 0o777)
        for attempt in range(5):
            try:
                os.replace(temp, path)
                break
            except PermissionError:
                if os.name != "nt" or attempt == 4:
                    raise
                time.sleep(.025 * 2**attempt)
    finally:
        temp.unlink(missing_ok=True)


def read_manifest(folder):
    raw = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    assert_not_redirected(folder, "备份清单与当前库不匹配")
    if (not isinstance(raw, dict) or raw.get("schema") != 2
            or raw.get("database_key") != "self" or not isinstance(raw.get("files"), list)
            or not folder.name.endswith("_" + raw["tx_id"])):
        raise ValueError("备份清单与当前库不匹配")
    return raw


def rollback_pending_entries(entries, paths, *, allow_restored=True):
    # A concurrent external edit between the digest check and the restore is unprotected.
    for path, old, after in reversed(entries):
        actual = disk(path)
        if allow_restored and actual == old:
            continue
        if digest(actual) != after:
            raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, paths))
        atomic(path, old)


def manifest(folder, vault_id):
    raw = read_manifest(folder)
    if raw.get("vault_id") != vault_id:
        raise ValueError("备份清单与当前库不匹配")
    return raw


def backups(paths, vault_id):
    matched = []
    for folder in paths.backups.glob("*"):
        try:
            manifest(folder, vault_id)
        except (ValueError, OSError, KeyError, TypeError) as exc:
            if (folder/"pending").exists():
                raise ValueError(f"孤立 pending {folder.name}: {exc}") from exc
            continue
        matched.append(folder)
    return sorted(matched, key=lambda p: (p/"manifest.json").stat().st_mtime_ns, reverse=True)


def init_destination(paths):
    return dict(database=str(paths.db), docs=str(paths.docs), repo=str(paths.repo))


def init_temp(path, tx, index):
    return path.with_name(f".mtg-init-{tx}-{index}.tmp")


def backup(paths, before, tx, changes, *, init_temps=None):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    folder = paths.backups/(stamp+"_"+tx)
    folder.mkdir(parents=True)
    with closing(sqlite3.connect(folder/"vault.sqlite3")) as copy:
        before.backup(copy)
    files = []
    for i, (path, (old, new)) in enumerate(changes.items()):
        save = f"files/{i}/{path.name}"
        if old is not None:
            dest = folder/save
            dest.parent.mkdir(parents=True)
            dest.write_bytes(old)
        files.append(dict(key=db.state_key(path, paths), copy=save if old is not None else None, after=digest(new)))
        if init_temps is not None:
            files[-1]["temp"] = db.state_key(init_temps[path], paths) if path in init_temps else None
    record = dict(schema=2, database_key="self", vault_id=meta(before, "vault_id"), tx_id=tx, files=files)
    if init_temps is not None:
        record.update(operation="init", init_destination=init_destination(paths))
    (folder/"manifest.json").write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    return folder


def audit_links(conn, paths, outputs):
    warnings = []
    errors = []
    legacy = re.compile(r"\[\[|file:///")
    def examine(value, field, findings):
        if legacy.search(value):
            findings.append({"code": "LEGACY_LINK", "field": field})

    for key, value in conn.execute("SELECT key,value FROM meta"):
        if key in ("binder_yaml", "overview_yaml", "precon_intro", "overview_links") or key.startswith("yaml:"):
            examine(value, key, warnings)
    for deck in rows(conn, "SELECT * FROM decks"):
        for key in ("notes_markdown", "binder_intro_note"):
            examine(deck[key], deck["deck_id"]+"."+key, warnings)
    for path, content in outputs.items():
        if content is None or path.suffix != ".md" or not path.is_relative_to(paths.docs):
            continue
        text = content.decode("utf-8")
        _, fields = frontmatter(text)
        preamble = re.split(r"^## ", text.split("\n---\n", 1)[1], maxsplit=1, flags=re.M)[0]
        for line in preamble.splitlines():
            if line.startswith(">"):
                examine(line, path.name + ".navigation", errors)
        if path.parent == paths.docs/"套牌":
            examine(fields.get("source_repo_file", ""), path.name + ".source_repo_file", errors)
        elif path.name == "我的牌册.md":
            for heading, _ in sections(text, 2):
                if "、在用：" in heading or "、规划：" in heading:
                    examine(heading, path.name + ".deck_heading", errors)
        elif path.name == "套牌总览.md":
            for heading, body in sections(text, 2):
                if "快捷入口" not in heading:
                    for row in table(body):
                        examine(row["套牌笔记"], path.name + ".deck_link", errors)
    for table_name, cols in (("deck_cards", ("note",)), ("binder_items", ("notes", "source")),
                        ("idle_proxies", ("notes",)), ("precon_maybe_items", ("notes", "precon_sources")),
                        ("in_transit_items", ("note",))):
        for row in rows(conn, f"SELECT {','.join(cols)} FROM {table_name}"):
            for key, value in row.items():
                examine(value, table_name+"."+key, warnings)
    return errors, warnings
