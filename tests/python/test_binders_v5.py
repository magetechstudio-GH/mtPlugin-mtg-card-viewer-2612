"""Schema v5 contracts, exercised against disposable project databases."""
import ast
import hashlib
import io
import json
import re
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

TESTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TESTS / "engine"))
from test_card_vault import ROOT, seed_vault, tree
from test_project_mode import LOCAL_DDL
from card_vault import binders, cli, db, projections
from card_vault.config import CONFIG_NAME, DEFAULT_CONFIG, Paths
from card_vault.invariants import validate_all

VAULT_ID = "00000000-0000-4000-8000-000000000001"
PRINTING = dict(set_code="m21", collector_number="1", lang="en", finish="foil")
# SHA-256 of the full UTF-8 document rendered by v1.4.1 (c06cb2b) for legacy_project.
V4_DIGEST = {
    False: "a3c3c5749695a286653fb3d5cc65cec048de7a1480dfdd14f3bfd7d217a9f7f2",
    True: "4a55fbfb1e7fa4386827dd77bccd7b0196617e552013cf3bfb643501bebe4c5f",
}


class BinderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.repo = self.base / "project"
        self.repo.mkdir()

    @property
    def paths(self):
        return Paths(self.repo / DEFAULT_CONFIG["db"], self.repo / "vault", self.repo)

    def call(self, *args, error=None, stdin=None):
        out = io.StringIO()
        with redirect_stdout(out), patch.object(sys, "stdin", io.StringIO(stdin or "")):
            rc = cli.main(["--repo-dir", str(self.repo), "--json", "--agent", "test", "--reason", "fixture", *args])
        reply = json.loads(out.getvalue())
        self.assertEqual((rc, reply["ok"]), (int(error is not None), error is None), reply)
        if error is not None:
            self.assertEqual(reply["data"]["error_code"], error, reply)
        return reply["data"]

    def apply(self, *operations, cards=(), revision=None, error=None, dry=False):
        if revision is None:
            revision = self.call("binder", "list")["state_revision"]
        return self.call("binder", "apply", "--payload-stdin", *(["--dry-run"] if dry else []), error=error,
                         stdin=json.dumps(dict(operations=operations, upsert_cards=cards, expected_revision=revision)))

    def legacy_project(self, version, *, overflow=False):
        p = self.paths
        p.db.parent.mkdir(parents=True)
        p.docs.mkdir()
        config_ver = "3" if version == "3-local" else version
        config_path = self.repo / CONFIG_NAME
        config_path.write_text(json.dumps(dict(DEFAULT_CONFIG, engine_min_version=config_ver)))
        with closing(db.connect(p.db)) as conn:
            conn.executescript(db.V4_SCHEMA if version == "4" else db.V3_SCHEMA)
            for key, value in dict(schema_version=version, state_key_mode="logical", vault_id=VAULT_ID,
                                   binder_yaml='title: "我的牌册"', registry_source="DECK_REGISTRY = []",
                                   initialized_at="2020-01-01", binder_updated_date="2020-01-01").items():
                db.set_meta(conn, key, value)
            db.put(conn, "cards", dict(en_name="Forest", updated_at="t"))
            db.put(conn, "binder_items", dict(en_name="Forest", qty=3, bucket="地牌", notes="fixture", updated_at="t"))
            if version in ("1", "2", "3-local"):
                conn.execute(f"ALTER TABLE decks RENAME COLUMN note_filename TO {db.LEGACY_NOTE_COL}")
            if version == "1":
                conn.execute("ALTER TABLE cards DROP COLUMN color_identity")
            if version == "4":
                db.set_meta(conn, "schema_family", db.SCHEMA_FAMILY)
                db.put(conn, "card_printings", dict(en_name="Forest", set_code="m21", collector_number="1", updated_at="t"))
                db.put(conn, "item_printings", dict(location="binder", en_name="Forest", **PRINTING,
                                                     qty=5 if overflow else 2, created_at="t", updated_at="t"))
            if version == "3-local":
                conn.executescript(LOCAL_DDL)
                db.put(conn, "card_printings", dict(en_name="Forest", printing_id="local", set_code="m21",
                                                    collector_number="1", fetched_at="t"))
                db.put(conn, "item_printings", dict(location="binder", en_name="Forest", printing_id="local",
                                                    lang="en", finish="foil", qty=2))
            db.save_state(conn, p, config_path, projections.digest(config_path.read_bytes()), "fixture")

    def seed_deck_pool(self):
        with closing(db.connect(self.paths.db)) as conn:
            for did in ("02", "01", "friend"):
                db.put(conn, "decks", dict(deck_id=did, title="套牌 " + did, short_name=did, author="玩家",
                                           note_filename=did + ".md", repo_txt_file=did + ".txt",
                                           is_owner_deck=int(did != "friend"), updated_at="t"))
            for did, name, status, role, qty in [
                ("02", "Parcel", "in_transit", "main", 1), ("01", "Alpha", "proxy", "main", 4),
                ("01", "Planned", "unowned", "main", 1), ("01", "Hidden", "untracked", "main", 1),
                ("friend", "Borrowed", "genuine", "main", 1), ("01", "Zed", "genuine", "commander", 1),
            ]:
                db.put(conn, "cards", dict(en_name=name, mana_cost="{U}", updated_at="t"))
                db.put(conn, "deck_cards", dict(deck_id=did, en_name=name, qty=qty, role=role,
                                                physical_status=status, collector_number="legacy", note=name))
            for number in ("2", "1"):
                db.put(conn, "card_printings", dict(en_name="Alpha", set_code="m21", collector_number=number,
                                                    set_name="Core", rarity="rare", updated_at="t"))
                db.put(conn, "deck_card_printings", dict(deck_id="01", en_name="Alpha", role="main",
                                                         **dict(PRINTING, collector_number=number),
                                                         qty=1, created_at="t", updated_at="t"))

    def test_deck_pool_scopes_printings_and_legacy_read(self):
        for legacy in (False, True):
            with self.subTest(legacy=legacy):
                self.repo = self.base / str(legacy)
                if legacy:
                    self.legacy_project("4")
                else:
                    self.repo.mkdir()
                    self.call("init")
                    bid = self.call("binder", "create", "--name", "实体册")["binder_id"]
                    self.apply(dict(op="add_entry", en_name="Forest"), cards=[dict(en_name="Forest")])
                self.seed_deck_pool()
                before = tree(self.repo)
                listing = self.call("binder", "list")
                detail = self.call("binder", "show", "--decks")
                combined = self.call("binder", "show", "--all")
                for result in (listing, detail, combined):
                    self.assertEqual(result["migration_required"], legacy)
                    self.assertEqual(result["state_revision"] is None, legacy)
                    self.assertEqual(result["deck_pool_revision"] is None, legacy)
                    self.assertEqual(result["deck_pool_revision"], listing["deck_pool_revision"])
                rows = detail["entries"]
                self.assertEqual(listing["deck_pool"], dict(entry_count=5, total_qty=6, deck_count=2))
                self.assertEqual([(r["en_name"], r["physical_status"], r["qty"]) for r in rows],
                                 [("Zed", "genuine", 1), ("Alpha", "proxy", 1), ("Alpha", "proxy", 1),
                                  ("Alpha", "proxy", 2), ("Parcel", "in_transit", 1)])
                self.assertEqual([(r["collector_number"], r["set_name"]) for r in rows[1:4]],
                                 [("1", "Core"), ("2", "Core"), (None, None)])
                self.assertEqual([r["slot_order"] for r in rows], list(range(5)))
                self.assertTrue(all(r["read_only"] and r["bucket"] == "蓝色" for r in rows))
                self.assertEqual(len({r["entry_id"] for r in rows}), 5)
                self.assertEqual(rows, [r for r in combined["entries"] if r["entry_kind"] == "deck"])
                with patch.object(binders, "deck_pool_entries", side_effect=AssertionError), \
                     patch.object(binders, "deck_pool_revision", side_effect=AssertionError):
                    for ref in (["--pool"] if legacy else ["--pool", bid]):
                        physical = self.call("binder", "show", ref)
                        self.assertIsNone(physical["deck_pool_revision"])
                        self.assertTrue(all(r["entry_kind"] == "binder" and not r["read_only"]
                                            for r in physical["entries"]))
                        if ref == "--pool":
                            self.assertEqual(physical["entries"], combined["entries"][:-len(rows)])
                self.assertEqual(tree(self.repo), before)

    def test_deck_pool_caps_and_retains_allocations_without_catalog_metadata(self):
        self.call("init")
        self.seed_deck_pool()
        with closing(db.connect(self.paths.db)) as conn:
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.execute("DELETE FROM card_printings WHERE collector_number='2'")
            conn.execute("UPDATE deck_card_printings SET qty=3")
        rows = [r for r in self.call("binder", "show", "--decks")["entries"] if r["en_name"] == "Alpha"]
        self.assertEqual([(r["collector_number"], r["qty"], r["rarity"], r["over_allocated"]) for r in rows],
                         [("1", 3, "rare", True), ("2", 1, None, True)])

    def test_deck_pool_revision_and_ids_are_independent_of_slot_rowids(self):
        self.call("init")
        self.seed_deck_pool()
        before = self.call("binder", "show", "--decks")
        with closing(db.connect(self.paths.db)) as conn:
            slots = db.rows(conn, "SELECT * FROM deck_cards ORDER BY rowid DESC")
            allocations = db.rows(conn, "SELECT * FROM deck_card_printings")
            conn.execute("DELETE FROM deck_cards")
            for slot in slots:
                db.put(conn, "deck_cards", slot)
            for allocation in allocations:
                db.put(conn, "deck_card_printings", allocation)
        self.assertEqual(self.call("binder", "show", "--decks"), before)
        revision = before["deck_pool_revision"]
        for sql in ("UPDATE decks SET title='新标题' WHERE deck_id='01'",
                    "UPDATE deck_cards SET note='备注' WHERE en_name='Zed'",
                    "UPDATE cards SET zh_name='新译名', binder_bucket='蓝色' WHERE en_name='Zed'",
                    "UPDATE card_printings SET set_name='新系列'",
                    "UPDATE deck_card_printings SET qty=2"):
            with closing(db.connect(self.paths.db)) as conn:
                conn.execute(sql)
            listing = self.call("binder", "list")
            self.assertEqual(listing["state_revision"], before["state_revision"])
            self.assertNotEqual(listing["deck_pool_revision"], revision)
            revision = listing["deck_pool_revision"]
        eid = before["entries"][0]["entry_id"]
        for op in (dict(op="update_entry", qty=2), dict(op="move_entry", binder_id=None)):
            self.apply(dict(op, entry_id=eid), error="ENTRY_NOT_FOUND")
        for flags in (("--decks", "--pool"), ("--all", "--decks"), ("--decks", "--by-id")):
            self.call("binder", "show", *flags, error="INVALID_INPUT")

    def test_direct_migrations_preserve_stock_and_v14_document(self):
        for version in ("1", "2", "3", "3-local", "4"):
            with self.subTest(version=version):
                self.repo = self.base / version
                self.legacy_project(version)
                has_print = version in ("3-local", "4")
                ids = ["be_" + hashlib.sha256(f"{VAULT_ID}:Forest:{i}".encode()).hexdigest()[:12]
                       for i in range(2 if has_print else 1)]
                if version != "3-local":
                    before = tree(self.repo)
                    preview = self.call("binder", "show", "--pool")
                    self.assertEqual([r["entry_id"] for r in preview["entries"]], ids)
                    self.assertEqual(tree(self.repo), before)
                result = self.call("schema", "migrate", "--apply")
                saved = Path(result["backup_path"])
                self.assertRegex(saved.name, r"^pre-v6-.+\.sqlite3$")
                self.assertEqual(hashlib.sha256(saved.read_bytes()).hexdigest(), result["backup_sha256"])
                with closing(db.connect(saved)) as conn:
                    self.assertEqual(db.meta(conn, "schema_version"), version)
                self.assertEqual(json.loads((self.repo / CONFIG_NAME).read_bytes())["engine_min_version"], "6")
                entries = self.call("binder", "show", "--all")["entries"]
                self.assertEqual([r["entry_id"] for r in entries], ids)
                self.assertTrue(all((r["binder_id"], r["page"], r["pocket"]) == (None, None, None) for r in entries))
                self.assertEqual([(r["set_code"], r["qty"]) for r in entries],
                                 [("m21", 2), (None, 1)] if has_print else [(None, 3)])
                if has_print:
                    self.assertEqual({k: entries[0][k] for k in PRINTING}, PRINTING)
                self.call("sync")
                document = (self.paths.docs / "我的牌册.md").read_bytes()
                self.assertEqual(hashlib.sha256(document).hexdigest(), V4_DIGEST[has_print])
                with closing(db.connect(self.paths.db)) as conn:
                    self.assertEqual(validate_all(conn), [])

    def test_unmigrated_read_commands_cap_only_the_memory_copy(self):
        for overflow in (False, True):
            with self.subTest(overflow=overflow):
                self.repo = self.base / str(overflow)
                self.legacy_project("4", overflow=overflow)
                before = tree(self.repo)
                listing = self.call("binder", "list")
                pool = self.call("binder", "show", "--pool")
                for result in (listing, pool):
                    self.assertTrue(result["migration_required"])
                    self.assertIsNone(result["state_revision"])
                self.assertEqual(listing["pool"]["total_qty"], 3)
                self.assertEqual(pool["entries"][0]["qty"], 3 if overflow else 2)
                self.assertEqual(self.call("inventory", "search", "Forest")[0]["qty"], 3)
                self.assertEqual(self.call("card", "lookup", "Forest")["binder_entries"][0]["qty"], pool["entries"][0]["qty"])
                with tempfile.TemporaryDirectory() as tmp, closing(db.read_connection(self.paths, tmp)) as conn:
                    self.assertEqual(validate_all(conn), [])
                if overflow:
                    for mode in ("--dry-run", "--apply"):
                        self.call("schema", "migrate", mode, error="PRINTING_OVERFLOW")
                self.assertEqual(tree(self.repo), before)

    def test_batch_mixed_slots_temp_refs_patch_move_and_reorder(self):
        self.call("init")
        loc = dict(binder_id="tmp_bd_A", page=1, pocket=2)
        ops = [dict(op="create_binder", tmp_id="tmp_bd_A", name="主卡本")]
        for key, name, code in (("a", "Forest", "1"), ("b", "Island", None), ("c", "Forest", "2")):
            attrs = dict(PRINTING, collector_number=code) if code else {}
            ops.append(dict(op="add_entry", tmp_id="tmp_be_" + key, en_name=name, note=key, **loc, **attrs))
        ops.append(dict(op="reorder_slot", entry_ids=["tmp_be_c", "tmp_be_a", "tmp_be_b"], **loc))
        result = self.apply(*ops, cards=[{"en_name": "Forest"}, {"en_name": "Island"}])
        bid = result["binder_id_map"]["tmp_bd_A"]
        ids = [result["entry_id_map"]["tmp_be_" + k] for k in "abc"]
        def slot(pocket):
            return [(r["entry_id"], r["slot_order"]) for r in self.call("binder", "show", bid, "--by-id")["entries"]
                    if r["pocket"] == pocket]
        self.assertEqual(slot(2), [(ids[2], 0), (ids[0], 1), (ids[1], 2)])
        self.apply(dict(op="update_entry", entry_id=ids[0], set_code=None),
                   dict(op="move_entry", entry_id=ids[2], binder_id=bid, page=1, pocket=1),
                   dict(op="move_entry", entry_id=ids[2], binder_id=bid, page=1, pocket=2, slot_order=1))
        self.assertEqual(slot(1), [])
        self.assertEqual(slot(2), [(ids[0], 0), (ids[2], 1), (ids[1], 2)])
        forest = self.call("card", "lookup", "Forest")["binder_entries"]
        self.assertEqual((forest[0]["note"], forest[0]["qty"]), ("a", 1))
        self.assertEqual({k: forest[0][k] for k in PRINTING}, binders.EMPTY_PRINTING)
        self.assertEqual((forest[1]["collector_number"], forest[1]["page_rows"], forest[1]["binder_name"]),
                         ("2", 3, "主卡本"))
        before = tree(self.repo)
        for bad in ([ids[0]], [ids[0], ids[0], ids[1]]):
            self.apply(dict(op="update_entry", entry_id=ids[0], qty=9),
                       dict(op="reorder_slot", binder_id=bid, page=1, pocket=2, entry_ids=bad),
                       error="BINDER_REORDER_MISMATCH")
        self.assertEqual(tree(self.repo), before)
        self.apply(dict(op="reorder_slot", binder_id=bid, page=1, pocket=2, entry_ids=ids))
        self.assertEqual(slot(2), list(zip(ids, range(3))))

    def test_rename_swap_reflow_shrink_delete_and_revision(self):
        self.call("init")
        initial = self.call("binder", "list")["state_revision"]
        a = self.call("binder", "create", "--name", "A", "--rows", "1", "--cols", "3",
                      "--pages", "2", "--expected-revision", initial)["binder_id"]
        self.call("binder", "create", "--name", "B", "--expected-revision", initial, error="VAULT_CONFLICT")
        b = self.call("binder", "create", "--name", "B")["binder_id"]
        common = dict(op="add_entry", binder_id=a, page=2, en_name="Forest")
        self.apply(dict(op="update_binder", binder_id=a, name="B"), dict(op="update_binder", binder_id=b, name="A"),
                   dict(common, pocket=1, note="first"), dict(common, pocket=1, note="second"),
                   dict(common, pocket=3, note="third"), cards=[{"en_name":"Forest"}])
        self.assertEqual(self.call("binder", "show", "B")["binder"]["binder_id"], a)
        self.call("binder", "update", a, "--pages", "1", error="BINDER_CAPACITY_TOO_SMALL")
        self.call("binder", "update", a, "--cols", "1", "--layout-mode", "reflow", "--sort-order", "9")
        rows = self.call("binder", "show", a)["entries"]
        self.assertEqual([(r["page"], r["pocket"], r["note"]) for r in rows],
                         [(1, 1, "first"), (1, 1, "second"), (2, 1, "third")])
        self.call("binder", "update", a, "--pages", "1", "--overflow", "pool")
        self.assertEqual([r["note"] for r in self.call("binder", "show", "--pool")["entries"]], ["third"])
        self.call("binder", "delete", a, error="BINDER_NOT_EMPTY")
        self.call("binder", "delete", a, "--move-to-pool")
        self.assertEqual(self.call("binder", "list")["pool"]["total_qty"], 3)

    def test_file_payload_dry_run_upsert_and_conflict(self):
        self.call("init")
        start = tree(self.repo)
        rev = self.call("binder", "list")["state_revision"]
        add = dict(op="add_entry", en_name="Chrome Mox")
        card = dict(en_name="Chrome Mox", zh_name="原名", color_identity="", is_game_changer=0,
                    scryfall_uri="https://scryfall.com/card/1")
        preview = self.apply(add, cards=[card], dry=True)
        self.assertTrue(preview["dry_run"])
        self.assertGreater(preview["changes"], 0)
        self.assertEqual(tree(self.repo), start)
        path = self.base / "payload.json"
        path.write_text(json.dumps(dict(expected_revision=rev, operations=[add], upsert_cards=[card])))
        self.call("binder", "apply", "--payload-file", str(path))
        self.call("binder", "apply", "--payload-file", str(path), error="VAULT_CONFLICT")
        with closing(db.connect(self.paths.db)) as conn:
            old_card = db.one(conn, "SELECT * FROM cards")
        self.apply(add, cards=[dict(card, zh_name="覆盖")])
        self.assertEqual(self.call("card", "lookup", "Chrome Mox")["card"], old_card)
        self.assertEqual(old_card["is_game_changer"], 1)
        for extra in (dict(scryfall_uri="https://scryfall.com.example/card"), dict(color_identity="GG")):
            self.apply(add, cards=[dict(card, **extra)], error="INVALID_INPUT")

    def test_net_diff_metadata_timestamps_projection_and_rollback(self):
        self.call("init")
        self.call("binder", "add", "Forest", "--qty", "3", "--bucket", "地牌", "--notes", "原注",
                  "--source", "旧来源", "--unverified")
        self.call("printing", "set", "Forest", "--location", "binder", "--set", "m21", "--collector-number", "1",
                  "--qty", "2")
        a = self.call("binder", "create", "--name", "主卡本", "--notes", "主册")["binder_id"]
        lookup = self.call("card", "lookup", "Forest")
        known = next(r for r in lookup["binder_entries"] if r["set_code"])
        summary = lookup["binder_items"][0]
        with closing(db.connect(self.paths.db)) as conn:
            db.set_meta(conn, "binder_updated_date", "2000-01-01")
        result = self.apply(dict(op="delete_entry", entry_id=known["entry_id"]),
                            dict(op="add_entry", binder_id=a, page=1, pocket=3, en_name="Forest", qty=2,
                                 set_code="m21", collector_number="1"))
        self.assertFalse(result["total_qty_changed"])
        lookup = self.call("card", "lookup", "Forest")
        self.assertEqual(lookup["binder_items"][0], summary)  # includes timestamps and complete printing rows
        self.assertEqual([r["binder_id"] for r in lookup["binder_entries"]], [None, a])
        with closing(db.connect(self.paths.db)) as conn:
            self.assertEqual(db.meta(conn, "binder_updated_date"), "2000-01-01")
            self.assertFalse(conn.execute("SELECT 1 FROM audit_log WHERE tx_id=(SELECT tx_id FROM audit_log "
                                         "ORDER BY seq DESC LIMIT 1) AND entity_type IN ('item_printings','binder_items')").fetchall())
            before = db.snapshot(conn)
        md = (self.paths.docs / "我的牌册.md").read_text()
        for fragment in ("### 牌册目录", "| 牌册 | 规格 | 格位占用 | 张数 | 备注 |",
                         "| 主卡本 | 3×3，20 页 | 1/180 | 2 | 主册 |", "| 未入册牌仓 |",
                         "备注 | 张数核验 | 位置 |", "主卡本 P1-#3 ×2 / 未入册 ×1"):
            self.assertIn(fragment, md)
        backup = self.call("binder", "delete", a, "--move-to-pool")["backup_id"]
        self.call("rollback", backup, "--sync")
        with closing(db.connect(self.paths.db)) as conn:
            self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
            self.assertEqual(db.snapshot(conn), before)
            self.assertEqual(validate_all(conn), [])

    def test_sql_constraints_and_json_integer_types(self):
        self.call("init")
        a = self.call("binder", "create", "--name", "A")["binder_id"]
        add = dict(op="add_entry", binder_id=a, en_name="Forest", page=1, pocket=1)
        self.apply(add, cards=[{"en_name":"Forest"}])
        for key in ("qty", "page", "pocket", "slot_order"):
            self.apply(dict(add, **{key: True}), error="INVALID_INPUT")
        self.apply(dict(op="update_binder", binder_id=a, pages=True), error="INVALID_INPUT")
        with closing(db.connect(self.paths.db)) as conn:
            for table, field, value in (("binder_entries", "page", None), ("binder_entries", "page", 1.5),
                    ("binder_entries", "qty", 1.5), ("binder_entries", "entry_id", "bd_12"),
                    ("binders", "binder_id", "be_12")):
                with self.subTest(field=field, value=value), self.assertRaisesRegex(sqlite3.IntegrityError, "CHECK"):
                    conn.execute(f"UPDATE {table} SET {field}=?", (value,))

    def test_legacy_stock_commands_and_named_consume_warnings(self):
        p = self.paths
        (p.repo / CONFIG_NAME).write_text(json.dumps(DEFAULT_CONFIG))
        seed_vault(p.db, p.docs, p.repo)
        self.call("sync", "--force-overwrite")
        key = ("--set", "m21", "--collector-number", "1")
        def stock(name):
            return [(r["set_code"], r["qty"]) for r in self.call("card", "lookup", name)["binder_entries"]]
        self.call("binder", "add", "Beta")
        self.call("printing", "set", "Beta", "--location", "binder", *key)
        self.assertCountEqual(stock("Beta"), [(None, 2), ("m21", 1)])
        self.call("printing", "remove", "Beta", "--location", "binder", *key)
        self.assertEqual(stock("Beta"), [(None, 3)])
        self.call("binder", "set", "Beta", "--qty", "2", "--replace", *key)
        self.call("printing", "set", "Alpha", "--location", "deck:01", *key)
        self.call("deck", "swap", "01", "--out", "Alpha", "--out-dest", "binder", "--in", "Beta", "--source", "binder")
        self.assertEqual(stock("Alpha"), [("m21", 1)])
        beta = self.call("card", "lookup", "Beta")
        self.assertEqual(beta["deck_cards"][0]["printings"][0]["set_code"], "m21")
        self.call("precon", "promote", "Maybe", *key)
        self.assertEqual(stock("Maybe"), [("m21", 1)])
        self.call("transit", "add", "Island", *key)
        self.call("transit", "arrive", "Island")
        self.assertEqual(stock("Island"), [("m21", 1)])
        a = self.call("binder", "create", "--name", "A")["binder_id"]
        self.apply(dict(op="move_entry", entry_id=beta["binder_entries"][0]["entry_id"], binder_id=a, page=1, pocket=2))
        self.call("binder", "add", "Beta")
        self.assertFalse(self.call("binder", "remove", "Beta").get("warnings"))
        self.call("binder", "add", "Beta", "--qty", "2")
        self.call("binder", "set", "Beta", "--replace", "--qty", "1")
        self.assertEqual(self.call("binder", "remove", "Beta")["warnings"],
                         ["从牌册《A》第 1 页第 2 格取出 1 张", "Beta binder 裁剪 m21 #1   ×1"])
        self.assertEqual(stock("Beta"), [])

    def test_named_debits_and_net_rollup_once_per_swap(self):
        p = self.paths
        (p.repo / CONFIG_NAME).write_text(json.dumps(DEFAULT_CONFIG))
        seed_vault(p.db, p.docs, p.repo)
        self.call("sync", "--force-overwrite")
        a = self.call("binder", "create", "--name", "A")["binder_id"]
        eid = self.call("card", "lookup", "Beta")["binder_entries"][0]["entry_id"]
        self.apply(dict(op="move_entry", entry_id=eid, binder_id=a, page=2, pocket=3))
        trimmed = self.call("binder", "set", "Beta", "--replace", "--qty", "1")
        self.assertEqual(trimmed["warnings"], ["从牌册《A》第 2 页第 3 格取出 1 张"])
        with patch.object(binders, "sync_binder_rollups", wraps=binders.sync_binder_rollups) as sync:
            swapped = self.call("deck", "swap", "01", "--out", "Alpha", "--in", "Beta", "--source", "binder")
            self.assertEqual(sync.call_count, 1)
            self.assertEqual(set(sync.call_args.args[1]), {"Alpha", "Beta"})
        self.assertEqual(swapped["warnings"], trimmed["warnings"])
        self.assertEqual(self.call("status")["binders"], 1)
        self.assertEqual(self.call("audit")["errors"], [])

    def test_error_priority_and_drift_path(self):
        self.call("init")
        issues = [{"code": "DECK_SIZE"}, {"code": "BINDER_ENTRY_TOTAL_MISMATCH"}, {"code": "PRINTING_OVERFLOW"}]
        for length, code in ((1, "INVARIANT_VIOLATION"), (2, "BINDER_ENTRY_TOTAL_MISMATCH"), (3, "PRINTING_OVERFLOW")):
            with patch.object(cli, "validate_all", return_value=issues[:length]):
                result = self.call("binder", "create", "--name", "rollback", error=code)
                self.assertEqual(result["issues"], issues[:length])
        self.assertEqual(self.call("binder", "list")["binders"], [])
        doc = self.paths.docs / "我的牌册.md"
        doc.write_text("外部修改")
        self.assertEqual(self.call("binder", "create", "--name", "drift", error="EXTERNAL_DRIFT")["path"],
                         "docs:我的牌册.md")
        self.assertEqual(doc.read_text(), "外部修改")

    def test_v4_nfd_card_name_migrates_and_null_pk_rejected(self):
        p = self.paths
        (p.repo / CONFIG_NAME).write_text(json.dumps({**DEFAULT_CONFIG, "engine_min_version": "4"}))
        seed_vault(p.db, p.docs, p.repo)
        nfd_name = "E\u0301owyn, Shieldmaiden"
        with closing(db.connect(p.db)) as conn:
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.executescript("DROP TABLE vault_tags; DROP TABLE binder_entries; DROP TABLE binders;")
            stamp = db.now()
            conn.execute("INSERT INTO cards(en_name,zh_name,mana_cost,color_identity,primary_category,binder_bucket,updated_at) "
                         "VALUES (?,?,?,?,?,?,?)", (nfd_name, "伊奥温", "{2}{U}{R}{W}", "WUR", "生物", "多色", stamp))
            conn.execute("INSERT INTO binder_items(en_name,bucket,qty,updated_at) VALUES (?,?,?,?)",
                         (nfd_name, "多色", 1, stamp))
            db.set_meta(conn, "schema_version", "4")
            conn.commit()
        self.assertEqual(self.call("schema", "migrate", "--dry-run")["blocking_issues"], [])
        migrated = self.call("schema", "migrate", "--apply")
        self.assertEqual(migrated["schema_version"], "6")
        self.assertEqual(self.call("audit")["errors"], [])
        nfd_entry = next(e for e in self.call("binder", "show", "--pool")["entries"] if e["en_name"] == nfd_name)
        self.apply(dict(op="update_entry", entry_id=nfd_entry["entry_id"], qty=2))
        updated = next(e for e in self.call("binder", "show", "--pool")["entries"] if e["entry_id"] == nfd_entry["entry_id"])
        self.assertEqual(updated["qty"], 2)
        self.assertEqual(self.call("audit")["errors"], [])
        with closing(db.connect(p.db)) as conn:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO binders(binder_id,name,created_at,updated_at) VALUES (NULL,'空ID','2026','2026')")
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO binder_entries(entry_id,en_name,qty,created_at,updated_at) "
                             "VALUES (NULL,?,1,'2026','2026')", (nfd_name,))

    def test_deck_show_attaches_ordered_binder_entries_only_for_unowned_slots(self):
        p = self.paths
        (p.repo / CONFIG_NAME).write_text(json.dumps(DEFAULT_CONFIG))
        seed_vault(p.db, p.docs, p.repo)
        self.call("sync", "--force-overwrite")
        b1 = self.call("binder", "create", "--name", "主卡本")["binder_id"]
        b2 = self.call("binder", "create", "--name", "备卡本")["binder_id"]
        # Seeded Beta is in pool (qty=2); move it to 主卡本 P2-#4, add another copy to pool and 备卡本 P1-#2.
        beta_eid = self.call("card", "lookup", "Beta")["binder_entries"][0]["entry_id"]
        self.apply(
            dict(op="update_binder", binder_id=b1, sort_order=1),
            dict(op="update_binder", binder_id=b2, sort_order=2),
            dict(op="move_entry", entry_id=beta_eid, binder_id=b1, page=2, pocket=4),
            dict(op="add_entry", binder_id=None, page=None, pocket=None, en_name="Beta", qty=1),
            dict(op="add_entry", binder_id=b2, page=1, pocket=2, en_name="Beta", qty=1),
            dict(op="add_entry", binder_id=None, page=None, pocket=None, en_name="Alpha", qty=1),
        )
        # Import an owner deck with unowned slots: Beta (in binders + pool), Maybe (not in binder), Alpha (genuine in deck).
        deck_file = p.db.parent / "import_26.txt"
        deck_file.write_text("1 Beta\n1 Maybe\n97 Forest\n\n1 Alpha\n", encoding="utf-8")
        sources = p.db.parent / "sources.json"
        sources.write_text(json.dumps({"Alpha": "new", "Beta": "unowned", "Maybe": "unowned", "Forest": "unowned"}), encoding="utf-8")
        self.call("deck", "import", "26", str(deck_file), "--owner", "--default-source", "unowned",
                  "--source-json", str(sources), "--title", "规划套牌")
        cards = {c["en_name"]: c for c in self.call("deck", "show", "26")["cards"]}
        # Named binders come first in sort_order/page/pocket order, followed by unallocated pool.
        self.assertEqual(cards["Beta"]["physical_status"], "unowned")
        self.assertEqual(
            [(e["binder_name"], e["page"], e["pocket"], e["qty"]) for e in cards["Beta"]["binder_entries"]],
            [("主卡本", 2, 4, 2), ("备卡本", 1, 2, 1), (None, None, None, 1)],
        )
        # Truly unowned card has empty binder_entries; genuine in-deck card does not attach binder_entries.
        self.assertEqual(cards["Maybe"]["binder_entries"], [])
        self.assertEqual(cards["Alpha"]["physical_status"], "genuine")
        self.assertEqual(cards["Alpha"]["binder_entries"], [])


