"""Project-only acceptance tests. All databases, lock files and documents are temporary."""
import ast
import gzip
import hashlib
import io
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import base64
import tempfile
import unittest
import urllib.error
from contextlib import closing, contextmanager, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from test_card_vault import FakeClock, ROOT, tree, seed_v3_vault
from card_vault import cli, colors, db, deck_input, projections
from card_vault.config import CONFIG_NAME, DEFAULT_CONFIG, Paths


# The three source tables from the contributor's DDL in issue 1.
LOCAL_DDL = """
CREATE TABLE card_printings (
    en_name TEXT NOT NULL,
    printing_id TEXT NOT NULL,
    oracle_id TEXT NOT NULL DEFAULT '',
    set_code TEXT NOT NULL DEFAULT '',
    set_name TEXT NOT NULL DEFAULT '',
    set_name_zh TEXT NOT NULL DEFAULT '',
    collector_number TEXT NOT NULL DEFAULT '',
    rarity TEXT NOT NULL DEFAULT '',
    released_at TEXT NOT NULL DEFAULT '',
    finishes TEXT NOT NULL DEFAULT '',
    has_zhs_image INTEGER NOT NULL DEFAULT 0 CHECK(has_zhs_image IN (0,1)),
    image_en TEXT NOT NULL DEFAULT '',
    image_zh TEXT NOT NULL DEFAULT '',
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (en_name, printing_id),
    FOREIGN KEY (en_name) REFERENCES cards(en_name)
);

CREATE TABLE deck_card_printings (
    deck_id TEXT NOT NULL,
    en_name TEXT NOT NULL,
    role TEXT NOT NULL,
    printing_id TEXT NOT NULL,
    lang TEXT NOT NULL DEFAULT '',
    finish TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL CHECK(qty >= 1),
    PRIMARY KEY (deck_id, en_name, role, printing_id, lang, finish),
    FOREIGN KEY (deck_id, en_name, role)
        REFERENCES deck_cards(deck_id, en_name, role) ON DELETE CASCADE,
    FOREIGN KEY (en_name, printing_id)
        REFERENCES card_printings(en_name, printing_id)
);

CREATE TABLE item_printings (
    location TEXT NOT NULL CHECK(location IN ('binder','proxy','transit')),
    en_name TEXT NOT NULL,
    printing_id TEXT NOT NULL,
    lang TEXT NOT NULL DEFAULT '',
    finish TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL CHECK(qty >= 1),
    PRIMARY KEY (location, en_name, printing_id, lang, finish),
    FOREIGN KEY (en_name) REFERENCES cards(en_name),
    FOREIGN KEY (en_name, printing_id)
        REFERENCES card_printings(en_name, printing_id)
);
"""


class ProjectTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name).resolve()
        self.repo = self.base/"项目 (测试)"
        self.repo.mkdir()
        self.file = self.base/"demo.txt"
        self.file.write_text("Commander:\n1 Front\nDeck:\n97x Forest (M21) 12\n"
                             "1x Sol Ring (CMM) 123 *F* [Ramp]\n1 Chrome Mox # note\n1 Ignore [Sideboard]\n# comment\n"
                             "Sideboard:\n1 Ignore\nMaybeboard:\n2 Ignore too\n")
        self.metadata = self.base/"cards.json"
        self.metadata.write_text(json.dumps({"data": [
            dict(name="Front // Back", type_line="Legendary Creature", color_identity=["G", "U"]),
            dict(name="Forest", type_line="Basic Land — Forest", color_identity=["G"]),
            dict(name="Sol Ring", type_line="Artifact", color_identity=[], lang="zht", printed_name="太陽環"),
            dict(name="Chrome Mox", type_line="Artifact", color_identity=[], is_game_changer=False)]}))

    @property
    def database(self):
        return self.repo/DEFAULT_CONFIG["db"]

    def call(self, *args, ok=True, repo=True):
        argv = (["--repo-dir", str(self.repo)] if repo else []) + [
            "--json", "--agent", "WorkBuddy", "--reason", "自动验收", *map(str, args)]
        out = io.StringIO()
        with redirect_stdout(out):
            rc = cli.main(argv)
        result = json.loads(out.getvalue())
        self.assertEqual((rc, result["ok"]), (0 if ok else 1, ok), result)
        return result

    def import_deck(self, *args, ok=True):
        return self.call("deck", "import", "--deck-id", "auto", "--file", self.file, "--commander",
                         "Front", "--metadata-json", self.metadata, *args, ok=ok)

    def audit(self):
        self.assertEqual(self.call("audit", "--check-projections")["data"]["errors"], [])

    def ordered_total(self):
        with closing(db.connect(self.database)) as conn:
            return conn.execute("SELECT coalesce(sum(qty),0) FROM in_transit_items WHERE status='ordered'").fetchone()[0]

    def old_project(self):
        self.call("init")
        self.call("binder", "add", "Forest", "--qty", "3", "--collector-number", "CMM #410")
        self.call("binder", "add", "Island", "--collector-number", "12-34")
        seed_v3_vault(self.database)
        path = self.repo / CONFIG_NAME
        path.write_text(json.dumps(dict(DEFAULT_CONFIG, engine_min_version="3")))
        paths = Paths(self.database, self.repo/"vault", self.repo)
        with closing(db.connect(self.database)) as conn:
            db.save_state(conn, paths, path, projections.digest(path.read_bytes()), "fixture")

    def local_project(self):
        self.old_project()
        with closing(db.connect(self.database)) as conn:
            db.set_meta(conn, "schema_version", "3-local")
            conn.execute(f"ALTER TABLE decks RENAME COLUMN note_filename TO {db.LEGACY_NOTE_COL}")
            conn.executescript(LOCAL_DDL)
            for table in ("deck_card_printings", "item_printings"):
                conn.execute(f"CREATE INDEX idx_{table}_printing ON {table}(en_name,printing_id)")
            # Include a stale, unreferenced cache row left by a legacy writer with FK checks disabled.
            conn.execute("PRAGMA foreign_keys=OFF")
            for name, pid, code in (("Forest", "p1", " CMM "), ("Forest", "p2", "cmm"),
                                    ("Unknown", "cache", "xxx")):
                db.put(conn, "card_printings", dict(en_name=name, printing_id=pid, set_code=code,
                       collector_number="410★", set_name="Masters", fetched_at=db.now()))
            for pid in ("p1", "p2"):
                db.put(conn, "item_printings", dict(location="binder", en_name="Forest", printing_id=pid,
                                                    lang=" ZHS ", finish="Foil", qty=1))

    def test_local_deck_allocations_require_owner_and_matching_slot_quantity(self):
        self.call("init")
        did = self.import_deck("--owner")["data"]["deck_id"]
        other = self.import_deck("--friend", "朋友")["data"]["deck_id"]
        seed_v3_vault(self.database)
        with closing(db.connect(self.database)) as conn:
            conn.executescript(LOCAL_DDL)
            db.set_meta(conn, "schema_version", "3-local")
            db.put(conn, "card_printings", dict(en_name="Sol Ring", printing_id="p", set_code="abc",
                                                collector_number="42", rarity="rare", fetched_at=db.now()))
            db.put(conn, "deck_card_printings", dict(deck_id=other, en_name="Sol Ring", role="main",
                                                     qty=1, printing_id="p", lang="en", finish="etched"))
        for owner, qty, expected in ((other, 1, "FRIEND_DECK_PRINTING"), (did, 2, "PRINTING_OVERFLOW")):
            with closing(db.connect(self.database)) as conn:
                conn.execute("UPDATE deck_card_printings SET deck_id=?,qty=?", (owner, qty))
            snapshot = tree(self.repo)
            for flag in ("--dry-run", "--apply"):
                self.assertEqual(self.call("schema", "migrate", flag, ok=False)["data"]["error_code"], expected)
            self.assertEqual(tree(self.repo), snapshot)
        with closing(db.connect(self.database)) as conn:
            conn.execute("UPDATE deck_card_printings SET qty=1")
        self.call("schema", "migrate", "--apply")
        data = self.call("card", "lookup", "Sol Ring")["data"]
        owned = next(r for r in data["deck_cards"] if r["deck_id"] == did)
        self.assertEqual([(r["qty"], r["finish"], r["rarity"]) for r in owned["printings"]], [(1, "etched", "rare")])
        self.call("deck", "set-slot", did, "Sol Ring", "--status", "unowned")
        row = self.call("card", "lookup", "Sol Ring")["data"]
        self.assertEqual(next(s for s in row["deck_cards"] if s["deck_id"] == did)["physical_status"], "unowned")
        self.assertEqual(row["binder_items"][0]["printings"][0]["finish"], "etched")
        self.audit()

    def test_binder_merge_rechecks_printings_without_adding_copies(self):
        self.call("init")
        flags = ["--set", "cmm", "--collector-number", "410"]
        self.call("binder", "add", "Forest", "--qty", "1", *flags)
        for mode in ("max", "keep-verified"):
            for options in (["Forest", "--qty", "1", *flags],
                            ["--batch-json", json.dumps([dict(en_name="Forest", qty=1, printings=[
                                dict(set_code="CMM", collector_number="410", qty=1)])])]):
                for preview in (["--dry-run"], []):
                    with self.subTest(mode=mode, options=options, preview=preview):
                        self.call("binder", "add", *options, "--merge-mode", mode, *preview)
                        row = self.call("printing", "list", "Forest")["data"]["binder_items"][0]
                        self.assertEqual((row["qty"], [g["qty"] for g in row["printings"]]), (1, [1]))

    def test_binder_max_assigns_only_growth_or_unassigned_copies(self):
        self.call("init")
        self.call("binder", "add", "Forest", "--qty", "3")
        def merge(qty, cn):
            self.call("binder", "add", "Forest", "--qty", str(qty), "--merge-mode", "max",
                      "--set", "cmm", "--collector-number", cn)
        merge(2, "410")
        merge(3, "410")
        merge(3, "411")
        merge(5, "410")
        row = self.call("printing", "list", "Forest")["data"]["binder_items"][0]
        self.assertEqual(row["qty"], 5)
        self.assertEqual({r["collector_number"]: r["qty"] for r in row["printings"]}, {"410": 4, "411": 1})
        groups = [dict(set_code="cmm", collector_number=cn, qty=q)
                  for cn, q in (("410", 2), ("410", 2), ("411", 1), ("412", 1), ("412", 1))]
        self.call("binder", "add", "--batch-json", json.dumps([dict(en_name="Forest", qty=7, printings=groups)]),
                  "--merge-mode", "max")
        row = self.call("printing", "list", "Forest")["data"]["binder_items"][0]
        self.assertEqual((row["qty"], {r["collector_number"]: r["qty"] for r in row["printings"]}),
                         (7, {"410": 4, "411": 1, "412": 2}))
        self.audit()

    def test_same_status_note_with_printing_keeps_original_slot(self):
        self.call("init")
        did = self.import_deck("--owner", "--default-source", "new")["data"]["deck_id"]
        change = ("deck", "set-slot", did, "Forest", "--status", "genuine", "--source", "new")
        self.call(*change, "--note", "原备注")
        self.call("printing", "set", "Forest", "--location", f"deck:{did}", "--set", "m21", "--collector-number", "12")
        error = self.call(*change, "--note", "只改备注", "--set", "cmm", "--collector-number", "7", ok=False)
        self.assertIn("--set", str(error["errors"]))
        slot = self.call("card", "lookup", "Forest")["data"]["deck_cards"][0]
        self.assertEqual((slot["qty"], slot["note"]), (97, "原备注"))
        self.assertEqual([(r["set_code"], r["collector_number"], r["qty"]) for r in slot["printings"]],
                         [("m21", "12", 1)])

    def test_partial_swap_preserves_mixed_printings(self):
        self.call("init")
        did = self.import_deck("--owner", "--default-source", "new")["data"]["deck_id"]
        assign = ("printing", "set", "Forest", "--location", f"deck:{did}")
        cmm = ("--set", "cmm", "--collector-number", "7")
        self.call(*assign, "--set", "m21", "--collector-number", "12", "--qty", "96")
        self.call(*assign, *cmm)
        def swap(qty, *flags, ok=True):
            incoming = [dict(name="Island", qty=qty, source="unowned", category="地牌")]
            return self.call("deck", "swap", did, "--out", f"{qty} Forest", "--out-dest", "binder",
                             "--in-spec", json.dumps(incoming), *flags, ok=ok)

        before = tree(self.repo)
        error = swap(1, ok=False)
        self.assertEqual(error["data"]["error_code"], "AMBIGUOUS_PRINTING")
        self.assertIn("--collector-number", str(error["errors"]))
        self.assertEqual(tree(self.repo), before)
        self.assertIn("该版本可用张数不足", str(swap(2, *cmm, ok=False)["errors"]))
        self.assertEqual(tree(self.repo), before)

        swap(1, *cmm)
        forest = self.call("card", "lookup", "Forest")["data"]
        for location, qty, code, number in (("deck_cards", 96, "m21", "12"), ("binder_items", 1, "cmm", "7")):
            [row] = forest[location]
            self.assertEqual(row["qty"], qty)
            self.assertEqual([(r["set_code"], r["collector_number"], r["qty"]) for r in row["printings"]],
                             [(code, number, qty)])
        self.audit()

    def test_owner_import_copy_and_transfer_printings(self):
        self.call("init")
        version = ["--set", "lea", "--collector-number", "42", "--lang", "en"]
        self.call("binder", "add", "Front", "--qty", "2", *version)
        sources = self.base/"sources.json"
        sources.write_text(json.dumps({"Front": "binder"}))
        did = self.import_deck("--owner", "--default-source", "new", "--source-json", sources)["data"]["deck_id"]
        def commander(deck_id):
            cards = self.call("deck", "show", deck_id)["data"]["cards"]
            return next(c for c in cards if c["role"] == "commander")
        self.assertEqual(commander(did)["printings"][0]["en_name"], "Front // Back")
        friend = self.call("deck", "copy", did, "--friend", "朋友")["data"]["deck_id"]
        self.assertEqual(commander(friend)["printings"], [])
        clone = self.call("deck", "copy", did, "--owner", "--default-source", "new", "--source-json", sources)["data"]["deck_id"]
        self.assertEqual(commander(clone)["printings"][0]["qty"], 1)
        self.call("deck", "meta", clone, "--friend", "朋友", "--release-to", "binder")
        self.assertEqual(commander(clone)["printings"], [])
        self.call("deck", "meta", clone, "--owner", "--default-source", "new", "--source-json", sources)
        self.assertEqual(commander(clone)["printings"][0]["set_code"], "lea")
        self.audit()

    def slot_printings(self, deck_id):
        cards = self.call("deck", "show", deck_id)["data"]["cards"]
        return {c["en_name"]: {(p["set_code"], p["collector_number"], p["lang"], p["finish"]): p["qty"]
                               for p in c["printings"]} for c in cards}

    def import_listing(self, listing, *args, ok=True):
        return self.call("deck", "import", "--deck-id", "auto", "--file", listing, "--commander", "Front",
                         "--metadata-json", self.metadata, *args, ok=ok)

    def test_import_printings_is_off_by_default_and_rejects_friend_deck(self):
        self.call("init")
        did = self.import_deck("--owner", "--default-source", "new")["data"]["deck_id"]
        self.assertEqual({k: v for k, v in self.slot_printings(did).items() if v}, {})
        self.assertIn("--import-printings 与 --friend 互斥",
                      str(self.import_deck("--friend", "牌友", "--import-printings", ok=False)["errors"]))
        self.assertIn("--default-lang 需要与 --import-printings 同用",
                      str(self.import_deck("--owner", "--default-source", "new", "--default-lang", "zhs",
                                           ok=False)["errors"]))
        self.assertIn("--default-lang 需要两到三位语言代码",
                      str(self.import_deck("--owner", "--default-source", "new", "--import-printings",
                                           "--default-lang", "zhongwen", ok=False)["errors"]))
        self.audit()

    def test_reversible_import_printing_hints_and_offline_replay(self):
        front, forest = json.loads(self.metadata.read_text())["data"][:2]
        flux = "Essence Flux"
        regent = "Marang River Regent // Coil and Catch"
        for index, raw in enumerate(("Materialize", "Materialize", flux, regent)):
            self.repo = self.base / f"case{index}"
            self.repo.mkdir()
            self.call("init")
            name = regent if raw == regent else flux
            code, cn = ("tdm", "378") if raw == regent else ("sld", "2746")
            faces = [dict(name=n, type_line="Creature") for n in (name + " // " + name.split(" // ")[0]).split(" // ")]
            if index < 2:
                faces[index]["flavor_name"] = raw
            record = dict(name=" // ".join(f["name"] for f in faces), layout="reversible_card",
                          color_identity=["U"], card_faces=faces, set=code, collector_number=cn)
            self.file.write_text(f"Commander:\n1 Front\nDeck:\n98 Forest\n1 {raw} ({code.upper()}) {cn}\n")

            def reply(url, *, data, **kwargs):
                if not data:
                    self.assertIn("/cards/search?", url)
                    return {"data": []}
                ids = json.loads(data)["identifiers"]
                if "name" in ids[0]:
                    return {"data": [front, forest] + ([record] if index >= 2 else [])}
                self.assertEqual(ids, [{"set": code, "collector_number": cn}])
                return {"data": [record]}

            args = ("deck", "import", "auto", self.file, "--owner", "--import-printings")
            with patch.object(colors, "scryfall_json_request", reply):
                result = self.call(*args, "--fetch-scryfall", "--title", f"线上{index}")
            snapshot = result["data"]["metadata_snapshot"]
            self.assertIn(name, [r["name"] for r in snapshot["data"]])
            self.metadata.write_text(json.dumps(snapshot))
            replay = self.call(*args, "--metadata-json", self.metadata, "--title", f"回放{index}")
            for receipt in (result, replay):
                self.assertEqual(self.slot_printings(receipt["data"]["deck_id"])[name], {(code, cn, "", ""): 1})
                self.assertEqual(any("跨界异名" in w for w in receipt["warnings"]), raw == "Materialize")
            self.audit()

    def test_flavor_printing_mismatch_only_skips_the_bad_line_and_replays(self):
        self.call("init")
        self.file.write_text("Commander:\n1 Front\nDeck:\n95 Forest\n1 Mask (ABC) 1\n"
                             "1 Mask (ABC) 1\n1 Mask (ABC) 2\n1 Sol Ring (ABC) 2\n")
        front, forest, ring, _ = json.loads(self.metadata.read_text())["data"]
        ring.update(set="abc", collector_number="2")
        batches = []
        def reply(url, *, data, **kwargs):
            if not data:
                self.assertIn("/cards/search?", url)
                return {"data": []}
            ids = json.loads(data)["identifiers"]
            batches.append(ids)
            if "name" in ids[0]:
                return {"data": [front, forest, ring]}
            return {"data": [ring, dict(name="Forest", set="abc", collector_number="1",
                                        flavor_name="Mask", flavor_names=["Not Listed"])]}

        args = ("deck", "import", "auto", self.file, "--owner", "--import-printings")
        with patch.object(colors, "scryfall_json_request", reply):
            result = self.call(*args, "--fetch-scryfall")
        self.assertEqual(len(batches), 2)
        self.assertEqual(batches[1], [{"set": "abc", "collector_number": n} for n in ("1", "2")])
        snapshot = result["data"]["metadata_snapshot"]
        self.assertEqual(snapshot["mismatched_printings"], [
            dict(raw_name="Mask", set_code="abc", collector_number="2", actual_name="Sol Ring")])
        self.assertIn("Forest (ABC) 实为 Sol Ring 的印次，与 Forest 不符，跳过印次导入", result["warnings"])
        mismatch = dict(raw_name=" MASK ", set_code=" ABC ", collector_number=" 2 ")
        snapshot["mismatched_printings"] = [None, {}, dict(mismatch, collector_number=1),
                                             dict(mismatch, raw_name=" "), mismatch]
        self.metadata.write_text(json.dumps(snapshot))
        replay = self.call(*args, "--metadata-json", self.metadata, "--title", "回放")
        self.assertIn("Forest (ABC) 印次与牌名 Forest 不符，跳过印次导入", replay["warnings"])
        for receipt in (result, replay):
            self.assertEqual(receipt["data"]["imported_printings"], {"imported": 3, "skipped": 1})
            self.assertEqual([w for w in receipt["warnings"] if "跨界异名" in w], ["跨界异名已映射为规范名：Mask -> Forest"])
            slots = self.slot_printings(receipt["data"]["deck_id"])
            self.assertEqual(slots["Forest"], {("abc", "1", "", ""): 2})
            self.assertEqual(slots["Sol Ring"], {("abc", "2", "", ""): 1})
        self.audit()

    def test_blocked_flavor_preserves_active_commander_and_printing(self):
        self.call("init")
        other, forest = json.loads(self.metadata.read_text())["data"][:2]
        other.update(name="Other", set="abc", collector_number="1")
        self.metadata.write_text(json.dumps([other, forest]))
        self.file.write_text("99 Forest\n1 Other (ABC) 1\n")
        args = ("deck", "import", "auto", self.file, "--owner", "--default-source", "new",
                "--metadata-json", self.metadata)
        old = self.call(*args, "--import-printings")["data"]["deck_id"]
        self.call("catalog", "upsert", "Alpha", "--category", "生物", "--color-identity", "G")

        def commander_bytes():
            cards = self.call("deck", "show", old)["data"]["cards"]
            commander = next(c for c in cards if c["role"] == "commander")
            return json.dumps(commander, ensure_ascii=False).encode()

        before = commander_bytes()
        self.assertEqual(self.slot_printings(old)["Other"], {("abc", "1", "", ""): 1})
        self.file.write_text("99 Forest\n1 Alpha\n")
        other.update(name="Other // Back", flavor_name="Alpha")
        self.metadata.write_text(json.dumps([other, forest]))
        result = self.call(*args, "--title", "新套牌")
        self.assertEqual(result["data"]["commander_color_identity"], {"Alpha": "G"})
        self.assertEqual([w for w in result["warnings"] if "跨界异名" in w], [])
        self.assertEqual(commander_bytes(), before)
        self.assertEqual(self.slot_printings(old)["Other"], {("abc", "1", "", ""): 1})

    def test_conflicting_flavors_fail_before_rename_or_catalog(self):
        self.call("init")
        self.call("catalog", "upsert", "Other", "--category", "生物", "--color-identity", "G")
        self.file.write_text("99 Forest\n1 Hero / Partner\n")
        self.metadata.write_text(json.dumps([
            dict(name="Other // Back", flavor_name="Hero / Partner"),
            dict(name="Second", flavor_name="Hero // Partner")]))
        with patch.object(deck_input, "rename_card", wraps=deck_input.rename_card) as rename, \
                patch.object(deck_input, "catalog", wraps=deck_input.catalog) as catalog:
            result = self.call("deck", "import", "auto", self.file, "--owner", "--default-source", "new",
                               "--metadata-json", self.metadata, ok=False)
        self.assertIn("元数据别名冲突", str(result["errors"]))
        rename.assert_not_called()
        catalog.assert_not_called()

    def test_literal_slash_commander_ignores_unrequested_double_slash_snapshot(self):
        self.call("init")
        for name in ("A", "A / B", "A // B"):
            self.call("catalog", "upsert", name, "--category", "生物", "--color-identity", "U")
        self.file.write_text("Commander:\n1 A / B\nDeck:\n99 Forest\n")
        snapshot = json.loads(self.metadata.read_text())
        snapshot["data"][0]["name"] = "A // B"
        self.metadata.write_text(json.dumps(snapshot))
        result = self.call("deck", "import", "auto", self.file, "--owner", "--metadata-json", self.metadata)
        self.assertEqual(result["data"]["commander_color_identity"], {"A / B": "U"})

    def test_zh_name_single_slash_beats_normalized_double_slash_alias(self):
        self.call("init")
        self.call("catalog", "upsert", "Translated", "--zh", "Front / Back",
                  "--category", "生物", "--color-identity", "U")
        self.call("catalog", "upsert", "Front", "--category", "生物", "--color-identity", "U")
        # 1) Front 未进套牌时，仅凭中文名 Front / Back 导入不应误改名无关的 Front 目录行。
        self.file.write_text("99 Forest\n1 Front / Back\n")
        first = self.call("deck", "import", "01", self.file, "--owner", "--default-source", "new",
                          "--metadata-json", self.metadata)
        self.assertEqual(first["data"]["commander_color_identity"], {"Translated": "U"})
        self.assertEqual(self.call("card", "lookup", "Front")["data"]["card"]["en_name"], "Front")
        # 2) Front 进入活跃套牌后，仅按中文名导入仍匹配 Translated，不被 Front // Back 别名劫持到 Front。
        self.file.write_text("99 Forest\n1 Front\n")
        self.call("deck", "import", "02", self.file, "--owner")
        self.assertEqual(self.call("card", "lookup", "Front / Back")["data"]["card"]["en_name"], "Translated")
        self.file.write_text("99 Forest\n1 Front / Back\n")
        result = self.call("deck", "import", "03", self.file, "--owner", "--default-source", "unowned",
                           "--metadata-json", self.metadata)
        self.assertEqual(result["data"]["commander_color_identity"], {"Translated": "U"})
        # 3) 同表同时含 Front / Back（匹配 Translated 中文名）与 Front // Back（匹配 Front 保护别名）。
        self.file.write_text("Commander:\n1 Front / Back\nDeck:\n98 Forest\n1 Front // Back\n")
        both = self.call("deck", "import", "04", self.file, "--owner", "--default-source", "unowned",
                         "--metadata-json", self.metadata)
        self.assertEqual(both["data"]["commander_color_identity"], {"Translated": "U"})
        deck_names = {c["en_name"] for c in self.call("deck", "show", "04")["data"]["cards"]}
        self.assertEqual(deck_names, {"Translated", "Front", "Forest"})
        self.audit()

    def test_printing_mismatch_only_skips_the_exact_double_slash_card(self):
        self.call("init")
        for name in ("A / B", "A // B"):
            self.call("catalog", "upsert", name, "--category", "生物", "--color-identity", "U")
        self.file.write_text("Commander:\n1 Front\nDeck:\n97 Forest\n1 A // B (ABC) 7\n1 A / B (ABC) 7\n")
        snapshot = json.loads(self.metadata.read_text())
        snapshot["mismatched_printings"] = [
            dict(raw_name="A // B", set_code="abc", collector_number="7", actual_name="A / B")]
        self.metadata.write_text(json.dumps(snapshot))
        result = self.import_listing(self.file, "--owner", "--default-source", "new", "--import-printings")
        self.assertEqual(result["data"]["imported_printings"], {"imported": 1, "skipped": 1})
        slots = self.slot_printings(result["data"]["deck_id"])
        self.assertEqual(slots["A // B"], {})
        self.assertEqual(slots["A / B"], {("abc", "7", "", ""): 1})
        self.assertEqual([w for w in result["warnings"] if "跳过印次导入" in w],
                         ["A // B (ABC) 实为 A / B 的印次，与 A // B 不符，跳过印次导入"])

    def test_literal_slash_name_does_not_warn_for_unused_flavor(self):
        self.call("init")
        self.call("catalog", "upsert", "A / B", "--category", "生物", "--color-identity", "U")
        self.file.write_text("98 Forest\n1 Canon\n1 A / B\n")
        snapshot = json.loads(self.metadata.read_text())
        snapshot["data"][0].update(name="Canon", flavor_name="A // B")
        self.metadata.write_text(json.dumps(snapshot))
        result = self.call("deck", "import", "auto", self.file, "--owner", "--metadata-json", self.metadata)
        self.assertEqual(result["data"]["commander_color_identity"], {"A / B": "U"})
        self.assertEqual([w for w in result["warnings"] if "跨界异名" in w], [])

    def test_mismatched_printing_replays_across_slash_spellings(self):
        self.call("init")
        raw, full = "Hero / Alter", "Hero // Alter"
        snapshot = json.loads(self.metadata.read_text())
        snapshot["data"][0]["flavor_name"] = full
        for listed, recorded in ((raw, raw), (full, raw), (raw, full)):
            with self.subTest(listed=listed, recorded=recorded):
                self.file.write_text(f"99 Forest\n1 {listed} (ABC) 7\n")
                snapshot["mismatched_printings"] = [
                    dict(raw_name=recorded, set_code="abc", collector_number="7", actual_name="Wrong")]
                self.metadata.write_text(json.dumps(snapshot))
                result = self.call("deck", "import", "auto", self.file, "--owner", "--import-printings",
                                   "--metadata-json", self.metadata)
                self.assertEqual(result["data"]["imported_printings"], {"imported": 0, "skipped": 1})
                self.assertIn("Front // Back (ABC) 实为 Wrong 的印次，与 Front // Back 不符，跳过印次导入",
                              result["warnings"])
                self.assertEqual(self.slot_printings(result["data"]["deck_id"])["Front // Back"], {})

    def test_flavor_slash_spellings_warn_once(self):
        self.call("init")
        raw, full = "Hero / Alter", "Hero // Alter"
        snapshot = json.loads(self.metadata.read_text())
        snapshot["data"][0].update(name="Canon", flavor_name=full, flavor_names=[raw])
        self.metadata.write_text(json.dumps(snapshot))
        for listed in (raw, full):
            with self.subTest(listed=listed):
                self.file.write_text(f"99 Forest\n1 {listed}\n")
                result = self.call("deck", "import", "auto", self.file, "--owner", "--metadata-json", self.metadata)
                warnings = [w for w in result["warnings"] if "跨界异名" in w]
                self.assertEqual(warnings, ["跨界异名已映射为规范名：Hero // Alter -> Canon"])

    def test_flavor_hints_without_import_printings_and_final_rename_warning(self):
        self.call("init")
        self.file.write_text("99 Forest\n1 Front\n")
        self.call("deck", "import", "01", self.file, "--owner")
        self.file.write_text("99 Forest\n1 Hero / Alter (DEF) 3\n")
        front, forest = json.loads(self.metadata.read_text())["data"][:2]
        front.update(flavor_name="Hero / Alter")
        with patch.object(deck_input, "fetch_metadata", return_value={"data": [front, forest]}) as fetch:
            result = self.call("deck", "import", "02", self.file, "--owner", "--fetch-scryfall",
                               "--commander", "Hero / Alter")
        fetch.assert_called_once_with(["Forest", "Hero / Alter"], hints={"Hero / Alter": [("DEF", "3")]})
        self.assertEqual([w for w in result["warnings"] if "跨界异名" in w],
                         ["跨界异名已映射为规范名：Hero / Alter -> Front // Back"])
        self.assertEqual(self.slot_printings("02"), {"Forest": {}, "Front // Back": {}})
        self.audit()

    def test_missing_metadata_preflight_lists_all_names_before_writing_deck(self):
        self.call("init")
        self.file.write_text("96 Forest\n1 Missing\n1 Missing\n1 No Color\n1 No Type\n")
        self.metadata.write_text(json.dumps([dict(name="Forest", color_identity=["G"]),
                                             dict(name="No Color", type_line="Artifact"),
                                             dict(name="No Type", color_identity=["U"])]))
        args = ("deck", "import", "01", self.file, "--owner")
        with patch("card_vault.operations.put") as put, patch("card_vault.operations.acquire") as acquire:
            error = self.call(*args, "--metadata-json", self.metadata, ok=False)
            self.assertIn("以下 3 张牌尚缺分类或标识色，请检查牌名或元数据快照：Missing、No Color、No Type",
                          str(error["errors"]))
            error = self.call(*args, ok=False)
            self.assertIn("以下 2 张牌尚缺分类", str(error["errors"]))
            self.assertIn("Missing、No Color", str(error["errors"]))
            put.assert_not_called()
            acquire.assert_not_called()
        self.file.write_text("98 Forest\n1 Missing\n1 No Type\n")
        error = self.call(*args, ok=False)
        self.assertIn("Missing 需要明确 category 或 catalog upsert --category", str(error["errors"]))
        self.file.write_text("99 Forest\n1 No Type\n")
        result = self.call(*args)
        self.assertEqual(result["data"]["commander_color_identity"], {"No Type": ""})

    def test_import_printings_reads_set_collector_number_and_finish(self):
        self.call("init")
        did = self.import_deck("--owner", "--default-source", "new", "--import-printings")["data"]["deck_id"]
        slots = self.slot_printings(did)
        self.assertEqual(slots["Forest"], {("m21", "12", "", ""): 97})
        self.assertEqual(slots["Sol Ring"], {("cmm", "123", "", "foil"): 1})
        self.assertEqual(slots["Chrome Mox"], {})
        self.assertEqual(slots["Front // Back"], {})
        self.audit()

    def test_import_printings_skips_unowned_slots_without_raising(self):
        self.call("init")
        result = self.import_deck("--owner", "--default-source", "unowned", "--import-printings")
        did = result["data"]["deck_id"]
        self.assertEqual(result["data"]["imported_printings"], {"imported": 0, "skipped": 2})
        self.assertIn("槽位为未持有", str(result["warnings"]))
        self.assertEqual({k: v for k, v in self.slot_printings(did).items() if v}, {})
        self.audit()

    def test_import_printings_warns_instead_of_aborting_on_unusable_lines(self):
        self.call("init")
        listing = self.base/"incomplete.txt"
        listing.write_text("Commander:\n1 Front\nDeck:\n97x Forest (M21) 12\n"
                           "1x Sol Ring (CMM) 123 *X*\n1 Chrome Mox (CMM)\n")
        result = self.import_listing(listing, "--owner", "--default-source", "new", "--import-printings")
        warnings = str(result["warnings"])
        self.assertIn("只有系列没有收藏编号", warnings)
        self.assertIn("标记无法识别", warnings)
        slots = self.slot_printings(result["data"]["deck_id"])
        self.assertEqual(slots["Forest"], {("m21", "12", "", ""): 97})
        self.assertEqual(slots["Sol Ring"], {})
        self.assertEqual(slots["Chrome Mox"], {})
        self.audit()

    def test_import_printings_never_overwrites_inherited_stock(self):
        self.call("init")
        self.call("binder", "add", "Forest", "--qty", "97")
        self.call("printing", "set", "Forest", "--location", "binder", "--set", "eld",
                  "--collector-number", "269", "--qty", "97")
        sources = self.base/"sources.json"
        sources.write_text(json.dumps({"Forest": "binder"}))
        result = self.import_deck("--owner", "--default-source", "new", "--source-json", sources,
                                  "--import-printings")
        slots = self.slot_printings(result["data"]["deck_id"])
        self.assertEqual(slots["Forest"], {("eld", "269", "", ""): 97})
        self.assertEqual(result["data"]["imported_printings"], {"imported": 1, "skipped": 1})
        self.assertIn("不覆盖既有归属", str(result["warnings"]))
        self.audit()

    def test_import_printings_accumulates_same_name_lines_within_slot(self):
        self.call("init")
        listing = self.base/"basics.txt"
        listing.write_text("Commander:\n1 Front\nDeck:\n50x Forest (M21) 12\n47x Forest (ELD) 269\n"
                           "1x Sol Ring (CMM) 123 *F*\n1 Chrome Mox\n")
        result = self.import_listing(listing, "--owner", "--default-source", "new",
                                     "--import-printings", "--default-lang", "ZHS")
        slots = self.slot_printings(result["data"]["deck_id"])
        self.assertEqual(slots["Forest"], {("m21", "12", "zhs", ""): 50, ("eld", "269", "zhs", ""): 47})
        self.assertEqual(slots["Sol Ring"], {("cmm", "123", "zhs", "foil"): 1})
        self.assertEqual(result["data"]["imported_printings"], {"imported": 98, "skipped": 0})
        self.audit()

    def test_import_printings_deducts_partially_inherited_allocations(self):
        self.call("init")
        sources = self.base/"sources.json"
        sources.write_text(json.dumps({"Forest": "in_transit"}))
        cases = (
            ("forward", [], "50x Forest (M21) 12\n47x Forest (ELD) 269",
             {("m21", "12", "", ""): 50, ("eld", "269", "", ""): 47}, 48),
            ("reversed", [], "47x Forest (ELD) 269\n50x Forest (M21) 12",
             {("m21", "12", "", ""): 50, ("eld", "269", "", ""): 47}, 48),
            ("extra_same_printing", [], "60x Forest (M21) 12\n37x Forest (ELD) 269",
             {("m21", "12", "", ""): 60, ("eld", "269", "", ""): 37}, 48),
            ("unspecified_lang_matches_recorded_lang", ["--lang", "en", "--finish", "nonfoil"],
             "50x Forest (M21) 12\n47x Forest (ELD) 269",
             {("m21", "12", "en", "nonfoil"): 50, ("eld", "269", "", ""): 47}, 48),
        )
        for name, transit_flags, forest_lines, expected, imported_count in cases:
            with self.subTest(case=name):
                self.call("transit", "add", "Forest", "--qty", "50", "--set", "m21", "--collector-number", "12",
                          *transit_flags)
                listing = self.base/f"{name}.txt"
                listing.write_text(f"Commander:\n1 Front\nDeck:\n{forest_lines}\n"
                                   "1x Sol Ring (CMM) 123 *F*\n1 Chrome Mox\n")
                result = self.import_listing(listing, "--owner", "--default-source", "new",
                                             "--source-json", sources, "--import-printings")
                slots = self.slot_printings(result["data"]["deck_id"])
                self.assertEqual(slots["Forest"], expected)
                self.assertEqual(slots["Sol Ring"], {("cmm", "123", "", "foil"): 1})
                self.assertEqual(result["data"]["imported_printings"], {"imported": imported_count, "skipped": 0})
                self.assertEqual(result["warnings"], [])
                self.audit()

    def test_migration_rejects_pending_and_missing_lock_without_publication(self):
        self.old_project()
        backup = next((self.database.parent/"backups").iterdir())
        (backup/"pending").touch()
        Path(str(self.database) + ".lock").unlink()
        before = tree(self.repo)
        self.assertIn("pending", str(self.call("schema", "migrate", "--apply", ok=False)["data"]["blocking_issues"]))
        self.assertEqual(tree(self.repo), before)
        self.call("schema", "migrate", "--apply", "--dry-run", ok=False)
        self.call("schema", "migrate", ok=False)
        self.call("schema", "migrate", "--apply", "--reason", "", ok=False)
        self.assertEqual(tree(self.repo), before)

    def test_doctor_identity_and_path_errors(self):
        self.call("init")
        before = self.database.read_bytes()
        for key, value in (("vault_id", "bad"), ("state_key_mode", "other"), ("initialized_at", "")):
            self.database.write_bytes(before)
            with closing(db.connect(self.database)) as conn:
                db.set_meta(conn, key, value)
            snapshot = tree(self.repo)
            self.assertIn("FAIL meta_identity", self.call("doctor", ok=False)["data"]["report"])
            self.assertEqual(tree(self.repo), snapshot)
        self.database.write_bytes(before)
        with closing(db.connect(self.database)) as conn:
            conn.execute("UPDATE sync_state SET target_path='../outside' WHERE target_path=?", ("repo:" + CONFIG_NAME,))
        self.assertIn("FAIL sync_state", self.call("doctor", ok=False)["data"]["report"])
        for name in ("backups", "migrations", self.database.name):
            path = self.database.parent/name
            saved = self.base/(name + ".saved")
            if path.exists():
                path.rename(saved)
            path.symlink_to(self.file)
            snapshot = tree(self.repo)
            self.assertGreater(self.call("doctor", ok=False)["data"]["counts"]["FAIL"], 0)
            self.assertEqual(tree(self.repo), snapshot)
            path.unlink()
            if saved.exists():
                saved.rename(path)

    def test_migration_wal_backup_restore_and_config_repair(self):
        self.old_project()
        path = self.repo / CONFIG_NAME
        old_markdown = (self.repo / "vault" / "我的牌册.md").read_bytes()
        old_config = path.read_bytes()
        with closing(db.connect(self.database)) as writer:
            writer.execute("PRAGMA journal_mode=WAL")
            db.set_meta(writer, "wal_marker", "committed")
            before = tree(self.repo)
            info = self.call("status")["data"]
            self.assertEqual((info["schema_version"], info["schema_family"], info["migration_required"]),
                             ("3", None, True))
            self.call("sync", "--check")
            for flags in ([], ["--dry-run"]):
                error = self.call("binder", "add", "Island", *flags, ok=False)
                self.assertEqual(error["data"]["error_code"], "SCHEMA_MIGRATION_REQUIRED")
            preview = self.call("schema", "migrate", "--dry-run")["data"]
            self.assertEqual(preview["blocking_issues"], [])
            self.assertEqual([r["collector_number"] for r in preview["skipped_collector_numbers"]], ["12-34"])
            self.assertEqual(tree(self.repo), before)
            migrated = self.call("schema", "migrate", "--apply")["data"]
        saved = Path(migrated["backup_path"])
        self.assertEqual(projections.digest(saved.read_bytes()), migrated["backup_sha256"])
        with closing(db.connect(saved.as_uri() + "?mode=ro")) as conn:
            self.assertEqual(db.meta(conn, "wal_marker"), "committed")
            self.assertEqual(db.assert_schema_lineage(conn), "3")
        self.assertEqual(self.call("sync", "--check")["data"]["changed_files"], [])
        self.audit()
        self.assertTrue(self.call("schema", "migrate", "--apply")["data"]["already_migrated"])
        path.write_bytes(old_config)
        with closing(db.connect(self.database)) as conn:
            conn.execute("UPDATE sync_state SET sha256='' WHERE target_path=?", ("repo:" + CONFIG_NAME,))
        repaired = self.call("schema", "migrate", "--apply")["data"]
        self.assertTrue(repaired["reconciled_config"])
        for key in ("backup_path", "backup_sha256", "restore_steps"):
            self.assertEqual(repaired[key], migrated[key])
        self.audit()

        with patch("card_vault.config.ENGINE_VERSION", 3):
            self.assertIn("升级", str(self.call("status", ok=False)["errors"]))
        with patch.object(db, "SUPPORTED_SCHEMA_VERSIONS", ("1", "2", "3")):
            self.assertEqual(self.call("status", ok=False)["data"]["error_code"], "UNSUPPORTED_SCHEMA")
        shutil.copyfile(saved, self.database)
        shutil.copyfile(saved.with_suffix(".mtg-vault.json"), path)
        old_projection = saved.with_suffix(".projections") / "docs" / "我的牌册.md"
        self.assertEqual(old_projection.read_bytes(), old_markdown)
        shutil.copyfile(old_projection, self.repo / "vault" / "我的牌册.md")
        self.assertTrue(any(str(old_projection) in step for step in migrated["restore_steps"]))
        self.assertEqual(path.read_bytes(), old_config)
        self.audit()
        self.assertEqual(self.call("schema", "status")["data"]["schema_version"], "3")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(db.load_state(conn, Paths(self.database, self.repo/"vault", self.repo))[path],
                             projections.digest(old_config))

    def test_migration_switches_uncontended_wal_to_delete(self):
        self.old_project()
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
        migrated = self.call("schema", "migrate", "--apply")
        self.assertEqual(migrated["data"]["from_schema_version"], "3")
        self.assertNotIn("WAL_NOT_CHECKPOINTED", migrated["warnings"])
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "delete")

    def test_migration_clears_pending_when_reader_blocks_delete_mode(self):
        self.old_project()
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
        with closing(db.connect(self.database.as_uri() + "?mode=ro")) as reader:
            self.assertEqual(reader.execute("PRAGMA journal_mode").fetchone()[0], "wal")
            self.assertFalse(reader.in_transaction)
            migrated = self.call("schema", "migrate", "--apply")
            self.assertTrue(migrated["tx_id"])
            self.assertEqual(migrated["data"]["schema_version"], "6")
            self.assertIn("WAL_NOT_CHECKPOINTED", migrated["warnings"])
            self.assertIn("locked", migrated["data"]["checkpoint_error"])
            self.assertEqual(Path(f"{self.database}-wal").stat().st_size, 0)
            retry = self.call("schema", "migrate", "--apply")
            self.assertTrue(retry["data"]["already_migrated"])
            self.assertFalse((self.database.parent / "migrations" / "pending").exists())

    def test_migration_survives_checkpoint_error(self):
        self.old_project()
        with self.fail_live_pragma("PRAGMA wal_checkpoint(TRUNCATE)"):
            result = self.call("schema", "migrate", "--apply")
        self.assertIn("WAL_NOT_CHECKPOINTED", result["warnings"])
        self.assertEqual(result["data"]["checkpoint_error"], "disk I/O error")
        pending = self.database.parent / "migrations" / "pending"
        self.assertTrue(result["tx_id"])
        self.assertEqual(json.loads(pending.read_bytes())["tx_id"], result["tx_id"])
        self.assertEqual(self.call("schema", "status")["data"]["schema_version"], "6")
        self.assertTrue(self.call("schema", "migrate", "--apply")["data"]["already_migrated"])
        self.assertFalse(pending.exists())

    def test_migration_restore_steps_move_database_and_sidecars_before_restore(self):
        self.old_project()
        result = self.call("schema", "migrate", "--apply")["data"]
        steps = result["restore_steps"]
        move_steps = [i for i, step in enumerate(steps) if "移到" in step]
        self.assertEqual(len(move_steps), 1, steps)
        move = move_steps[0]
        restore, = [i for i, step in enumerate(steps)
                    if result["backup_path"] in step and "复制至" in step]
        for suffix in ("", "-journal", "-wal", "-shm"):
            self.assertIn(f"{self.database}{suffix}", steps[move])
        self.assertLess(0, move)
        self.assertLess(move, restore)
        self.assertIn("schema", "\n".join(steps[restore + 1:]))
        self.assertIn("integrity_check", "\n".join(steps[restore + 1:]))

    def test_local_conversion_and_index_recreation(self):
        self.local_project()
        before = tree(self.repo)
        self.assertEqual(self.call("schema", "status")["data"]["schema_version"], "3-local")
        self.call("schema", "migrate", "--dry-run")
        self.assertEqual(tree(self.repo), before)
        self.call("schema", "migrate", "--apply")
        groups = self.call("printing", "list", "Forest")["data"]["binder_items"][0]["printings"]
        self.assertEqual([(r["set_code"], r["collector_number"], r["lang"], r["finish"], r["qty"])
                          for r in groups], [("cmm", "410★", "zhs", "foil", 2)])
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM card_printings").fetchone()[0], 1)
            for table in ("item_printings", "deck_card_printings"):
                self.assertIn("idx_" + table + "_printing", [r[1] for r in conn.execute(f"PRAGMA index_list({table})")])
            self.assertFalse(conn.execute("PRAGMA foreign_key_check").fetchall())
        self.audit()

    def test_local_preflight_failures_leave_project_intact(self):
        self.local_project()
        pristine = self.database.read_bytes()
        statements = ("CREATE TRIGGER t AFTER INSERT ON cards BEGIN SELECT 1; END",
                      "CREATE VIEW v AS SELECT 1", "CREATE TABLE extra(x)", "ALTER TABLE decks ADD COLUMN x",
                      "ALTER TABLE item_printings DROP COLUMN qty",
                      "UPDATE item_printings SET printing_id='missing' WHERE printing_id='p1'",
                      "UPDATE card_printings SET set_code='' WHERE printing_id='p1'",
                      "UPDATE item_printings SET qty=4", "UPDATE item_printings SET location='transit'")
        for sql in statements:
            with self.subTest(sql=sql):
                self.database.write_bytes(pristine)
                with closing(db.connect(self.database)) as conn:
                    conn.execute("PRAGMA foreign_keys=OFF")
                    conn.execute(sql)
                before = tree(self.repo)
                for flag in ("--dry-run", "--apply"):
                    result = self.call("schema", "migrate", flag, ok=False)["data"]
                    self.assertTrue(result["blocking_issues"])
                    self.assertEqual(tree(self.repo), before)
                self.assertFalse((self.database.parent / "migrations").exists())

    def interrupt_migration_at_commit(self, phase, *, spill=False):
        self.old_project()
        script = """
import os, sqlite3, sys
from pathlib import Path
from card_vault import cli, db

connect = db.connect
class Interrupt(sqlite3.Connection):
    def commit(self):
        if sys.argv[2] == 'after':
            super().commit()
        os._exit(73)

def connect_for_migration(path):
    if path != Path(sys.argv[1]):
        return connect(path)
    conn = sqlite3.connect(path, factory=Interrupt, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.create_function('casefold', 1, str.casefold)
    if sys.argv[4] == '1':
        conn.execute('PRAGMA cache_size=1')
    return conn

db.connect = connect_for_migration
sys.exit(cli.main(['--repo-dir', sys.argv[3], '--agent', 'test', '--reason', 'test',
                   'schema', 'migrate', '--apply']))
"""
        result = subprocess.run([sys.executable, "-B", "-c", script, str(self.database), phase, str(self.repo),
                                 "1" if spill else "0"], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(result.returncode, 73, result.stdout + result.stderr)
        self.assertEqual(json.loads((self.repo / CONFIG_NAME).read_bytes())["engine_min_version"], "6")
        return self.database.parent / "migrations" / "pending"

    def test_migration_retries_after_files_replaced_before_commit(self):
        pending = self.interrupt_migration_at_commit("before")
        self.assertTrue(pending.is_file())
        self.assertEqual(self.call("schema", "status")["data"]["schema_version"], "3")
        before = tree(self.repo)
        self.assertIn("pending", str(self.call("schema", "migrate", "--dry-run")["data"]))
        self.assertEqual(tree(self.repo), before)
        result = self.call("schema", "migrate", "--apply")["data"]
        self.assertEqual((result["from_schema_version"], result["schema_version"]), ("3", "6"))
        self.assertFalse(pending.exists())
        groups = self.call("printing", "list", "Forest")["data"]["binder_items"][0]["printings"]
        self.assertEqual([(g["set_code"], g["collector_number"], g["qty"]) for g in groups], [("cmm", "410", 3)])
        self.assertEqual(self.call("sync", "--check")["data"]["changed_files"], [])
        self.audit()

    def test_migration_retries_after_commit_without_replacing_files(self):
        pending = self.interrupt_migration_at_commit("after")
        self.assertTrue(pending.is_file())
        saved, = pending.parent.glob("pre-v6-*.sqlite3")
        (pending.parent / "pre-v6-20000101T000000000000Z.sqlite3").touch()
        result = self.call("schema", "migrate", "--apply")["data"]
        self.assertTrue(result["already_migrated"])
        self.assertEqual(result["backup_path"], str(saved))
        self.assertEqual(result["backup_sha256"], hashlib.sha256(saved.read_bytes()).hexdigest())
        steps = "\n".join(result["restore_steps"])
        for source in (saved, saved.with_suffix(".mtg-vault.json"),
                       saved.with_suffix(".projections") / "docs" / "我的牌册.md"):
            self.assertIn(str(source), steps)
        self.assertFalse(pending.exists())
        self.assertEqual(self.call("sync", "--check")["data"]["changed_files"], [])
        self.audit()

    def test_interrupted_migration_preserves_external_projection_edits(self):
        pending = self.interrupt_migration_at_commit("before")
        edited = self.repo / "vault" / "我的牌册.md"
        edited.write_bytes(edited.read_bytes() + b"\nexternal edit\n")
        before = tree(self.repo)
        error = self.call("schema", "migrate", "--apply", ok=False)
        self.assertIn("EXTERNAL_DRIFT", str(error["errors"]))
        self.assertTrue(pending.exists())
        self.assertEqual(tree(self.repo), before)

    def leave_uncheckpointed_migration_wal(self, sql):
        pending = self.interrupt_migration_at_commit("before")
        self.assertTrue(pending.is_file())
        self.leave_uncheckpointed_wal(sql)

    def leave_uncheckpointed_wal(self, sql):
        script = """
import os, sqlite3, sys
conn = sqlite3.connect(sys.argv[1], isolation_level=None)
assert conn.execute('PRAGMA journal_mode=WAL').fetchone()[0] == 'wal'
conn.execute('PRAGMA wal_autocheckpoint=0')
conn.execute(sys.argv[2])
os._exit(0)
"""
        subprocess.run([sys.executable, "-B", "-c", script, str(self.database), sql], check=True)
        self.assertGreater(Path(f"{self.database}-wal").stat().st_size, 32)
        self.assertTrue(Path(f"{self.database}-shm").is_file())

    def assert_migration_files_unchanged(self, before):
        after = tree(self.repo)
        changed = sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))
        self.assertEqual(changed, [])

    def test_migration_pending_schema_collision_preserves_wal(self):
        self.leave_uncheckpointed_migration_wal("CREATE TABLE card_printings (id INTEGER PRIMARY KEY)")
        before = tree(self.repo)
        result = self.call("schema", "migrate", "--apply", ok=False)
        self.assertEqual(result["data"]["error_code"], "SCHEMA_COLLISION")
        self.assert_migration_files_unchanged(before)

    def test_migration_pending_vault_id_mismatch_preserves_wal(self):
        self.leave_uncheckpointed_migration_wal(
            "UPDATE meta SET value='00000000-0000-4000-8000-000000000001' WHERE key='vault_id'"
        )
        before = tree(self.repo)
        result = self.call("schema", "migrate", "--apply", ok=False)
        self.assertIn("迁移 pending 清单与当前库不匹配", result["data"]["blocking_issues"])
        self.assert_migration_files_unchanged(before)

    def test_migration_pending_projection_drift_preserves_hot_journal(self):
        pending = self.interrupt_migration_at_commit("before", spill=True)
        self.assertTrue(pending.is_file())
        journal = Path(f"{self.database}-journal")
        self.assertEqual(journal.read_bytes()[:8], bytes.fromhex("d9d505f920a163d7"))
        edited = self.repo / "vault" / "我的牌册.md"
        edited.write_bytes(edited.read_bytes() + b"\nexternal edit\n")
        before = tree(self.repo)
        result = self.call("schema", "migrate", "--apply", ok=False)
        self.assertEqual(result["data"]["error_code"], "EXTERNAL_DRIFT")
        self.assert_migration_files_unchanged(before)

    def test_migration_non_pending_projection_drift_preserves_hot_journal(self):
        pending = self.interrupt_migration_at_commit("before", spill=True)
        journal = Path(f"{self.database}-journal")
        self.assertEqual(journal.read_bytes()[:8], bytes.fromhex("d9d505f920a163d7"))
        key = "docs:套牌总览.md"
        self.assertNotIn(key, {entry["key"] for entry in json.loads(pending.read_bytes())["files"]})
        edited = self.repo / "vault" / "套牌总览.md"
        edited.write_bytes(edited.read_bytes() + b"\nexternal edit\n")
        before = tree(self.repo)
        result = self.call("schema", "migrate", "--apply", ok=False)["data"]
        self.assertEqual((result["error_code"], result["path"]), ("EXTERNAL_DRIFT", key))
        self.assert_migration_files_unchanged(before)

    def test_migration_retry_keeps_projection_saved_after_preflight(self):
        from card_vault import migrate
        pending = self.interrupt_migration_at_commit("before", spill=True)
        edited = self.repo / "vault" / "我的牌册.md"
        original = migrate.preflight_pending

        def save_after_preflight(*args):
            restore = original(*args)
            edited.write_bytes(edited.read_bytes() + b"\nsaved after preflight\n")
            return restore

        journal = Path(f"{self.database}-journal")
        self.assertTrue(journal.is_file())
        before = {}

        def save_after_preflight_and_snapshot(*args):
            restore = save_after_preflight(*args)
            before.update(tree(self.repo))
            return restore

        with patch.object(migrate, "preflight_pending", save_after_preflight_and_snapshot):
            result = self.call("schema", "migrate", "--apply", ok=False)["data"]
        self.assertEqual(result["error_code"], "EXTERNAL_DRIFT")
        self.assertTrue(edited.read_bytes().endswith(b"saved after preflight\n"))
        self.assertTrue(pending.is_file())
        self.assertEqual(tree(self.repo), before)

    def test_migration_retry_keeps_files_when_other_projection_saved_after_preflight(self):
        from card_vault import migrate
        pending = self.interrupt_migration_at_commit("before", spill=True)
        edited = self.repo / "vault" / "套牌总览.md"
        original = migrate.preflight_pending
        before = {}

        def save_after_preflight(*args):
            plan = original(*args)
            edited.write_bytes(edited.read_bytes() + b"\nsaved after preflight\n")
            before.update(tree(self.repo))
            return plan

        with patch.object(migrate, "preflight_pending", save_after_preflight):
            result = self.call("schema", "migrate", "--apply", ok=False)["data"]
        self.assertEqual((result["error_code"], result["path"]), ("EXTERNAL_DRIFT", "docs:套牌总览.md"))
        self.assertTrue(pending.is_file())
        self.assertEqual(tree(self.repo), before)

    def test_migration_retry_keeps_files_when_unreplaced_config_saved_after_preflight(self):
        from card_vault import migrate
        pending = self.interrupt_migration_at_commit("before", spill=True)
        config = self.repo / CONFIG_NAME
        entry = next(f for f in json.loads(pending.read_bytes())["files"] if f["key"] == "repo:" + CONFIG_NAME)
        # Simulate an interruption before the config was replaced: it still holds its old bytes.
        config.write_bytes(base64.b64decode(entry["before"]))
        original = migrate.preflight_pending
        before = {}

        def save_after_preflight(*args):
            plan = original(*args)
            config.write_bytes(b"{not json")
            before.update(tree(self.repo))
            return plan

        with patch.object(migrate, "preflight_pending", save_after_preflight):
            result = self.call("schema", "migrate", "--apply", ok=False)["data"]
        self.assertEqual((result["error_code"], result["path"]), ("EXTERNAL_DRIFT", "repo:" + CONFIG_NAME))
        self.assertTrue(pending.is_file())
        self.assertEqual(tree(self.repo), before)

    def test_migration_retry_accepts_empty_deck_directory_missing_after_git_clone(self):
        pending = self.interrupt_migration_at_commit("before", spill=True)
        decks = self.repo / "vault" / "套牌"
        if decks.is_dir() and not any(decks.iterdir()):
            decks.rmdir()  # git clone drops empty directories
        self.assertFalse(decks.exists())
        self.call("schema", "migrate", "--apply")
        self.assertFalse(pending.exists())

    def test_migration_rolls_back_ddl_and_files_on_commit_error(self):
        self.local_project()
        path = self.repo / CONFIG_NAME
        before = tree(self.repo)
        connect = db.connect
        class RejectCommit(sqlite3.Connection):
            def commit(self):
                raise sqlite3.OperationalError("simulated commit failure")
        def failing(database):
            if database != self.database:
                return connect(database)
            conn = sqlite3.connect(database, factory=RejectCommit, isolation_level=None)
            conn.row_factory = sqlite3.Row
            conn.create_function("casefold", 1, str.casefold)
            return conn
        with patch.object(db, "connect", failing):
            self.assertIn("simulated commit failure", str(self.call("schema", "migrate", "--apply", ok=False)))
        self.assertEqual({k: v for k, v in tree(self.repo).items() if "/migrations/" not in k}, before)
        self.assertEqual(json.loads(path.read_bytes())["engine_min_version"], "3")
        self.assertEqual(self.call("schema", "status")["data"]["schema_version"], "3-local")

    def test_v4_collision_and_cross_version_restore(self):
        self.call("init")
        saved = self.call("binder", "add", "Forest")["data"]["backup_id"]
        saved_db = self.database.parent / "backups" / saved / "vault.sqlite3"
        original = self.database.read_bytes()
        for sql in ("CREATE TABLE extra(x)", "DROP TABLE item_printings",
                    "ALTER TABLE cards ADD COLUMN extra", "ALTER TABLE card_printings DROP COLUMN rarity",
                    "DELETE FROM meta WHERE key='schema_family'",
                    "UPDATE meta SET value='fork' WHERE key='schema_family'"):
            with self.subTest(sql=sql):
                self.database.write_bytes(original)
                with closing(db.connect(self.database)) as conn:
                    conn.execute(sql)
                before = tree(self.repo)
                for cmd in (("status",), ("binder", "add", "Forest"), ("binder", "add", "Forest", "--dry-run"),
                            ("rollback", saved), ("rollback", saved, "--dry-run"), ("schema", "migrate", "--apply")):
                    self.assertEqual(self.call(*cmd, ok=False)["data"]["error_code"], "SCHEMA_COLLISION")
                self.assertGreater(self.call("doctor", ok=False)["data"]["counts"]["FAIL"], 0)
                self.assertEqual(tree(self.repo), before)
        self.database.write_bytes(original)
        seed_v3_vault(saved_db)
        before = tree(self.repo)
        for flags in ([], ["--dry-run"]):
            self.assertEqual(self.call("rollback", saved, *flags, ok=False)["data"]["error_code"],
                             "SCHEMA_VERSION_MISMATCH")
        self.assertEqual(tree(self.repo), before)

    def test_doctor_reports_without_writes(self):
        self.local_project()
        before = tree(self.repo)
        report = self.call("doctor", ok=False)["data"]["report"]
        self.assertIn("3-local", report)
        self.assertIn("WARN read_path", report)
        self.assertEqual(tree(self.repo), before)
        self.call("schema", "migrate", "--apply")
        lock = Path(str(self.database) + ".lock")
        lock.unlink()
        before = tree(self.repo)
        report = self.call("doctor")["data"]["report"]
        self.assertIn("PASS migrations  1 份", report)
        self.assertNotIn("backup prune", report)
        self.assertNotIn("engine_version", report)
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(cli.main(["doctor", "--repo-dir", str(self.repo)]), 0)
        self.assertIn(report, output.getvalue())
        self.assertEqual(tree(self.repo), before)
        for suffix in (".lock", "-shm", "-wal", "-journal"):
            link = Path(str(self.database) + suffix)
            link.symlink_to(self.file)
            self.assertIn("符号链接", self.call("doctor", ok=False)["data"]["report"])
            link.unlink()
        seed_v3_vault(self.database)
        before = tree(self.repo)
        self.assertIn("WARN schema_version", self.call("doctor")["data"]["report"])
        self.assertEqual(tree(self.repo), before)
        with closing(db.connect(self.database)) as conn:
            conn.execute("CREATE TABLE extra(x)")
        self.assertIn("FAIL schema_tables", self.call("doctor", ok=False)["data"]["report"])
        self.database.write_bytes(b"not sqlite")
        before = tree(self.repo)
        self.assertIn("database", self.call("doctor", ok=False)["data"]["report"])
        self.assertEqual(tree(self.repo), before)
        config = self.repo/CONFIG_NAME
        config.write_text("{")
        self.assertIn("Expecting", self.call("doctor", ok=False)["data"]["report"])

    def test_static_contract(self):
        for path in ROOT.rglob("*"):
            if not path.is_file() or "__pycache__" in path.parts or ".pytest_cache" in path.parts:
                continue
            source = path.read_text(encoding="utf-8")
            self.assertNotIn("/"+"Users"+"/", source, path)
            if path.is_relative_to(ROOT/"card_vault") and path.name != "db.py":
                self.assertNotIn("sync_"+"state", source, path)
        config = (ROOT/"card_vault/config.py").read_text()
        self.assertNotIn("~/" + ".local/share/", config)
        resolver = ast.unparse(next(n for n in ast.walk(ast.parse(config)) if isinstance(n, ast.FunctionDef)
                                    and n.name == "from_args"))
        for forbidden in ("Path.home", "OBSI" + "DIAN", "ROOT"):
            self.assertNotIn(forbidden, resolver)

    def test_config_discovery_isolation_and_versions(self):
        with patch.dict(os.environ, {}, clear=True), patch("pathlib.Path.cwd", return_value=self.base):
            self.assertEqual(self.call("status", repo=False, ok=False)["data"]["error_code"],
                             "PROJECT_VAULT_NOT_INITIALIZED")
        self.call("init")
        child = self.repo/"a/b"
        child.mkdir(parents=True)
        with patch("pathlib.Path.cwd", return_value=child):
            self.assertEqual(self.call("status", repo=False)["data"]["decks"], 0)
            for flags in (["--docs-dir", self.base], ["--db", self.database, "--docs-dir", self.repo/"vault"]):
                self.assertEqual(self.call("status", *flags, repo=False, ok=False)["data"]["error_code"],
                                 "VAULT_PATHS_MIXED_SOURCE")
        with patch.dict(os.environ, {"MTG_CARD_VAULT_DOCS_DIR": str(child)}):
            self.assertEqual(self.call("status", "--db", self.database, ok=False)["data"]["error_code"],
                             "VAULT_PATHS_MIXED_SOURCE")
        home = self.base/"home"
        home.mkdir()
        custom_protected = self.base/"custom_protected"
        custom_protected.mkdir()
        with patch.object(Path, "home", return_value=home), patch.dict(
            os.environ, {"WORKBUDDY_CONFIG_DIR": str(home/".workbuddy"), "MTG_VAULT_PROTECTED_PATHS": f"{custom_protected}{os.pathsep}  "}
        ):
            # Exact $HOME rejected, while a project under $HOME is allowed
            self.assertEqual(self.call("status", "--repo-dir", home, repo=False, ok=False)["data"]["error_code"],
                             "UNSAFE_VAULT_LOCATION")
            for database, docs in (
                (home/".workbuddy"/"vault.sqlite3", child),
                (self.database, custom_protected/"vault"),
            ):
                self.assertEqual(self.call("sync", "--db", database, "--docs-dir", docs, ok=False)["data"]["error_code"],
                                 "UNSAFE_VAULT_LOCATION")
        # Empty MTG_VAULT_PROTECTED_PATHS must not treat cwd as protected
        with patch.dict(os.environ, {"MTG_VAULT_PROTECTED_PATHS": ""}):
            self.assertEqual(self.call("status")["data"]["decks"], 0)
        config = self.repo/CONFIG_NAME
        link = self.repo/"escape"
        link.symlink_to(self.base)
        for key in ("db", "docs_dir"):
            config.write_text(json.dumps(dict(DEFAULT_CONFIG, **{key: "escape/outside"})))
            self.assertIn("逃出", str(self.call("sync", ok=False)["errors"]))
        config.write_text(json.dumps(dict(DEFAULT_CONFIG, engine_min_version="7")))
        self.assertIn("升级", str(self.call("sync", ok=False)["errors"]))
        config.write_text(json.dumps(DEFAULT_CONFIG))
        for key, value in (("schema_version", "99"), ("state_key_mode", "absolute")):
            with closing(db.connect(self.database)) as conn:
                db.set_meta(conn, key, value)
            before = self.database.read_bytes()
            self.call("binder", "add", "Forest", ok=False)
            self.call("backup", "list", ok=False)
            self.assertEqual(self.database.read_bytes(), before)
            with closing(db.connect(self.database)) as conn:
                db.set_meta(conn, key, "6" if key == "schema_version" else "logical")

    def test_init_conflicts_and_empty_vault(self):
        for name in ("deck_lists.py", "01_x.txt", "dk_abcdef12_x.txt"):
            path = self.repo/name
            path.write_text("original")
            self.call("init", "--force-overwrite", ok=False)
            self.assertTrue(path.exists())
            self.assertFalse(self.database.exists())
            path.unlink()
        ignore = self.repo/".gitignore"
        ignore.write_text("user\n")
        self.assertEqual(self.call("init")["data"]["gitignore_recommended"], [
            ".mtg-vault/migrations/", ".mtg-vault/backups/", ".mtg-vault/*.lock",
            ".mtg-vault/*-wal", ".mtg-vault/*-shm", ".mtg-vault/*-journal",
        ])
        self.assertEqual(ignore.read_text(), "user\n")
        self.assertEqual(json.loads((self.repo/CONFIG_NAME).read_text()), DEFAULT_CONFIG)
        self.assertTrue((self.repo/"vault/套牌").is_dir())
        self.assertEqual((self.repo/"deck_lists.py").read_text(), "DECK_REGISTRY = [\n]\n")
        self.assertEqual(self.call("sync", "--sync-tactics")["data"]["changed_files"], [])
        self.audit()
        before = self.database.read_bytes()
        self.call("init", ok=False)
        self.assertEqual(before, self.database.read_bytes())
        err = self.call("card", "lookup", "missing", ok=False)
        self.assertEqual(err["data"]["error_code"], "CARD_NOT_FOUND")

    def test_init_accepts_empty_vault_with_nested_directories(self):
        (self.repo/"vault/nested/empty").mkdir(parents=True)
        self.call("init")

    def test_init_rejects_files_in_projection_directories(self):
        docs = self.repo/"custom-docs"
        for directory in (self.repo/"vault", docs):
            with self.subTest(directory=directory):
                nested = directory/"nested"
                nested.mkdir(parents=True)
                existing = nested/"keep.txt"
                existing.touch()
                error = self.call("init", "--db", self.database, "--docs-dir", docs, ok=False)
                self.assertEqual(error["errors"], ["项目含已有牌册文件，请换目录"])
                self.assertTrue(existing.is_file())
                self.assertFalse(self.database.exists())
                existing.unlink()

    def test_import_owner_friend_sources_and_canonical_txt(self):
        self.call("init")
        self.call("binder", "add", "Sol Ring", "--qty", "1")
        self.call("binder", "add", "Chrome Mox")
        for dry in ([], ["--dry-run"]):
            err = self.import_deck("--owner", *dry, ok=False)
            self.assertEqual(err["data"]["overlap"], ["Chrome Mox", "Sol Ring"])
        before = tree(self.repo)
        err = self.import_deck("--owner", "--default-source", "binder", ok=False)
        self.assertIn("可用 0", str(err["errors"]))
        self.assertEqual(tree(self.repo), before)
        overrides = self.base/"sources.json"
        overrides.write_text(json.dumps({"Sol Ring": "binder", "Chrome Mox": "binder", "Front": "in_transit"}))
        data = self.import_deck("--owner", "--source-json", overrides)["data"]
        self.assertEqual(data["commander_color_identity"], {"Front // Back": "UG"})
        did = data["deck_id"]
        self.assertRegex(did, r"^dk_[0-9a-f]{8}$")
        self.assertEqual((self.repo/f"{did}_demo.txt").read_text(), "1 Chrome Mox\n97 Forest\n1 Sol Ring\n\n1 Front // Back\n")
        one = self.call("deck", "show", did)["data"]
        self.assertEqual(one["deck"]["colors"], "")
        self.assertEqual(self.call("card", "lookup", "Sol Ring")["data"]["binder_items"], [])
        self.assertEqual(self.call("card", "lookup", "Sol Ring")["data"]["card"]["zh_name"], "")
        mox = self.call("card", "lookup", "Chrome Mox")["data"]
        self.assertEqual(mox["card"]["is_game_changer"], 1)
        front = self.call("card", "lookup", "Front")["data"]
        self.assertEqual([(r["qty"], r["target_deck_id"]) for r in front["in_transit_items"]], [(1, did)])
        for extra in (["--default-source", "new"], ["--source-json", overrides], ["--owner"]):
            self.import_deck("--friend", "小李", *extra, ok=False)
        for name in ("本人", "  "):
            self.import_deck("--friend", name, ok=False)
        with closing(db.connect(self.database)) as conn:
            db.set_meta(conn, "binder_updated_date", "2000-01-01")
        self.call("sync")
        binder = self.repo/"vault/我的牌册.md"
        before_friend = binder.read_bytes()
        friend = self.import_deck("--friend", "小李", "--title", "牌友清单")["data"]
        self.assertRegex(friend["deck_id"], r"^dk_[0-9a-f]{8}$")
        self.assertNotEqual(friend["deck_id"], did)
        self.assertEqual(binder.read_bytes(), before_friend)
        self.assertNotIn("牌友清单", (self.repo/"vault/我的牌册.md").read_text())
        self.assertIn("小李", (self.repo/"vault/套牌总览.md").read_text())
        self.assertTrue(all(s["physical_status"] == "untracked" for s in self.call("deck", "show", friend["deck_id"])["data"]["cards"]))
        self.assertFalse(self.call("card", "lookup", "Front")["data"]["owned"])
        for name, qty in (("Front", 1), ("Forest", 97), ("Sol Ring", 1), ("Chrome Mox", 1)):
            self.call("binder", "add", name, "--qty", qty)
        self.import_deck("--author", "本人", "--default-source", "binder")
        self.assertTrue(self.call("card", "lookup", "Front")["data"]["owned"])
        self.assertFalse(self.call("inventory", "search", "--scope", "binder")["data"])
        self.audit()

    def test_card_lookup_reports_current_deck_ownership(self):
        self.call("init")
        title = "牌友清单"
        did = self.import_deck("--friend", "小李", "--title", title, "--short-name", "清单")["data"]["deck_id"]
        self.call("deck", "meta", did, "--author", "本人", "--default-source", "new")

        [slot] = self.call("card", "lookup", "Sol Ring")["data"]["deck_cards"]
        self.assertEqual(slot["deck_id"], did)
        self.assertEqual(slot["physical_status"], "genuine")
        self.assertEqual(slot["is_owner_deck"], 1)
        self.assertEqual(slot["deck_title"], title)
        self.assertEqual(slot["deck_short_name"], "清单")
        self.assertEqual(slot["deck_author"], "本人")

    def test_decks_only_and_link_warnings(self):
        self.call("init")
        did = self.import_deck("--owner", "--title", "测试 (森)")["data"]["deck_id"]
        note = next((self.repo/"vault/套牌").glob("*.md")).read_text()
        self.assertIn(f'source_repo_file: "{did}_demo.txt"', note)
        self.assertIn(f"[{did}_demo.txt](../../{did}_demo.txt)", note)
        self.assertEqual(len(self.call("deck", "show", did)["data"]["cards"]), 4)
        self.call("deck", "set-slot", did, "Sol Ring", "--status", "in_transit", "--source", "in_transit")
        self.call("precon", "add", "Maybe", "--source", "预组 A")
        self.import_deck("--friend", "小王")
        self.assertEqual(self.call("card", "lookup", "Maybe")["data"]["precon_maybe_items"][0]["precon_sources"], "预组 A")
        ring = self.call("card", "lookup", "Sol Ring")["data"]
        self.assertEqual({r["physical_status"] for r in ring["deck_cards"]}, {"in_transit", "untracked"})
        self.assertEqual(ring["in_transit_items"][0]["target_deck_id"], did)
        self.call("sync")
        self.audit()
        self.call("deck", "meta", did, "--notes", "未整理 [[外部笔记]]")
        result = self.call("audit", "--check-projections")
        self.assertEqual(result["errors"], [])
        self.assertTrue(result["warnings"])

    def test_explicit_new_id_and_safe_projection_names(self):
        from card_vault.config import safe_stem
        self.assertEqual(safe_stem(" .e\u0301 / A:*?  ."), "é _ A___")
        self.assertEqual(safe_stem("a\u0338b", max_len=1), "deck")
        self.assertLessEqual(len(safe_stem("🌲"*60).encode("utf-8")), 239)
        self.call("init")
        renamed = self.file.with_name("dk_abcdef01_一棵树.txt")
        self.file.rename(renamed)
        self.file = renamed
        self.import_deck("--deck-id", "DK_ABCDEF12", "--friend", "牌友")
        owner = self.call("deck", "show", "--by-id", "DK_ABCDEF12")["data"]["deck"]
        self.assertEqual((owner["title"], owner["short_name"], owner["binder_short_label"]), ("一棵树",)*3)
        self.assertEqual(owner["repo_txt_file"], "dk_abcdef12_一棵树.txt")
        self.call("deck", "meta", owner["deck_id"], "--short-name", "树", "--binder-short-label", "绿色")
        self.call("deck", "meta", owner["deck_id"], "--title", "林地[甲]")
        updated = self.call("deck", "show", "树")["data"]["deck"]
        self.assertEqual(updated["binder_short_label"], "绿色")
        self.assertEqual(updated["repo_txt_file"], owner["repo_txt_file"])
        self.assertIn(r"[林地\[甲\]](", (self.repo/"vault/套牌总览.md").read_text())
        self.audit()

    def test_copy_and_transfer_conserve_inventory(self):
        self.call("init")
        src = self.import_deck("--owner", "--deck-id", "01", "--title", "树林")["data"]["deck_id"]
        self.assertEqual(src, "01")
        show = lambda did: self.call("deck", "show", "--by-id", did)["data"]
        before = show("1")
        self.assertEqual(before["deck"]["title"], "01 树林")
        self.call("deck", "set-slot", src, "Front", "--status", "proxy", "--source", "proxy_new")
        self.assertEqual(self.ordered_total(), 0)
        self.call("deck", "set-slot", src, "Sol Ring", "--status", "in_transit", "--source", "in_transit")
        self.assertEqual(self.ordered_total(), 1)
        self.call("deck", "meta", src, "--friend", "朋友", ok=False)
        self.call("deck", "meta", src, "--release-to", "binder", ok=False)
        self.call("deck", "meta", src, "--friend", "朋友", "--release-to", "remove", "--reason", "", ok=False)
        self.call("deck", "meta", src, "--friend", "朋友", "--release-to", "binder")
        self.assertEqual({r["physical_status"] for r in show(src)["cards"]}, {"untracked"})
        lookup = lambda n: self.call("card", "lookup", n)["data"]
        self.assertEqual(lookup("Forest")["binder_items"][0]["qty"], 97)
        self.assertEqual(lookup("Front")["idle_proxies"][0]["qty"], 1)
        self.assertIsNone(lookup("Sol Ring")["in_transit_items"][0]["target_deck_id"])
        released_id = lookup("Sol Ring")["in_transit_items"][0]["id"]
        self.assertEqual(self.ordered_total(), 1)
        err = self.call("deck", "meta", src, "--owner", ok=False)
        self.assertEqual(err["data"]["error_code"], "BINDER_OVERLAP")
        source = self.base/"source.json"
        source.write_text(json.dumps({"Front": "idle_proxy", "Sol Ring": "in_transit",
                                     "Chrome Mox": "binder", "Forest": "binder"}))
        self.call("deck", "meta", src, "--owner", "--source-json", source)
        self.assertFalse(lookup("Forest")["binder_items"])
        self.assertFalse(lookup("Front")["idle_proxies"])
        self.assertEqual({r["physical_status"] for r in show(src)["cards"]}, {"in_transit", "proxy", "genuine"})
        self.assertEqual(sum(r["qty"] for r in lookup("Sol Ring")["in_transit_items"]
                             if r["target_deck_id"] == src and r["status"] == "ordered"), 1)
        self.assertEqual(self.ordered_total(), 1)
        self.assertEqual(lookup("Sol Ring")["in_transit_items"][0]["id"], released_id)
        with closing(db.connect(self.database)) as conn:
            db.set_meta(conn, "binder_updated_date", "2000-01-01")
        self.call("sync")
        binder = self.repo/"vault/我的牌册.md"
        saved = binder.read_bytes()
        dry = self.call("deck", "copy", src, "--sync-tactics", "--dry-run")["data"]
        self.assertTrue(dry["preview_deck_id_ephemeral"])
        self.assertTrue(dry["planned_tactics"][0].startswith(dry["deck_id"] + "_"))
        self.assertEqual(len(self.call("deck", "list")["data"]), 1)
        copy = self.call("deck", "copy", src, "--title", "复本")["data"]
        did = copy["deck_id"]
        self.assertEqual(copy["author"], "参考副本")
        self.assertEqual({r["physical_status"] for r in show(did)["cards"]}, {"untracked"})
        with closing(db.connect(self.database)) as conn:
            db.set_meta(conn, "yaml:"+did, "tags:\n  - 作者/参考副本")
        self.call("deck", "meta", did, "--friend", "小王", "--title", "林地/新")
        self.assertEqual(show(did)["deck"]["note_filename"], f"{did}_林地_新.md")
        self.assertFalse((self.repo/"vault/套牌"/f"{did}_复本.md").exists())
        with closing(db.connect(self.database)) as conn:
            self.assertIn("作者/小王", db.meta(conn, "yaml:"+did))
        self.assertEqual(saved, binder.read_bytes())
        self.assertEqual(show(src)["deck"]["title"], before["deck"]["title"])
        err = self.call("deck", "show", "--by-id", "林地/新", ok=False)
        self.assertEqual(err["data"]["error_code"], "DECK_NOT_FOUND")
        self.call("deck", "copy", did, "--owner", ok=False)
        owned = self.call("deck", "copy", did, "--owner", "--default-source", "in_transit", "--title", "林地/新")["data"]
        self.assertEqual({r["physical_status"] for r in show(owned["deck_id"])["cards"]}, {"in_transit"})
        self.assertEqual(self.ordered_total(), 101)
        self.assertEqual(self.call("deck", "show", "林地/新", ok=False)["data"]["error_code"], "AMBIGUOUS_DECK_REF")
        self.call("rollback", owned["backup_id"], "--sync")
        self.assertEqual(len(self.call("deck", "list")["data"]), 2)
        self.audit()

    def test_acquire_splits_unbound_order_and_buys_only_shortfall(self):
        self.call("init")
        src = self.import_deck("--friend", "小王")["data"]["deck_id"]
        self.call("transit", "add", "Forest", "--qty", 99, "--notes", "批次 A")
        lookup = lambda: self.call("card", "lookup", "Forest")["data"]["in_transit_items"]
        original = lookup()[0]["id"]
        sources = self.base/"sources.json"
        sources.write_text(json.dumps({"Forest": "in_transit"}))
        self.call("deck", "meta", src, "--owner", "--default-source", "new", "--source-json", sources)
        first = {r["target_deck_id"]: r for r in lookup()}
        self.assertEqual((first[None]["id"], first[None]["qty"]), (original, 2))
        self.assertEqual((first[src]["qty"], first[src]["note"]), (97, "批次 A"))
        self.assertEqual(self.ordered_total(), 99)
        copy = self.call("deck", "copy", src, "--owner", "--default-source", "new", "--source-json", sources)["data"]
        second = {r["target_deck_id"]: r for r in lookup()}
        self.assertEqual((second[copy["deck_id"]]["id"], second[copy["deck_id"]]["qty"]), (original, 97))
        self.assertEqual(self.ordered_total(), 99 + 95)
        self.call("transit", "add", "Forest", "--notes", "批次 B")
        self.call("transit", "add", "Forest", "--notes", "批次 C")
        self.call("deck", "swap", src, "--out", "Chrome Mox", "--in", "Forest", "--source", "in_transit")
        merged = {r["target_deck_id"]: r for r in lookup()}
        self.assertEqual((merged[src]["id"], merged[src]["qty"]), (first[src]["id"], 98))
        self.assertIn("批次 B", merged[src]["note"])
        self.assertEqual((merged[None]["qty"], merged[None]["note"]), (1, "批次 C"))
        self.assertEqual(self.ordered_total(), 196)
        self.audit()

    def test_copy_publishes_only_target_tactics_and_release_remove(self):
        from spellbook_api import API_CATEGORIES, CLASSIFICATIONS
        from tactics_lists import list_key, parse_entries

        self.call("init")
        src = self.import_deck("--owner", "--title", "示例牌组")["data"]["deck_id"]
        self.call("deck", "set-slot", src, "Front", "--status", "proxy", "--source", "proxy_new")
        self.call("deck", "set-slot", src, "Sol Ring", "--status", "in_transit", "--source", "in_transit")
        d = self.call("deck", "show", src)["data"]["deck"]
        main, cmd, _ = parse_entries((self.repo/d["repo_txt_file"]).read_bytes(), d["num_commanders"])
        directory = self.repo/"tactics"
        directory.mkdir()
        cached = dict(spellbook_meta=dict(list_key=list_key(main, cmd), api_total_count=0,
                      total_included=0, category_counts=dict.fromkeys(API_CATEGORIES, 0),
                      classification_counts=dict.fromkeys(CLASSIFICATIONS, 0)), spellbook_combos=[],
                      spellbook_excluded_variant_ids={k: [] for k in API_CATEGORIES if k != "included"})
        (directory/"cache.tactics.json").write_text(json.dumps(cached))
        copy = self.call("deck", "copy", src, "--sync-tactics", "--title", "示例牌组")
        target = copy["data"]["deck_id"]
        payload = json.loads((directory/f"{target}_示例牌组.tactics.json").read_text())
        self.assertEqual((payload["deck_file"], payload["author"]), (f"{target}_示例牌组.txt", "参考副本"))
        self.assertFalse((directory/(Path(d["repo_txt_file"]).stem+".tactics.json")).exists())
        history = self.call("history", "--tx-id", copy["tx_id"])["data"]
        self.assertTrue(all(src in r["reason"] for r in history))
        binder_before = self.call("inventory", "search", "--scope", "binder")["data"]
        self.call("deck", "meta", src, "--friend", "小王", "--release-to", "remove", "--default-source", "new", ok=False)
        self.call("deck", "meta", src, "--friend", "小王", "--release-to", "remove")
        ring = self.call("card", "lookup", "Sol Ring")["data"]
        self.assertEqual(ring["in_transit_items"][0]["status"], "cancelled")
        self.assertEqual(self.call("inventory", "search", "--scope", "binder")["data"], binder_before)
        self.assertFalse(self.call("inventory", "search", "--scope", "proxy")["data"])
        self.call("deck", "meta", src, "--owner", "--release-to", "binder", ok=False)
        self.call("deck", "meta", src, "--owner", "--default-source", "new")
        self.audit()

    def test_move_copy_rollback_and_crash_recovery(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        backup = self.call("binder", "add", "Forest")["data"]["backup_id"]
        original = self.repo
        self.repo = self.base/"移动"
        original.rename(self.repo)
        self.audit()
        copy = self.base/"副本"
        shutil.copytree(self.repo, copy)
        copy_tree = tree(copy)
        self.call("rollback", backup, "--sync")
        self.assertEqual(tree(copy), copy_tree)
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)
        script = """import os, sys
from card_vault import cli, projections
orig = projections.atomic
def crash(path, data):
    orig(path, data)
    if path.name == '我的牌册.md':
        os._exit(73)
projections.atomic = crash
sys.exit(cli.main(sys.argv[1:]))
"""
        crashed = subprocess.run([sys.executable, "-B", "-c", script, "--repo-dir", str(self.repo),
                                  "--agent", "test", "--reason", "故障注入", "binder", "add", "Forest"], cwd=ROOT)
        self.assertEqual(crashed.returncode, 73)
        self.assertEqual(len(list(self.database.parent.glob("backups/*/pending"))), 1)
        next_root = self.base/"崩溃后移动"
        self.repo.rename(next_root)
        self.repo = next_root
        self.call("backup", "create")
        self.assertFalse(list(self.database.parent.glob("backups/*/pending")))
        self.audit()
        self.assertEqual(tree(copy), copy_tree)
        bad = self.database.parent/"backups"/"unrelated"
        bad.mkdir()
        (bad/"pending").touch()
        for manifest in (None, {"schema": 2, "vault_id": "other", "database_key": "self", "files": []}):
            if manifest:
                (bad/"manifest.json").write_text(json.dumps(manifest))
            self.assertIn("孤立 pending", str(self.call("binder", "add", "Forest", ok=False)["errors"]))
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)

    def test_write_recovers_after_commit_before_pending_removal(self):
        self.call("init")
        script = """
import os, sys
from pathlib import Path
from card_vault import cli

unlink = Path.unlink
def interrupt(path, *args, **kwargs):
    if path.name == "pending":
        os._exit(73)
    return unlink(path, *args, **kwargs)

Path.unlink = interrupt
sys.exit(cli.main(sys.argv[1:]))
"""
        crashed = subprocess.run([sys.executable, "-B", "-c", script, "--repo-dir", str(self.repo),
                                  "--agent", "test", "--reason", "故障注入", "binder", "add", "Forest"],
                                 cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(crashed.returncode, 73, crashed.stdout + crashed.stderr)
        pending, = self.database.parent.glob("backups/*/pending")
        tx = json.loads((pending.parent / "manifest.json").read_bytes())["tx_id"]
        history = self.call("history", "--tx-id", tx)["data"]
        self.assertTrue(history)
        self.audit()

        self.call("backup", "create")
        self.assertFalse(pending.exists())
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)
        self.assertEqual(self.call("history", "--tx-id", tx)["data"], history)
        self.audit()

    def test_logic_key_boundaries_and_collisions(self):
        self.call("init")
        p = Paths(self.database, self.repo/"vault", self.repo)
        with self.assertRaises(ValueError):
            projections.md_link(self.base/"outside.md", p.docs)
        with self.assertRaises(ValueError):
            projections.md_link(self.base/"outside.md", p.docs, p)
        (p.docs/"套牌"/"link").symlink_to(self.base)
        for key in ("docs:/tmp/x", "repo:../x", "docs:a\\b", "repo:a\x00b", "repo:C:/x",
                    "docs:套牌/link/x.md", "repo:vault/套牌/x.md"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                db.resolve_state_key(key, p)
        with closing(db.connect(self.database)) as conn:
            db.save_state(conn, p, p.repo/"a.txt", "sha", "")
            with self.assertRaises(ValueError):
                db.save_state(conn, p, p.repo/"A.txt", "sha", "")
            db.save_state(conn, p, p.repo/"e\u0301.txt", "sha", "")
            self.assertIn(p.repo/"é.txt", db.load_state(conn, p))

    def test_wal_busy_then_checkpoint(self):
        with patch.object(db, "BUSY_TIMEOUT_MS", 50):
            self.call("init")
            with closing(db.connect(self.database)) as conn:
                self.assertEqual(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            with closing(sqlite3.connect(self.database)) as reader:
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM cards").fetchone()
                result = self.call("binder", "add", "Forest")
                self.assertIn("WAL_NOT_CHECKPOINTED", result["warnings"])
                self.assertGreater(Path(str(self.database)+"-wal").stat().st_size, 0)
                self.assertIn("WAL_NOT_CHECKPOINTED", str(self.call("checkpoint", ok=False)["errors"]))
            self.assertTrue(self.call("checkpoint")["data"]["checkpointed"])
            wal = Path(str(self.database)+"-wal")
            self.assertFalse(wal.exists() and wal.stat().st_size)
            with closing(db.connect(self.database)) as conn:
                self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "delete")
            self.audit()

    def test_wal_checkpoint_succeeds_but_open_connection_blocks_mode_switch(self):
        self.call("init")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            conn.execute("SELECT count(*) FROM cards").fetchone()
            result = self.call("binder", "add", "Forest")
            self.assertEqual(result["warnings"], ["WAL_NOT_CHECKPOINTED"])
            self.assertEqual(conn.execute("SELECT qty FROM binder_items").fetchone()[0], 1)
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "wal")
            self.assertEqual(Path(str(self.database) + "-wal").stat().st_size, 0)
            checkpoint_data = self.call("checkpoint", ok=False)["data"]
            self.assertEqual(checkpoint_data["error_code"], "WAL_NOT_CHECKPOINTED")
            self.assertFalse(checkpoint_data["checkpointed"])
            self.assertEqual(checkpoint_data["remaining_files"], [f"{self.database}-wal"])

    def leave_non_hot_journal(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        self.interrupt_replace(self.repo / "vault" / "我的牌册.md", "binder", "add", "Forest")
        journal = Path(f"{self.database}-journal")
        self.assertGreater(journal.stat().st_size, 512)
        with journal.open("rb") as handle:
            self.assertEqual(handle.read(8), bytes(8))
        return journal

    def test_checkpoint_clears_non_hot_journal_after_binder_interrupt(self):
        journal = self.leave_non_hot_journal()
        result = self.call("checkpoint")
        self.assertTrue(result["data"]["checkpointed"])
        self.assertFalse(journal.exists(), f"checkpointed=true but {journal} remains")
        self.assertFalse(Path(f"{self.database}-wal").exists())
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)
        self.audit()

    def test_checkpoint_reports_non_hot_journal_when_cleanup_has_no_effect(self):
        journal = self.leave_non_hot_journal()
        connect = db.connect

        def ignore_header_write(action, name, value, *_):
            if action == sqlite3.SQLITE_PRAGMA and name == "user_version" and value is not None:
                return sqlite3.SQLITE_IGNORE
            return sqlite3.SQLITE_OK

        def connect_without_header_write(database):
            conn = connect(database)
            if database == self.database:
                conn.set_authorizer(ignore_header_write)
            return conn

        with patch.object(db, "connect", side_effect=connect_without_header_write):
            result = self.call("checkpoint", ok=False)
        self.assertFalse(result["data"]["checkpointed"])
        self.assertEqual(result["data"]["remaining_files"], [str(journal)])
        self.assertIn("停止所有写入程序后重跑 checkpoint", result["errors"][0])
        self.assertTrue(journal.is_file())

    def fail_live_pragma(self, pragma):
        connect = sqlite3.connect

        class FailingPragma(sqlite3.Connection):
            def execute(self, sql, parameters=()):
                if sql == pragma:
                    raise sqlite3.OperationalError("disk I/O error")
                return super().execute(sql, parameters)

        def connect_with_error(database, *args, **kwargs):
            if database == self.database:
                kwargs["factory"] = FailingPragma
            return connect(database, *args, **kwargs)

        return patch.object(sqlite3, "connect", side_effect=connect_with_error)

    def test_binder_add_survives_checkpoint_error(self):
        self.call("init")
        with self.fail_live_pragma("PRAGMA wal_checkpoint(TRUNCATE)"):
            result = self.call("binder", "add", "Forest")
        self.assertTrue(result["tx_id"])
        self.assertIn("WAL_NOT_CHECKPOINTED", result["warnings"])
        self.assertEqual(result["data"]["checkpoint_error"], "disk I/O error")
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)

    def test_binder_add_reports_delete_mode_error(self):
        self.call("init")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
        with self.fail_live_pragma("PRAGMA journal_mode=DELETE"):
            result = self.call("binder", "add", "Forest")
        self.assertTrue(result["tx_id"])
        self.assertIn("WAL_NOT_CHECKPOINTED", result["warnings"])
        self.assertEqual(result["data"].get("checkpoint_error"), "disk I/O error")
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)

    def test_legacy_wal_read_write_read_switches_to_delete(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)
        result = self.call("binder", "add", "Forest")
        self.assertNotIn("WAL_NOT_CHECKPOINTED", result["warnings"])
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "delete")
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 2)
        with patch.object(cli, "checkpoint") as checkpoint:
            self.assertEqual(self.call("checkpoint")["data"], {"checkpointed": True})
            checkpoint.assert_not_called()

    def test_planned_deck_import_notes_and_inventory(self):
        self.call("init")
        notes = self.base/"slot-notes.json"
        args = ("--owner", "--default-source", "unowned", "--slot-notes-json", notes)
        for invalid in ([], {"Forest": 1}, {"Front": "a", "Front // Back": "b"}, {"Absent": "x"}):
            notes.write_text(json.dumps(invalid))
            self.import_deck(*args, ok=False)
        notes.write_text('{"Forest":"a","Forest":"b"}')
        self.assertIn("slot-notes-json 中牌名重复", str(self.import_deck(*args, ok=False)["errors"]))
        sources = self.base/"sources.json"
        sources.write_text('{"Forest":"new","Forest":"unowned"}')
        self.assertIn("source-json 中牌名重复", str(self.import_deck("--owner", "--source-json", sources, ok=False)["errors"]))
        self.assertEqual(self.call("deck", "list")["data"], [])
        notes.write_text(json.dumps({"Front": "共享", "Forest": "待划拨"}))
        did = self.import_deck(*args)["data"]["deck_id"]
        cards = self.call("deck", "show", did)["data"]["cards"]
        self.assertEqual({r["physical_status"] for r in cards}, {"unowned"})
        self.assertEqual(sum(r["qty"] for r in cards), 100)
        self.assertEqual({r["en_name"]: r["note"] for r in cards if r["note"]},
                         {"Front // Back": "共享", "Forest": "待划拨"})
        binder = self.repo/"vault"/"我的牌册.md"
        self.assertIn("、规划：", binder.read_text())
        self.assertIn("｜100 张未持有", binder.read_text())
        with closing(db.connect(self.database)) as conn:
            broken = binder.read_text().replace("、规划：", "、规划：[[坏链接]]")
            errors, _ = projections.audit_links(conn, SimpleNamespace(docs=binder.parent), {binder: broken.encode()})
            self.assertEqual(errors, [{"code": "LEGACY_LINK", "field": "我的牌册.md.deck_heading"}])
        self.audit()
        self.assertFalse(self.call("card", "lookup", "Forest")["data"]["owned"])
        self.assertEqual(self.call("inventory", "search", "")["data"], [])
        all_rows = self.call("inventory", "search", "", "--include-unowned")["data"]
        self.assertEqual({r["en_name"] for r in all_rows}, {r["en_name"] for r in cards})
        with closing(db.connect(self.database)) as conn:
            availability = cli.queries.availability(conn, "Sol Ring", "other")
            self.assertEqual((availability["status"], availability["in_other_decks"]), ("need_to_buy", []))
        self.call("deck", "set-slot", did, "Forest", "--status", "genuine", "--source", "new")
        self.assertIn("、在用：", binder.read_text())
        self.assertIn("｜3 张未持有", binder.read_text())
        self.call("deck", "set-slot", did, "Forest", "--status", "unowned")
        self.call("deck", "set-slot", did, "Front", "--status", "unowned", "--note", "  待购  ")
        version = ("--set", "cmm", "--collector-number", "7")
        self.call("transit", "add", "Front", "--deck-id", did, "--notes", "订单备注", *version)
        lookup = self.call("card", "lookup", "Front")["data"]
        self.assertEqual(lookup["deck_cards"][0]["note"], "待购")
        self.assertEqual(lookup["in_transit_items"][0]["note"], "订单备注")
        self.assertEqual(lookup["deck_cards"][0]["printings"][0]["set_code"], "cmm")
        self.call("transit", "cancel", "Front", "--source", "unowned")
        released = self.call("card", "lookup", "Front")["data"]["deck_cards"][0]
        self.assertEqual((released["note"], released["physical_status"], released["printings"]), ("待购", "unowned", []))
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM card_printings").fetchone()[0], 0)
        self.audit()
        swap = ("deck", "swap", did, "--out", "Sol Ring", "--in-spec",
                json.dumps([{"name": "Planned Artifact", "source": "unowned", "category": "神器"}]))
        self.assertIn("不能流向", str(self.call(*swap, "--out-dest", "binder", ok=False)["errors"]))
        self.assertEqual(self.call(*swap, *version, ok=False)["data"]["error_code"], "UNOWNED_DECK_PRINTING")
        bad_spec = json.dumps([dict(name="Planned Artifact", source="unowned", category="神器",
                                    set_code="cmm", collector_number="7")])
        self.assertEqual(self.call(*swap[:-1], bad_spec, ok=False)["data"]["error_code"], "UNOWNED_DECK_PRINTING")
        self.call(*swap)
        self.call("deck", "meta", did, "--friend", "测试牌友", "--release-to", "binder")
        forest = self.call("card", "lookup", "Forest")["data"]
        self.assertEqual(forest["binder_items"][0]["qty"], 97)
        self.assertEqual(forest["deck_cards"][0]["note"], "待划拨")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual([tuple(r) for r in conn.execute("SELECT en_name, qty FROM binder_items")], [("Forest", 97)])
            self.assertEqual(conn.execute("SELECT count(*) FROM idle_proxies").fetchone()[0], 0)
            self.assertEqual([r[0] for r in conn.execute("SELECT status FROM in_transit_items")], ["cancelled"])
        self.audit()

    def test_explicit_migration_preserves_slot_identity_and_columns(self):
        for version in ("1", "2", "3"):
            with self.subTest(version=version):
                self.repo = self.base / ("vault-" + version)
                self.repo.mkdir()
                self.call("init")
                did = self.import_deck("--owner")["data"]["deck_id"]
                seed_v3_vault(self.database)
                with closing(db.connect(self.database)) as conn:
                    db.set_meta(conn, "schema_version", version)
                    if version in ("1", "2"):
                        conn.execute(f"ALTER TABLE decks RENAME COLUMN note_filename TO {db.LEGACY_NOTE_COL}")
                    if version == "1":
                        conn.execute("ALTER TABLE deck_cards DROP COLUMN collector_number")
                    else:
                        conn.execute("UPDATE deck_cards SET collector_number='007'")
                    conn.execute("UPDATE deck_cards SET rowid=rowid+27, note=en_name || ' 备注'")
                    columns = ", ".join(r[1] for r in conn.execute("PRAGMA table_info(deck_cards)"))
                    query = f"SELECT rowid,{columns} FROM deck_cards ORDER BY rowid"
                    before = list(conn.execute(query))
                self.call("schema", "migrate", "--dry-run")
                with closing(db.connect(self.database)) as conn:
                    self.assertEqual((db.assert_schema_lineage(conn), list(conn.execute(query))), (version, before))
                self.call("schema", "migrate", "--apply")
                with closing(db.connect(self.database)) as conn:
                    self.assertEqual((db.assert_schema_lineage(conn), list(conn.execute(query))), ("6", before))
                self.call("deck", "set-slot", did, "Sol Ring", "--status", "unowned")
                self.audit()

    def test_v4_missing_unowned_constraint_refuses_read_diagnosis_and_restore(self):
        self.call("init")
        folder = self.base/"snapshot"
        folder.mkdir()
        saved = folder/"vault.sqlite3"
        shutil.copyfile(self.database, saved)
        with closing(db.connect(self.database)) as conn:
            conn.execute("DROP TABLE deck_cards")
            conn.execute(f"CREATE TABLE deck_cards {db.DECK_CARDS_V3_DEFINITION}")
            with self.assertRaisesRegex(db.VaultError, "SCHEMA_COLLISION"):
                db.assert_schema_lineage(conn)
        report = self.call("doctor", ok=False)["data"]["report"]
        self.assertIn("FAIL schema_lineage", report)
        self.assertIn("SCHEMA_COLLISION", report)
        # Use the healthy copy as the target, with the malformed database as its backup.
        with closing(db.connect(saved)) as main:
            before = list(main.iterdump())
            with self.assertRaisesRegex(db.VaultError, "SCHEMA_COLLISION"):
                cli.restore(main, self.database.parent)
            self.assertEqual(list(main.iterdump()), before)

    def test_schema_v2_to_v5_migration_readonly_and_rollback(self):
        self.call("init")
        did = self.import_deck("--owner", "--title", "测试 (森)")["data"]["deck_id"]
        # Simulate a legacy schema v2 database on disk with the old column name and bootstrapped_at
        seed_v3_vault(self.database)
        legacy_col = db.LEGACY_NOTE_COL
        with closing(db.connect(self.database)) as conn:
            conn.execute(f"ALTER TABLE decks RENAME COLUMN note_filename TO {legacy_col}")
            init_ts = db.meta(conn, "initialized_at")
            conn.execute("DELETE FROM meta WHERE key='initialized_at'")
            db.set_meta(conn, "bootstrapped_at", init_ts)
            db.set_meta(conn, "schema_version", "2")
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        disk_before = self.database.read_bytes()

        # Read-only commands must work via in-memory upgrade without touching disk bytes
        decks = self.call("deck", "list")["data"]
        self.assertEqual(len(decks), 1)
        self.assertIn("note_filename", decks[0])
        self.assertEqual(self.call("sync", "--check")["data"]["changed_files"], [])
        self.audit()
        self.assertEqual(self.database.read_bytes(), disk_before)

        self.call("schema", "migrate", "--apply")
        # Subsequent writes do not record phantom deck updates.
        write_res = self.call("binder", "add", "Forest", "--qty", "1")
        tx_id = write_res["tx_id"]
        backup_id = write_res["data"]["backup_id"]
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(db.meta(conn, "schema_version"), "6")
            self.assertTrue(db.meta(conn, "initialized_at"))
            cols = {r["name"] for r in db.rows(conn, "PRAGMA table_info(decks)")}
            self.assertIn("note_filename", cols)
            self.assertNotIn(legacy_col, cols)
            deck_logs = db.rows(conn, "SELECT * FROM audit_log WHERE tx_id=? AND entity_type='decks'", (tx_id,))
            self.assertEqual(deck_logs, [])

        # Same-version rollback retains the migrated note filename.
        self.call("rollback", backup_id, "--sync")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(db.meta(conn, "schema_version"), "6")
            self.assertEqual(db.rows(conn, "SELECT note_filename FROM decks")[0]["note_filename"], f"{did}_测试 (森).md")
        self.assertFalse(self.call("inventory", "search", "--scope", "binder")["data"])
        self.audit()

    def test_single_slash_parser_and_flavor_faces(self):
        from card_vault.formats import normalize_dfc_slash
        for literal in ("A // B", "A /// B", "SP//dr, Piloted by Peni", "1/1", "Wear/Tear", "A /B", "A/ B"):
            self.assertEqual(normalize_dfc_slash(" " + literal + " "), literal)
        self.assertEqual(normalize_dfc_slash("Who / What / When / Where / Why"), "Who // What // When // Where // Why")
        self.assertEqual(deck_input.parse_list("1 A\t/  B (M21) 7 *F* [Commander]"), [("A\t/  B", 1, True)])
        record = dict(en_name="First // Last", flavor_name=" Hero ", flavor_names=["Hero", "", 1, "Other"],
                      card_faces=[{"flavor_name": " Front "}, {"flavor_name": "Back"}])
        self.assertEqual(deck_input._record_flavor_names(record), ["Hero", "Other", "Front // Back", "Front"])
        for name in (" first ", "FIRST / last", "Front", "FRONT / back", "other", "Hero"):
            self.assertTrue(deck_input._record_matches_raw_name(record, name), name)
        for name in ("Last", "Back", "Heroine", "First / Wrong", "Front // Wrong"):
            self.assertFalse(deck_input._record_matches_raw_name(record, name), name)
        self.assertEqual(deck_input._record_flavor_names({"card_faces": [{}, {"flavor_name": "Back"}]}), [])
        self.assertTrue(deck_input._record_matches_raw_name({"flavor_name": "A / B"}, "a // b"))

    def test_fetch_metadata_no_printing_hints_uses_single_argument(self):
        self.call("init")
        self.file.write_text("99 Forest\n1 Front\n")
        with patch.object(deck_input, "fetch_metadata", return_value=json.loads(self.metadata.read_text())) as fetch:
            self.call("deck", "import", "01", self.file, "--fetch-scryfall", "--owner")
        fetch.assert_called_once_with(["Forest", "Front"])

    def test_fetch_metadata_merges_printing_flavors_and_rejects_wrong_named_response(self):
        requests = []
        def reply(url, *, data, **kwargs):
            if data:
                ids = json.loads(data)["identifiers"]
                requests.append(ids)
                if "name" in ids[0]:
                    return {"data": []}
                return {"data": [
                    dict(name="Canon", flavor_name="First", set="ABC", collector_number="7A"),
                    dict(name="Canon", flavor_name="Second", set="abc", collector_number="8"),
                    dict(name="Wrong", flavor_name="Different", set="abc", collector_number="9")]}
            if "/cards/named?" in url:
                name = parse_qs(urlsplit(url).query)["exact"][0]
                requests.append(name)
                if name == "Third / Fourth":
                    return dict(name="Canon", card_faces=[{"flavor_name": "Third"}, {"flavor_name": "Fourth"}])
                return dict(name="Unrelated")
            self.assertIn("/cards/search?", url)
            return {"data": []}

        names = ["First", "Second", "Third / Fourth", "Unknown"]
        hints = {"First": [("ABC", "7a")], "Second": [("abc", "8")],
                 "Third / Fourth": [("abc", "9"), ("ABC", "9")], "Unknown": [("ABC", "9")]}
        with patch.object(colors, "scryfall_json_request", reply):
            result = deck_input.fetch_metadata(names, hints=hints)
        self.assertEqual(requests, [[{"name": n} for n in ("First", "Second", "Third // Fourth", "Unknown")],
                                    [{"name": "Third"}],
                                    [{"set": "abc", "collector_number": n} for n in ("7a", "8", "9")],
                                    "Third / Fourth", "Unknown"])
        self.assertEqual(result["mismatched_printings"],
                         [dict(raw_name=n, set_code="abc", collector_number="9", actual_name="Wrong") for n in names[2:]])
        card, = result["data"]
        self.assertEqual((card["name"], card["flavor_name"]), ("Canon", "First"))
        self.assertEqual(card["flavor_names"], ["First", "Second", "Third // Fourth", "Third"])

    def test_fetch_metadata_batches_printings_and_skips_already_matched_names(self):
        batches = []
        def reply(url, *, data, **kwargs):
            if not data:
                self.assertIn("/cards/search?", url)
                return {"data": []}
            ids = json.loads(data)["identifiers"]
            batches.append(ids)
            if "name" in ids[0]:
                return {"data": [dict(name="Known // Other")]} if ids[0]["name"] == "Known" else {"data": []}
            return {"data": [dict(i, name="Card", flavor_name="Alias" + i["collector_number"]) for i in ids]}

        names = ["Known"] + [f"Alias{i}" for i in range(1, 77)]
        hints = {n: [("SET", str(i))] for i, n in enumerate(names)}
        with patch.object(colors, "scryfall_json_request", reply):
            result = deck_input.fetch_metadata(names, hints=hints)
        self.assertEqual([len(b) for b in batches], [75, 2, 75, 1])
        self.assertEqual(batches[2][0], {"set": "set", "collector_number": "1"})
        self.assertEqual(result["data"][1]["flavor_names"], names[1:])
        self.assertNotIn("mismatched_printings", result)

    def test_fetch_metadata_printing_404_continues_to_exact_name(self):
        error = urllib.error.HTTPError("https://api.scryfall.com/cards/collection", 404, "", {}, io.BytesIO())
        calls = []
        def reply(url, *, data, **kwargs):
            if data:
                ids = json.loads(data)["identifiers"]
                if "name" in ids[0]:
                    return {"data": []}
                calls.append(ids)
                raise error
            if "/cards/named?" in url:
                calls.append(parse_qs(urlsplit(url).query))
                return dict(name="Canon", flavor_name="Hero")
            self.assertIn("/cards/search?", url)
            return {"data": []}

        with patch.object(colors, "scryfall_json_request", reply):
            result = deck_input.fetch_metadata(["Hero"], hints={"Hero": [("ABC", "7")]})
        self.assertTrue(error.closed)
        self.assertEqual(calls, [[{"set": "abc", "collector_number": "7"}], {"exact": ["Hero"]}])
        self.assertEqual([card["name"] for card in result["data"]], ["Canon"])

    def test_fetch_metadata_named_429_then_404_uses_shared_cooldown(self):
        clock, starts = FakeClock(), []
        def reply(req, timeout):
            if req.data:
                return io.BytesIO(b'{"data":[]}')
            self.assertEqual(req.full_url, "https://api.scryfall.com/cards/named?exact=Hero+%26+Co")
            starts.append(clock.now)
            code = 429 if len(starts) == 1 else 404
            raise urllib.error.HTTPError(req.full_url, code, "", {"Retry-After": "12"}, None)

        with patch.object(colors, "_LAST_SCRYFALL_AT", None), patch.object(colors, "_SCRYFALL_COOLDOWN_UNTIL", 0), \
                patch.object(deck_input.urllib.request, "urlopen", reply), \
                patch.object(deck_input.time, "monotonic", clock.monotonic), patch.object(deck_input.time, "sleep", clock.sleep):
            self.assertEqual(deck_input.fetch_metadata(["Hero & Co"]), {"data": []})
        self.assertEqual(starts, [0.505, 12.505])

    def test_fetch_metadata_batches_and_lock_release(self):
        requests = []
        def reply(req, timeout):
            if req.data:
                names = [e["name"] for e in json.loads(req.data)["identifiers"]]
                requests.append(names)
                cards = [dict(name="First // Last" if n == "First" else n, type_line="Artifact",
                              color_identity=[]) for n in names if n != "First // Last"]
            else:
                self.assertIn("lang%3Azhs", req.full_url)
                cards = [{"lang": "zht", "name": "First // Last", "printed_name": "不可用"},
                         {"lang": "zhs", "name": "Test0", "printed_name": "简体牌名"}]
            return io.BytesIO(json.dumps({"data": cards}).encode())
        with patch.object(deck_input.urllib.request, "urlopen", reply), patch.object(deck_input.time, "sleep"):
            names = ["Test"+str(i) for i in range(75)] + ["First // Last"]
            result = deck_input.fetch_metadata(names)
            self.assertEqual(requests, [names[:75], names[75:], ["First"]])
            self.assertEqual(len(result["data"]), 76)
            self.assertEqual({r["name"]: r["zh_name"] for r in result["data"] if r["zh_name"]}, {"Test0": "简体牌名"})
        self.call("init")
        def fetch(names, hints=None):
            self.assertEqual(hints, {"Forest": [("M21", "12")], "Sol Ring": [("CMM", "123")]})
            self.assertEqual(set(names), {"Forest", "Chrome Mox", "Sol Ring", "Front"})
            # A real competing command must finish while the network request is outstanding.
            subprocess.run([sys.executable, "-B", str(ROOT/"mtg_cards.py"), "--repo-dir", str(self.repo),
                            "--agent", "test", "--reason", "并发补录", "catalog", "upsert", "Sol Ring",
                            "--category", "神器", "--color-identity", "G", "--zh-name", "已有译名"],
                           timeout=3, check=True, capture_output=True)
            return json.loads(self.metadata.read_text())
        with patch.object(deck_input, "fetch_metadata", fetch):
            data = self.call("deck", "import", "--deck-id", "auto", "--file", self.file, "--fetch-scryfall",
                      "--owner", "--commander", "Front")["data"]
            self.assertEqual(json.loads((self.repo/data["metadata_file"]).read_text()), data["metadata_snapshot"])
        ring = self.call("card", "lookup", "Sol Ring")["data"]["card"]
        self.assertEqual((ring["color_identity"], ring["zh_name"]), ("G", "已有译名"))

    def test_fetch_metadata_oracle_batches_and_shared_interval(self):
        ids = [f"{i:036x}" for i in range(16)] + [f"{i:064x}" for i in range(16, 32)]
        cards = [{"name": f"Card {i}", "oracle_id": oid} for i, oid in enumerate(ids)]
        cards[0] = {"name": "Front // Back", "card_faces": [{"oracle_id": ids[0]}]}
        cards.append({"name": "Alias", "oracle_id": ids[0]})
        names = [c["name"] for c in cards]
        batches, starts = [], []
        clock = FakeClock()

        def reply(req, timeout):
            starts.append(clock.now)
            self.assertEqual(req.get_header("Accept-encoding"), "gzip")
            if req.data:
                identifiers = [i["name"] for i in json.loads(req.data)["identifiers"]]
                data = [] if identifiers == ["Color"] else cards
            else:
                params = parse_qs(urlsplit(req.full_url).query)
                q = params.pop("q")[0]
                self.assertEqual(params, {"unique": ["prints"], "order": ["released"], "dir": ["desc"]})
                self.assertLessEqual(len(q), 900)
                self.assertTrue(q.startswith("(") and q.endswith(") lang:zhs"))
                terms = q.removeprefix("(").removesuffix(") lang:zhs").split(" OR ")
                batch = [term.removeprefix("oracleid:") for term in terms]
                self.assertTrue(all(term.startswith("oracleid:") for term in terms))
                batches.append(batch)
                data = []
                for oid in batch:
                    data.extend([{"oracle_id": oid, "lang": "zhs", "printed_name": " "},
                                 {"oracle_id": oid, "lang": "zht", "printed_name": "繁體"},
                                 {"card_faces": [{"oracle_id": oid}], "lang": "zhs", "printed_name": "简" + oid},
                                 {"oracle_id": oid, "lang": "zhs", "printed_name": "较旧"}])
            response = io.BytesIO(gzip.compress(json.dumps({"data": data}).encode()))
            response.headers = {"Content-Encoding": "gzip"}
            return response

        with patch.object(colors, "_LAST_SCRYFALL_AT", None), patch.object(deck_input.urllib.request, "urlopen", reply), \
                patch.object(deck_input.time, "monotonic", clock.monotonic), patch.object(deck_input.time, "sleep", clock.sleep):
            colors.fetch_scryfall_colors(["Color"])
            result = deck_input.fetch_metadata(names)
        self.assertEqual(batches, [ids[:16], ids[16:27], ids[27:]])
        self.assertEqual(len(starts), 5)
        self.assertTrue(all(b - a >= 0.5 for a, b in zip(starts, starts[1:])))
        self.assertEqual([r["zh_name"] for r in result["data"]], ["简" + oid for oid in [*ids, ids[0]]])

    def test_fetch_metadata_search_pagination_origin(self):
        oid = "abcdef12"
        for invalid in ["http://api.scryfall.com/cards/search", "https://example.test/cards/search",
                        "https://api.scryfall.com:443/cards/search", "https://u@api.scryfall.com/cards/search",
                        "https://:p@api.scryfall.com/cards/search", "https://api.scryfall.com/cards/named",
                        "https://api.scryfall.com:bad/cards/search", "https://[", None]:
            searches = []

            def reply(url, **kwargs):
                if kwargs.get("data"):
                    return {"data": [{"name": "Card", "oracle_id": oid}]}
                searches.append(url)
                self.assertEqual(len(searches), 1)
                return {"data": [], "has_more": True, "next_page": invalid}

            with self.subTest(url=invalid), patch.object(colors, "scryfall_json_request", reply):
                self.assertEqual(deck_input.fetch_metadata(["Card"])["data"][0]["zh_name"], "")
                self.assertEqual(len(searches), 1)

    def test_fetch_metadata_page_limit_and_single_name_fallback(self):
        cards = [{"name": "Hit", "oracle_id": "aaaaaaaa"}, {"name": "Deep", "oracle_id": "bbbbbbbb"},
                 {"name": "Invalid", "oracle_id": "bad value"}, {"name": "Missing"}]
        pages, singles = [], []

        def reply(url, **kwargs):
            if kwargs.get("data"):
                return {"data": cards}
            query = parse_qs(urlsplit(url).query)
            q = query.get("q", [""])[0]
            if q.startswith("lang:zhs"):
                singles.append(q)
                if q == 'lang:zhs !"Deep"':
                    return {"data": [{"lang": "zhs", "name": "Deep", "printed_name": "深"}]}
                raise urllib.error.HTTPError(url, 404, "Missing", {}, None)
            n = int(query.get("page", ["1"])[0])
            pages.append(n)
            data = [{"lang": "zhs", "printed_name": "中", "oracle_id": "aaaaaaaa"}] if n == 20 else []
            return {"data": data, "has_more": True, "next_page": f"https://api.scryfall.com/cards/search?page={n+1}"}

        with patch.object(colors, "scryfall_json_request", reply):
            result = deck_input.fetch_metadata([c["name"] for c in cards])
        self.assertEqual(pages, list(range(1, 21)))
        self.assertEqual(singles, ['lang:zhs !"Deep"', 'lang:zhs !"Invalid"', 'lang:zhs !"Missing"'])
        self.assertEqual([r["zh_name"] for r in result["data"]], ["中", "深", "", ""])

    def test_fetch_metadata_batch_429_retry_then_404(self):
        starts = []
        clock = FakeClock()

        def reply(req, timeout):
            starts.append(clock.now)
            if req.data:
                return io.BytesIO(b'{"data":[{"name":"Card","oracle_id":"aaaaaaaa"}]}')
            if len(starts) == 2:
                raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", {}, None)
            raise urllib.error.HTTPError(req.full_url, 404, "Missing", {}, None)

        with patch.object(colors, "_LAST_SCRYFALL_AT", None), patch.object(colors, "_SCRYFALL_COOLDOWN_UNTIL", 0.0), \
                patch.object(deck_input.urllib.request, "urlopen", reply), \
                patch.object(deck_input.time, "monotonic", clock.monotonic), patch.object(deck_input.time, "sleep", clock.sleep):
            self.assertEqual(deck_input.fetch_metadata(["Card"])["data"][0]["zh_name"], "")
        self.assertEqual(starts, [0, 0.505, 30.505])

    def test_fetch_metadata_skips_empty_shell_printings(self):
        prints_by_name = {
            "Dragon Tempest": [
                {"lang": "zhs", "name": "Dragon Tempest", "printed_name": None},
                {"lang": "zhs", "name": "Dragon Tempest", "printed_name": "   "},
                {"lang": "zhs", "name": "Dragon Tempest", "printed_name": "龙袭风暴"},
            ],
            "Front // Back": [
                {"lang": "zhs", "name": "Front // Back", "printed_name": None,
                 "card_faces": [{"printed_name": None}, {"printed_name": ""}]},
                {"lang": "zhs", "name": "Front // Back", "printed_name": None,
                 "card_faces": [{"printed_name": "正面"}, {"printed_name": "背面"}]},
            ],
            "Talisman of Impulse": [
                {"lang": "zhs", "name": "Talisman of Impulse", "printed_name": None},
            ],
        }
        def reply(req, timeout):
            if req.data:
                names = [e["name"] for e in json.loads(req.data)["identifiers"]]
                cards = [dict(name="Front // Back" if n == "Front" else n, type_line="Artifact", color_identity=[])
                         for n in names if n != "Front // Back"]
                return io.BytesIO(json.dumps({"data": cards}).encode())
            matched = next((v for k, v in prints_by_name.items() if deck_input.urlencode({"q": 'lang:zhs !"' + k + '"'}) in req.full_url), [])
            return io.BytesIO(json.dumps({"data": matched}).encode())
        with patch.object(deck_input.urllib.request, "urlopen", reply), patch.object(deck_input.time, "sleep"):
            result = deck_input.fetch_metadata(["Dragon Tempest", "Front // Back", "Talisman of Impulse"])
        self.assertEqual(
            {r["name"]: r["zh_name"] for r in result["data"]},
            {"Dragon Tempest": "龙袭风暴", "Front // Back": "正面 // 背面", "Talisman of Impulse": ""},
        )

    def test_first_publication_failure_can_retry(self):
        real_replace = os.replace
        def fail(src, dest):
            if dest == self.database:
                raise PermissionError("模拟首次数据库发布失败")
            return real_replace(src, dest)
        with patch.object(os, "replace", fail):
            self.call("init", ok=False)
        for path in (self.database, self.repo/CONFIG_NAME, self.repo/"deck_lists.py",
                     self.repo/"vault/套牌总览.md", self.repo/"vault/我的牌册.md"):
            self.assertFalse(path.exists(), path)
        self.call("init")
        self.audit()

    def interrupt_replace(self, target, *args):
        script = """
import os, sys
from pathlib import Path
from card_vault import cli

target = Path(sys.argv[1])
replace = os.replace

def interrupt(src, dest):
    if dest == target:
        os._exit(73)
    return replace(src, dest)

os.replace = interrupt
sys.exit(cli.main(sys.argv[2:]))
"""
        result = subprocess.run([sys.executable, "-B", "-c", script, str(target),
                                 "--repo-dir", str(self.repo), "--agent", "test", "--reason", "故障注入", *map(str, args)],
                                cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(result.returncode, 73, result.stdout + result.stderr)
        pending = list(self.database.parent.glob("backups/*/pending"))
        self.assertEqual(len(pending), 1, pending)
        self.assertTrue(pending[0].is_file())
        return pending[0]

    def interrupt_first_publication(self):
        pending = self.interrupt_replace(self.database, "init")
        self.assertFalse(self.database.exists())
        self.assertTrue((self.repo / CONFIG_NAME).is_file())
        self.assertTrue((self.repo / "deck_lists.py").is_file())
        self.assertTrue((self.repo / "vault/套牌").is_dir())
        return pending

    def test_interrupted_first_publication_can_retry(self):
        pending = self.interrupt_first_publication()
        manifest = pending.parent/"manifest.json"
        record = json.loads(manifest.read_text())
        record["init_dirs_created"] = ["vault", "vault/套牌"]
        manifest.write_text(json.dumps(record))
        self.call("init")
        self.audit()
        self.assertFalse(pending.exists())
        self.assertTrue(pending.parent.is_dir())

    def test_interrupted_first_publication_preserves_external_edit(self):
        pending = self.interrupt_first_publication()
        edited = self.repo / "deck_lists.py"
        content = edited.read_bytes() + b"\n# external edit\n"
        edited.write_bytes(content)
        error = self.call("init", ok=False)
        self.assertEqual(error["errors"], ["EXTERNAL_DRIFT 目标投影文件被外部修改"])
        self.assertEqual(error["data"], {"error_code": "EXTERNAL_DRIFT", "path": "repo:deck_lists.py"})
        self.assertEqual(edited.read_bytes(), content)
        self.assertFalse(self.database.exists())
        self.assertTrue(pending.exists())

    def test_init_preserves_custom_db_committed_legacy_pending(self):
        docs = self.repo/"vault"
        first = self.database.with_name("a.db")
        second = self.database.with_name("b.sqlite3")
        self.call("init", "--db", first, "--docs-dir", docs)
        script = """
import os, sys
from pathlib import Path
from card_vault import cli

unlink = Path.unlink
def interrupt(path, *args, **kwargs):
    if path.name == "pending":
        os._exit(73)
    return unlink(path, *args, **kwargs)

Path.unlink = interrupt
sys.exit(cli.main(sys.argv[1:]))
"""
        crashed = subprocess.run([sys.executable, "-B", "-c", script, "--repo-dir", str(self.repo),
                                  "binder", "add", "Forest", "--qty", "3"], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(crashed.returncode, 73, crashed.stdout + crashed.stderr)
        pending, = first.parent.glob("backups/*/pending")
        manifest = json.loads((pending.parent/"manifest.json").read_text())
        self.assertNotIn("operation", manifest)
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 3)
        self.audit()
        projection_paths = [self.repo/CONFIG_NAME, self.repo/"deck_lists.py", *docs.glob("*.md")]
        projections_before = {path: path.read_bytes() for path in projection_paths}
        pending_before = pending.read_bytes()
        backup_before = tree(pending.parent)
        error = self.call("init", "--db", second, "--docs-dir", docs, ok=False)
        for path, content in projections_before.items():
            with self.subTest(projection=path.name):
                self.assertEqual(path.read_bytes(), content)
        self.assertEqual(pending.read_bytes(), pending_before)
        self.assertEqual(tree(pending.parent), backup_before)
        self.assertTrue(error["errors"][0].startswith(f"孤立 pending {pending.parent.name}: "))
        self.assertFalse(second.exists())
        self.audit()

    def test_init_preserves_legacy_pending_and_reports_manual_recovery(self):
        pending = self.interrupt_first_publication()
        manifest = pending.parent/"manifest.json"
        record = json.loads(manifest.read_text())
        # The 108daa6 manifest has no init metadata or per-file temp path.
        legacy = ("schema", "database_key", "vault_id", "tx_id")
        manifest.write_text(json.dumps(dict({k: record[k] for k in legacy}, files=[
            {k: entry[k] for k in ("key", "copy", "after")} for entry in record["files"]
        ])))
        docs = self.repo/"vault"
        temporary = docs/"tmp_abc"
        temporary.write_bytes(b"unidentified temporary file")

        def project_snapshot():
            return {path.relative_to(self.repo): path.read_bytes() if path.is_file() else None
                    for path in self.repo.rglob("*")}

        before = project_snapshot()
        error = self.call("init", ok=False)
        self.assertEqual(error["errors"], [
            f"孤立 pending {pending.parent.name}: 检测到旧格式中断记录，记录目录为 {pending.parent}。"
            "若确认这是旧版本留下的首次建册中断记录，且该目录里的投影没有需要保留的内容，"
            "请删除本次建册留下的投影文件、配置文件，把投影目录里以 tmp 开头、无法确认归属的残留文件移出项目留存，"
            "再删除这个备份目录，重新执行 init。"
        ])
        self.assertEqual(project_snapshot(), before)

        # Following the printed manual steps must let init succeed in place.
        for path in (self.repo/"deck_lists.py", docs/"套牌总览.md", docs/"我的牌册.md", self.repo/CONFIG_NAME):
            path.unlink()
        retained = temporary.rename(self.base/temporary.name)
        shutil.rmtree(pending.parent)
        self.assertTrue((docs/"套牌").is_dir())
        self.call("init")
        self.assertEqual(retained.read_bytes(), b"unidentified temporary file")

    def test_init_preserves_projections_owned_by_other_published_db(self):
        docs = self.repo/"vault"
        second = self.repo/"storage-b/b.sqlite3"
        config = self.repo/CONFIG_NAME
        config.write_text(json.dumps(dict(DEFAULT_CONFIG, db=second.relative_to(self.repo).as_posix())))
        pending = self.interrupt_replace(self.database, "init", "--db", self.database, "--docs-dir", docs)
        self.assertFalse(self.database.exists())
        self.call("init", "--db", second, "--docs-dir", docs, "--force-overwrite")
        self.assertTrue(second.is_file())
        self.audit()
        history_before = self.call("history")["data"]
        pending_before = tree(pending.parent)
        projections_before = tree(docs), config.read_bytes(), (self.repo/"deck_lists.py").read_bytes()

        with self.subTest(check="init rejects the occupied project"):
            error = self.call("init", "--db", self.database, "--docs-dir", docs, ok=False)
            self.assertIn("项目投影已归其他数据库", str(error["errors"]))
        with self.subTest(check="pending is unchanged"):
            self.assertEqual(tree(pending.parent), pending_before)
        self.assertEqual((tree(docs), config.read_bytes(), (self.repo/"deck_lists.py").read_bytes()),
                         projections_before)
        self.assertTrue((docs/"套牌").is_dir())
        self.assertEqual(self.call("history")["data"], history_before)
        self.audit()
        self.assertFalse(self.database.exists())

    def test_init_no_sync_preserves_interrupted_publication(self):
        pending = self.interrupt_first_publication()
        before = tree(self.repo)
        error = self.call("init", "--no-sync", ok=False)
        self.assertIn("init 必须同步初始投影", error["errors"])
        self.assertTrue(pending.is_file(), "init --no-sync removed the pending record")
        self.assertEqual(tree(self.repo), before)
        self.assertTrue((self.repo/"vault/套牌").is_dir())
        self.assertFalse(self.database.exists())

    @unittest.skipUnless(os.name == "posix", "requires POSIX file permissions")
    def test_init_registry_keeps_baseline_file_permissions(self):
        previous_umask = os.umask(0o022)
        try:
            self.call("init")
        finally:
            os.umask(previous_umask)
        self.assertEqual(oct(stat.S_IMODE((self.repo/"deck_lists.py").stat().st_mode)), "0o600")

    def test_init_rejects_pending_for_other_database_or_docs(self):
        for mismatch in ("database", "docs"):
            with self.subTest(mismatch=mismatch):
                self.repo = self.base/mismatch
                self.repo.mkdir()
                pending = self.interrupt_first_publication()
                before = tree(self.repo/"vault")
                pending_before = tree(pending.parent)
                database = self.database.with_name("other.sqlite3") if mismatch == "database" else self.database
                docs = self.repo/("other-docs" if mismatch == "docs" else "vault")
                error = self.call("init", "--db", database, "--docs-dir", docs, ok=False)
                self.assertEqual(tree(self.repo/"vault"), before)
                self.assertEqual(tree(pending.parent), pending_before)
                self.assertIn("孤立 pending", str(error["errors"]))
                self.assertFalse(database.exists())

    def test_init_retries_after_interrupted_projection_replace(self):
        docs = self.repo/"vault"
        target = docs/"套牌总览.md"
        pending = self.interrupt_replace(target, "init")
        self.assertFalse(target.exists())
        temporary, = docs.iterdir()
        self.assertGreater(temporary.stat().st_size, 0)
        unrelated = self.repo/"手记.txt"
        unrelated.write_bytes(b"keep this")
        self.call("init")
        self.audit()
        self.assertFalse(temporary.exists())
        self.assertFalse(pending.exists())
        self.assertEqual(unrelated.read_bytes(), b"keep this")

    def test_init_retries_after_interrupted_nested_projection_replace(self):
        docs = self.repo/"vault/notes"
        args = ("init", "--db", self.database, "--docs-dir", docs)
        self.interrupt_replace(docs/"套牌总览.md", *args)
        self.call(*args)

    @unittest.skipUnless(os.name == "posix", "requires POSIX file permissions")
    def test_init_retry_preserves_user_created_vault_directory(self):
        registry = self.repo/"deck_lists.py"
        pending = self.interrupt_replace(registry, "init")
        self.assertFalse(registry.exists())
        docs = self.repo/"vault"
        docs.mkdir()
        docs.chmod(0o700)
        inode = docs.stat().st_ino

        self.call("init")
        after = docs.stat()
        self.assertEqual((after.st_ino, stat.S_IMODE(after.st_mode)), (inode, 0o700))
        self.assertFalse(pending.exists())

    def test_init_keeps_pending_until_projection_directory_can_retry(self):
        docs = self.repo/"vault"
        pending = self.interrupt_replace(docs/"套牌总览.md", "init")
        temporary, = docs.iterdir()
        unrelated = docs/"手记.txt"
        unrelated.write_bytes(b"keep this")
        self.call("init", ok=False)
        self.assertTrue(pending.exists())
        self.assertFalse(temporary.exists())
        self.assertEqual(unrelated.read_bytes(), b"keep this")
        unrelated.rename(self.repo/unrelated.name)
        self.call("init")
        self.audit()

    def test_manifest_v2_and_safe_stale_deletion(self):
        self.call("init")
        did = self.import_deck("--owner")["data"]["deck_id"]
        backup = self.call("deck", "meta", did, "--notes", "新备注")["data"]["backup_id"]
        folder = self.database.parent/"backups"/backup
        manifest = json.loads((folder/"manifest.json").read_text())
        self.assertEqual(set(manifest), {"schema", "tx_id", "files", "database_key", "vault_id"})
        self.assertEqual((manifest["schema"], manifest["database_key"]), (2, "self"))
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(manifest["vault_id"], db.meta(conn, "vault_id"))
            p = Paths(self.database, self.repo/"vault", self.repo)
            tracked = db.load_state(conn, p)
            self.assertIn(p.docs/"套牌", tracked)
            self.assertIn(self.repo/CONFIG_NAME, tracked)
            for entry in manifest["files"]:
                self.assertEqual(set(entry), {"key", "copy", "after"})
                self.assertEqual(tracked[db.resolve_state_key(entry["key"], p)], entry["after"])
            keep = self.repo/"keep.txt"
            keep.write_bytes(b"protected")
            db.save_state(conn, p, keep, projections.digest(keep.read_bytes()), "test")
            stale = self.repo/"09_old.txt"
            stale.write_bytes(b"old")
            db.save_state(conn, p, stale, projections.digest(stale.read_bytes()), "test")
        self.call("sync")
        self.assertEqual(keep.read_bytes(), b"protected")
        self.assertFalse(stale.exists())
        victim = self.base/"old.md"
        victim.write_text("outside")
        link = self.repo/"vault/套牌/stale.md"
        with closing(db.connect(self.database)) as conn:
            db.save_state(conn, p, link, projections.digest(victim.read_bytes()), "test")
        link.symlink_to(victim)
        self.call("sync", "--force-overwrite", ok=False)
        self.assertEqual(victim.read_text(), "outside")
        self.assertTrue(link.is_symlink())

    def test_batch_sources_and_dfc_existing_binder(self):
        self.call("init")
        self.call("binder", "add", "Front", "--qty", "2", "--zh-name", "本人译名")
        for flag in ("--owner", "--author"):
            args = [flag] if flag == "--owner" else [flag, "本人"]
            err = self.import_deck(*args, ok=False)
            self.assertEqual(err["data"]["overlap"], ["Front // Back"])
        self.import_deck("--owner", "--default-source", "in_transit")
        front = self.call("card", "lookup", "Front")["data"]
        self.assertEqual(front["card"]["en_name"], "Front // Back")
        self.assertEqual(front["card"]["zh_name"], "本人译名")
        self.assertEqual(front["binder_items"][0]["qty"], 2)
        forest = self.call("card", "lookup", "Forest")["data"]
        self.assertEqual(forest["in_transit_items"][0]["qty"], 97)
        proxy = self.import_deck("--owner", "--default-source", "proxy_new")["data"]["deck_id"]
        self.assertEqual({r["physical_status"] for r in self.call("deck", "show", proxy)["data"]["cards"]}, {"proxy"})
        for name, qty in (("Forest", 97), ("Sol Ring", 1), ("Chrome Mox", 1), ("Front", 1)):
            self.call("proxy", "add", name, "--qty", qty)
        self.import_deck("--owner", "--default-source", "idle_proxy")
        self.assertFalse(self.call("inventory", "search", "--scope", "proxy")["data"])
        self.audit()

    def test_audit_generated_and_free_text_links(self):
        self.call("init")
        did = self.import_deck("--owner")["data"]["deck_id"]
        self.call("deck", "meta", did, "--notes", "[[个人笔记]] 与 file:///private")
        normal = self.call("audit", "--check-projections")
        self.assertTrue(normal["warnings"])
        render = projections.deck_note
        def regress(*args):
            note, row = render(*args)
            return note.replace("[我的牌册](../我的牌册.md)", "[[我的牌册]]"), row
        with patch.object(projections, "deck_note", regress):
            self.call("sync")
            issues = self.call("audit", "--check-projections", ok=False)["errors"]
            self.assertTrue(any(r["code"] == "LEGACY_LINK" and r["field"].endswith(".navigation") for r in issues))

    def test_readonly_query_without_lock_file_and_reject_preinit_rollback(self):
        init_res = self.call("init")
        init_backup = init_res["data"]["backup_id"]
        lock_file = Path(str(self.database) + ".lock")
        if lock_file.exists():
            lock_file.unlink()
        self.assertEqual(self.call("status")["data"]["decks"], 0)
        self.assertEqual(self.call("deck", "list")["data"], [])
        self.assertFalse(lock_file.exists())
        err = self.call("rollback", init_backup, ok=False)
        self.assertIn("初始化前", str(err["errors"]))
        # Vault remains writable after rejected pre-init rollback
        self.call("binder", "add", "Forest")

    def test_delete_read_opens_live_database_without_copy_or_sidecars(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        before = tree(self.database.parent)
        with patch.object(shutil, "copyfile") as copy, patch.object(db, "connect", wraps=db.connect) as connect:
            self.assertEqual(self.call("status")["data"]["binder_items"], 1)
            self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 1)
        copy.assert_not_called()
        self.assertEqual([call.args for call in connect.call_args_list], [(self.database.as_uri() + "?mode=ro",)] * 2)
        self.assertEqual(tree(self.database.parent), before)

    def test_delete_local_writes_open_live_database_once(self):
        self.call("init")
        commands = (
            ("binder", "add", "Island"),
            ("deck", "import", "--deck-id", "auto", "--file", self.file,
             "--owner", "--commander", "Front", "--metadata-json", self.metadata),
        )
        for command in commands:
            with self.subTest(command=command[:2]), patch.object(db, "connect", wraps=db.connect) as connect:
                self.call(*command)
                self.assertEqual([call.args for call in connect.call_args_list],
                                 [(self.database,), (":memory:",)])

    def test_delete_scryfall_writes_use_separate_read_and_write_connections(self):
        self.call("init")
        readonly = self.database.as_uri() + "?mode=ro"
        cases = (
            (deck_input, "fetch_metadata", json.loads(self.metadata.read_bytes()),
             ("deck", "import", "--deck-id", "auto", "--file", self.file,
              "--owner", "--commander", "Front", "--fetch-scryfall")),
            (cli, "fetch_scryfall_colors", {"cards": {"Front // Back": ["G", "U"]}},
             ("catalog", "sync-colors", "--from-scryfall", "--all")),
        )
        for source, fetch, snapshot, command in cases:
            with self.subTest(command=command[:2]):
                opened = []
                real_connect = db.connect

                def track_connect(path):
                    conn = real_connect(path)
                    opened.append((path, conn))
                    return conn

                def fetch_snapshot(names, hints=None):
                    (path, source_conn), = opened
                    self.assertEqual(path, readonly)
                    self.assertTrue(names)
                    with self.assertRaisesRegex(sqlite3.ProgrammingError, "closed database"):
                        source_conn.execute("SELECT 1")
                    return snapshot

                with patch.object(db, "connect", track_connect), patch.object(source, fetch, fetch_snapshot):
                    self.call(*command)
                self.assertEqual([path for path, _ in opened], [readonly, self.database, ":memory:"])

    def test_delete_lookup_with_shared_lock_uses_one_read_transaction(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        query_rows = cli.queries.rows
        reads = []

        def observe_binder_queries(conn, sql, params=()):
            if "FROM binder_items" in sql or "FROM binder_entries" in sql:
                reads.append((conn, conn.in_transaction))
            return query_rows(conn, sql, params)

        with patch.object(cli.queries, "rows", observe_binder_queries):
            self.call("card", "lookup", "Forest")
        summary, details = reads
        self.assertIs(summary[0], details[0])
        self.assertEqual((summary[1], details[1]), (True, True))

    def test_lookup_stays_consistent_when_first_writer_commits_between_queries(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        lock_file = Path(str(self.database) + ".lock")
        lock_file.unlink()
        query_rows = cli.queries.rows
        writes = []

        def add_after_summary(conn, sql, params=()):
            result = query_rows(conn, sql, params)
            if "FROM binder_items" in sql:
                writer = subprocess.run(
                    [sys.executable, "-B", str(ROOT / "mtg_cards.py"), "--repo-dir", str(self.repo),
                     "--json", "--agent", "test", "--reason", "concurrent lookup", "binder", "add", "Forest"],
                    capture_output=True, text=True, timeout=15,
                )
                self.assertEqual(writer.returncode, 0, writer.stdout + writer.stderr)
                writes.append(json.loads(writer.stdout))
            return result

        with patch.object(cli.queries, "rows", add_after_summary):
            data = self.call("card", "lookup", "Forest")["data"]
        write, = writes
        self.assertTrue(write["tx_id"])
        self.assertEqual((data["binder_items"][0]["qty"], sum(row["qty"] for row in data["binder_entries"])),
                         (1, 1))
        self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 2)

    def test_delete_read_without_lock_copies_without_changing_source(self):
        self.call("init")
        Path(str(self.database) + ".lock").unlink()
        self.assertEqual(self.database.read_bytes()[18:20], b"\x01\x01")
        before = tree(self.database.parent)
        with patch.object(shutil, "copyfile", wraps=shutil.copyfile) as copy:
            self.assertEqual(self.call("status")["data"]["binder_items"], 0)
        self.assertEqual(tree(self.database.parent), before)
        self.assertEqual([call.args[0] for call in copy.call_args_list], [self.database])

    def test_read_copies_uncheckpointed_wal_without_changing_workspace(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        wal = Path(str(self.database) + "-wal")
        with closing(db.connect(self.database)) as writer:
            self.assertEqual(writer.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            writer.execute("UPDATE binder_items SET qty=4 WHERE en_name='Forest'")
            self.assertGreater(wal.stat().st_size, 0)
            before = tree(self.repo)
            with patch.object(shutil, "copyfile", wraps=shutil.copyfile) as copy:
                self.assertEqual(self.call("card", "lookup", "Forest")["data"]["binder_items"][0]["qty"], 4)
            self.assertEqual([call.args[0] for call in copy.call_args_list], [self.database, wal])
            self.assertEqual(tree(self.repo), before)

    def test_read_recovers_hot_journal_only_in_copy(self):
        self.call("init")
        with closing(db.connect(self.database)) as conn:
            conn.executemany("INSERT INTO cards(en_name,zh_name,updated_at) VALUES (?,?,?)",
                             [(f"Fixture {index}", "旧" * 800, db.now()) for index in range(60)])
        committed = self.database.read_bytes()
        crash = """
import os, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute('PRAGMA cache_size=1')
conn.execute('BEGIN IMMEDIATE')
conn.execute('UPDATE cards SET zh_name=?', ('新' * 800,))
os._exit(0)
"""
        subprocess.run([sys.executable, "-B", "-c", crash, str(self.database)], check=True)
        journal = Path(str(self.database) + "-journal")
        self.assertEqual(journal.read_bytes()[:8], bytes.fromhex("d9d505f920a163d7"))
        self.assertNotEqual(self.database.read_bytes(), committed)
        before = tree(self.repo)
        result = self.call("card", "lookup", "Fixture 0")["data"]
        self.assertEqual(result["card"]["zh_name"], "旧" * 800)
        self.assertEqual(tree(self.repo), before)

    def test_read_acquires_lock_created_before_or_during_copy(self):
        self.call("init")
        self.call("binder", "add", "Forest")
        lock_file = Path(str(self.database) + ".lock")
        paths = Paths(self.database, self.repo / "vault", self.repo)
        real_raw_read = db.raw_read_connection
        real_lock = db._file_lock
        real_copy = shutil.copyfile

        for create_before_copy in (True, False):
            with self.subTest(create_before_copy=create_before_copy):
                with closing(db.connect(self.database)) as conn:
                    conn.execute("UPDATE binder_items SET qty=1 WHERE en_name='Forest'")
                    self.assertEqual(conn.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
                lock_file.unlink()
                events = []

                def start_read(p, tmp):
                    self.assertFalse(lock_file.exists())
                    if create_before_copy:
                        lock_file.touch()
                    return real_raw_read(p, tmp)

                @contextmanager
                def observed_lock(path, write):
                    with real_lock(path, write):
                        if not write:
                            events.append("shared lock acquired")
                        yield
                    if not write:
                        events.append("shared lock released")

                def observed_copy(src, dest):
                    result = real_copy(src, dest)
                    if src == self.database:
                        if not create_before_copy and not events:
                            with db.lock(paths, write=True), closing(db.connect(self.database)) as writer:
                                self.assertTrue(db.switch_to_delete(writer))
                                writer.execute("UPDATE binder_items SET qty=2 WHERE en_name='Forest'")
                        events.append("copied database")
                    return result

                with (patch.object(db, "raw_read_connection", start_read),
                      patch.object(db, "_file_lock", observed_lock),
                      patch.object(shutil, "copyfile", observed_copy)):
                    rows = self.call("card", "lookup", "Forest")["data"]["binder_items"]
                self.assertEqual(rows[0]["qty"], 1 if create_before_copy else 2)
                expected = ["shared lock acquired", "copied database", "shared lock released"]
                if not create_before_copy:
                    expected.insert(0, "copied database")
                self.assertEqual(events, expected)

    def test_viewer_snapshot_matches_dictionary_hints_order_and_decks(self):
        self.call("init")
        expected_hints = [
            ("Binder", "owned"), ("Zero Binder", "none"),
            ("Precon", "precon_maybe"), ("Prize", "proxy_or_transit"),
            ("Idle Proxy", "proxy_or_transit"),
            ("Arrived", "none"), ("Cancelled", "none"), ("Ordered", "proxy_or_transit"),
            ("Friend", "friend_deck_only"), ("Friend And Owner", "owned"),
            ("Friend And Owner Unowned", "friend_deck_only"), ("Friend And Owner Untracked", "none"),
            ("Friend Unowned", "none"), ("Own Genuine", "owned"),
            ("Own Proxy", "proxy_or_transit"), ("Own Transit", "proxy_or_transit"), ("Own Unowned", "none"),
        ]
        now = db.now()
        with closing(db.connect(self.database)) as conn:
            conn.executemany("INSERT INTO cards(en_name,updated_at) VALUES (?,?)",
                             [(name, now) for name, _ in expected_hints])
            conn.execute("UPDATE cards SET zh_name='卡*名**', color_identity='GU', is_game_changer=1 WHERE en_name='Binder'")
            db.put(conn, "cards", dict(en_name="Catalog Only", is_game_changer=1, updated_at=now))
            # Production writes remove zero-quantity binder rows. Exercise the dictionary's zero branch with fixture data.
            conn.execute("PRAGMA ignore_check_constraints=ON")
            conn.executemany("INSERT INTO binder_items(en_name,bucket,qty,updated_at) VALUES (?,'蓝色',?,?)",
                             [("Binder", 1, now), ("Zero Binder", 0, now)])
            conn.execute("PRAGMA ignore_check_constraints=OFF")
            conn.executemany("INSERT INTO precon_maybe_items(en_name,bucket,precon_sources,updated_at) "
                             "VALUES (?,'蓝色','Fixture Precon',?)", [(name, now) for name in ("Binder", "Precon", "Prize")])
            conn.executemany("INSERT INTO idle_proxies(en_name,qty,updated_at) VALUES (?,1,?)",
                             [(name, now) for name in ("Idle Proxy", "Prize")])
            conn.executemany("INSERT INTO in_transit_items(en_name,status,created_at,updated_at) VALUES (?,?,?,?)",
                             [("Arrived", "arrived", now, now), ("Cancelled", "cancelled", now, now),
                              ("Ordered", "ordered", now, now)])
            for deck_id, author, owner in [("friend", "牌友", 0), ("own", "本人", 1)]:
                db.put(conn, "decks", dict(deck_id=deck_id, title=deck_id, short_name=deck_id, author=author,
                                          is_owner_deck=owner, note_filename=f"{deck_id}.md",
                                          repo_txt_file=f"{deck_id}.txt", updated_at=now))
            conn.executemany("INSERT INTO deck_cards(deck_id,en_name,physical_status,role,qty) VALUES (?,?,?,?,1)", [
                ("friend", "Friend", "untracked", "commander"), ("own", "Own Genuine", "genuine", "commander"),
                ("friend", "Friend And Owner", "untracked", "main"), ("own", "Friend And Owner", "genuine", "main"),
                ("friend", "Friend And Owner Unowned", "untracked", "main"),
                ("own", "Friend And Owner Unowned", "unowned", "main"),
                ("friend", "Friend And Owner Untracked", "untracked", "main"),
                ("own", "Friend And Owner Untracked", "untracked", "main"),
                ("friend", "Friend Unowned", "unowned", "main"), ("friend", "Precon", "untracked", "main"),
                ("own", "Own Proxy", "proxy", "main"), ("friend", "Own Proxy", "untracked", "main"),
                ("own", "Own Transit", "in_transit", "main"), ("own", "Own Unowned", "unowned", "main"),
            ])
        expected_cards = [dict(en_name=name, zh_name="", color_identity="", is_game_changer=False, in_vault_hint=hint)
                          for name, hint in expected_hints]
        expected_cards[0].update(zh_name="卡*名", color_identity="GU", is_game_changer=True)
        with patch.object(db, "connect", wraps=db.connect) as connect:
            result = self.call("viewer", "snapshot")["data"]
        connect.assert_called_once_with(self.database.as_uri() + "?mode=ro")
        self.assertEqual(result, {"cards": expected_cards, "decks": self.call("deck", "list")["data"]})
        self.assertTrue(result["cards"][0]["is_game_changer"] is True)
        self.assertTrue(all(card["is_game_changer"] is False for card in result["cards"][1:]))

    def test_populated_extra_column_refuses_read_and_restore_before_delete(self):
        self.call("init")
        self.import_deck("--owner")
        backup_id = self.call("binder", "add", "Forest")["data"]["backup_id"]
        db_path = self.database
        folder = db_path.parent/"backups"/backup_id
        saved = folder/"vault.sqlite3"
        seed_v3_vault(saved)
        with closing(db.connect(saved)) as backup:
            backup.execute("ALTER TABLE deck_cards ADD COLUMN edition TEXT")
            count = backup.execute("UPDATE deck_cards SET edition='archived'").rowcount
            self.assertGreater(count, 0)
            for version in ("1", "2", "3"):
                with self.subTest(version=version):
                    db.set_meta(backup, "schema_version", version)
                    with self.assertRaises(db.VaultError) as error:
                        db.assert_schema_lineage(backup)
                    self.assertEqual(error.exception.code, "SCHEMA_COLLISION")
                    self.assertEqual(error.exception.details["extra_columns"], ["edition"])
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(db.VaultError, "SCHEMA_COLLISION"):
                db.read_connection(SimpleNamespace(db=saved), tmp)
        with closing(db.connect(db_path)) as main:
            before = list(main.iterdump())
            statements = []
            main.set_trace_callback(statements.append)
            with self.assertRaisesRegex(db.VaultError, "SCHEMA_COLLISION"):
                cli.restore(main, folder)
            self.assertFalse(any(sql.startswith("DELETE") for sql in statements))
            self.assertEqual(list(main.iterdump()), before)
        error = self.call("rollback", backup_id, ok=False)
        self.assertEqual(error["data"]["error_code"], "SCHEMA_COLLISION")
        with closing(db.connect(db_path)) as main:
            self.assertEqual(list(main.iterdump()), before)

    def test_v3_missing_column_in_sync_state_is_rejected(self):
        with closing(cli.db.connect(":memory:")) as conn:
            conn.executescript(db.V3_SCHEMA)
            db.set_meta(conn, "schema_version", "3")
            conn.execute("ALTER TABLE sync_state DROP COLUMN tx_id")
            with self.assertRaises(cli.db.VaultError) as error:
                cli.db.assert_schema_lineage(conn)
            self.assertEqual(error.exception.code, "SCHEMA_COLLISION")
            self.assertEqual(error.exception.details["missing_columns"], ["tx_id"])

    def test_schema_v3_collision_fail_closed_and_invariance(self):
        self.call("init")
        did = self.import_deck("--owner", "--title", "测试 (森)")["data"]["deck_id"]
        valid_backup = self.call("binder", "add", "Forest")["data"]["backup_id"]

        seed_v3_vault(self.database)
        # Authentic v3 with sqlite_sequence and sqlite_stat1 must remain valid.
        with closing(db.connect(self.database)) as conn:
            conn.execute("ANALYZE")
            conn.execute("PRAGMA journal_mode=DELETE")
        self.assertEqual(self.call("status")["data"]["decks"], 1)

        extra_ddl = (
            "CREATE TABLE card_printings (id INTEGER PRIMARY KEY, en_name TEXT NOT NULL)",
            "CREATE TABLE binder_printings (id INTEGER PRIMARY KEY, en_name TEXT NOT NULL)",
            "CREATE TABLE deck_card_printings (id INTEGER PRIMARY KEY, deck_id TEXT NOT NULL)",
        )
        expected_extra = ["binder_printings", "card_printings", "deck_card_printings"]
        wal = Path(str(self.database) + "-wal")
        backups_dir = self.database.parent / "backups"

        def assert_all_commands_fail_closed(expected_code, expected_extra_tables=None):
            disk_before = self.database.read_bytes()
            backups_before = sorted(p.name for p in backups_dir.iterdir())
            commands = (
                ("status",),
                ("deck", "list"),
                ("card", "lookup", "Forest"),
                ("audit",),
                ("sync", "--check"),
                ("binder", "add", "Forest"),
                ("binder", "add", "Forest", "--dry-run"),
                ("sync",),
                ("rollback", valid_backup),
                ("rollback", valid_backup, "--dry-run"),
            )
            for cmd in commands:
                res = self.call(*cmd, ok=False)
                self.assertEqual(res["data"]["error_code"], expected_code, (cmd, res))
                if expected_extra_tables is not None:
                    self.assertEqual(res["data"]["extra_tables"], expected_extra_tables, (cmd, res))
                    self.assertEqual(res["data"]["missing_tables"], [], (cmd, res))
            self.assertEqual(self.database.read_bytes(), disk_before)
            self.assertFalse(wal.exists())
            with closing(sqlite3.connect(self.database)) as raw:
                self.assertEqual(raw.execute("PRAGMA journal_mode").fetchone()[0].lower(), "delete")
            self.assertEqual(sorted(p.name for p in backups_dir.iterdir()), backups_before)

        # Case 1: Local fork v3 (schema_version=3 + legacy decks column + extra printings tables)
        with closing(db.connect(self.database)) as conn:
            conn.execute(f"ALTER TABLE decks RENAME COLUMN note_filename TO {db.LEGACY_NOTE_COL}")
            for ddl in extra_ddl:
                conn.execute(ddl)
            conn.execute("PRAGMA journal_mode=DELETE")
        assert_all_commands_fail_closed("SCHEMA_COLLISION", expected_extra)
        with closing(db.connect(":memory:")) as mem, closing(sqlite3.connect(self.database)) as src:
            src.backup(mem)
            with self.assertRaises(db.VaultError) as ctx:
                db.ensure_schema(mem)
            self.assertEqual(ctx.exception.code, "SCHEMA_COLLISION")
            self.assertIn(db.LEGACY_NOTE_COL, db._table_columns(mem, "decks"))

        for flag in ("--dry-run", "--apply"):
            result = self.call("schema", "migrate", flag, ok=False)
            self.assertEqual(result["data"]["error_code"], "SCHEMA_COLLISION")

        # Case 2: Hybrid v3 (note_filename already renamed, extra printings tables still present)
        with closing(db.connect(self.database)) as conn:
            conn.execute(f"ALTER TABLE decks RENAME COLUMN {db.LEGACY_NOTE_COL} TO note_filename")
            conn.execute("PRAGMA journal_mode=DELETE")
        assert_all_commands_fail_closed("SCHEMA_COLLISION", expected_extra)

        # Case 3: Non-numeric local schema marker fails closed with UNSUPPORTED_SCHEMA
        with closing(db.connect(self.database)) as conn:
            db.set_meta(conn, "schema_version", "3-local")
            conn.execute("PRAGMA journal_mode=DELETE")
        assert_all_commands_fail_closed("UNSUPPORTED_SCHEMA")

        # Case 4: Healthy v3 DB refuses rollback from a colliding v3 backup snapshot
        with closing(db.connect(self.database)) as conn:
            db.set_meta(conn, "schema_version", "3")
            for table in expected_extra:
                conn.execute(f"DROP TABLE {table}")
            conn.execute("PRAGMA journal_mode=DELETE")
        self.assertEqual(self.call("status")["data"]["decks"], 1)
        bad_backup = backups_dir / ("99999999T000000Z_" + valid_backup.split("_", 1)[1])
        shutil.copytree(backups_dir / valid_backup, bad_backup)
        seed_v3_vault(bad_backup / "vault.sqlite3")
        with closing(db.connect(bad_backup / "vault.sqlite3")) as saved_conn:
            saved_conn.execute(extra_ddl[0])
        err = self.call("rollback", bad_backup.name, ok=False)
        self.assertEqual(err["data"]["error_code"], "SCHEMA_COLLISION", err)
        self.assertEqual(err["data"]["extra_tables"], ["card_printings"], err)
        self.audit()

    def test_write_rejection_preserves_database_and_uncheckpointed_wal(self):
        for code, sql in (
            ("SCHEMA_COLLISION", "CREATE TABLE extra(id INTEGER PRIMARY KEY)"),
            ("SCHEMA_MIGRATION_REQUIRED", "INSERT INTO meta VALUES ('wal_marker', 'committed')"),
        ):
            with self.subTest(error_code=code):
                self.repo = self.base / code
                self.repo.mkdir()
                self.call("init")
                if code == "SCHEMA_MIGRATION_REQUIRED":
                    seed_v3_vault(self.database)
                self.leave_uncheckpointed_wal(sql)
                wal = Path(f"{self.database}-wal")
                before = self.database.read_bytes(), wal.read_bytes()
                with patch.object(db, "connect", wraps=db.connect) as connect:
                    error = self.call("binder", "add", "Forest", ok=False)
                self.assertEqual(error["data"]["error_code"], code)
                self.assertNotIn(self.database, [call.args[0] for call in connect.call_args_list])
                self.assertEqual((self.database.read_bytes(), wal.read_bytes()), before)
