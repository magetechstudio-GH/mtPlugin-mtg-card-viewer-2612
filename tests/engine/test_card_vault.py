"""CLI acceptance tests. Optional real corpus inputs are always copied before use."""
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

if os.name != "nt":
    import fcntl
from collections import Counter
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ENGINE_ROOT = Path(__file__).resolve().parents[2] / "plugins/mtg-card-viewer/engine"
sys.path.insert(0, str(ENGINE_ROOT))

from card_vault import cli, formats, projections
from card_vault.colors import fetch_scryfall_colors, normalize_color_identity
from card_vault.config import GC, Paths, USER_AGENT
from card_vault.db import connect, initialize, now, put, save_state, set_meta, snapshot
from card_vault.invariants import validate_all

ROOT = ENGINE_ROOT
ENTRY = ROOT/"mtg_cards.py"
SLOT_LINE_BREAKS = ("\n", "\r", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029")


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def table(headers, records):
    return "\n".join("| "+" | ".join(map(str, row))+" |" for row in (headers, ["---"]*len(headers), *records))


def section(label, headers, records):
    return "### "+label+"（"+str(len(records))+"）\n"+table(headers, records)


def fixture(obs, repo):
    owner = [
        ("主将", 1, "Captain", "在用：测试"),
        ("生物", 1, "Alpha", "在用：测试"),
        ("神器", 1, "Chrome Mox", "**在用：测试（代牌）**"),
        ("结界", 1, "Darksteel Mutation", "在用：测试（在途）"),
        ("地牌", 96, "Forest", "在用：测试"),
    ]
    friend = [("主将", 1, "Partner A", ""), ("主将", 1, "Partner B", ""), ("地牌", 98, "Forest", "")]
    note_names = []
    inventory = []
    registry = []
    head = ["数量", "中文名", "英文名", "费用", "GC"]
    yaml = "---\ntitle: 牌册\ncreated: 2026-12-07\nupdated: 2026-12-07\ntags:\n  - MTG\nrepo: local\n---\n"
    for did, own, entries in (("01", True, owner), ("14", False, friend)):
        title = did+(" 测试" if own else " 双将")
        author = "本人" if own else "牌友"
        file = did+"_test.txt"
        registry.append((file, did, author, 1 if own else 2, "4级"))
        note_names.append((did, title))
        groups = {}
        for category, q, name, state in entries:
            groups.setdefault(category, []).append(
                [q, name+"*", f"`{name}`", "`—`", "—"]+([state] if own else []))
        sections = [section(k, head+(["实体状态"] if own else []), v) for k, v in groups.items()]
        if own:
            inventory = ["## 一、在用：[[01 测试]]", " > 人工导语".lstrip(), *(s.replace("实体状态", "状态")
                                                                    for s in sections)]
        listing = "\n".join(f"{q} {n}" for k, q, n, _ in entries if k != "主将")+"\n\n"+"\n".join(
            f"{q} {n}" for k, q, n, _ in entries if k == "主将")+"\n"
        write(repo/file, listing)
        write(obs/"套牌"/(title+".md"), "\n\n".join([
            f'---\ntitle: "{title}"\ndeck_id: "{did}"\nauthor: "{author}"\ncolors: "G"\nbracket: "4"\ntags:\n  - 保留\n---',
            "## 核心思路与备注", "一段人工记录。\n\n- 第二段，含 `#123`。",
            "## 完整 100 张分类牌表", *sections, "## 纯英文牌表", "```text\n"+listing+"```"]))
    write(repo/"deck_lists.py", '"""保留模块原文。"""\nDECK_REGISTRY = '+repr(registry)+'\n# 尾注\n')
    write(repo/"deck_names/card_names_zh.tsv",
          "英文牌名\t显示牌名\t语言\tScryfall 中文印次\t核验状态\t套牌编号\nAlpha\t低优先级\tzhs\tURI\t已核\t01\n")
    write(obs/"套牌总览.md", yaml+table(["编号", "套牌笔记", "色组", "强度分档"],
          [[i, "[["+t+"]]", "G", "4"] for i, t in note_names]))
    stock_headers = ["数量", "中文名", "英文名", "费用/色组", "GC", "来源", "备注"]
    stock = [[2, "新生物*", "`Beta`", "`{G}`", "—", "已核", "生物；扩画"],
             ["2+", "伊捷护符", "`Izzet Charm`", "`{U}{R}`", "—", "待核张数", "瞬间"],
             [1, "大学院废墟（`Kitezh, Sunken City`）", "`Academy Ruins`", "无色", "—", "已核", "皮肤"]]
    precon = section("绿色", ["预组出处", "中文名", "英文名", "费用/色组", "GC", "备注"], [
        ["旧预组", "旧译名", "`Alpha`", "G", "—", "生物"], ["预组 A", "可能牌", "`Maybe`", "G", "—", "生物"]])
    write(obs/"我的牌册.md", "\n\n".join([yaml, *inventory, "## 六、卡本现货",
                                      section("绿色", stock_headers, stock[:1]), section(
                                          "多色", stock_headers, stock[1:2]), section("地牌", stock_headers, stock[2:]),
                                      "## 七、在途备忘", table(["中文名", "英文名", "状态", "备注"], [
                                          ["玄铁异变", "`Darksteel Mutation`", "**在途（已购）**", "已计入测试"]]),
                                      "## 八、预组可能存在", precon, "## 九、闲置代牌清单", table(["数量", "中文名", "英文名", "费用/色组", "GC", "状态", "备注"],
                                                                                  [[1, "古墓", "`Ancient Tomb`", "无色", "GC", "闲置代牌", "原有备注"]])]))
    write(repo/"tactics/01_test.tactics.json", json.dumps({"spellbook_combos": [
        {"id": "1-2", "url": "https://example.test/combo/1-2", "uses": [{"card": "Alpha"}]}]}))


def tree(root):
    return {str(f.relative_to(root)): hashlib.sha256(f.read_bytes()).hexdigest() for f in root.rglob("*") if f.is_file()}



def seed_vault(db_path, docs_dir, repo_dir):
    db_path.parent.mkdir(parents=True, exist_ok=True)
    docs_dir.mkdir(parents=True, exist_ok=True)
    (docs_dir / "套牌").mkdir(parents=True, exist_ok=True)
    repo_dir.mkdir(parents=True, exist_ok=True)
    write(repo_dir / "tactics/01_test.tactics.json", json.dumps({"spellbook_combos": [
        {"id": "1-2", "url": "https://example.test/combo/1-2", "uses": [{"card": "Alpha"}]}]}))
    ts = now()
    registry = [("01_test.txt", "01", "本人", 1, "4级"), ("14_test.txt", "14", "牌友", 2, "4级")]
    with closing(connect(db_path)) as conn:
        initialize(conn)
        conn.execute("PRAGMA journal_mode=WAL")
        for key, value in {
            "initialized_at": ts,
            "updated_date": "2026-12-07",
            "binder_updated_date": "2026-12-07",
            "binder_yaml": "title: 牌册\ncreated: 2026-12-07\nupdated: 2026-12-07\ntags:\n  - MTG\nrepo: local",
            "overview_yaml": "title: 牌册\ncreated: 2026-12-07\nupdated: 2026-12-07\ntags:\n  - MTG\nrepo: local",
            "overview_links": "- [我的牌册](我的牌册.md)",
            "precon_intro": "",
            "registry_source": '"""保留模块原文。"""\nDECK_REGISTRY = ' + repr(registry) + '\n# 尾注\n',
            "yaml:01": 'title: "01 测试"\ndeck_id: "01"\nauthor: "本人"\ncolors: "G"\nbracket: "4"\ntags:\n  - 保留',
            "yaml:14": 'title: "14 双将"\ndeck_id: "14"\nauthor: "牌友"\ncolors: "G"\nbracket: "4"\ntags:\n  - 保留',
        }.items():
            set_meta(conn, key, value)
        cards = [
            ("Captain", "Captain*", "—", "主将", "绿色", 0, 0),
            ("Alpha", "Alpha*", "—", "生物", "绿色", 0, 0),
            ("Chrome Mox", "Chrome Mox*", "—", "神器", "神器与无色", 0, 1),
            ("Darksteel Mutation", "Darksteel Mutation*", "—", "结界", "白色", 0, 0),
            ("Forest", "Forest*", "—", "地牌", "地牌", 1, 0),
            ("Partner A", "Partner A*", "—", "主将", "蓝色", 0, 0),
            ("Partner B", "Partner B*", "—", "主将", "绿色", 0, 0),
            ("Beta", "新生物*", "{G}", "生物", "绿色", 0, 0),
            ("Izzet Charm", "伊捷护符", "{U}{R}", "瞬间与法术", "多色", 0, 0),
            ("Academy Ruins", "大学院废墟", "", "地牌", "地牌", 0, 0),
            ("Maybe", "可能牌", "", "生物", "绿色", 0, 0),
            ("Ancient Tomb", "古墓", "", "地牌", "地牌", 0, 1),
        ]
        for en, zh, cost, cat, bucket, basic, gc in cards:
            put(conn, "cards", dict(
                en_name=en, zh_name=zh, mana_cost=cost, color_identity="",
                primary_category=cat, binder_bucket=bucket, is_mdfc=0,
                is_enchantment=int(cat == "结界"), is_saga=0, is_basic_land=basic,
                is_game_changer=gc, scryfall_uri="", updated_at=ts,
            ))
        put(conn, "decks", dict(
            deck_id="01", title="01 测试", short_name="测试", note_filename="01 测试.md",
            repo_txt_file="01_test.txt", author="本人", is_owner_deck=1, num_commanders=1,
            colors="G", bracket="4", group_tag="4级", binder_section_order=1,
            binder_short_label="测试", binder_intro_note="> 人工导语",
            notes_markdown="一段人工记录。\n\n- 第二段，含 `#123`。",
            deck_layout_mode="standard", updated_at=ts,
        ))
        put(conn, "decks", dict(
            deck_id="14", title="14 双将", short_name="双将", note_filename="14 双将.md",
            repo_txt_file="14_test.txt", author="牌友", is_owner_deck=0, num_commanders=2,
            colors="G", bracket="4", group_tag="4级", binder_section_order=None,
            binder_short_label="", binder_intro_note="",
            notes_markdown="一段人工记录。\n\n- 第二段，含 `#123`。",
            deck_layout_mode="standard", updated_at=ts,
        ))
        for deck_id, en, role, qty, cat, status in [
            ("01", "Captain", "commander", 1, "主将", "genuine"),
            ("01", "Alpha", "main", 1, "生物", "genuine"),
            ("01", "Chrome Mox", "main", 1, "神器", "proxy"),
            ("01", "Darksteel Mutation", "main", 1, "结界", "in_transit"),
            ("01", "Forest", "main", 96, "地牌", "genuine"),
            ("14", "Partner A", "commander", 1, "主将", "untracked"),
            ("14", "Partner B", "commander", 1, "主将", "untracked"),
            ("14", "Forest", "main", 98, "地牌", "untracked"),
        ]:
            put(conn, "deck_cards", dict(
                deck_id=deck_id, en_name=en, role=role, qty=qty,
                binder_section_label=cat if deck_id == "01" else "",
                note_section_label=cat, physical_status=status,
                collector_number="", note="",
            ))
        for en, bucket, qty, at_least, verified, cost, src, notes, override, order in [
            ("Beta", "绿色", 2, 0, 1, "`{G}`", "已核", "生物；扩画", "", 1),
            ("Izzet Charm", "多色", 2, 1, 0, "`{U}{R}`", "待核张数", "瞬间", "", 2),
            ("Academy Ruins", "地牌", 1, 0, 1, "无色", "已核", "皮肤", "大学院废墟（`Kitezh, Sunken City`）", 3),
        ]:
            put(conn, "binder_items", dict(
                en_name=en, bucket=bucket, qty=qty, qty_at_least=at_least,
                qty_verified=verified, collector_number="", cost_or_color=cost,
                source=src, notes=notes, display_zh_override=override,
                sort_order=order, updated_at=ts,
            ))
        put(conn, "in_transit_items", dict(
            en_name="Darksteel Mutation", qty=1, target_deck_id="01",
            status="ordered", status_label="在途（已购）", note="已计入测试",
            created_at=ts, updated_at=ts,
        ))
        for en, src in (("Alpha", "旧预组"), ("Maybe", "预组 A")):
            put(conn, "precon_maybe_items", dict(
                en_name=en, bucket="绿色", precon_sources=src,
                cost_or_color="G", notes="生物", updated_at=ts,
            ))
        put(conn, "idle_proxies", dict(
            en_name="Ancient Tomb", qty=1, cost_or_color="无色",
            status_label="闲置代牌", notes="原有备注", sort_order=1, updated_at=ts,
        ))
        paths = Paths(db_path, docs_dir, repo_dir)
        tactics_file = repo_dir / "tactics/01_test.tactics.json"
        save_state(conn, paths, tactics_file, projections.digest(tactics_file.read_bytes()), "seed")
        conn.execute(
            "INSERT INTO audit_log(tx_id,timestamp,agent,command,reason,entity_type,entity_key,action,before_json,after_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
            ("seed", ts, "test-agent", "seed", "初始夹具", "in_transit_items", "1", "insert", None,
             json.dumps({"id": 1, "en_name": "Darksteel Mutation", "target_deck_id": "01", "status": "ordered"}, ensure_ascii=False)),
        )
        conn.commit()


class ColorIdentityTest(unittest.TestCase):
    def test_normalize_color_identity(self):
        for raw, expected in [(None, ""), ("", ""), ("   ", ""), ("—", ""), ([], "C"),
                              ("c", "C"), ("无色", "C"), (["C"], "C"), ("uw", "WU"),
                              ("u, w", "WU"), (["U", "W", "U"], "WU"),
                              (iter(["g", "b"]), "BG"), ("grbuw", "WUBRG")]:
            with self.subTest(raw=raw):
                self.assertEqual(normalize_color_identity(raw), expected)
        for raw in ["X", "C,W", "U/W", ",", ["C", "G"], ["WU"], ["W", ""], [None], 7, {}]:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                normalize_color_identity(raw)

    def test_scryfall_collection_batches_and_front_face_retry(self):
        dfc = "Front // Back"
        names = [f"Card {n}" for n in range(75)] + [dfc, "Missing"]
        batches = []

        def respond(request, timeout):
            self.assertEqual(request.full_url, "https://api.scryfall.com/cards/collection")
            self.assertEqual(request.get_method(), "POST")
            self.assertEqual(request.get_header("User-agent"), USER_AGENT)
            batch = [i["name"] for i in json.loads(request.data)["identifiers"]]
            batches.append(batch)
            data = [{"name": dfc if name == "Front" else name,
                     "color_identity": ["U", "W"] if name == "Front" else []}
                    for name in batch if name not in (dfc, "Missing")]
            return io.BytesIO(json.dumps({"data": data}).encode())

        with patch("card_vault.colors.urllib.request.urlopen", respond), patch("card_vault.colors.time.sleep") as pause:
            result = fetch_scryfall_colors(names)
        self.assertEqual(batches, [names[:75], names[75:], ["Front"]])
        self.assertEqual(len(pause.call_args_list), 2)
        self.assertTrue(all(call.args[0] >= 0.1 for call in pause.call_args_list))
        self.assertEqual(result, {"cards": {**dict.fromkeys(names[:75], "C"), dfc: "WU"}, "not_found": ["Missing"]})


class VaultTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.obs = self.root/"obs"
        self.repo = self.root/"repo"
        self.db = self.root/"data/vault.sqlite3"
        self.options = ["--db", str(self.db), "--docs-dir", str(self.obs),
                        "--repo-dir", str(self.repo), "--json"]
        seed_vault(self.db, self.obs, self.repo)
        self.call("sync", "--force-overwrite")

    def call(self, *args, ok=True):
        proc = subprocess.run([sys.executable, "-B", str(ENTRY), *self.options, *args],
                              capture_output=True, text=True)
        self.assertTrue(proc.stdout, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertEqual(set(result), {"ok", "summary", "warnings", "errors", "tx_id", "data"})
        self.assertEqual((proc.returncode, result["ok"]), (0 if ok else 1, ok), (args, result))
        return result["data"] if ok else str(result["errors"])

    def lookup(self, name):
        return self.call("card", "lookup", name)

    def test_path_precedence_and_environment_init(self):
        from argparse import Namespace
        from card_vault.config import Paths
        opts = Namespace(db=None, docs_dir=None, repo_dir=None)
        fresh = self.root/"env_proj"
        fresh.mkdir()
        copy = fresh/".mtg-vault/vault.sqlite3"
        docs = fresh/"vault"
        env = dict(MTG_CARD_VAULT_DB=str(copy), MTG_CARD_VAULT_DOCS_DIR=str(docs),
                   MTG_CARD_VAULT_REPO_DIR=str(fresh))
        with patch.dict(os.environ, env):
            self.assertEqual(Paths.from_args(opts), Paths(copy, docs, fresh))
            proc = subprocess.run([sys.executable, "-B", str(ENTRY), "--json", "init"],
                                  capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue(copy.is_file())

    def test_init_checkpoints_before_publication(self):
        import io
        from contextlib import redirect_stdout

        fresh = self.root/"fresh_proj"
        fresh.mkdir()
        destination = fresh/".mtg-vault/vault.sqlite3"
        real_replace = os.replace
        statements = []
        observed = []

        def traced_connect(path):
            conn = connect(path)
            if Path(path).name == "new.sqlite3":
                conn.set_trace_callback(statements.append)
            return conn

        def observe(src, dest):
            if dest == destination:
                self.assertIn("PRAGMA wal_checkpoint(TRUNCATE)", statements)
                self.assertFalse(any(Path(str(src)+suffix).exists() for suffix in ("-wal", "-shm")))
                with closing(sqlite3.connect(Path(src).as_uri()+"?immutable=1", uri=True)) as db_conn:
                    observed.append(db_conn.execute("SELECT COUNT(*) FROM decks").fetchone()[0])
            return real_replace(src, dest)

        with patch.object(cli.db, "connect", traced_connect), patch.object(os, "replace", observe):
            with redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(["--repo-dir", str(fresh), "--json", "init"]), 0)
        self.assertEqual(observed, [0])
        self.assertFalse(list(destination.parent.glob("mtg-vault-*")))

    def test_card_resolution_priority_and_substrings(self):
        double = "Sink into Stupor // Soporific Springs"
        for name, zh in [(double, "陷入昏沉"), ("Y'shtola", "夜佑雅·修特拉*"),
                         ("Soporific Charm", "夜佑护符"), ("Other Alpha", "Alpha")]:
            self.call("catalog", "upsert", name, "--zh-name", zh, "--no-sync")
        for ref, expected in [("alpha", "Alpha"), ("夜佑雅·修特拉", "Y'shtola"), ("夜佑雅·修特拉*", "Y'shtola"),
                              ("SINK INTO STUPOR", double), ("rific Spr", double), ("入昏", double)]:
            self.assertEqual(self.lookup(ref)["card"]["en_name"], expected)
        for ref, names in [("sOpOrIfIc", [double, "Soporific Charm"]), ("夜佑", ["Soporific Charm", "Y'shtola"])]:
            result = self.lookup(ref)
            self.assertEqual((result["ambiguous"], result["query"]), (True, ref))
            self.assertEqual([r["en_name"] for r in result["candidates"]], names)
            self.assertTrue(all(set(r) == {"en_name", "zh_name"} for r in result["candidates"]))
        self.call("catalog", "upsert", "Other Alpha", "--zh-name", "Sink into Stupor", "--no-sync")
        self.assertEqual(self.lookup("Sink into Stupor")["card"]["en_name"], "Other Alpha")
        self.assertIn("未知牌名", self.call("card", "lookup", "完全不存在", ok=False))

    def test_deck_references_on_reads_and_writes(self):
        self.call("deck", "meta", "1", "--short-name", "OwNeR")
        d = self.call("deck", "show", "01")["deck"]
        for ref in ("1", "owner", "01_TEST.txt", d["binder_short_label"], d["title"]):
            with self.subTest(ref=ref):
                detail = self.call("deck", "show", ref)
                self.assertEqual(detail["deck"]["deck_id"], "01")
                self.assertEqual(sum(r["qty"] for r in detail["cards"]), 100)
                self.assertEqual(self.call("deck", "diff", ref, "--other", "OWNER"),
                                 dict(only_in_vault=[], only_in_comparison=[]))
        self.call("deck", "swap", "owner", "--out", "Alpha", "--in", "Beta")
        self.assertEqual(self.lookup("Alpha")["binder_items"][0]["qty"], 1)
        self.call("deck", "set-slot", "01_TEST.txt", "Beta", "--status", "proxy", "--source", "proxy_new")
        self.call("transit", "add", "Beta", "--deck-id", d["binder_short_label"])
        self.assertEqual(self.lookup("Beta")["in_transit_items"][0]["target_deck_id"], "01")
        self.assertEqual([r["deck_id"] for r in self.call("deck", "list", "--owner-only")], ["01"])
        self.call("deck", "meta", "14", "--short-name", "OWNER")
        self.assertIn("不唯一", self.call("deck", "show", "owner", ok=False))

    def test_import_single_digit_id_and_commander_order(self):
        listing = self.root/"02_new.txt"
        write(listing, "99 Forest\n\n1 Captain\n")
        self.call("deck", "import", "2", str(listing), "--author", "本人", "--title", "02 新套牌")
        self.assertEqual(self.call("deck", "show", "2")["deck"]["deck_id"], "02")
        binder = (self.obs/"我的牌册.md").read_text().split("在用：[02 新套牌](", 1)[1].split("\n## ", 1)[0]
        self.assertLess(binder.index("### 主将"), binder.index("### 地牌"))

    def test_diff_availability_from_physical_inventory(self):
        self.call("transit", "add", "Izzet Charm", "--qty", "2")
        self.call("transit", "cancel", "Izzet Charm")
        self.call("transit", "add", "Izzet Charm")
        self.call("precon", "add", "Ancient Tomb", "--source", "预组")
        txt = self.root/"compare.txt"
        write(txt, "1 Izzet Charm\n1 Alpha\n1 Ancient Tomb\n1 Maybe\n1 Unknown\n1 Partner B\n")
        result = self.call("deck", "diff", "14", "--file", str(txt))
        available = {r["en_name"]: r["availability"] for r in result["only_in_comparison"]}
        self.assertEqual(available["Izzet Charm"], dict(binder_qty=2, binder_at_least=True, in_other_decks=[],
                         idle_proxy_qty=0, in_transit_qty=1, in_precon_maybe=False, status="in_binder"))
        self.assertEqual(available["Alpha"]["status"], "in_other_deck")
        self.assertEqual([(r["deck_id"], r["qty"]) for r in available["Alpha"]["in_other_decks"]], [("01", 1)])
        self.assertEqual((available["Ancient Tomb"]["status"], available["Ancient Tomb"]["idle_proxy_qty"]),
                         ("idle_proxy_only", 1))
        self.assertEqual(available["Maybe"]["status"], "precon_maybe_only")
        self.assertEqual(available["Unknown"]["status"], "need_to_buy")
        from_friend = self.call("deck", "diff", "1", "--other", "14_TEST.txt")
        friend = next(r for r in from_friend["only_in_comparison"] if r["en_name"] == "Partner B")
        self.assertEqual(friend["availability"]["in_other_decks"], [])

    def test_multiline_slot_notes_are_atomic(self):
        deckfile = self.root/"26_planned.txt"
        write(deckfile, "99 Forest\n1 Alpha\n")
        notes = self.root/"slots.json"
        for newline in SLOT_LINE_BREAKS:
            note = "待购" + newline
            write(notes, json.dumps({"Alpha": note}))
            commands = [
                ["deck", "import", "26", str(deckfile), "--owner", "--default-source", "unowned",
                 "--slot-notes-json", str(notes)],
                ["deck", "set-slot", "01", "Alpha", "--status", "unowned", "--note", note],
                ["deck", "swap", "01", "--out", "Alpha", "--in-spec",
                 json.dumps([{"name": "Beta", "source": "binder", "note": note}])],
            ]
            for cmd in commands:
                with self.subTest(command=cmd[:2], note=note):
                    before = tree(self.root)
                    self.assertIn("槽位备注必须为单行文本", self.call(*cmd, ok=False))
                    self.assertEqual(tree(self.root), before)

    def test_audit_identifies_multiline_slot_note(self):
        with closing(connect(self.db)) as conn:
            for newline in SLOT_LINE_BREAKS:
                conn.execute("UPDATE deck_cards SET note=? WHERE en_name='Alpha'", ("待购" + newline,))
                self.assertIn({"code": "INVALID_SLOT_NOTE", "deck_id": "01", "en_name": "Alpha"},
                              validate_all(conn))

    def test_projected_slot_note_round_trip(self):
        for note in ("待购 | 等登记 #123", "原文 `#123` | 裸号 #456 &amp; &lt;", "手写 `文字`"):
            with self.subTest(note=note):
                self.call("deck", "set-slot", "01", "Alpha", "--status", "genuine", "--note", "  "+note+"  ")
                markdown = (self.obs/"套牌/01 测试.md").read_text()
                cell = next(row["槽位备注"] for row in formats.table(markdown)
                            if row.get("英文名") == "`Alpha`")
                self.assertEqual(formats.read_slot_note(cell), note)
                if note == "待购 | 等登记 #123":
                    self.assertIn(r"待购 \| 等登记 `#123`", markdown)

    def check_planned_import_preserves_active_deck(self, listed_name):
        self.call("sync")
        deckfile = self.root/"26_planned.txt"
        write(deckfile, f"99 Forest\n1 {listed_name}\n")
        metadata, notes, sources = (self.root/f for f in ("metadata.json", "notes.json", "sources.json"))
        full = "Alpha // Omega"
        write(metadata, json.dumps([
            {"name": full, "type_line": "Legendary Creature", "color_identity": ["U"]},
            {"name": "Forest", "type_line": "Basic Land", "color_identity": ["G"]}]))
        write(notes, json.dumps({full: "  待购  "}))
        write(sources, json.dumps({full: "unowned"}))
        files = {p: p.read_bytes() for p in (self.repo/"01_test.txt", self.obs/"套牌/01 测试.md")}
        with closing(connect(self.db)) as conn:
            before = snapshot(conn)
        result = self.call("deck", "import", "26", str(deckfile), "--owner", "--default-source", "unowned",
                           "--commander", full, "--source-json", str(sources), "--metadata-json", str(metadata),
                           "--slot-notes-json", str(notes))
        for path, content in files.items():
            self.assertNotIn(str(path), result["changed_files"])
            self.assertEqual(path.read_bytes(), content)
        with closing(connect(self.db)) as conn:
            after = snapshot(conn)
        for table_name in ("cards", "binder_items", "precon_maybe_items", "in_transit_items", "idle_proxies"):
            self.assertEqual(after[table_name], before[table_name], table_name)
        active_slots = self.call("deck", "show", "01")["cards"]
        self.assertEqual(next(s["physical_status"] for s in active_slots if s["en_name"] == "Alpha"), "genuine")
        slots = self.call("deck", "show", "26")["cards"]
        self.assertEqual({s["en_name"]: (s["role"], s["physical_status"], s["note"]) for s in slots},
                         {"Alpha": ("commander", "unowned", "待购"), "Forest": ("main", "unowned", "")})
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_planned_import_preserves_active_front_name(self):
        self.check_planned_import_preserves_active_deck("Alpha")

    def test_planned_import_preserves_active_full_name_alias(self):
        self.check_planned_import_preserves_active_deck("Alpha // Omega")

    def test_planned_import_per_card_sources_without_default_preserves_active_deck(self):
        self.call("sync")
        deckfile = self.root/"26_per_card.txt"
        write(deckfile, "98 Forest\n1 Alpha\n1 New Plan Card\n")
        metadata, sources = self.root/"metadata.json", self.root/"sources.json"
        full = "Alpha // Omega"
        write(metadata, json.dumps([
            {"name": full, "type_line": "Legendary Creature", "color_identity": ["U"]},
            {"name": "Forest", "type_line": "Basic Land", "color_identity": ["G"]},
            {"name": "New Plan Card", "type_line": "Artifact", "color_identity": [], "zh_name": "新规划牌"}]))
        write(sources, json.dumps({"Forest": "unowned", full: "unowned", "新规划牌": "unowned", "New Plan Card": "new"}))
        self.assertIn("同一槽位", self.call("deck", "import", "26", str(deckfile), "--owner", "--commander", full,
                                          "--source-json", str(sources), "--metadata-json", str(metadata), ok=False))
        write(sources, json.dumps({"Forest": "unowned", full: "unowned", "New Plan Card": "new", "新规划牌": "unowned"}))
        self.assertIn("同一槽位", self.call("deck", "import", "26", str(deckfile), "--owner", "--commander", full,
                                          "--source-json", str(sources), "--metadata-json", str(metadata), ok=False))
        write(sources, json.dumps({"Forest": "unowned", full: "unowned", "新规划牌": "unowned"}))
        files = {p: p.read_bytes() for p in (self.repo/"01_test.txt", self.obs/"套牌/01 测试.md")}
        with closing(connect(self.db)) as conn:
            before_alpha = conn.execute("SELECT * FROM cards WHERE en_name='Alpha'").fetchone()
        result = self.call("deck", "import", "26", str(deckfile), "--owner", "--commander", full,
                           "--source-json", str(sources), "--metadata-json", str(metadata))
        for path, content in files.items():
            self.assertNotIn(str(path), result["changed_files"])
            self.assertEqual(path.read_bytes(), content)
        with closing(connect(self.db)) as conn:
            self.assertEqual(conn.execute("SELECT * FROM cards WHERE en_name='Alpha'").fetchone(), before_alpha)
            self.assertFalse(conn.execute("SELECT 1 FROM cards WHERE en_name=?", (full,)).fetchone())
        slots = self.call("deck", "show", "26")["cards"]
        self.assertEqual({s["en_name"]: s["physical_status"] for s in slots},
                         {"Alpha": "unowned", "Forest": "unowned", "New Plan Card": "unowned"})

    def test_mixed_source_import_still_registers_official_name(self):
        self.call("sync")
        deckfile = self.root/"26_mixed.txt"
        write(deckfile, "99 Forest\n1 Alpha\n")
        metadata, sources = self.root/"metadata.json", self.root/"sources.json"
        full = "Alpha // Omega"
        write(metadata, json.dumps([
            {"name": full, "type_line": "Legendary Creature", "color_identity": ["U"]},
            {"name": "Forest", "type_line": "Basic Land", "color_identity": ["G"]}]))
        write(sources, json.dumps({full: "new"}))
        self.call("deck", "import", "26", str(deckfile), "--owner", "--default-source", "unowned",
                  "--metadata-json", str(metadata), "--source-json", str(sources))
        self.assertIn("1 "+full, (self.repo/"01_test.txt").read_text().splitlines())
        card = self.lookup(full)
        self.assertEqual(card["card"]["color_identity"], "U")
        self.assertEqual({s["deck_id"]: s["physical_status"] for s in card["deck_cards"]},
                         {"01": "genuine", "26": "genuine"})

    def test_inventory_excludes_unowned_slots_by_default(self):
        deckfile = self.root/"26_planned.txt"
        write(deckfile, "98 Forest\n1 Academy Ruins\n1 Planned Commander\n")
        self.call("deck", "import", "26", str(deckfile), "--owner", "--default-source", "unowned",
                  "--commander", "Planned Commander")
        stock = self.call("inventory", "search", "")
        self.assertFalse(any(r.get("physical_status") == "unowned" for r in stock))
        self.assertFalse(any(r["en_name"] == "Planned Commander" for r in stock))
        self.assertEqual([(r["location"], r["qty"]) for r in stock if r["en_name"] == "Academy Ruins"],
                         [("binder_items", 1)])
        expanded = self.call("inventory", "search", "", "--include-unowned")
        self.assertEqual([r for r in expanded if r.get("physical_status") != "unowned"], stock)
        self.assertEqual({(r["en_name"], r["deck_id"], r["qty"]) for r in expanded
                          if r.get("physical_status") == "unowned"},
                         {("Forest", "26", 98), ("Academy Ruins", "26", 1), ("Planned Commander", "26", 1)})

    def test_inventory_scopes_sources_and_history(self):
        for scope, location in (("binder", "binder_items"), ("precon", "precon_maybe_items"),
                                ("deck", "deck_cards"), ("proxy", "idle_proxies"), ("transit", "in_transit_items")):
            self.assertEqual({r["location"] for r in self.call("inventory", "search", "--scope", scope)}, {location})
        self.assertEqual([r["en_name"] for r in self.call("inventory", "search", "--unverified", "--bucket", "多色")],
                         ["Izzet Charm"])
        self.assertEqual(self.call("inventory", "search", "--scope", "proxy", "--unverified"), [])
        self.assertEqual([r["en_name"] for r in self.call("inventory", "search", "--gc", "--scope", "proxy")],
                         ["Ancient Tomb"])
        self.assertEqual([r["en_name"] for r in self.call("inventory", "search", "可能", "--source", "组 a")], ["Maybe"])
        self.assertEqual([r["en_name"] for r in self.call("inventory", "search", "--source", "核张")], ["Izzet Charm"])
        self.call("deck", "swap", "1", "--out", "Alpha", "--in", "Beta")
        events = self.call("history", "--deck", "1", "--card", "新生物", "--limit", "1")
        self.assertEqual([(r["entity_type"], r["entity_key"]) for r in events], [("deck_cards", "01/Beta/main")])
        self.assertEqual(self.call("history", "--deck", "14", "--card", "Beta"), [])
        self.assertEqual(self.call("history", "--deck", "1", "--card", "Alpha", "--limit", "1")[0]["action"], "delete")
        self.assertTrue(any(r["entity_type"] == "in_transit_items" for r in
                            self.call("history", "--deck", "01_TEST.txt", "--card", "Darksteel Mutation")))
        self.assertTrue(any(r["entity_type"] == "binder_items" for r in self.call("history", "--card", "Alpha")))

    def test_card_quantities_and_promotion_metadata(self):
        from card_vault.operations import parse_card_spec
        for spec in ("Forest:2", "2 Forest", "2x Forest"):
            self.assertEqual(parse_card_spec(spec), dict(name="Forest", qty=2))
        self.assertEqual(parse_card_spec("Summon: Bahamut"), dict(name="Summon: Bahamut", qty=1))
        self.assertEqual(parse_card_spec("Summon: Bahamut:3"), dict(name="Summon: Bahamut", qty=3))
        with self.assertRaises(ValueError):
            parse_card_spec("Forest:0")
        self.call("deck", "swap", "1", "--out", "Forest:2", "--in", "2x Forest")
        self.assertEqual(sum(r["qty"] for r in self.call("deck", "show", "1")["cards"]), 100)
        self.call("precon", "promote", "Maybe", "--unverified", "--source", "柜一", "--notes", "扩画", "--qty", "2")
        row = self.lookup("Maybe")["binder_items"][0]
        self.assertEqual((row["source"], row["notes"], row["qty_verified"], row["qty"]),
                         ("预组 A＋柜一", "生物＋扩画", 0, 2))
        self.call("precon", "promote", "Alpha", "--verified", "--source", "旧预组", "--notes", "生物")
        row = self.lookup("Alpha")["binder_items"][0]
        self.assertEqual((row["source"], row["notes"], row["qty_verified"]), ("旧预组", "生物", 1))
        self.assertFalse(self.lookup("Alpha")["precon_maybe_items"])

    def test_binder_group_order_independent_of_slot_order(self):
        labels = ["主将", "传记（含传记生物）", "生物（非传记）", "鹏洛客", "结界", "神器", "瞬间与法术", "战役", "地牌", "A", "Z"]
        sample = self.call("deck", "show", "1")
        cards = [dict(sample["cards"][0], binder_section_label=label, qty=1) for label in reversed(labels)]
        headings = list(projections.deck_groups(sample["deck"], cards))[::2]
        self.assertEqual(headings, ["### "+label+"（1）" for label in labels])

    def test_sync_target_check_drift_and_pending_changes(self):
        self.call("sync")
        self.call("deck", "swap", "1", "--out", "Alpha", "--in", "Beta", "--no-sync")
        before = tree(self.root)
        for target in ("all", "docs", "repo"):
            self.assertIn("PROJECTION_DIFF", self.call("sync", "--check", "--target", target, ok=False))
        self.assertEqual(tree(self.root), before)
        self.call("sync", "--target", "repo")
        self.assertEqual(self.call("sync", "--target", "repo", "--check")["errors"], [])
        path = self.repo/"01_test.txt"
        path.write_bytes(path.read_bytes()+b"external")
        changed = self.call("sync", "--target", "docs")["changed_files"]
        self.assertTrue(changed and all(Path(f).is_relative_to(self.obs) for f in changed))
        self.assertEqual(self.call("sync", "--target", "docs", "--check")["errors"], [])
        before = tree(self.root)
        self.assertIn("EXTERNAL_DRIFT", self.call("sync", "--check", "--target", "repo", ok=False))
        self.assertEqual(tree(self.root), before)

    def cache_tactics(self):
        from spellbook_api import API_CATEGORIES, CLASSIFICATIONS
        from tactics_lists import list_key, parse_entries
        for d in self.call("deck", "list"):
            cards = self.call("deck", "show", d["deck_id"])["cards"]
            main, cmd, _ = parse_entries(projections.english(cards).encode(), d["num_commanders"])
            payload = dict(spellbook_meta=dict(list_key=list_key(main, cmd), api_total_count=0,
                total_included=0, category_counts=dict.fromkeys(API_CATEGORIES, 0),
                classification_counts=dict.fromkeys(CLASSIFICATIONS, 0)), spellbook_combos=[],
                spellbook_excluded_variant_ids={k: [] for k in API_CATEGORIES if k != "included"})
            write(self.repo/"tactics"/("cache"+d["deck_id"]+".tactics.json"), json.dumps(payload))

    def test_tactics_target_writes_only_tactics(self):
        write(self.repo/"sync_spellbook_tactics.py", "raise AssertionError('project code executed')")
        self.call("deck", "swap", "1", "--out", "Alpha", "--in", "Beta", "--no-sync")
        self.cache_tactics()
        before = tree(self.root)
        self.assertIn("PROJECTION_DIFF", self.call("sync", "--target", "tactics", "--check", ok=False))
        self.assertEqual(tree(self.root), before)
        changes = self.call("sync", "--target", "tactics")["changed_files"]
        self.assertTrue(changes and all(Path(f).parent == self.repo/"tactics" for f in changes))
        self.assertIn("Beta", (self.repo/"tactics/01_test.tactics.json").read_text())
        self.assertNotIn("Beta", (self.repo/"01_test.txt").read_text())
        self.assertEqual(self.call("sync", "--target", "tactics", "--check")["errors"], [])
        self.assertIn("PROJECTION_DIFF", self.call("sync", "--target", "repo", "--check", ok=False))

    def test_schema_idempotent_and_sources(self):
        self.assertIn("invalid choice", self.call("bootstrap", ok=False))
        self.assertEqual(self.call("status")["decks"], 2)
        self.assertEqual(len(GC), 53)
        self.assertNotIn("Kinnan, Bonder Prodigy", GC)
        self.assertEqual(self.lookup("Alpha")["card"]["zh_name"], "Alpha*")
        self.assertEqual(self.lookup("Academy Ruins")["card"]["zh_name"], "大学院废墟")
        self.assertIn("Kitezh", self.lookup("Academy Ruins")["binder_items"][0]["display_zh_override"])
        self.assertEqual(self.call("deck", "show", "14")["deck"]["num_commanders"], 2)
        self.assertEqual(self.call("audit")["errors"], [])
        with closing(connect(self.db)) as c:
            self.assertEqual(c.execute("PRAGMA journal_mode").fetchone()[0], "wal")
            self.assertEqual(c.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        self.assertIn("未注册", self.call("deck", "import", "01", str(
            self.repo/"01_test.txt"), "--author", "本人", ok=False))

    def test_swap_multisource_conservation(self):
        self.call("catalog", "upsert", "Ancient Tomb", "--category", "地牌")
        self.call("deck", "swap", "01", "--out", "Alpha", "Chrome Mox", "--in-spec", json.dumps([
            {"name": "Beta", "source": "binder"}, {"en_name": "Ancient Tomb", "source": "idle_proxy"}]), "--agent", "test-agent", "--reason", "交换")
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 1)
        self.assertEqual(self.lookup("Alpha")["binder_items"][0]["qty"], 1)
        self.assertEqual(self.lookup("Alpha")["precon_maybe_items"], [])
        self.assertFalse(self.lookup("Chrome Mox")["binder_items"])
        self.assertEqual(self.lookup("Chrome Mox")["idle_proxies"][0]["qty"], 1)
        self.assertEqual(self.lookup("Ancient Tomb")["deck_cards"][0]["physical_status"], "proxy")
        self.assertFalse(self.lookup("Ancient Tomb")["idle_proxies"])
        self.assertIn("auto_removed_from_precon", [r["action"]
                      for r in self.call("history") if r["agent"] == "test-agent"])

    def test_swap_refusals_are_atomic(self):
        for out, incoming, fragment in [
            ("Alpha", [{"name": "Beta", "qty": 2}], "100"),
            ("2 Forest", [{"name": "Beta", "qty": 2}], "SINGLETON"),
            ("Alpha", [{"name": "Darksteel Mutation", "source": "binder"}], "可用 0"),
            ("Alpha", [{"name": "Beta", "source": "deck:14"}], "配对"),
                ("Chrome Mox", [{"name": "Beta", "source": "binder"}], "不能流向")]:
            args = ["deck", "swap", "01", "--out", out, "--in-spec", json.dumps(incoming)]
            if out == "Chrome Mox":
                args.extend(["--out-dest", "binder"])
            before = tree(self.root)
            self.assertIn(fragment, self.call(*args, ok=False))
            self.assertEqual(before, tree(self.root))
        self.assertIn("reason", self.call("deck", "swap", "01", "--out",
                      "Alpha", "--in", "Beta", "--out-dest", "remove", ok=False))
        self.call("deck", "swap", "01", "--out", "Alpha", "--in",
                  "Beta", "--out-dest", "remove", "--reason", "已出售")
        self.assertFalse(self.lookup("Alpha")["binder_items"])

    def test_set_slot_and_transit_lifecycle(self):
        self.call("binder", "add", "Chrome Mox")
        self.call("deck", "set-slot", "01", "Chrome Mox", "--status",
                  "genuine", "--consume-binder", "--return-proxy")
        r = self.lookup("Chrome Mox")
        self.assertEqual((r["binder_items"], r["idle_proxies"][0]["qty"],
                         r["deck_cards"][0]["physical_status"]), ([], 1, "genuine"))
        self.call("transit", "arrive", "Darksteel Mutation")
        r = self.lookup("Darksteel Mutation")
        self.assertEqual((r["deck_cards"][0]["physical_status"],
                         r["in_transit_items"][0]["status"]), ("genuine", "arrived"))
        self.call("transit", "add", "Chrome Mox", "--deck-id", "01")
        self.call("transit", "cancel", "Chrome Mox", "--source", "idle_proxy")
        r = self.lookup("Chrome Mox")
        self.assertEqual((r["deck_cards"][0]["physical_status"],
                         r["in_transit_items"][0]["status"]), ("proxy", "cancelled"))
        self.call("transit", "add", "Maybe", "--qty", "2", "--notes", "批次 A")
        self.call("transit", "arrive", "Maybe")
        self.assertEqual(self.lookup("Maybe")["binder_items"][0]["qty"], 2)
        self.assertFalse(self.lookup("Maybe")["precon_maybe_items"])
        self.call("transit", "add", "Maybe")
        self.call("transit", "cancel", "Maybe")
        self.assertEqual(self.lookup("Maybe")["binder_items"][0]["qty"], 2)

    def test_promotion_batch_precision_and_inventory(self):
        self.call("sync")
        self.assertRegex((self.obs/"我的牌册.md").read_text(), r"\| 2\+ \| 伊捷护符")
        self.call("precon", "promote", "Maybe", "--qty", "2")
        self.assertEqual(self.lookup("Maybe")["binder_items"][0]["source"], "预组 A")
        self.assertFalse(self.lookup("Maybe")["precon_maybe_items"])
        self.call("binder", "set", "Izzet Charm", "--verified", "--qty", "3")
        r = self.lookup("Izzet Charm")["binder_items"][0]
        self.assertEqual((r["qty"], r["qty_at_least"], r["qty_verified"]), (3, 0, 1))
        batch = self.root/"batch.json"
        write(batch, json.dumps(
            [{"en_name": "Beta", "qty": 1, "notes": "生物；扩画"}, {"en_name": "Forest", "qty": "2+"}]))
        self.call("binder", "add", "--batch-json", str(batch),
                  "--unverified", "--merge-mode", "keep-verified")
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 2)
        self.assertEqual(self.lookup("Forest")["binder_items"][0]["qty_at_least"], 1)
        self.call("binder", "add", "Beta", "--qty", "5", "--merge-mode", "max")
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 5)
        self.assertTrue(self.call("inventory", "search", "大学院"))
        write(batch, '[{"name":"Beta","qty":1},{"name":"Alpha","qty":0}]')
        before = tree(self.root)
        self.call("binder", "add", "--batch-json", str(batch), ok=False)
        self.assertEqual(before, tree(self.root))

    def test_drift_backups_and_rollback(self):
        self.call("sync")
        path = self.obs/"我的牌册.md"
        baseline = path.read_bytes()
        path.write_bytes(baseline+b"external")
        self.assertIn("EXTERNAL_DRIFT", self.call("binder", "add", "Beta", ok=False))
        self.assertIn("EXTERNAL_DRIFT", self.call("audit", "--check-projections", ok=False))
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 2)
        backup = self.call("binder", "add", "Beta", "--force-overwrite")["backup_id"]
        folder = self.db.parent/"backups"/backup
        m = json.loads((folder/"manifest.json").read_text())
        copy = next(f["copy"] for f in m["files"] if f["key"] == "docs:我的牌册.md")
        self.assertEqual((folder/copy).read_bytes(), baseline+b"external")
        with closing(sqlite3.connect(folder/"vault.sqlite3")) as c:
            self.assertEqual(c.execute("SELECT qty FROM binder_items WHERE en_name='Beta'").fetchone(), (2,))
        self.call("rollback", backup, "--sync")
        self.assertEqual(path.read_bytes(), baseline)
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 2)
        self.assertIn(backup, self.call("backup", "list"))
        self.assertIn(self.call("backup", "create")["backup_id"], self.call("backup", "list"))
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_dry_run_and_global_option_positions(self):
        before = tree(self.root)
        preview = self.call("deck", "--dry-run", "swap", "01", "--out", "Alpha", "--in", "Beta")
        self.assertTrue(preview["dry_run"])
        self.assertTrue(preview["changed_files"])
        self.assertEqual(tree(self.root), before)
        absent_proj = self.root/"absent_proj"
        absent_proj.mkdir()
        proc = subprocess.run([sys.executable, "-B", str(ENTRY), "--repo-dir", str(absent_proj), "--dry-run", "--json", "init"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertFalse((absent_proj/".mtg-vault/vault.sqlite3").exists())
        self.assertEqual(tree(self.root), before)
        self.assertIn("argument", self.call("deck", "swap", "01", ok=False))

    @unittest.skipIf(os.name == "nt", "Unix flock")
    def test_flock_multiple_processes(self):
        args = [sys.executable, str(ENTRY), *self.options, "binder", "add", "Beta", "--no-sync"]
        with Path(str(self.db)+".lock").open("rb") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            procs = [subprocess.Popen(args, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) for _ in range(5)]
            try:
                with self.assertRaises(subprocess.TimeoutExpired):
                    procs[0].wait(timeout=0.25)
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)
                results = [p.communicate(timeout=20) for p in procs]
        self.assertTrue(all(p.returncode == 0 for p in procs), results)
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 7)
        self.assertEqual(len({json.loads(out)["tx_id"] for out, _ in results}), 5)

    def test_deck_import_meta_rollback_and_friend_swap(self):
        self.call("sync")
        self.call("catalog", "upsert", "Beta", "--category", "生物")
        old = self.call("backup", "create")["backup_id"]
        added = self.root/"26_example.txt"
        write(added, "98 Forest\n1 Beta\n\n1 Captain\n")
        self.call("deck", "import", "26", str(added), "--author", "牌友", "--title", "26 测试")
        self.assertIn("26_example.txt", (self.repo/"deck_lists.py").read_text())
        self.assertEqual(len(self.call("deck", "list")), 3)
        self.call("deck", "meta", "26", "--notes", "保留 `#7` 与 #89。", "--bracket", "4")
        note = self.obs/"套牌/26 测试.md"
        self.assertIn("保留 `#7` 与 `#89`。", note.read_text())
        self.call("deck", "swap", "26", "--out", "Beta", "--in", "Alpha")
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 2)
        self.assertFalse(self.lookup("Alpha")["binder_items"])
        self.assertTrue(self.call("deck", "diff", "26", "--file", str(added))["only_in_vault"])
        self.call("rollback", old, "--sync")
        self.assertFalse(note.exists())
        self.assertFalse((self.repo/added.name).exists())
        self.assertNotIn("26_example", (self.repo/"deck_lists.py").read_text())

    def test_auxiliary_commands_and_tactics_integration(self):
        self.call("precon", "remove", "Maybe")
        self.call("precon", "add", "Maybe", "--source", "旧预组")
        self.call("proxy", "add", "Alpha", "--qty", "2")
        self.call("proxy", "remove", "Alpha")
        self.assertEqual(self.lookup("Alpha")["idle_proxies"][0]["qty"], 1)
        self.call("binder", "remove", "Beta", "--qty", "2")
        self.assertFalse(self.lookup("Beta")["binder_items"])
        self.call("catalog", "upsert", "chrome mox", "--zh-name", "五彩玛珂")
        self.assertTrue(self.lookup("五彩玛珂")["card"]["is_game_changer"])
        self.call("catalog", "sync-gc")
        self.cache_tactics()
        self.call("sync", "--sync-tactics")
        self.assertIn("命中 0 条组合", (self.repo/"tactics/01_test.tactics.md").read_text())
        self.assertNotIn("Commander Spellbook", (self.obs/"套牌/01 测试.md").read_text())

    def test_projection_failure_restores_files_and_database(self):
        self.call("sync")
        before = tree(self.obs)
        original = projections.atomic
        fired = False

        def fail(path, data):
            nonlocal fired
            if not fired and path.name == "我的牌册.md":
                fired = True
                raise OSError("simulated file error")
            original(path, data)
        argv = [*self.options, "deck", "swap", "01", "--out", "Alpha", "--in", "Beta"]
        with patch.object(projections, "atomic", fail):
            from contextlib import redirect_stdout
            import io
            with redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(argv), 1)
        self.assertTrue(fired)
        self.assertEqual(before, tree(self.obs))
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["qty"], 2)
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_audit_reports_invalid_state(self):
        with closing(connect(self.db)) as c:
            c.execute("UPDATE cards SET is_game_changer=0 WHERE en_name='Chrome Mox'")
            c.execute("UPDATE deck_cards SET qty=2 WHERE en_name='Alpha'")
            c.execute("UPDATE deck_cards SET physical_status='untracked' WHERE en_name='Captain'")
            c.execute("UPDATE in_transit_items SET status='cancelled'")
            codes = {r["code"] for r in validate_all(c)}
        self.assertTrue({"GC_MISMATCH", "DECK_SIZE", "SINGLETON",
                        "PHYSICAL_STATUS", "TRANSIT_MISMATCH"} <= codes)

    def test_rejected_init_does_not_publish_database(self):
        conflict = self.root/"conflict_proj"
        conflict.mkdir()
        write(conflict/"01_existing.txt", "1 Captain\n")
        proc = subprocess.run([sys.executable, "-B", str(ENTRY), "--repo-dir", str(conflict), "--json", "init"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 1)
        self.assertFalse((conflict/".mtg-vault/vault.sqlite3").exists())

    def test_singleton_exceptions_and_commander_counts(self):
        with closing(connect(self.db)) as c:
            for name, allowed, over in (("Seven Dwarves", 7, 8), ("Nazgûl", 9, 10), ("Rat Colony", 50, None)):
                c.execute("SAVEPOINT sample")
                c.execute("INSERT INTO cards(en_name,updated_at) VALUES (?,?)", (name, "fixture"))
                c.execute(
                    "INSERT INTO deck_cards(deck_id,en_name,role,qty,physical_status) VALUES ('14',?,'main',?,'untracked')", (name, allowed))
                c.execute("UPDATE deck_cards SET qty=qty-? WHERE deck_id='14' AND en_name='Forest'", (allowed,))
                self.assertFalse(validate_all(c))
                if over:
                    c.execute("UPDATE deck_cards SET qty=? WHERE en_name=?", (over, name))
                    self.assertIn("SINGLETON", {e["code"] for e in validate_all(c)})
                c.execute("ROLLBACK TO sample")
                c.execute("RELEASE sample")
            c.execute("UPDATE deck_cards SET qty=2 WHERE deck_id='14' AND en_name='Partner B'")
            self.assertIn("DECK_SIZE", {e["code"] for e in validate_all(c)})

    def test_color_identity_writes_and_invariant(self):
        self.call("catalog", "upsert", "Beta", "--color-identity", "g,w")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "WG")
        self.assertIn("标识色", self.call("catalog", "upsert", "Beta", "--color-identity", "C,W", ok=False))
        self.call("binder", "set", "Beta", "--qty", "3")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "WG")
        self.call("binder", "add", "Beta", "--color-identity", "b,u")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "UB")
        batch = self.root/"binder.json"
        write(batch, json.dumps([{"name": "Beta", "color_identity": []}, {"name": "Forest"}]))
        self.call("binder", "set", "--batch-json", str(batch), "--color-identity", "g")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "C")
        self.assertEqual(self.lookup("Forest")["card"]["color_identity"], "G")
        self.call("catalog", "upsert", "Beta", "--color-identity", "")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "")
        self.call("precon", "add", "New Card", "--source", "预组", "--color-identity", "uw")
        self.assertEqual(self.lookup("New Card")["card"]["color_identity"], "WU")
        write(batch, json.dumps([{"name": "Beta", "color_identity": "R"}, {"name": "Bad", "color_identity": ["X"]}]))
        before = tree(self.root)
        self.assertIn("标识色", self.call("binder", "add", "--batch-json", str(batch), ok=False))
        self.assertEqual(tree(self.root), before)
        with closing(connect(self.db)) as conn:
            for value in ("GW", "CC", "WRR", "b", "U\n"):
                conn.execute("UPDATE cards SET color_identity=? WHERE en_name='Beta'", (value,))
                self.assertEqual(validate_all(conn), [
                    {"code": "INVALID_COLOR_IDENTITY", "en_name": "Beta", "color_identity": value}])
        self.assertIn("INVALID_COLOR_IDENTITY", self.call("audit", ok=False))

    def test_color_sync_json_audit_and_rollback(self):
        self.call("catalog", "upsert", "Beta", "--color-identity", "U")
        path = self.root/"colors.json"
        write(path, json.dumps({"Alpha": "b,w", "Beta": "G", "Ancient Tomb": []}))
        cmd = ["catalog", "sync-colors", "--from-json", str(path), "--agent", "test-agent", "--reason", "测试回填"]
        before = tree(self.root)
        preview = self.call(*cmd, "--dry-run")
        self.assertEqual(preview["updated"], 2)
        self.assertIn("Maybe", preview["not_found"])
        self.assertEqual(tree(self.root), before)
        saved_obs = tree(self.obs)
        result = self.call(*cmd)
        self.assertEqual(result["updated"], preview["updated"])
        self.assertEqual(self.lookup("Alpha")["card"]["color_identity"], "WB")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "U")
        self.assertEqual(self.lookup("Ancient Tomb")["card"]["color_identity"], "C")
        event = self.call("history", "--card", "Alpha", "--limit", "1")[0]
        self.assertEqual((event["command"], event["agent"], event["reason"]), ("catalog sync-colors", "test-agent", "测试回填"))
        self.assertEqual([json.loads(event[k])["color_identity"] for k in ("before_json", "after_json")], ["", "WB"])
        write(path, json.dumps({"data": [{"name": "Alpha", "color_identity": ["B", "W"]},
                                         {"name": "Beta", "color_identity": ["G"]}],
                                "not_found": [{"name": "Unresolved"}]}))
        forced = self.call(*cmd, "--all")
        self.assertEqual((forced["updated"], forced["unchanged"]), (1, 1))
        self.assertIn("Unresolved", forced["not_found"])
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "G")
        write(path, json.dumps({"cards": {"Beta": "C", "Alpha": "X"}}))
        before = tree(self.root)
        self.assertIn("标识色", self.call(*cmd, "--all", ok=False))
        self.assertEqual(tree(self.root), before)
        self.call("rollback", result["backup_id"], "--sync")
        self.assertEqual(self.lookup("Alpha")["card"]["color_identity"], "")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "U")
        self.assertEqual(tree(self.obs), saved_obs)
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    @unittest.skipIf(os.name == "nt", "Unix flock")
    def test_color_sync_fetch_without_vault_lock(self):
        self.call("catalog", "upsert", "Beta", "--color-identity", "U")
        saved = self.root/"replay.json"
        snapshot = {"cards": {"Alpha": ["U", "W"]}, "not_found": ["Maybe"]}

        def sync(*flags, dry=False, race=False):
            def fetch(names):
                self.assertIn("Alpha", names)
                self.assertEqual("Beta" in names, "--all" in flags)
                with Path(str(self.db)+".lock").open("rb") as handle:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if race:
                    self.call("catalog", "upsert", "Alpha", "--color-identity", "R")
                return snapshot

            argv = [*self.options, "catalog", "sync-colors", "--from-scryfall",
                    "--agent", "test-agent", "--reason", "锁测试", *flags]
            if dry:
                argv.append("--dry-run")
            out = io.StringIO()
            with patch.object(cli, "fetch_scryfall_colors", fetch), patch.object(cli.db, "lock", wraps=cli.db.lock) as lock:
                with redirect_stdout(out):
                    self.assertEqual(cli.main(argv), 0, out.getvalue())
                self.assertEqual(len(lock.call_args_list), 2)
                self.assertEqual(lock.call_args_list[0].kwargs, {"write": False})
                self.assertEqual(lock.call_args_list[1].args[1], not dry)
            return json.loads(out.getvalue())["data"]

        before = tree(self.root)
        with patch.object(cli, "fetch_scryfall_colors") as fetch:
            for dest in (self.db, Path(str(self.db)+".lock"), self.obs/"我的牌册.md"):
                out = io.StringIO()
                with redirect_stdout(out):
                    code = cli.main([*self.options, "catalog", "sync-colors", "--from-scryfall",
                                     "--dry-run", "--save-json", str(dest), "--agent", "test-agent", "--reason", "预演"])
                self.assertEqual(code, 1)
                self.assertIn("--save-json", json.loads(out.getvalue())["errors"][0])
            fetch.assert_not_called()
        self.assertEqual(tree(self.root), before)
        self.assertEqual(sync(dry=True)["updated"], 1)
        self.assertEqual(tree(self.root), before)
        preview = sync("--save-json", str(saved), "--all", dry=True)
        self.assertEqual(preview["saved_json"], str(saved))
        self.assertEqual(json.loads(saved.read_text()), snapshot)
        self.assertEqual(tree(self.root), {**before, saved.name: hashlib.sha256(saved.read_bytes()).hexdigest()})
        result = sync(race=True)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(self.lookup("Alpha")["card"]["color_identity"], "R")
        default = Path(result["saved_json"])
        self.assertEqual(default.parent, self.db.parent)
        self.assertRegex(default.name, r"^color-identity-.*Z\.json$")
        self.assertEqual(json.loads(default.read_text()), snapshot)
        self.call("catalog", "sync-colors", "--from-json", str(default), "--all", "--agent", "test-agent", "--reason", "重放")
        self.assertEqual(self.lookup("Alpha")["card"]["color_identity"], "WU")
        self.call("catalog", "sync-colors", ok=False)
        self.call("catalog", "sync-colors", "--from-json", str(saved), "--from-scryfall", ok=False)

    def test_color_sync_upgrades_v1_schema_to_v4(self):
        with closing(connect(self.db)) as conn:
            conn.execute("ALTER TABLE binder_items DROP COLUMN collector_number")
            conn.execute("ALTER TABLE deck_cards RENAME TO slots_before")
            legacy_ddl = f"CREATE TABLE deck_cards {cli.db.DECK_CARDS_DEFINITION}".replace("'unowned', ", "").replace(
                "    collector_number TEXT NOT NULL DEFAULT '',\n", "")
            conn.execute(legacy_ddl)
            cols = ", ".join(row[1] for row in conn.execute("PRAGMA table_info(deck_cards)"))
            conn.execute(f"INSERT INTO deck_cards(rowid, {cols}) SELECT rowid, {cols} FROM slots_before")
            conn.execute("DROP TABLE slots_before")
            conn.execute("UPDATE meta SET value='1' WHERE key='schema_version'")
        path = self.root/"colors.json"
        write(path, json.dumps({"Beta": ["G"]}))
        self.call("catalog", "sync-colors", "--from-json", str(path), "--agent", "test-agent", "--reason", "旧库回填")
        with closing(connect(self.db)) as conn:
            self.assertEqual(conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0], "4")
        self.assertEqual(self.lookup("Beta")["card"]["color_identity"], "G")
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_color_identity_column_sync_and_filter(self):
        # The bootstrap fixture has only legacy headers.
        self.assertTrue(all(r["color_identity"] == "" for r in self.call("inventory", "search")))
        self.call("transit", "add", "Inbound")
        values = {"Beta": "UB", "Darksteel Mutation": "W", "Maybe": "WUB", "Ancient Tomb": "C",
                  "Partner A": "WU", "Inbound": "B", "Forest": "G"}
        path = self.root/"colors.json"
        write(path, json.dumps(values))
        self.call("catalog", "sync-colors", "--from-json", str(path), "--agent", "test-agent", "--reason", "投影验收")

        def hits(*args):
            return {r["en_name"] for r in self.call("inventory", "search", *args)}
        self.assertEqual(hits("--color", "bu"), {"Beta"})
        self.assertEqual(hits("--color", "c"), {"Ancient Tomb"})
        self.assertEqual(hits("--within-colors", "C"), {"Ancient Tomb"})
        self.assertEqual(hits("--within-colors", "buw"), set(values) - {"Forest"})
        self.assertEqual(hits("--within-colors", "U", "--color", "UB"), set())
        for flag in ("--color", "--within-colors"):
            self.assertIn("标识色", self.call("inventory", "search", flag, "", ok=False))
            self.assertIn("标识色", self.call("inventory", "search", flag, "CW", ok=False))
        slots = self.call("deck", "show", "14")["cards"]
        self.assertEqual({r["en_name"]: r["color_identity"] for r in slots},
                         {"Partner A": "WU", "Partner B": "", "Forest": "G"})

        binder = (self.obs/"我的牌册.md").read_text()
        for header in ("数量 | 中文名 | 英文名 | 编号 | 标识色 | 费用 | GC | 状态",
                       "数量 | 中文名 | 英文名 | 编号 | 标识色 | 费用/色组 | GC | 来源 | 备注",
                       "数量 | 中文名 | 英文名 | 标识色 | 目标套牌 | 状态 | 备注",
                       "预组出处 | 中文名 | 英文名 | 标识色 | 费用/色组 | GC | 备注",
                       "数量 | 中文名 | 英文名 | 标识色 | 费用/色组 | GC | 状态 | 备注"):
            self.assertIn("| "+header+" |", binder)
        for cells in ("`Darksteel Mutation` |  | `W` |", "`Beta` |  | `UB` | `{G}`",
                      "`Inbound` | `B` |", "`Maybe` | `WUB` | G", "`Ancient Tomb` | `C` | 无色",
                      "`Captain` |  |  |", "`Izzet Charm` |  |  |"):
            self.assertIn(cells, binder)
        self.assertIn("标识色 | 费用 | GC | 实体状态", (self.obs/"套牌/01 测试.md").read_text())
        self.assertIn("`Partner A` |  | `WU` |", (self.obs/"套牌/14 双将.md").read_text())
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_collector_number_column_lifecycle_and_roundtrip(self):
        self.call("binder", "add", "Beta", "--qty", "1", "--collector-number", "PIP 0006",
                  "--reason", "照片证实编号")
        self.call("binder", "add", "Beta", "--qty", "1", "--code", "FIC 0344",
                  "--reason", "第二印次编号")
        beta = self.call("card", "lookup", "Beta")["binder_items"][0]
        self.assertEqual(beta["collector_number"], "PIP 0006＋FIC 0344")
        self.call("precon", "promote", "Maybe", "--qty", "1", "--verified", "--collector-number", "FIC 0225",
                  "--reason", "预组转正带编号")
        self.call("deck", "set-slot", "01", "Alpha", "--status", "genuine", "--collector-number", "ONE 459",
                  "--reason", "套牌槽位补编号")
        binder_md = (self.obs/"我的牌册.md").read_text()
        self.assertIn("| 数量 | 中文名 | 英文名 | 编号 | 标识色 | 费用/色组 | GC | 来源 | 备注 |", binder_md)
        self.assertIn("| 数量 | 中文名 | 英文名 | 编号 | 标识色 | 费用 | GC | 状态 |", binder_md)
        self.assertIn("| `Maybe` | `FIC 0225` |", binder_md)
        self.assertIn("| `Beta` | `PIP 0006＋FIC 0344` |", binder_md)
        self.assertIn("| `Izzet Charm` |  |", binder_md)
        self.assertIn("| `Alpha` | `ONE 459` |", binder_md)
        self.assertIn("| `Captain` |  |", binder_md)
        hits = self.call("inventory", "search", "FIC 0225", "--scope", "binder")
        self.assertEqual([r["en_name"] for r in hits], ["Maybe"])
        self.call("binder", "set", "Beta", "--qty", "4", "--collector-number", "", "--reason", "清空编号")
        self.assertEqual(self.call("card", "lookup", "Beta")["binder_items"][0]["collector_number"], "")
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_rebase_command_removed(self):
        self.assertIn("invalid choice", self.call("migrate", ok=False))