class WriteGateTest(unittest.TestCase):
    def test_binder_writes_use_binders_module(self):
        table = r"(?:binder_items|binder_entries)"
        dml = r"\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update|delete\s+from)\s+"
        for path in (ROOT / "card_vault").glob("*.py"):
            if path.name in ("binders.py", "db.py", "migrate.py"):
                continue
            source = path.read_text()
            with self.subTest(module=path.name):
                self.assertNotRegex(source, re.compile(dml + r"(?:main\.)?" + table + r"\b", re.I))
                self.assertNotRegex(source, re.compile(r"""(?:put|update|update_row)\(conn,\s*["']""" + table + r"""["']"""))
                self.assertNotRegex(source, re.compile(r"""printings\.(?:assign|deduct|clear|trim_to_cap|take_allocation)\(conn,\s*["']binder["']"""))
                for node in ast.walk(ast.parse(source)):
                    if isinstance(node, ast.Call) and len(node.args) >= 2:
                        fn = ast.unparse(node.func).split(".")[-1]
                        target = node.args[1]
                        if fn in ("put", "update", "update_row") and isinstance(target, ast.Constant):
                            if target.value == "item_printings":
                                self.assertNotIn("binder", {v.value for v in ast.walk(node) if isinstance(v, ast.Constant)})
                    if isinstance(node, ast.Constant) and isinstance(node.value, str):
                        sql = node.value.casefold()
                        if re.search(dml + "item_printings", sql):
                            self.assertRegex(sql, r"location\s+in\s*\(\s*'proxy',\s*'transit'\s*\)")
