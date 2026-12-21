"""CLI acceptance tests. Optional real corpus inputs are always copied before use."""
import gzip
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
import threading
import unittest
import urllib.error
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, HTTPServer

if os.name != "nt":
    import fcntl
from collections import Counter
from contextlib import closing, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ENGINE_ROOT = Path(__file__).resolve().parents[2] / "plugins/mtg-card-viewer/engine"
sys.path.insert(0, str(ENGINE_ROOT))

from card_vault import cli, colors, db, formats, projections
from card_vault.deck_input import RENAME_TABLES, rename_card
from card_vault.colors import fetch_scryfall_colors, normalize_color_identity
from card_vault.config import GC, Paths, USER_AGENT
from card_vault.db import connect, initialize, now, put, save_state, set_meta, snapshot
from card_vault.invariants import validate_all

ROOT = ENGINE_ROOT
ENTRY = ROOT/"mtg_cards.py"
CLI_KEYS = {"ok", "summary", "warnings", "errors", "tx_id", "data"}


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



def seed_v3_vault(path):
    """Rebuild fixture data on the historical DDL, including its audit and state tables."""
    temp = path.with_suffix(".v3.tmp")
    with closing(connect(temp)) as conn:
        conn.executescript(db.V3_SCHEMA)
        conn.execute("ATTACH DATABASE ? AS fixture", (str(path),))
        for table in db.V3_TABLES:
            columns = ",".join(sorted(db.V3_TABLE_COLUMNS[table]))
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.execute(f"INSERT INTO main.{table} ({columns}) SELECT {columns} FROM fixture.{table}")
        conn.execute("DELETE FROM meta WHERE key='schema_family'")
        set_meta(conn, "schema_version", "3")
    os.replace(temp, path)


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
        db.backfill_binder_entries(conn)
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
        starts = []
        clock = FakeClock()

        def respond(request, timeout):
            starts.append(clock.now)
            self.assertEqual(request.full_url, "https://api.scryfall.com/cards/collection")
            self.assertEqual(request.get_method(), "POST")
            self.assertEqual(request.get_header("User-agent"), USER_AGENT)
            self.assertEqual(request.get_header("Accept"), "application/json")
            self.assertEqual(request.get_header("Content-type"), "application/json")
            self.assertEqual(request.get_header("Accept-encoding"), "gzip")
            batch = [i["name"] for i in json.loads(request.data)["identifiers"]]
            batches.append(batch)
            data = [{"name": dfc if name == "Front" else name,
                     "color_identity": ["U", "W"] if name == "Front" else []}
                    for name in batch if name not in (dfc, "Missing")]
            response = io.BytesIO(gzip.compress(json.dumps({"data": data}).encode()))
            response.headers = {"Content-Encoding": "gzip"}
            return response

        with patch("card_vault.colors.urllib.request.urlopen", respond), patch.object(colors, "_LAST_SCRYFALL_AT", None), \
                patch("card_vault.colors.time.monotonic", clock.monotonic), patch("card_vault.colors.time.sleep", clock.sleep):
            result = fetch_scryfall_colors(names)
        self.assertEqual(batches, [names[:75], names[75:], ["Front"]])
        self.assertEqual(starts, [0, 0.505, 1.010])
        self.assertEqual(result, {"cards": {**dict.fromkeys(names[:75], "C"), dfc: "WU"}, "not_found": ["Missing"]})

    def test_scryfall_retry_after_and_last_retry_timestamp(self):
        now = 1800000000
        for value, seconds in [(None, 30), ("invalid", 30), ("19", 19), ("0", 5), ("999", 120),
                               (formatdate(now + 42, usegmt=True), 42)]:
            with self.subTest(value=value), patch.object(colors, "_LAST_SCRYFALL_AT", None), \
                    patch.object(colors, "_SCRYFALL_COOLDOWN_UNTIL", 0.0), \
                    patch.object(colors.time, "time", return_value=now):
                clock = FakeClock()
                starts = []

                def respond(req, timeout):
                    starts.append(clock.now)
                    if len(starts) == 1:
                        headers = {"Retry-After": value} if value else {}
                        raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", headers, None)
                    return io.BytesIO(b'{"data":[]}')

                for _ in range(2):
                    result = colors.scryfall_json_request("https://api.scryfall.com/cards/random", urlopen=respond,
                                                          monotonic=clock.monotonic, sleep=clock.sleep)
                    self.assertEqual(result, {"data": []})
                self.assertEqual(starts, [0, seconds, seconds + 0.505])

    def test_scryfall_second_429_delays_next_call(self):
        clock = FakeClock()
        starts = []

        def respond(req, timeout):
            starts.append(clock.now)
            if len(starts) < 3:
                headers = {} if len(starts) == 1 else {"Retry-After": "90"}
                raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", headers, None)
            return io.BytesIO(b'{"data":[]}')

        options = dict(urlopen=respond, sleep=clock.sleep, monotonic=clock.monotonic)
        with patch.object(colors, "_LAST_SCRYFALL_AT", None), patch.object(colors, "_SCRYFALL_COOLDOWN_UNTIL", 0.0):
            with self.assertRaisesRegex(RuntimeError, "Scryfall 请求过于频繁（HTTP 429），请稍后重试") as failure:
                colors.scryfall_json_request("https://api.scryfall.com/cards/random", **options)
            self.assertEqual(starts, [0, 30])
            self.assertEqual(colors.scryfall_json_request("https://api.scryfall.com/cards/random", **options), {"data": []})
        self.assertEqual(failure.exception.__cause__.code, 429)
        self.assertEqual(starts, [0, 30, 120])

    def test_scryfall_default_transport_never_follows_redirects(self):
        target_hits = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.server is target:
                    target_hits.append(self.path)
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{}')
                else:
                    self.send_response(int(self.path[1:]))
                    self.send_header("Location", f"http://127.0.0.1:{target.server_port}/target")
                    self.end_headers()

            def log_message(self, *args):
                pass

        def serve():
            server = HTTPServer(("127.0.0.1", 0), Handler)
            self.addCleanup(server.server_close)
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
            thread.start()
            self.addCleanup(thread.join)
            self.addCleanup(server.shutdown)
            return server

        target, source = serve(), serve()
        with patch.object(colors, "_LAST_SCRYFALL_AT", None), patch("urllib.request.proxy_bypass", return_value=True):
            for code in (301, 302, 303, 307, 308):
                with self.subTest(code=code), self.assertRaises(urllib.error.HTTPError) as failure:
                    colors.scryfall_json_request(f"http://127.0.0.1:{source.server_port}/{code}", min_interval=0)
                with closing(failure.exception) as error:
                    self.assertEqual(error.code, code)
                self.assertEqual(target_hits, [])

    @patch.object(colors, "_LAST_SCRYFALL_AT", None)
    @patch.object(colors, "_SCRYFALL_COOLDOWN_UNTIL", 0.0)
    def test_scryfall_custom_transport_checks_final_origin_before_read(self):
        url = "https://api.scryfall.com/cards/search"
        for origin in ("http://api.scryfall.com", "https://example.test", "https://api.scryfall.com:443",
                       "https://user:pass@api.scryfall.com"):
            response = io.BytesIO(b"unreadable JSON")
            response.geturl = lambda: origin + "/cards/search"
            with self.subTest(origin=origin), self.assertRaisesRegex(ValueError, "来源"):
                colors.scryfall_json_request(url, urlopen=lambda *a, **kw: response, min_interval=0)
            self.assertTrue(response.closed)


class FakeClock:
    def __init__(self):
        self.now = 0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class SubprocessContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        db_path, docs_dir, repo_dir = root/"data/vault.sqlite3", root/"obs", root/"repo"
        seed_vault(db_path, docs_dir, repo_dir)
        cls.options = ["--db", str(db_path), "--docs-dir", str(docs_dir),
                       "--repo-dir", str(repo_dir), "--json"]

    def run_cli(self, *args, ok):
        proc = subprocess.run([sys.executable, "-B", str(ENTRY), *self.options, *args],
                              capture_output=True)
        self.assertEqual(proc.stderr, b"")
        self.assertEqual(proc.returncode, 0 if ok else 1, proc.stdout)
        result = json.loads(proc.stdout.decode("utf-8"))
        self.assertEqual(set(result), CLI_KEYS)
        self.assertIs(result["ok"], ok)
        return result

    def test_lookup_success(self):
        result = self.run_cli("card", "lookup", "Forest", ok=True)
        self.assertEqual(result["data"]["card"]["en_name"], "Forest")

    def test_lookup_business_error(self):
        result = self.run_cli("card", "lookup", "NoSuchCard", ok=False)
        self.assertEqual(result["data"]["error_code"], "CARD_NOT_FOUND")
        self.assertTrue(result["errors"])

    def test_argparse_error(self):
        result = self.run_cli("deck", "swap", "01", ok=False)
        self.assertEqual(result["data"], {})
        self.assertIn("argument", str(result["errors"]))


class VaultTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._template_dir = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls._template_dir.cleanup)
        cls._template_root = Path(cls._template_dir.name).resolve()
        db_path = cls._template_root/"data/vault.sqlite3"
        docs_dir = cls._template_root/"obs"
        repo_dir = cls._template_root/"repo"
        seed_vault(db_path, docs_dir, repo_dir)
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = cli.main(["--db", str(db_path), "--docs-dir", str(docs_dir),
                           "--repo-dir", str(repo_dir), "--json", "sync", "--force-overwrite"])
        if rc != 0 or err.getvalue():
            raise AssertionError((rc, out.getvalue(), err.getvalue()))
        result = json.loads(out.getvalue())
        if set(result) != CLI_KEYS or result["ok"] is not True:
            raise AssertionError(result)
        for suffix in ("-wal", "-shm", "-journal"):
            sidecar = Path(str(db_path) + suffix)
            if sidecar.exists():
                raise AssertionError(f"Unexpected template file: {sidecar}")
        if not Path(str(db_path) + ".lock").is_file():
            raise AssertionError(f"Missing template lock: {db_path}.lock")

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        shutil.copytree(self._template_root, self.root, dirs_exist_ok=True)
        self.obs = self.root/"obs"
        self.repo = self.root/"repo"
        self.db = self.root/"data/vault.sqlite3"
        self.options = ["--db", str(self.db), "--docs-dir", str(self.obs),
                        "--repo-dir", str(self.repo), "--json"]

    def _parse_cli_output(self, raw_stdout, raw_stderr, rc, args, ok=True):
        self.assertEqual(raw_stderr, "", (args, raw_stderr))
        self.assertTrue(raw_stdout, (args, raw_stderr))
        result = json.loads(raw_stdout)
        self.assertEqual(set(result), CLI_KEYS)
        self.assertEqual((rc, result["ok"]), (0 if ok else 1, ok), (args, result))
        return result["data"] if ok else str(result["errors"])

    def call(self, *args, ok=True):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = cli.main([*self.options, *map(str, args)])
        return self._parse_cli_output(out.getvalue(), err.getvalue(), rc, args, ok=ok)

    def call_subprocess(self, *args, ok=True):
        proc = subprocess.run([sys.executable, "-B", str(ENTRY), *self.options, *map(str, args)],
                              capture_output=True)
        stdout = proc.stdout.decode("utf-8")
        stderr = proc.stderr.decode("utf-8")
        return self._parse_cli_output(stdout, stderr, proc.returncode, args, ok=ok)

    def lookup(self, name):
        return self.call("card", "lookup", name)

    def test_audit_detects_invalid_and_orphan_printings(self):
        with closing(connect(self.db)) as conn:
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.execute("PRAGMA ignore_check_constraints=ON")
            from card_vault import printings
            from card_vault import binders
            binders.entries_set_printing(conn, "Beta", dict(set_code="abc", collector_number="10"), 1)
            conn.execute("UPDATE item_printings SET qty=1.5,lang='english'")
            put(conn, "card_printings", dict(en_name="Beta", set_code="abc", collector_number="99", updated_at=now()))
            errors = {r["code"] for r in validate_all(conn)}
            self.assertTrue({"INVALID_PRINTING_QTY", "INVALID_PRINTING_ATTR", "ORPHAN_CARD_PRINTING"} <= errors)
            conn.execute("DELETE FROM binder_items WHERE en_name='Beta'")
            self.assertIn("PRINTING_OVERFLOW", {r["code"] for r in validate_all(conn)})
            printings.assign(conn, ("14", "main"), "Forest", dict(set_code="tst", collector_number="1"), 1)
            self.assertIn("FRIEND_DECK_PRINTING", {r["code"] for r in validate_all(conn)})

    def test_binder_batch_rejects_printings_above_entry_qty(self):
        for groups in ([dict(set_code="cmm", collector_number="410", qty=2)],
                       [dict(set_code="cmm", collector_number=cn) for cn in ("410", "411")]):
            batch = json.dumps([dict(en_name="Forest", qty=1, printings=groups)])
            for mode in ("add", "max", "keep-verified"):
                with self.subTest(mode=mode, groups=groups):
                    error = self.call("binder", "add", "--merge-mode", mode, "--batch-json", batch, ok=False)
                    self.assertIn("PRINTING_OVERFLOW", error)
                    self.assertEqual(self.lookup("Forest")["binder_items"], [])

    def test_printing_set_remove_batch_and_markdown(self):
        self.call("binder", "set", "Beta", "--qty", "4", "--collector-number", "old note")
        flags = ["--location", "binder", "--set", " CMM ", "--collector-number", "410★", "--lang", "EN"]
        first = self.call("printing", "set", "Beta", *flags, "--set-name", "Masters", "--qty", "2")
        self.call("printing", "set", "Beta", "--location", "binder", "--set", "cmm", "--collector-number", "410★",
                  "--lang", "zhs", "--finish", "foil")
        row = self.lookup("Beta")["binder_items"][0]
        self.assertEqual([(r["lang"], r["qty"], r["set_name"]) for r in row["printings"]],
                         [("en", 2, "Masters"), ("zhs", 1, "Masters")])
        md = (self.obs/"我的牌册.md").read_text()
        for label in ("CMM #410★", "简中·闪", "(2×EN)", "old note"):
            self.assertIn(label, md)
        before = tree(self.root)
        self.assertIn("PRINTING_OVERFLOW", self.call("printing", "set", "Beta", *flags, "--qty", "2", ok=False))
        self.assertEqual(tree(self.root), before)
        self.call("printing", "remove", "Beta", *flags)
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["printings"][0]["qty"], 1)
        self.call("printing", "set", "Beta", *flags, "--replace", "--qty", "4")
        self.assertEqual(len(self.lookup("Beta")["binder_items"][0]["printings"]), 1)
        self.call("rollback", first["backup_id"], "--sync")
        self.assertFalse(self.lookup("Beta")["binder_items"][0]["printings"])
        groups = [dict(set_code="tst", collector_number="01", qty=1),
                  dict(set_code="tst", collector_number="★", lang="ja", finish="etched", qty=2)]
        self.call("binder", "set", "--batch-json", json.dumps([dict(en_name="Beta", qty=3, printings=groups)]))
        result = self.call("binder", "remove", "Beta", "--qty", "2", "--dry-run")
        self.assertIn("★", str(result["warnings"]))
        self.call("binder", "set", "Beta", "--qty", "1")
        remaining = self.lookup("Beta")["binder_items"][0]["printings"]
        self.assertEqual([(r["collector_number"], r["qty"]) for r in remaining], [("01", 1)])
        self.call("binder", "remove", "Beta")
        with closing(connect(self.db)) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM card_printings").fetchone()[0], 0)

    def test_printing_set_batch_json(self):
        self.call("binder", "set", "Beta", "--qty", "4")
        batch = [dict(en_name="Beta", set_code="cmm", collector_number="410", qty=2, set_name="Masters"),
                 dict(name="Academy Ruins", set_code="cmm", collector_number="411", lang="zhs", finish="foil")]
        dry = self.call("printing", "set", "--location", "binder", "--batch-json", json.dumps(batch), "--dry-run")
        self.assertEqual((dry["dry_run"], dry["printing_batch"]), (True, 2))
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["printings"], [])
        result = self.call("printing", "set", "--location", "binder", "--batch-json", json.dumps(batch))
        self.assertEqual(result["printing_batch"], 2)
        self.assertEqual([(r["set_code"], r["collector_number"], r["lang"], r["finish"], r["qty"], r["set_name"])
                          for r in self.lookup("Beta")["binder_items"][0]["printings"]],
                         [("cmm", "410", "", "", 2, "Masters")])
        self.assertEqual([(r["collector_number"], r["lang"], r["finish"], r["qty"])
                          for r in self.lookup("Academy Ruins")["binder_items"][0]["printings"]],
                         [("411", "zhs", "foil", 1)])
        # 命令行给出的是整批默认值，单条可以覆盖。
        defaults = [dict(en_name="Beta", set_code="cmm", collector_number="412"),
                    dict(en_name="Beta", set_code="cmm", collector_number="413", lang="ja")]
        self.call("printing", "set", "--location", "binder", "--lang", "zhs", "--finish", "foil",
                  "--batch-json", json.dumps(defaults))
        self.assertEqual([(r["collector_number"], r["lang"], r["finish"], r["qty"])
                          for r in self.lookup("Beta")["binder_items"][0]["printings"]],
                         [("410", "", "", 2), ("412", "zhs", "foil", 1), ("413", "ja", "foil", 1)])
        self.call("printing", "set", "--location", "binder", "--batch-json", json.dumps(
            [dict(en_name="Beta", set_code="cmm", collector_number="414", replace=True)]))
        self.assertEqual([(r["collector_number"], r["qty"])
                          for r in self.lookup("Beta")["binder_items"][0]["printings"]], [("414", 1)])
        # 批量是单事务：任何一条失败都不得留下前面几条的写入。
        before = tree(self.root)
        overflow = [dict(en_name="Beta", set_code="cmm", collector_number="415"),
                    dict(en_name="Academy Ruins", set_code="cmm", collector_number="416", qty=5)]
        self.assertIn("PRINTING_OVERFLOW", self.call("printing", "set", "--location", "binder",
                                                     "--batch-json", json.dumps(overflow), ok=False))
        self.assertEqual(tree(self.root), before)
        path = self.root/"printings.json"
        path.write_text(json.dumps([dict(en_name="Captain", set_code="cmm", collector_number="1", role="commander"),
                                    dict(en_name="Alpha", set_code="cmm", collector_number="2"),
                                    dict(en_name="Forest", set_code="cmm", collector_number="3", qty=3)]),
                        encoding="utf-8")
        self.call("printing", "set", "--location", "deck:01", "--batch-json", str(path))
        self.assertEqual([(r["set_code"], r["collector_number"], r["qty"])
                          for r in self.lookup("Captain")["deck_cards"][0]["printings"]], [("cmm", "1", 1)])
        self.assertEqual([r["collector_number"] for r in self.lookup("Alpha")["deck_cards"][0]["printings"]], ["2"])
        self.assertEqual([(r["collector_number"], r["qty"])
                          for r in self.lookup("Forest")["deck_cards"][0]["printings"]], [("3", 3)])
        self.assertEqual(self.call("audit")["errors"], [])
        self.assertIn("FRIEND_DECK_PRINTING", self.call(
            "printing", "set", "--location", "deck:14", "--batch-json",
            json.dumps([dict(en_name="Forest", set_code="cmm", collector_number="1")]), ok=False))

    def test_printing_set_batch_replace_preserves_multiple_entries_for_same_card(self):
        self.call("binder", "set", "Beta", "--qty", "4")
        self.call("printing", "set", "Beta", "--location", "binder", "--set", "cmm", "--collector-number", "414")
        binder_batch = [dict(en_name="Beta", set_code="cmm", collector_number="415", qty=2),
                        dict(en_name="Beta", set_code="cmm", collector_number="416", qty=2)]
        self.call("printing", "set", "--location", "binder", "--replace", "--batch-json", json.dumps(binder_batch))
        self.assertEqual([(r["collector_number"], r["qty"])
                          for r in self.lookup("Beta")["binder_items"][0]["printings"]],
                         [("415", 2), ("416", 2)])
        before = tree(self.root)
        overflow = [dict(en_name="Beta", set_code="cmm", collector_number="417", qty=2),
                    dict(en_name="Beta", set_code="cmm", collector_number="418", qty=3)]
        self.assertIn("PRINTING_OVERFLOW", self.call("printing", "set", "--location", "binder", "--replace",
                                                     "--batch-json", json.dumps(overflow), ok=False))
        self.assertEqual(tree(self.root), before)
        self.call("printing", "set", "Forest", "--location", "deck:01", "--set", "cmm", "--collector-number", "3",
                  "--qty", "3")
        deck_batch = [dict(en_name="Forest", set_code="cmm", collector_number="10", qty=1),
                      dict(en_name="Forest", set_code="cmm", collector_number="11", qty=2)]
        self.call("printing", "set", "--location", "deck:01", "--replace", "--batch-json", json.dumps(deck_batch))
        self.assertEqual([(r["collector_number"], r["qty"])
                          for r in self.lookup("Forest")["deck_cards"][0]["printings"]],
                         [("10", 1), ("11", 2)])
        self.assertEqual(self.call("audit")["errors"], [])

    def test_printing_set_rejects_incomplete_arguments(self):
        batch = json.dumps([dict(en_name="Beta", set_code="cmm", collector_number="410")])
        self.assertIn("--batch-json", self.call("printing", "set", "Beta", "--location", "binder", "--set", "cmm",
                                                "--collector-number", "410", "--batch-json", batch, ok=False))
        self.assertIn("--location", self.call("printing", "set", "--batch-json", batch, ok=False))
        for entry, message in (([], "非空"),
                               ([dict(en_name="Beta", set_code="cmm")], "collector_number"),
                               ([dict(set_code="cmm", collector_number="410")], "en_name"),
                               ([dict(en_name="Beta", set_code="cmm", collector_number="410", rarity=5)], "字符串"),
                               ([dict(en_name="Beta", set_code="cmm", collector_number="410", qty=0)], "正整数"),
                               ([dict(en_name="Beta", set_code="cmm", collector_number="410", role="side")], "role"),
                               ([dict(en_name="Beta", set_code="cmm", collector_number="410", collectorNumber="410")],
                                "未知字段")):
            with self.subTest(entry=entry):
                self.assertIn(message, self.call("printing", "set", "--location", "binder",
                                                 "--batch-json", json.dumps(entry), ok=False))
        for args in (["--location", "binder", "--set", "cmm", "--collector-number", "410"],
                     ["Beta", "--location", "binder", "--collector-number", "410"],
                     ["Beta", "--location", "binder", "--set", "cmm"]):
            with self.subTest(args=args):
                self.assertIn("printing set 需要", self.call("printing", "set", *args, ok=False))
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["printings"], [])

    def test_swap_moves_before_cascade_and_explicit_selection(self):
        version = ["--set", "tst", "--collector-number", "7", "--lang", "zhs", "--finish", "foil"]
        self.call("printing", "set", "Alpha", "--location", "deck:01", *version)
        self.call("printing", "set", "Beta", "--location", "binder", "--qty", "2", *version)
        self.call("deck", "swap", "01", "--out", "Alpha", "--in", "Beta")
        self.assertEqual(self.lookup("Alpha")["binder_items"][0]["printings"][0]["qty"], 1)
        self.assertEqual(self.lookup("Beta")["deck_cards"][0]["printings"][0]["lang"], "zhs")
        self.assertEqual(self.lookup("Beta")["binder_items"][0]["printings"][0]["qty"], 1)
        explicit = json.dumps([dict(name="Alpha", set_code="cmm", collector_number="410", source="binder")])
        result = self.call("deck", "swap", "01", "--out", "Beta", "--in-spec", explicit)
        self.assertTrue(result["warnings"])
        self.assertEqual(self.lookup("Alpha")["deck_cards"][0]["printings"][0]["collector_number"], "410")
        self.call("printing", "set", "Forest", "--location", "deck:01", *version)
        self.call("deck", "swap", "01", "--out", "Forest", "--in", "Forest", "--source", "new")
        forest = self.lookup("Forest")
        self.assertEqual(forest["binder_items"][0]["printings"], [])
        self.assertEqual(forest["deck_cards"][0]["printings"][0]["qty"], 1)
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_transit_and_proxy_printings(self):
        spec = ["--set", "abc", "--collector-number", "12†", "--lang", "ja"]
        self.call("transit", "add", "Alpha", *spec)
        self.assertEqual(self.lookup("Alpha")["unbound_transit_printings"][0]["qty"], 1)
        self.assertIn("未绑定合计", (self.obs/"我的牌册.md").read_text())
        self.call("transit", "add", "Alpha", "--deck-id", "01")
        row = self.lookup("Alpha")
        self.assertEqual(row["unbound_transit_printings"], [])
        self.assertEqual(row["deck_cards"][0]["printings"][0]["collector_number"], "12†")
        self.call("transit", "arrive", "Alpha")
        self.assertEqual(self.lookup("Alpha")["deck_cards"][0]["printings"][0]["qty"], 1)
        self.call("transit", "add", "Alpha", "--deck-id", "01", *spec)
        self.call("proxy", "add", "Alpha", "--set", "proxy", "--collector-number", "22")
        self.call("transit", "cancel", "Alpha", "--source", "idle_proxy")
        self.assertEqual(self.lookup("Alpha")["deck_cards"][0]["printings"][0]["set_code"], "proxy")
        self.call("deck", "set-slot", "01", "Alpha", "--status", "in_transit", *spec)
        self.call("deck", "swap", "01", "--out", "Alpha", "--out-dest", "binder", "--in", "Beta")
        row = self.lookup("Alpha")
        self.assertEqual(row["idle_proxies"][0]["printings"][0]["qty"], 1)
        self.assertEqual(row["unbound_transit_printings"][0]["qty"], 1)
        self.call("transit", "arrive", "Alpha")
        self.assertEqual(self.lookup("Alpha")["binder_items"][0]["printings"][0]["lang"], "ja")
        self.call("transit", "add", "Alpha", *spec)
        self.assertTrue(self.call("transit", "cancel", "Alpha")["warnings"])
        self.call("proxy", "remove", "Alpha")
        self.assertEqual(self.lookup("Alpha")["unbound_transit_printings"], [])
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_planned_slot_printing_and_source_boundaries(self):
        version = ("--set", "cmm", "--collector-number", "1")
        slot = ("deck", "set-slot", "01", "Forest", "--status")
        self.call("printing", "set", "Forest", "--location", "deck:01", *version)
        self.call("printing", "set", "Forest", "--location", "deck:01", "--set", "abc", "--collector-number", "2")
        for flag in ("--consume-binder", "--return-proxy"):
            self.assertIn("同状态", self.call(*slot, "genuine", "--note", "test", flag, ok=False))
        self.assertIn("UNOWNED_DECK_PRINTING", self.call(*slot, "unowned", *version, ok=False))
        self.call(*slot, "unowned", "--note", "规划")
        row = self.lookup("Forest")
        owned = next(s for s in row["deck_cards"] if s["deck_id"] == "01")
        self.assertEqual((owned["physical_status"], owned["printings"]), ("unowned", []))
        self.assertEqual(row["binder_items"][0]["qty"], owned["qty"])
        self.assertEqual({(r["set_code"], r["qty"]) for r in row["binder_items"][0]["printings"]},
                         {("abc", 1), ("cmm", 1)})
        self.assertIn("UNOWNED_DECK_PRINTING", self.call(*slot, "unowned", *version, ok=False))
        self.assertIn("来源与槽位状态不符", self.call(*slot, "unowned", "--source", "binder", "--note", "x", ok=False))
        assign = ("printing", "set", "Forest", *version)
        self.assertIn("UNOWNED_DECK_PRINTING", self.call(*assign, "--location", "deck:01", ok=False))
        self.assertIn("没有 commander 槽位", self.call(*assign, "--location", "deck:01", "--role", "commander", ok=False))
        self.assertIn("FRIEND_DECK_PRINTING", self.call(*assign, "--location", "deck:14", "--role", "commander", ok=False))
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])
        from card_vault import printings
        with closing(connect(self.db)) as conn:
            self.assertEqual(printings.capacity(conn, ("01", "main"), "Forest"), 0)
            printings.assign(conn, ("01", "main"), "Forest", dict(set_code="cmm", collector_number="1"), 1)
            self.assertIn("UNOWNED_DECK_PRINTING", {e["code"] for e in validate_all(conn)})
        self.assertIn("UNOWNED_DECK_PRINTING", self.call("binder", "add", "Forest", ok=False))

    def test_printing_validation_and_friend_limit(self):
        flags = ["--location", "binder", "--set", "cmm", "--collector-number", "123"]
        for extra in (["--set", "x"], ["--lang", "toolong"], ["--finish", "other"],
                      ["--collector-number", "a/b"], ["--collector-number", "1 2"],
                      ["--collector-number", "a\\b"], ["--collector-number", "a|b"]):
            self.assertIn("INVALID_PRINTING_ATTR", self.call("printing", "set", "Beta", *flags, *extra, ok=False))
        self.assertIn("INVALID_PRINTING_ATTR", self.call("binder", "add", "Beta", "--set", "cmm", ok=False))
        self.assertIn("FRIEND_DECK_PRINTING", self.call("printing", "set", "Forest", *flags,
                                                        "--location", "deck:14", ok=False))
        self.call("precon", "promote", "Maybe", "--set", "abc", "--collector-number", "A☆")
        row = self.lookup("Maybe")["binder_items"][0]
        self.assertEqual((row["collector_number"], row["printings"][0]["collector_number"]), ("", "A☆"))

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
                self.assertFalse(any(Path(str(src)+suffix).exists() for suffix in ("-wal", "-shm", "-journal")))
                with closing(sqlite3.connect(Path(src).as_uri()+"?mode=ro", uri=True)) as db_conn:
                    self.assertEqual(db_conn.execute("PRAGMA journal_mode").fetchone()[0], "delete")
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

    def test_single_slash_resolution_respects_literal_names_and_translations(self):
        from card_vault.catalog import catalog
        from card_vault.queries import exact_cards, resolve
        with closing(connect(self.db)) as conn:
            catalog(conn, "Left // Right")
            self.assertEqual(resolve(conn, " left / RIGHT "), "Left // Right")
            catalog(conn, "Translated", zh="Left / Right*")
            self.assertEqual(resolve(conn, "Left / Right"), "Translated")
            catalog(conn, "Literal", zh="Left / Right")
            self.assertEqual(resolve(conn, "Left / Right"), "Literal")
            catalog(conn, "Left / Right")
            self.assertEqual(resolve(conn, "Left / Right"), "Left / Right")
            catalog(conn, "A / B // C")
            catalog(conn, "A // B")
            self.assertEqual(resolve(conn, "A / B"), "A / B // C")
            catalog(conn, "Other", zh="X // Y")
            self.assertEqual(exact_cards(conn, "X / Y"), [])

    def test_swap_mismatch_groups_both_sides_and_checks_resolved_totals_read_only(self):
        from card_vault.operations import swap
        from types import SimpleNamespace
        with closing(connect(self.db)) as conn:
            conn.execute("BEGIN")
            rename_card(conn, "Alpha", "Alpha // Omega")
            conn.execute("PRAGMA query_only=ON")
            args = SimpleNamespace(deck_id="01", out=["Alpha / Omega", "2 ALPHA // OMEGA", "Alpha",
                                                      "Beta", "Unknown", "97 Forest"],
                                   in_cards=["Left / Right", "2 Delta", "delta"],
                                   in_spec=json.dumps([{"card": "LEFT // Right", "qty": "3"},
                                                       {"en_name": "Delta"}, {"name": "Delta"}, {}]))
            with self.assertRaises(ValueError) as caught:
                swap(conn, args)
            error = str(caught.exception)
            for fragment in ("换入换出张数须相等，保持 100 张（换出 103 张，换入 10 张，差 93 张）",
                             "换出重复：Alpha / Omega（3 条，共 4 张）", "换出多张：ALPHA // OMEGA（2 张）",
                             "97 张", "换入重复：Left / Right（2 条，共 4 张）", "Delta（4 条，共 5 张）",
                             "换入多张：Delta（2 张）", "无法唯一解析：Unknown", "不在套牌：Beta",
                             "换出超量：Alpha // Omega（需 4，当前 1）", "Forest（需 97，当前 96）"):
                self.assertIn(fragment, error)
            self.assertNotIn("无法唯一解析：Left", error)

    def test_swap_mismatch_keeps_distinct_exact_slash_names(self):
        from card_vault.catalog import catalog
        from card_vault.operations import swap
        from types import SimpleNamespace
        with closing(connect(self.db)) as conn:
            for name in ("A / B", "A // B"):
                catalog(conn, name)
            args = SimpleNamespace(deck_id="01", out=["A / B", "A // B"], in_cards=["Beta"], in_spec=None)
            with self.assertRaisesRegex(ValueError, "换出 2 张，换入 1 张，差 1 张") as caught:
                swap(conn, args)
            self.assertNotIn("换出重复", str(caught.exception))

    def test_swap_zero_outgoing_validates_incoming_and_handles_unnamed_specs(self):
        from card_vault.operations import swap
        from types import SimpleNamespace
        with closing(connect(self.db)) as conn:
            args = SimpleNamespace(deck_id="01", out=[], in_cards=[], in_spec='[{"qty":0}]')
            with self.assertRaisesRegex(ValueError, "需要正整数"):
                swap(conn, args)
            args.in_spec = '[{}, {"name":" "}, {"en_name":42}]'
            with self.assertRaisesRegex(ValueError, "^换入换出张数须相等，保持 100 张（换出 0 张，换入 3 张）$"):
                swap(conn, args)
        error = self.call("deck", "swap", "01", "--out", "Alpha", "--in", "Beta", "beta", ok=False)
        self.assertIn("换出 1 张，换入 2 张，差 1 张）；换入重复：Beta（2 条，共 2 张）", error)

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
        version = ("--set", "cmm", "--collector-number", "7")
        self.call("printing", "set", "Alpha", "--location", "deck:01", *version)
        for newline in SLOT_LINE_BREAKS:
            note = "待购" + newline
            write(notes, json.dumps({"Alpha": note}))
            commands = [
                ["deck", "import", "26", str(deckfile), "--owner", "--default-source", "unowned",
                 "--slot-notes-json", str(notes)],
                ["deck", "set-slot", "01", "Alpha", "--status", "unowned", "--note", note],
                ["deck", "set-slot", "01", "Alpha", "--status", "unowned", *version, "--note", note],
                ["deck", "set-slot", "01", "Alpha", "--status", "genuine", *version, "--note", note],
                ["deck", "swap", "01", "--out", "Alpha", "--in-spec",
                 json.dumps([{"name": "Beta", "source": "binder", "note": note}])],
            ]
            for cmd in commands:
                with self.subTest(command=cmd[:2], note=note):
                    before = tree(self.root)
                    self.assertIn("槽位备注必须为单行文本", self.call(*cmd, ok=False))
                    self.assertEqual(tree(self.root), before)

        before = tree(self.root)
        self.assertIn("槽位备注必须为文本", self.call("deck", "swap", "01", "--out", "Alpha", "--in-spec",
                      json.dumps([{"name": "Beta", "source": "binder", "qty": 2, "note": None}]), ok=False))
        self.assertEqual(tree(self.root), before)

    def test_audit_identifies_multiline_slot_note(self):
        with closing(connect(self.db)) as conn:
            for newline in SLOT_LINE_BREAKS:
                conn.execute("UPDATE deck_cards SET note=? WHERE en_name='Alpha'", ("待购" + newline,))
                self.assertIn({"code": "INVALID_SLOT_NOTE", "deck_id": "01", "en_name": "Alpha"},
                              validate_all(conn))

    def test_projected_slot_note_round_trip(self):
        for note in ("待购 | 等登记 #123", "原文 `#123` | 裸号 #456 &amp; &lt;", "手写 `文字`",
                     "<span data-slot-note>&amp;</span>", "原文 </span>", "中间\t制表",
                     r"a\|b", "末尾\\"):
            with self.subTest(note=note):
                self.call("deck", "set-slot", "01", "Alpha", "--status", "genuine", "--note", "  "+note+"  ")
                markdown = (self.obs/"套牌/01 测试.md").read_text()
                cell = next(row["槽位备注"] for row in formats.table(markdown)
                            if row.get("英文名") == "`Alpha`")
                self.assertEqual(formats.read_slot_note(cell), note)
                if note == "待购 | 等登记 #123":
                    self.assertIn(r"待购 \| 等登记 `#123`", markdown)

    def test_rename_tables_covers_all_card_foreign_keys(self):
        with closing(connect(self.db)) as conn:
            tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")]
            references = {t for t in tables for fk in conn.execute(f'PRAGMA foreign_key_list("{t}")')
                          if fk[2] == "cards" and fk[4] == "en_name"}
        self.assertEqual(references - set(RENAME_TABLES), {"binder_items", "binder_entries", "item_printings"})

    def seed_active_printings(self):
        self.call("printing", "set", "Alpha", "--location", "deck:01", "--set", "cmm", "--collector-number", "7")
        self.call("printing", "set", "Beta", "--location", "binder", "--set", "cmm", "--collector-number", "8", "--qty", "2")

    def assert_active_printings(self, before, after, active_name):
        for table in ("card_printings", "deck_card_printings", "item_printings"):
            self.assertEqual(before[table], after[table], table)
        self.assertIn(("01", active_name, "main", "cmm", "7", "", ""), after["deck_card_printings"])

    def check_planned_import_preserves_active_deck(self, listed_name, *, active_full=False):
        self.seed_active_printings()
        full = "Alpha // Omega"
        active_name = full if active_full else "Alpha"
        if active_full:
            with closing(connect(self.db)) as conn, conn:
                conn.execute("BEGIN")
                rename_card(conn, "Alpha", full)
            self.call("sync")
        deckfile = self.root/"26_planned.txt"
        write(deckfile, f"99 Forest\n1 {listed_name}\n")
        metadata, notes, sources = (self.root/f for f in ("metadata.json", "notes.json", "sources.json"))
        write(metadata, json.dumps([
            {"name": "Alpha" if active_full else full, "type_line": "Legendary Creature", "color_identity": ["U"]},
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
        self.assert_active_printings(before, after, active_name)
        for table_name in ("cards", "binder_items", "precon_maybe_items", "in_transit_items", "idle_proxies"):
            self.assertEqual(after[table_name], before[table_name], table_name)
        active_slots = self.call("deck", "show", "01")["cards"]
        self.assertEqual(next(s["physical_status"] for s in active_slots if s["en_name"] == active_name), "genuine")
        slots = self.call("deck", "show", "26")["cards"]
        self.assertEqual({s["en_name"]: (s["role"], s["physical_status"], s["note"]) for s in slots},
                         {active_name: ("commander", "unowned", "待购"), "Forest": ("main", "unowned", "")})
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_planned_import_preserves_active_front_name(self):
        self.check_planned_import_preserves_active_deck("Alpha")

    def test_planned_import_preserves_active_full_name_alias(self):
        self.check_planned_import_preserves_active_deck("Alpha // Omega")

    def test_planned_import_front_metadata_preserves_active_full_name(self):
        self.check_planned_import_preserves_active_deck("Alpha", active_full=True)

    def test_planned_import_per_card_sources_without_default_preserves_active_deck(self):
        with closing(connect(self.db)) as conn:
            conn.execute("UPDATE cards SET primary_category='' WHERE en_name='Alpha'")
        self.seed_active_printings()
        deckfile = self.root/"26_per_card.txt"
        write(deckfile, "98 Forest\n1 Alpha\n1 New Plan Card\n")
        metadata, sources = self.root/"metadata.json", self.root/"sources.json"
        full = "Alpha // Omega"
        write(metadata, json.dumps([
            {"name": full, "type_line": "Artifact", "color_identity": ["U"]},
            {"name": "Forest", "type_line": "Basic Land", "color_identity": ["G"]},
            {"name": "New Plan Card", "type_line": "Artifact", "color_identity": [], "zh_name": "新规划牌"}]))
        command = ("deck", "import", "26", str(deckfile), "--owner", "--commander", "New Plan Card",
                   "--source-json", str(sources), "--metadata-json", str(metadata))
        for conflict in ({"新规划牌": "unowned", "New Plan Card": "new"},
                         {"New Plan Card": "new", "新规划牌": "unowned"},
                         {"Alpha": "new", full: "unowned"}):
            write(sources, json.dumps({"Forest": "unowned", **conflict}))
            self.assertIn("source-json 中多个名称对应同一槽位", self.call(*command, ok=False))
        write(sources, json.dumps({"Forest": "unowned", full: "unowned", "新规划牌": "unowned"}))
        files = {p: p.read_bytes() for p in (self.repo/"01_test.txt", self.obs/"套牌/01 测试.md")}
        with closing(connect(self.db)) as conn:
            before = snapshot(conn)
        result = self.call(*command)
        for path, content in files.items():
            self.assertNotIn(str(path), result["changed_files"])
            self.assertEqual(path.read_bytes(), content)
        with closing(connect(self.db)) as conn:
            after = snapshot(conn)
            self.assert_active_printings(before, after, "Alpha")
            self.assertEqual(after["cards"][("Alpha",)], before["cards"][("Alpha",)])
            self.assertFalse(conn.execute("SELECT 1 FROM cards WHERE en_name=?", (full,)).fetchone())
        slots = self.call("deck", "show", "26")["cards"]
        self.assertEqual(next(s["note_section_label"] for s in slots if s["en_name"] == "Alpha"), "神器")
        self.assertEqual({s["en_name"]: s["physical_status"] for s in slots},
                         {"Alpha": "unowned", "Forest": "unowned", "New Plan Card": "unowned"})

    def import_with_snapshot(self, did, listing, records, sources=None, *, ok=True):
        deckfile, metadata, overrides = (self.root/f for f in ("plan.txt", "metadata.json", "sources.json"))
        write(deckfile, listing)
        write(metadata, json.dumps([*records, {"name": "Forest", "type_line": "Basic Land", "color_identity": ["G"]}]))
        write(overrides, json.dumps(sources or {}))
        return self.call("deck", "import", did, str(deckfile), "--owner", "--default-source", "unowned",
                         "--metadata-json", str(metadata), "--source-json", str(overrides), ok=ok)

    def test_import_reuses_unslotted_reversible_keys_with_and_without_metadata(self):
        from card_vault.catalog import catalog
        for i, legacy in enumerate(("X // X", "Y / Y", "A // B // A", "Z / Z", "W // W")):
            name = legacy[0] if i != 2 else "A // B"
            with closing(connect(self.db)) as conn:
                catalog(conn, legacy, category="生物", color_identity="U")
            did = str(30 + i)
            listing = "99 Forest\n1 " + name + "\n"
            if i < 3:
                self.import_with_snapshot(did, listing, [dict(name=name, type_line="Creature", color_identity=["U"])])
            else:
                path = self.root/"legacy.txt"
                write(path, listing)
                self.call("deck", "import", did, path, "--owner", "--default-source", "unowned")
            with closing(connect(self.db)) as conn:
                self.assertIsNone(conn.execute("SELECT 1 FROM cards WHERE en_name=?", (name,)).fetchone())
                self.assertEqual(conn.execute("SELECT en_name FROM deck_cards WHERE deck_id=? AND role='commander'",
                                              (did,)).fetchone()[0], legacy)

    def test_reversible_unicode_lowercase(self):
        from card_vault.formats import canonical_reversible_name
        self.assertEqual(canonical_reversible_name("Straße // STRASSE"), "Straße // STRASSE")

    def test_metadata_reuses_reversible_row_before_standalone_front(self):
        from card_vault.catalog import catalog
        from card_vault.deck_input import apply_metadata
        with closing(connect(self.db)) as conn:
            catalog(conn, "A", zh="独立", color_identity="G")
            catalog(conn, "A // B // A")
            before = tuple(conn.execute("SELECT * FROM cards WHERE en_name='A'").fetchone())
            for name in ("A // B", "A // B // A"):
                record = dict(name=name, layout="reversible_card", zh_name="双面", color_identity=["U"])
                aliases = apply_metadata(conn, [record], ["A // B"])
                self.assertEqual(aliases["a // b"], "A // B // A")
                self.assertEqual(tuple(conn.execute("SELECT * FROM cards WHERE en_name='A'").fetchone()), before)
                row = conn.execute("SELECT zh_name,color_identity FROM cards WHERE en_name='A // B // A'")
                self.assertEqual(tuple(row.fetchone()), ("双面", "U"))

    def test_explicit_commander_notes_and_sources_reuse_reversible_key(self):
        from card_vault.catalog import catalog
        with closing(connect(self.db)) as conn:
            catalog(conn, "X / X", category="生物", color_identity="U")
        deckfile, notes, sources = (self.root/f for f in ("plan.txt", "notes.json", "src.json"))
        write(deckfile, "99 Forest\n1 X\n")
        write(notes, json.dumps({"X": "待购"}))
        write(sources, json.dumps({"X": "unowned"}))
        self.call("deck", "import", "26", deckfile, "--owner", "--default-source", "unowned",
                  "--commander", "X", "--slot-notes-json", notes, "--source-json", sources)
        cards = self.call("deck", "show", "26")["cards"]
        self.assertEqual([(c["en_name"], c["note"]) for c in cards if c["role"] == "commander"],
                         [("X / X", "待购")])

    def test_reversible_metadata_prefers_canonical_row_and_refuses_multiple_legacy_keys(self):
        from card_vault.catalog import catalog
        from card_vault.deck_input import apply_metadata
        with closing(connect(self.db)) as conn:
            for name in ("X // X", "X / X"):
                catalog(conn, name, category="生物", color_identity="G")
            record = dict(name="X // X", layout="reversible_card", type_line="Creature", color_identity=["U"])
            with self.assertRaisesRegex(ValueError, "需要唯一牌名"):
                apply_metadata(conn, [record], ["X"])
            catalog(conn, "X")
            mapped = []
            aliases = apply_metadata(conn, [record], ["X", "X//X"], mapped_flavors=mapped)
            self.assertEqual(aliases["x//x"], "X")
            self.assertEqual(mapped, [])
            self.assertEqual(dict(conn.execute("SELECT en_name,color_identity FROM cards WHERE en_name LIKE 'X%'")),
                             {"X": "U", "X // X": "G", "X / X": "G"})

    def test_metadata_fills_explicitly_requested_legacy_reversible_row(self):
        from card_vault.catalog import catalog
        from card_vault.deck_input import apply_metadata
        legacy = "Essence Flux // Essence Flux"
        with closing(connect(self.db)) as conn:
            catalog(conn, legacy)
            record = dict(name="Essence Flux", type_line="Instant", color_identity=["U"], mana_cost="{U}", zh_name="菁华异变")
            apply_metadata(conn, [record], [legacy])
            row = conn.execute("SELECT primary_category,color_identity,zh_name FROM cards WHERE en_name=?", (legacy,)).fetchone()
            self.assertEqual(tuple(row), ("瞬间与法术", "U", "菁华异变"))
            self.assertIsNone(conn.execute("SELECT 1 FROM cards WHERE en_name='Essence Flux'").fetchone())
            # Also preserves explicit legacy target when canonical row coexists in DB.
            catalog(conn, "Essence Flux", zh="原正名", category="瞬间与法术", color_identity="R")
            catalog(conn, "Sol Ring // Sol Ring")
            catalog(conn, "Sol Ring", zh="原阳光戒", category="神器", color_identity="C")
            sol_record = dict(name="Sol Ring // Sol Ring", layout="reversible_card", type_line="Artifact",
                              color_identity=[], mana_cost="{1}", zh_name="阳光戒")
            apply_metadata(conn, [sol_record], ["Sol Ring // Sol Ring"])
            sol_legacy = conn.execute("SELECT primary_category,color_identity,zh_name FROM cards WHERE en_name='Sol Ring // Sol Ring'").fetchone()
            self.assertEqual(tuple(sol_legacy), ("神器", "C", "阳光戒"))
            self.assertEqual(conn.execute("SELECT zh_name FROM cards WHERE en_name='Sol Ring'").fetchone()[0], "原阳光戒")

    def test_import_prefers_literal_single_slash_commander(self):
        from card_vault.catalog import catalog
        raw, full = "A / B", "A // B"
        with closing(connect(self.db)) as conn:
            catalog(conn, raw, category="生物", color_identity="U")
            catalog(conn, full, category="生物", color_identity="R")
        deckfile = self.root/"plan.txt"
        metadata = self.root/"cards.json"
        write(metadata, json.dumps([dict(name=full, type_line="Creature", color_identity=["R"]),
                                    dict(name="Forest", type_line="Basic Land", color_identity=["G"])]))
        # Make the normalized spelling an active alias before importing the literal name.
        write(deckfile, "99 Forest\n1 A // B\n")
        self.call("deck", "import", "25", str(deckfile), "--owner", "--default-source", "unowned")
        for did, options in (("26", ()), ("27", ("--commander", raw)),
                             ("28", ("--commander", raw, "--metadata-json", str(metadata)))):
            with self.subTest(did=did):
                write(deckfile, "Commander:\n1 A / B\nDeck:\n99 Forest\n" if not options else "99 Forest\n1 A / B\n")
                result = self.call("deck", "import", did, str(deckfile), "--owner", "--default-source", "unowned",
                                   *options)
                self.assertEqual(result["commander_color_identity"], {raw: "U"})
                cards = self.call("deck", "show", did)["cards"]
                self.assertEqual([c["en_name"] for c in cards if c["role"] == "commander"], [raw])

    def test_offline_new_single_slash_commander_uses_double_slash(self):
        deckfile = self.root/"plan.txt"
        write(deckfile, "99 Forest\n1 A / B\n")
        self.call("deck", "import", "26", str(deckfile), "--owner", "--commander", "A / B")
        cards = self.call("deck", "show", "26")["cards"]
        self.assertEqual([c["en_name"] for c in cards if c["role"] == "commander"], ["A // B"])

    def test_planned_single_slash_commander_sources_notes_and_duplicate_keys(self):
        self.seed_active_printings()
        raw, full = "Alpha / Omega", "Alpha // Omega"
        deckfile, metadata, notes, sources = (self.root/f for f in ("plan.txt", "meta.json", "notes.json", "src.json"))
        write(deckfile, f"99 Forest\n1 {raw}\n")
        write(metadata, json.dumps([dict(name=full, type_line="Creature", color_identity=["U"]),
                                    dict(name="Forest", type_line="Basic Land", color_identity=["G"])]))
        args = ("deck", "import", "26", str(deckfile), "--owner", "--default-source", "unowned",
                "--commander", raw, "--source-json", str(sources), "--metadata-json", str(metadata),
                "--slot-notes-json", str(notes))
        with closing(connect(self.db)) as conn:
            before = snapshot(conn)
        write(notes, json.dumps({raw: "待购"}))
        write(sources, json.dumps({raw: "unowned"}))
        for path, value, label in ((sources, "unowned", "source-json"), (notes, "待购", "slot-notes-json")):
            write(path, json.dumps({raw: value, full: value}))
            self.assertIn(label + " 中多个名称对应同一槽位", self.call(*args, ok=False))
            write(path, json.dumps({raw: value}))
        self.assertEqual(self.call(*args)["commander_color_identity"], {"Alpha": "U"})
        slot = next(s for s in self.call("deck", "show", "26")["cards"] if s["role"] == "commander")
        self.assertEqual((slot["en_name"], slot["note"], slot["physical_status"]), ("Alpha", "待购", "unowned"))
        with closing(connect(self.db)) as conn:
            after = snapshot(conn)
        self.assertEqual(before["cards"], after["cards"])
        self.assert_active_printings(before, after, "Alpha")

    def test_flavor_cannot_supply_metadata_to_unrelated_active_english_name(self):
        with closing(connect(self.db)) as conn:
            conn.execute("UPDATE cards SET primary_category='',color_identity='' WHERE en_name='Alpha'")
            before = snapshot(conn)["cards"]
        unrelated = dict(name="Other", flavor_name="Alpha", type_line="Artifact", color_identity=["R"])
        listing = "99 Forest\n1 Alpha"
        error = self.import_with_snapshot("26", listing, [unrelated], ok=False)
        self.assertIn("以下 1 张牌尚缺分类或标识色，请检查牌名或元数据快照：Alpha", error)
        real = dict(name="Alpha // Omega", flavor_name="Hero", type_line="Creature", color_identity=["U"])
        for did, records in (("26", [unrelated, real]), ("27", [real, unrelated])):
            result = self.import_with_snapshot(did, "99 Forest\n1 Hero", records)
            self.assertEqual(result["commander_color_identity"], {"Alpha": "U"})
        with closing(connect(self.db)) as conn:
            self.assertEqual(snapshot(conn)["cards"][("Alpha",)], before[("Alpha",)])

    def test_flavor_conflicts_real_names_and_rename_targets(self):
        from card_vault.deck_input import apply_metadata
        a = dict(name="One", flavor_name="Hero / Partner", type_line="Artifact", color_identity=[])
        b = dict(a, name="Two", flavor_name="Hero // Partner")
        error = self.import_with_snapshot("26", "99 Forest\n1 Hero / Partner", [a, b], ok=False)
        self.assertIn("元数据别名冲突", error)
        with closing(connect(self.db)) as conn:
            conn.execute("BEGIN")
            records = [dict(a, flavor_names=["Beta", "Other"]), {"name": "Other"}]
            aliases = apply_metadata(conn, records, ["One"])
            self.assertNotIn("other", aliases)
            self.assertNotIn("beta", aliases)
            self.assertEqual(aliases["hero / partner"], "One")
            self.assertEqual(aliases["hero // partner"], "One")
            records = [dict(a, name=n, flavor_name="Hero") for n in ("Alpha", "Alpha // Omega")]
            aliases = apply_metadata(conn, records, ["Hero"])
            self.assertIsNone(aliases["hero"])
            self.assertTrue(conn.execute("SELECT 1 FROM cards WHERE en_name='Alpha'").fetchone())
            aliases = apply_metadata(conn, records, ["Alpha"])
            self.assertEqual(aliases["hero"], "Alpha // Omega")

    def test_snapshot_chinese_source_alias_on_protected_card(self):
        with closing(connect(self.db)) as conn:
            conn.execute("UPDATE cards SET zh_name='' WHERE en_name='Alpha'")
            before = snapshot(conn)["cards"]
        full = "Alpha // Omega"
        record = {"name": full, "type_line": "Creature", "color_identity": ["U"]}
        for did, source, translation in (("25", "unowned", {"printed_name": "测试正面", "lang": "zhs"}),
                                          ("26", "new", {"zh_name": "测试正面"})):
            self.import_with_snapshot(did, "99 Forest\n1 Alpha", [{**record, **translation}], {"测试正面": source})
            with closing(connect(self.db)) as conn:
                if source == "unowned":
                    self.assertEqual(snapshot(conn)["cards"], before)
                slot = conn.execute("SELECT en_name, physical_status FROM deck_cards WHERE deck_id=? AND role='commander'",
                                    (did,)).fetchone()
                self.assertEqual(tuple(slot), ("Alpha", "unowned") if source == "unowned" else (full, "genuine"))

    def test_mixed_snapshot_alias_keeps_existing_translation(self):
        full = "Alpha // Omega"
        records = [{"name": n, "zh_name": "测试正面", "color_identity": ["U"]} for n in ("Alpha", full)]
        self.import_with_snapshot("26", "99 Forest\n1 Alpha", records, {"测试正面": "new"})
        self.import_with_snapshot("27", "99 Forest\n1 Alpha", records[::-1], {"测试正面": "new"})
        data = self.lookup(full)
        self.assertEqual(data["card"]["zh_name"], "Alpha*")
        self.assertEqual({s["deck_id"] for s in data["deck_cards"]}, {"01", "26", "27"})

    def test_duplicate_casefolded_catalog_names_reject_snapshot(self):
        from card_vault.deck_input import apply_metadata
        from card_vault.catalog import catalog

        full = "Alpha // Omega"
        with closing(connect(self.db)) as conn:
            for conflict in ("alpha", full.lower()):
                with self.subTest(conflict=conflict):
                    conn.execute("BEGIN")
                    if conflict == full.lower():
                        catalog(conn, full)
                    catalog(conn, conflict)
                    for protect in (True, False):
                        with self.assertRaisesRegex(ValueError, "需要唯一牌名"):
                            apply_metadata(conn, [{"name": full}], [full], preserve_existing_decks=protect)
                    conn.rollback()
            conn.execute("BEGIN")
            catalog(conn, full.lower())
            apply_metadata(conn, [{"name": full, "color_identity": ["U"]}], [full])
            found = conn.execute("SELECT en_name,color_identity FROM cards WHERE casefold(en_name)=?", (full.lower(),))
            self.assertEqual([tuple(row) for row in found], [(full.lower(), "U")])
            conn.rollback()

    def test_conflicting_chinese_snapshot_source_is_rejected(self):
        records = [{"name": n, "type_line": "Creature", "color_identity": ["U"], "zh_name": "重名"}
                   for n in ("Alpha // Omega", "Captain")]
        listing = "98 Forest\n1 Captain\n1 Alpha"
        for batch in (records, records[::-1]):
            error = self.import_with_snapshot("26", listing, batch, {"重名": "unowned"}, ok=False)
            self.assertIn("需要唯一牌名", error)
        with closing(connect(self.db)) as conn:
            conn.execute("UPDATE cards SET zh_name='重名' WHERE en_name='Captain'")
        error = self.import_with_snapshot("26", listing, records[:1], {"重名": "unowned"}, ok=False)
        self.assertIn("需要唯一牌名", error)

    def test_snapshot_translation_preserves_exact_english_source(self):
        records = [{"name": "Captain", "type_line": "Legendary Creature", "color_identity": ["U"]},
                   {"name": "Alpha", "type_line": "Creature", "color_identity": ["U"], "zh_name": "Captain"}]
        self.import_with_snapshot("26", "98 Forest\n1 Alpha\nCommander\n1 Captain", records, {"Captain": "new"})
        slots = self.call("deck", "show", "26")["cards"]
        self.assertEqual({s["en_name"]: s["physical_status"] for s in slots},
                         {"Captain": "genuine", "Alpha": "unowned", "Forest": "unowned"})

    def test_shared_active_front_preserves_exact_english_names(self):
        from card_vault.catalog import catalog

        full = "Alpha // Omega"
        with closing(connect(self.db)) as conn, conn:
            conn.execute("BEGIN")
            rename_card(conn, "Alpha", full)
            rename_card(conn, "Captain", "Alpha // Zeta")
        with self.subTest(name=full):
            records = [{"name": full, "type_line": "Creature", "color_identity": ["U"]}, {"name": "Alpha"}]
            self.import_with_snapshot("25", f"99 Forest\n1 {full}", records)
            slots = self.call("deck", "show", "25")["cards"]
            self.assertEqual([s["en_name"] for s in slots if s["role"] == "commander"], [full])
        with self.subTest(name="Alpha"):
            with closing(connect(self.db)) as conn, conn:
                catalog(conn, "Alpha", category="生物", color_identity="G")
            self.import_with_snapshot("26", "99 Forest\n1 Alpha", [{"name": "Alpha"}])
            slots = self.call("deck", "show", "26")["cards"]
            self.assertEqual([s["en_name"] for s in slots if s["role"] == "commander"], ["Alpha"])

    def test_shared_active_front_rejects_front_only_metadata(self):
        with closing(connect(self.db)) as conn, conn:
            conn.execute("BEGIN")
            rename_card(conn, "Alpha", "Alpha // Omega")
            rename_card(conn, "Captain", "Alpha // Zeta")
        error = self.import_with_snapshot("26", "99 Forest\n1 Alpha", [
            {"name": "Alpha", "type_line": "Creature", "color_identity": ["U"]}], ok=False)
        self.assertIn("需要唯一牌名", error)
        self.assertIn("Alpha // Omega", error)
        self.assertIn("Alpha // Zeta", error)
        with closing(connect(self.db)) as conn:
            self.assertIsNone(conn.execute("SELECT 1 FROM cards WHERE en_name='Alpha'").fetchone())

    def test_planned_snapshot_merge_and_commander_receipt_in_both_orders(self):
        with closing(connect(self.db)) as conn:
            conn.execute("UPDATE cards SET primary_category='',color_identity='' WHERE en_name='Alpha'")
            before = snapshot(conn)["cards"]
        records = [{"name": "Alpha // Omega", "type_line": "Creature", "color_identity": ["U"]}, {"name": "Alpha"}]
        for did, batch in (("25", records), ("26", records[::-1])):
            with self.subTest(deck=did):
                result = self.import_with_snapshot(did, "99 Forest\n1 Alpha", batch)
                self.assertEqual(result["commander_color_identity"], {"Alpha": "U"})
        with closing(connect(self.db)) as conn:
            self.assertEqual(snapshot(conn)["cards"], before)

    def test_invalid_note_precedes_incomplete_printing(self):
        before = tree(self.root)
        error = self.call("deck", "set-slot", "01", "Alpha", "--status", "unowned",
                          "--set", "cmm", "--note", "坏备注\n", ok=False)
        self.assertIn("槽位备注必须为单行文本", error)
        self.assertEqual(tree(self.root), before)

    def test_mixed_source_import_still_registers_official_name(self):
        self.seed_active_printings()
        with closing(connect(self.db)) as conn, conn:
            conn.execute("BEGIN")
            rename_card(conn, "Alpha", "alpha")
            rename_card(conn, "Beta", "beta")
        deckfile = self.root/"26_mixed.txt"
        write(deckfile, "98 Forest\n1 Beta\n1 Alpha\n")
        metadata, sources = self.root/"metadata.json", self.root/"sources.json"
        full, binder_full = "Alpha // Omega", "Beta // Back"
        write(metadata, json.dumps([
            {"name": full, "type_line": "Legendary Creature", "color_identity": ["U"]},
            {"name": binder_full, "type_line": "Creature", "color_identity": ["G"]},
            {"name": "Forest", "type_line": "Basic Land", "color_identity": ["G"]}]))
        write(sources, json.dumps({full: "new", binder_full: "binder"}))
        self.call("deck", "import", "26", str(deckfile), "--owner", "--default-source", "unowned",
                  "--metadata-json", str(metadata), "--source-json", str(sources))
        self.assertIn("1 "+full, (self.repo/"01_test.txt").read_text().splitlines())
        card = self.lookup(full)
        self.assertEqual(card["card"]["color_identity"], "U")
        self.assertEqual({s["deck_id"]: s["physical_status"] for s in card["deck_cards"]},
                         {"01": "genuine", "26": "genuine"})
        with closing(connect(self.db)) as conn:
            for table in ("cards", *RENAME_TABLES):
                self.assertFalse(conn.execute(f"SELECT 1 FROM {table} WHERE casefold(en_name) IN ('alpha','beta')").fetchone(), table)
            conn.row_factory = None
            self.assertEqual(set(conn.execute("SELECT en_name,set_code,collector_number FROM card_printings")),
                             {(full, "cmm", "7"), (binder_full, "cmm", "8")})
            self.assertEqual(set(conn.execute("SELECT deck_id,en_name,collector_number,qty FROM deck_card_printings")),
                             {("01", full, "7", 1), ("26", binder_full, "8", 1)})
            self.assertEqual(list(conn.execute("SELECT location,en_name,collector_number,qty FROM item_printings")),
                             [("binder", binder_full, "8", 1)])
            conn.row_factory = sqlite3.Row
            self.assertEqual(validate_all(conn), [])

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
            self.assertEqual(c.execute("PRAGMA journal_mode").fetchone()[0], "delete")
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
        args = [sys.executable, "-B", str(ENTRY), *self.options, "binder", "add", "Beta", "--no-sync"]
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
                    self.call_subprocess("catalog", "upsert", "Alpha", "--color-identity", "R")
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

    def test_color_sync_after_explicit_v1_migration(self):
        seed_v3_vault(self.db)
        with closing(connect(self.db)) as conn:
            conn.execute("ALTER TABLE binder_items DROP COLUMN collector_number")
            conn.execute("ALTER TABLE deck_cards DROP COLUMN collector_number")
            conn.execute("UPDATE meta SET value='1' WHERE key='schema_version'")
        path = self.root/"colors.json"
        write(path, json.dumps({"Beta": ["G"]}))
        self.call("schema", "migrate", "--apply", "--reason", "旧库升级")
        self.call("catalog", "sync-colors", "--from-json", str(path), "--agent", "test-agent", "--reason", "旧库回填")
        with closing(connect(self.db)) as conn:
            self.assertEqual(conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0], "5")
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

