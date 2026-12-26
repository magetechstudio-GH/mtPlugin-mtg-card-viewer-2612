"""Schema v6 tag system contracts: parsing, migration, isolation, CLI/JSON ops, invariants, and projections."""
import hashlib
import io
import json
import sqlite3
import sys
import tempfile
import unicodedata
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

TESTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TESTS / "engine"))
from test_card_vault import seed_vault, tree
from card_vault import binders, cli, db, deck_edits, projections, tags
from card_vault.config import CONFIG_NAME, DEFAULT_CONFIG, ENGINE_VERSION, PLUGIN_VERSION_FALLBACK, Paths, VaultError
from card_vault.invariants import validate_all

PRINTING = dict(set_code="m21", collector_number="1", lang="en", finish="foil")


class TagUnitTest(unittest.TestCase):
    def test_constants_and_version_bump(self):
        self.assertEqual(tags.SINGLE_VALUE_KEYS, ("位置", "牌盒", "用途"))
        self.assertEqual(tags.PURPOSE_PRESETS, ("自用", "交换", "展示"))
        self.assertEqual(PLUGIN_VERSION_FALLBACK, "1.9.1")
        self.assertEqual(ENGINE_VERSION, 6)
        self.assertEqual(DEFAULT_CONFIG["engine_min_version"], "6")
        self.assertEqual(db.SCHEMA_VERSION, "6")

    def test_parse_tag_normalization_and_validation(self):
        self.assertEqual(tags.parse_tag("  主力  "), {"tag": "主力", "key": "", "value": "主力"})
        self.assertEqual(
            tags.parse_tag("\u3000位置 ： 书架 A:2\u3000"),
            {"tag": "位置:书架 A:2", "key": "位置", "value": "书架 A:2"},
        )
        nfd = unicodedata.normalize("NFD", "牌套：Café 紫")
        parsed = tags.parse_tag(nfd)
        self.assertEqual(parsed, {"tag": "牌套:Café 紫", "key": "牌套", "value": "Café 紫"})
        self.assertEqual(parsed["tag"], unicodedata.normalize("NFC", parsed["tag"]))

        key_24 = "k" * 24
        val_39 = "v" * 39
        self.assertEqual(tags.parse_tag(f"{key_24}:{val_39}")["tag"], f"{key_24}:{val_39}")
        plain_64 = "签" * 64
        self.assertEqual(tags.parse_tag(plain_64)["tag"], plain_64)

        invalid_inputs = [
            None,
            123,
            True,
            [],
            {},
            "",
            "   ",
            "\u3000\u3000",
            "含换行\n标签",
            "含回车\r标签",
            "含制表\t标签",
            "含空字符\x00标签",
            "含DEL\x7f标签",
            "含NEL\u0085标签",
            "含LS\u2028标签",
            "含PS\u2029标签",
            ":无键名",
            "：无键名",
            "位置:",
            "位置：",
            "位置:   ",
            ":",
            "：",
            "带 空格键:值",
            "带\u3000全角空格键:值",
            f"{'k' * 25}:值",
            "签" * 65,
            f"{key_24}:{'v' * 40}",
        ]
        for bad in invalid_inputs:
            with self.subTest(bad=bad), self.assertRaises(VaultError) as ctx:
                tags.parse_tag(bad)
            self.assertEqual(ctx.exception.code, "INVALID_INPUT")

    def test_normalize_tags_single_value_overwrite_dedup_and_limits(self):
        raw = [
            "高价值",
            "位置:书架一层",
            "品相:NM",
            "用途：自用",
            "牌盒:蓝盒",
            "位置：书架二层",
            "品相:nm",
            "品相:SP",
            "高价值",
            "EDH",
            "edh",
            "用途:收藏",
        ]
        self.assertEqual(
            tags.normalize_tags(raw),
            ["高价值", "位置:书架二层", "品相:NM", "用途:收藏", "牌盒:蓝盒", "品相:SP", "EDH"],
        )
        self.assertEqual(
            tags.normalize_tag_rows(["位置：书架", "闪卡"]),
            [("位置:书架", "位置", "书架"), ("闪卡", "", "闪卡")],
        )

        # > 20 raw tags that collapse via single-value overwrite to <= 20 must succeed.
        overwrites = [f"位置:层{i}" for i in range(30)] + [f"标签{i}" for i in range(19)]
        normalized = tags.normalize_tags(overwrites)
        self.assertEqual(len(normalized), 20)
        self.assertEqual(normalized[0], "位置:层29")

        for bad_list in ("not-a-list", 42, {"a": 1}, [f"标签{i}" for i in range(101)], [f"标签{i}" for i in range(21)]):
            with self.subTest(bad_list=type(bad_list)), self.assertRaises(VaultError) as ctx:
                tags.normalize_tags(bad_list)
            self.assertEqual(ctx.exception.code, "INVALID_INPUT")

    def test_apply_tag_mutations_precedence(self):
        base = ["位置:旧架", "用途:自用", "品相:NM", "品相:SP", "高价值"]
        updated = tags.apply_tag_mutations(
            base,
            clear_keys=["品相"],
            remove_tags=["高价值", "用途：自用"],
            add_tags=["位置：新架", "主力", "用途:交换"],
        )
        self.assertEqual(updated, ["位置:新架", "主力", "用途:交换"])

        replaced = tags.apply_tag_mutations(
            base,
            tags_json='["牌盒:红盒 A", "高强"]',
            remove_tags=["高强"],
            add_tags=["牌盒：黑盒 B"],
        )
        self.assertEqual(replaced, ["牌盒:黑盒 B"])


class SchemaV6TagVaultTest(unittest.TestCase):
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
            self.assertEqual(reply["data"].get("error_code"), error, reply)
        return reply["data"]

    def binder_apply(self, *operations, cards=(), revision=None, error=None, dry=False):
        if revision is None:
            revision = self.call("binder", "list")["state_revision"]
        return self.call(
            "binder",
            "apply",
            "--payload-stdin",
            *(["--dry-run"] if dry else []),
            error=error,
            stdin=json.dumps(dict(operations=operations, upsert_cards=cards, expected_revision=revision)),
        )

    def deck_apply(self, payload, *, error=None, dry=False):
        if "expected_revision" not in payload:
            payload = dict(payload, expected_revision=self.call("deck", "show", payload["deck_id"])["deck_edit_revision"])
        return self.call(
            "deck",
            "apply",
            "--payload-stdin",
            *(["--dry-run"] if dry else []),
            error=error,
            stdin=json.dumps(payload),
        )

    def seed_seeded_project(self):
        p = self.paths
        (p.repo / CONFIG_NAME).write_text(json.dumps(DEFAULT_CONFIG, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        seed_vault(p.db, p.docs, p.repo)
        config_path = p.repo / CONFIG_NAME
        with closing(db.connect(p.db)) as conn:
            db.save_state(conn, p, config_path, projections.digest(config_path.read_bytes()), "seed")
        self.call("sync", "--force-overwrite")

    def build_v5_project_on_disk(self):
        self.seed_seeded_project()
        bid = self.call("binder", "create", "--name", "九宫册", "--notes", "v5原册")["binder_id"]
        beta_eid = self.call("card", "lookup", "Beta")["binder_entries"][0]["entry_id"]
        self.binder_apply(dict(op="move_entry", entry_id=beta_eid, binder_id=bid, page=1, pocket=2))

        p = self.paths
        v5_config = (json.dumps(dict(DEFAULT_CONFIG, engine_min_version="5"), ensure_ascii=False, indent=2) + "\n").encode()
        config_path = p.repo / CONFIG_NAME
        config_path.write_bytes(v5_config)
        v5_tmp = p.db.with_name("v5.sqlite3")
        with closing(db.connect(v5_tmp)) as dest:
            dest.executescript(db.V5_SCHEMA)
            dest.execute("ATTACH DATABASE ? AS src", (str(p.db),))
            dest.execute("PRAGMA foreign_keys=OFF")
            for table in db.V5_TABLES:
                cols = ",".join(sorted(db.V5_TABLE_COLUMNS[table]))
                dest.execute(f"INSERT INTO main.{table} ({cols}) SELECT {cols} FROM src.{table}")
            db.set_meta(dest, "schema_version", "5")
            db.set_meta(dest, "schema_family", db.SCHEMA_FAMILY)
            db.save_state(dest, p, config_path, projections.digest(v5_config), "v5seed")
        for suffix in ("-wal", "-shm", "-journal"):
            Path(f"{p.db}{suffix}").unlink(missing_ok=True)
        v5_tmp.replace(p.db)
        return bid, beta_eid

    def test_v5_readonly_memory_upgrade_and_v6_migration_zero_drift(self):
        bid, beta_eid = self.build_v5_project_on_disk()
        before_files = tree(self.repo)

        # Read-only commands upgrade v5 -> v6 in memory without touching disk.
        status = self.call("status")
        self.assertEqual((status["schema_version"], status["migration_required"]), ("5", True))
        b_list = self.call("binder", "list")
        self.assertTrue(b_list["migration_required"])
        self.assertIsNone(b_list["state_revision"])
        self.assertIsNone(b_list["deck_pool_revision"])
        self.assertEqual(b_list["binders"][0]["tags"], [])

        b_show = self.call("binder", "show", bid, "--by-id")
        self.assertEqual(b_show["binder"]["tags"], [])
        self.assertEqual(b_show["entries"][0]["entry_id"], beta_eid)
        self.assertEqual(b_show["entries"][0]["tags"], [])

        d_pool = self.call("binder", "show", "--decks")
        self.assertTrue(all(e["tags"] == [] and e["deck_tags"] == [] for e in d_pool["entries"]))

        d_show = self.call("deck", "show", "01")
        self.assertTrue(d_show["migration_required"])
        self.assertIsNone(d_show["deck_edit_revision"])
        self.assertEqual(d_show["deck"]["tags"], [])

        lookup = self.call("card", "lookup", "Beta")
        self.assertEqual(lookup["binder_entries"][0]["tags"], [])
        snap = self.call("viewer", "snapshot")
        self.assertTrue(all(d["tags"] == [] for d in snap["decks"]))

        doc_report = self.call("doctor")
        self.assertEqual(doc_report["counts"]["FAIL"], 0)
        self.assertIn("WARN schema_version", doc_report["report"])
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])
        self.assertEqual(self.call("sync", "--check")["changed_files"], [])

        # Writes fail closed with SCHEMA_MIGRATION_REQUIRED on unmigrated v5 DB.
        self.call("binder", "update", bid, "--tag", "用途:自用", error="SCHEMA_MIGRATION_REQUIRED")
        self.assertEqual(tree(self.repo), before_files)

        # Dry-run migration leaves disk untouched.
        dry = self.call("schema", "migrate", "--dry-run")
        self.assertTrue(dry["dry_run"])
        self.assertEqual(dry["blocking_issues"], [])
        self.assertEqual(tree(self.repo), before_files)

        # Apply v5 -> v6 migration.
        md_binder_before = (self.paths.docs / "我的牌册.md").read_bytes()
        md_deck_before = (self.paths.docs / "套牌" / "01 测试.md").read_bytes()
        migrated = self.call("schema", "migrate", "--apply")
        self.assertEqual((migrated["from_schema_version"], migrated["schema_version"]), ("5", "6"))
        self.assertFalse(migrated["migration_required"])
        self.assertEqual(migrated["tables"], sorted(db.V6_TABLES))

        backup_path = Path(migrated["backup_path"])
        self.assertRegex(backup_path.name, r"^pre-v6-.+\.sqlite3$")
        self.assertEqual(hashlib.sha256(backup_path.read_bytes()).hexdigest(), migrated["backup_sha256"])
        with closing(db.connect(backup_path)) as saved_conn:
            self.assertEqual(db.meta(saved_conn, "schema_version"), "5")

        self.assertEqual(json.loads((self.repo / CONFIG_NAME).read_text(encoding="utf-8"))["engine_min_version"], "6")
        self.assertEqual((self.paths.docs / "我的牌册.md").read_bytes(), md_binder_before)
        self.assertEqual((self.paths.docs / "套牌" / "01 测试.md").read_bytes(), md_deck_before)
        self.assertEqual(self.call("sync", "--check")["changed_files"], [])
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])
        self.assertEqual(self.call("doctor")["counts"]["FAIL"], 0)
        self.assertEqual(self.call("doctor")["counts"]["WARN"], 0)

    def test_binder_and_entry_tags_split_merge_isolation_and_cleanup(self):
        self.seed_seeded_project()
        created = self.call(
            "binder",
            "create",
            "--name",
            "交换册",
            "--tag",
            "用途：自用",
            "--tag",
            "位置:书架一层",
            "--tag",
            "高价值",
            "--tag",
            "用途:交换",
        )
        bid = created["binder_id"]
        shown = self.call("binder", "show", bid, "--by-id")
        self.assertEqual(shown["binder"]["tags"], ["用途:交换", "位置:书架一层", "高价值"])
        self.assertEqual(self.call("binder", "list")["binders"][0]["tags"], ["用途:交换", "位置:书架一层", "高价值"])

        # CLI binder update: single-value overwrite, --remove-tag, --clear-tag-key, and tag-only updated_at bump.
        old_updated = shown["binder"]["updated_at"]
        self.call(
            "binder",
            "update",
            bid,
            "--tag",
            "位置：书架二层",
            "--tag",
            "比赛携带",
            "--remove-tag",
            "高价值",
            "--clear-tag-key",
            "用途",
        )
        shown2 = self.call("binder", "show", bid, "--by-id")
        self.assertEqual(shown2["binder"]["tags"], ["位置:书架二层", "比赛携带"])
        self.assertNotEqual(shown2["binder"]["updated_at"], old_updated)

        tags_file = self.base / "binder_tags.json"
        tags_file.write_text(json.dumps(["用途:展示", "位置:玻璃柜"], ensure_ascii=False), encoding="utf-8")
        self.call("binder", "update", bid, "--tags-json", str(tags_file))
        self.assertEqual(self.call("binder", "show", bid, "--by-id")["binder"]["tags"], ["用途:展示", "位置:玻璃柜"])

        # Create a tagged entry in binder pocket, split it, and verify tag cloning + update_entry timestamp behavior.
        applied = self.binder_apply(
            dict(
                op="add_entry",
                tmp_id="tmp_be_1",
                binder_id=bid,
                page=1,
                pocket=1,
                en_name="Beta",
                qty=3,
                tags=["品相：NM", "位置:展示框", "牌套:龙盾紫", "牌套:内胆", "签名"],
            )
        )
        eid1 = applied["entry_id_map"]["tmp_be_1"]
        e1_row = next(e for e in self.call("binder", "show", bid, "--by-id")["entries"] if e["entry_id"] == eid1)
        expected_entry_tags = ["品相:NM", "位置:展示框", "牌套:龙盾紫", "牌套:内胆", "签名"]
        self.assertEqual(e1_row["tags"], expected_entry_tags)

        # Updating entry with identical tags does NOT bump updated_at; changing tags DOES bump updated_at.
        ts_before = e1_row["updated_at"]
        self.binder_apply(dict(op="update_entry", entry_id=eid1, tags=list(expected_entry_tags)))
        e1_same = next(e for e in self.call("binder", "show", bid, "--by-id")["entries"] if e["entry_id"] == eid1)
        self.assertEqual(e1_same["updated_at"], ts_before)

        self.binder_apply(dict(op="update_entry", entry_id=eid1, tags=["品相:NM", "位置:展示框", "签名"]))
        e1_changed = next(e for e in self.call("binder", "show", bid, "--by-id")["entries"] if e["entry_id"] == eid1)
        self.assertNotEqual(e1_changed["updated_at"], ts_before)

        # split_entry clones tags onto the newly split entry_id, and move_entry preserves them.
        split_res = self.binder_apply(
            dict(op="split_entry", entry_id=eid1, tmp_id="tmp_be_split", qty=1),
            dict(op="move_entry", entry_id="tmp_be_split", binder_id=None),
        )
        split_eid = split_res["entry_id_map"]["tmp_be_split"]
        pool_entries = [e for e in self.call("binder", "show", "--pool")["entries"] if e["en_name"] == "Beta"]
        split_row = next(e for e in pool_entries if e["entry_id"] == split_eid)
        self.assertEqual(split_row["tags"], ["品相:NM", "位置:展示框", "签名"])

        # Put the tagged pool entry at slot_order=0 ahead of untagged pool entry to test matching_entry isolation!
        all_pool_ids = [e["entry_id"] for e in self.call("binder", "show", "--pool")["entries"]]
        reordered_ids = [split_eid, *[i for i in all_pool_ids if i != split_eid]]
        self.binder_apply(dict(op="reorder_slot", binder_id=None, entry_ids=reordered_ids))

        # Untagged binder add must merge into the untagged pool entry (NOT into split_eid at slot_order=0!).
        self.call("binder", "add", "Beta", "--qty", "2")
        pool_betas = [e for e in self.call("binder", "show", "--pool")["entries"] if e["en_name"] == "Beta"]
        self.assertEqual(len(pool_betas), 2)
        self.assertEqual((pool_betas[0]["entry_id"], pool_betas[0]["qty"], pool_betas[0]["tags"]),
                         (split_eid, 1, ["品相:NM", "位置:展示框", "签名"]))
        self.assertEqual((pool_betas[1]["qty"], pool_betas[1]["tags"]), (4, []))

        # Returning a genuine slot from deck apply to binder must also locate the untagged pool entry cleanly.
        self.deck_apply(dict(op="update_slot", deck_id="01", en_name="Alpha", role="main",
                             status="unowned", source="unowned", out_dest="binder"))

        # delete_binder with --move-to-pool cleans ('binder', bid) tags while spilled entries keep ('entry', eid1) tags!
        self.call("binder", "delete", bid, "--move-to-pool")
        with closing(db.connect(self.paths.db)) as conn:
            self.assertEqual(tags.get_tags(conn, "binder", bid), [])
            self.assertEqual(tags.get_tags(conn, "entry", eid1), ["品相:NM", "位置:展示框", "签名"])

        # change_printing isolation & merge cleanup:
        # Assign printing to 2 copies (hits slot_order=0 tagged split_eid qty=1 and splits untagged qty=1),
        # then remove printing and verify tagged & untagged stay isolated; also test merging two same-tag entries!
        self.call("printing", "set", "Beta", "--location", "binder", "--set", "m21", "--collector-number", "1", "--qty", "2")
        self.call("printing", "remove", "Beta", "--location", "binder", "--set", "m21", "--collector-number", "1", "--qty", "2")
        pool_betas_after = [e for e in self.call("binder", "show", "--pool")["entries"] if e["en_name"] == "Beta"]
        # split_eid and spilled eid1 have identical tags + note + empty printing in pool, so eid1/split_eid merge cleanly
        # while untagged Beta stays separate, with 0 ORPHAN_TAG!
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])
        tagged_betas = [e for e in pool_betas_after if e["tags"] == ["品相:NM", "位置:展示框", "签名"]]
        untagged_betas = [e for e in pool_betas_after if e["tags"] == []]
        self.assertEqual(sum(e["qty"] for e in tagged_betas), 3)
        self.assertEqual(sum(e["qty"] for e in untagged_betas), 4)

        # delete_entry and consume_stock (binder remove) clean up entry tags cleanly.
        self.binder_apply(dict(op="delete_entry", entry_id=tagged_betas[0]["entry_id"]))
        self.call("binder", "remove", "Beta", "--qty", str(4 + (3 - tagged_betas[0]["qty"])))
        with closing(db.connect(self.paths.db)) as conn:
            remaining_entry_tags = db.rows(conn, "SELECT * FROM vault_tags WHERE entity_type='entry'")
            self.assertEqual(remaining_entry_tags, [])
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_deck_tags_cli_apply_friend_boundary_and_revision_isolation(self):
        self.seed_seeded_project()
        bid = self.call("binder", "create", "--name", "主卡本")["binder_id"]

        # Friend deck rejects tag edits via deck meta and deck apply.
        self.call("deck", "meta", "14", "--tag", "牌盒:友盒", error="FRIEND_DECK_READONLY")
        self.call("deck", "meta", "14", "--clear-tag-key", "牌盒", error="FRIEND_DECK_READONLY")
        self.deck_apply(
            dict(op="update_tags", deck_id="14", expected_revision="0" * 64, tags=["牌盒:友盒"]),
            error="FRIEND_DECK_READONLY",
        )
        self.deck_apply(
            dict(op="update_tags", deck_id="14", expected_revision="0" * 64, tags=[]),
            error="FRIEND_DECK_READONLY",
        )

        # Import a second owner deck with tags, and verify friend import rejects tags.
        deck_txt = self.base / "import_deck.txt"
        deck_txt.write_text("99 Forest\n\n1 Captain\n", encoding="utf-8")
        self.call("deck", "import", "--deck-id", "02", "--file", str(deck_txt), "--friend", "老王",
                  "--tag", "牌盒:红盒", error="FRIEND_DECK_READONLY")
        self.call("deck", "import", "--deck-id", "02", "--file", str(deck_txt), "--owner",
                  "--default-source", "unowned", "--title", "二号套牌",
                  "--tag", "牌盒：蓝盒 B", "--tag", "主力")
        self.assertEqual(self.call("deck", "show", "02")["deck"]["tags"], ["牌盒:蓝盒 B", "主力"])

        # Revision isolation check: editing deck 01 tags via deck meta & deck apply!
        binder_rev_before = self.call("binder", "list")["state_revision"]
        pool_rev_before = self.call("binder", "list")["deck_pool_revision"]
        deck01_rev_before = self.call("deck", "show", "01")["deck_edit_revision"]
        deck02_rev_before = self.call("deck", "show", "02")["deck_edit_revision"]

        # Tag-only deck meta mutation succeeds without other metadata flags!
        self.call("deck", "meta", "01", "--tag", "牌盒:红盒 A", "--tag", "位置：书架一层", "--tag", "高强")
        self.assertEqual(self.call("deck", "show", "01")["deck"]["tags"], ["牌盒:红盒 A", "位置:书架一层", "高强"])
        self.assertEqual(self.call("binder", "list")["state_revision"], binder_rev_before)
        self.assertNotEqual(self.call("binder", "list")["deck_pool_revision"], pool_rev_before)
        self.assertNotEqual(self.call("deck", "show", "01")["deck_edit_revision"], deck01_rev_before)
        self.assertEqual(self.call("deck", "show", "02")["deck_edit_revision"], deck02_rev_before)

        # deck apply op='update_tags' dry-run and live commit with tactics_stale=False.
        rev01 = self.call("deck", "show", "01")["deck_edit_revision"]
        before_tree = tree(self.repo)
        preview = self.deck_apply(
            dict(op="update_tags", deck_id="01", expected_revision=rev01,
                 tags=["牌盒:红盒 A", "位置：书架二层", "用途:自用"]),
            dry=True,
        )
        self.assertTrue(preview["dry_run"])
        self.assertFalse(preview["tactics_stale"])
        self.assertEqual(preview["summary"]["tags_before"], ["牌盒:红盒 A", "位置:书架一层", "高强"])
        self.assertEqual(preview["summary"]["tags_after"], ["牌盒:红盒 A", "位置:书架二层", "用途:自用"])
        self.assertIsNone(preview["deck_edit_revision"])
        self.assertIsNone(preview["binder_state_revision"])
        self.assertEqual(tree(self.repo), before_tree)

        applied = self.deck_apply(
            dict(op="update_tags", deck_id="01", expected_revision=rev01,
                 tags=["牌盒:红盒 A", "位置：书架二层", "用途:自用"], skip_enrich=True, reason="整理牌盒"),
        )
        self.assertFalse(applied["tactics_stale"])
        self.assertEqual(applied["summary"]["tags_after"], ["牌盒:红盒 A", "位置:书架二层", "用途:自用"])
        self.assertEqual(applied["binder_state_revision"], binder_rev_before)
        self.assertNotEqual(applied["deck_edit_revision"], rev01)
        self.assertEqual(self.call("deck", "show", "02")["deck_edit_revision"], deck02_rev_before)

        # Stale revision and invalid update_tags payloads rejected.
        self.deck_apply(
            dict(op="update_tags", deck_id="01", expected_revision=rev01, tags=[]),
            error="VAULT_CONFLICT",
        )
        for bad_payload in (
            dict(op="update_tags", deck_id="01", expected_revision=applied["deck_edit_revision"], tags="not-array"),
            dict(op="update_tags", deck_id="01", expected_revision=applied["deck_edit_revision"], tags=[], extra=1),
        ):
            self.deck_apply(bad_payload, error="INVALID_INPUT")

        # Updating binder tags changes binder state_revision & deck_edit_revision, NOT deck_pool_revision.
        pool_rev_mid = self.call("binder", "list")["deck_pool_revision"]
        self.call("binder", "update", bid, "--tag", "用途:自用")
        self.assertEqual(self.call("binder", "list")["deck_pool_revision"], pool_rev_mid)
        self.assertNotEqual(self.call("binder", "list")["state_revision"], binder_rev_before)
        self.assertNotEqual(self.call("deck", "show", "01")["deck_edit_revision"], applied["deck_edit_revision"])

        # Queries: deck list, viewer snapshot, binder show --decks, card lookup, and unowned slot binder_entries.
        beta_eid = self.call("card", "lookup", "Beta")["binder_entries"][0]["entry_id"]
        self.binder_apply(dict(op="update_entry", entry_id=beta_eid, tags=["品相:NM"]))
        deck_list_map = {d["deck_id"]: d["tags"] for d in self.call("deck", "list")}
        self.assertEqual(deck_list_map["01"], ["牌盒:红盒 A", "位置:书架二层", "用途:自用"])
        self.assertEqual(deck_list_map["14"], [])
        snap_map = {d["deck_id"]: d["tags"] for d in self.call("viewer", "snapshot")["decks"]}
        self.assertEqual(snap_map["01"], ["牌盒:红盒 A", "位置:书架二层", "用途:自用"])

        deck_pool_01 = [e for e in self.call("binder", "show", "--decks")["entries"] if e["deck_id"] == "01"]
        self.assertTrue(len(deck_pool_01) > 0)
        self.assertTrue(all(e["tags"] == [] and e["deck_tags"] == ["牌盒:红盒 A", "位置:书架二层", "用途:自用"]
                            for e in deck_pool_01))

        alpha_lookup = self.call("card", "lookup", "Alpha")
        self.assertEqual(alpha_lookup["deck_cards"][0]["deck_tags"], ["牌盒:红盒 A", "位置:书架二层", "用途:自用"])
        beta_lookup = self.call("card", "lookup", "Beta")
        self.assertEqual(beta_lookup["binder_entries"][0]["tags"], ["品相:NM"])

        # Add unowned Beta to deck 02 via swap and check deck show cards[].binder_entries[].tags.
        self.call("deck", "swap", "02", "--out", "1 Forest", "--in", "1 Beta", "--source", "unowned")
        d02_beta = next(c for c in self.call("deck", "show", "02")["cards"] if c["en_name"] == "Beta")
        self.assertEqual(d02_beta["binder_entries"][0]["tags"], ["品相:NM"])

        # deck copy defaults to [] tags even when copying a tagged owner deck!
        copy_default = self.call("deck", "copy", "01", "--owner", "--default-source", "unowned")["deck_id"]
        self.assertEqual(self.call("deck", "show", copy_default)["deck"]["tags"], [])
        copy_tagged = self.call("deck", "copy", "01", "--owner", "--default-source", "unowned",
                                "--tag", "牌盒:副本盒")["deck_id"]
        self.assertEqual(self.call("deck", "show", copy_tagged)["deck"]["tags"], ["牌盒:副本盒"])
        self.call("deck", "copy", "01", "--friend", "牌友甲", "--tag", "牌盒:禁", error="FRIEND_DECK_READONLY")

        # Owner -> friend release rejects simultaneous non-empty --tag, and auto-clears tags on normal release!
        self.call("deck", "meta", copy_tagged, "--friend", "牌友乙", "--release-to", "remove",
                  "--tag", "牌盒:禁", error="FRIEND_DECK_READONLY")
        self.assertEqual(self.call("deck", "show", copy_tagged)["deck"]["tags"], ["牌盒:副本盒"])

        release_res = self.call("deck", "meta", copy_tagged, "--friend", "牌友乙", "--release-to", "remove")
        self.assertEqual(self.call("deck", "show", copy_tagged)["deck"]["tags"], [])

        # Rollback restores the owner deck and its tags cleanly.
        self.call("rollback", release_res["backup_id"], "--sync")
        self.assertEqual(self.call("deck", "show", copy_tagged)["deck"]["tags"], ["牌盒:副本盒"])
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_conditional_markdown_projections_zero_drift_when_empty(self):
        self.seed_seeded_project()
        binder_md_path = self.paths.docs / "我的牌册.md"
        deck_md_path = self.paths.docs / "套牌" / "01 测试.md"
        overview_md_path = self.paths.docs / "套牌总览.md"
        txt_path = self.paths.repo / "01_test.txt"
        reg_path = self.paths.repo / "deck_lists.py"

        # Baseline untagged snapshots (pool-only, no named binders).
        pool_only_untagged = binder_md_path.read_text(encoding="utf-8")
        deck_untagged = deck_md_path.read_text(encoding="utf-8")
        overview_untagged = overview_md_path.read_text(encoding="utf-8")
        txt_untagged = txt_path.read_text(encoding="utf-8")
        reg_untagged = reg_path.read_text(encoding="utf-8")
        self.assertNotIn("- **标签**：", deck_untagged)
        self.assertNotIn("| 标签 |", pool_only_untagged)

        # 1) Pool-only (not named): tag Beta (in 绿色 bucket) -> only 绿色 bucket table adds "标签" column!
        beta_eid = self.call("card", "lookup", "Beta")["binder_entries"][0]["entry_id"]
        self.binder_apply(dict(op="update_entry", entry_id=beta_eid, tags=["品相:NM", "签名"]))
        pool_tagged_md = binder_md_path.read_text(encoding="utf-8")
        self.assertIn("| 数量 | 中文名 | 英文名 | 编号 | 标识色 | 费用/色组 | GC | 来源 | 备注 | 标签 |", pool_tagged_md)
        self.assertIn("`品相:NM` `签名`", pool_tagged_md)
        # Clear entry tags -> byte-for-byte identical to untagged pool-only projection!
        self.binder_apply(dict(op="update_entry", entry_id=beta_eid, tags=[]))
        self.assertEqual(binder_md_path.read_text(encoding="utf-8"), pool_only_untagged)

        # 2) Named binders: untagged directory has 5 columns; tagged directory inserts "标签" as 2nd column!
        b1 = self.call("binder", "create", "--name", "一号册", "--notes", "主册")["binder_id"]
        b2 = self.call("binder", "create", "--name", "二号册", "--tags-json", "[]")["binder_id"]
        self.binder_apply(
            dict(op="move_entry", entry_id=beta_eid, binder_id=b1, page=1, pocket=2),
            dict(op="add_entry", binder_id=None, en_name="Beta", qty=1),
        )
        named_untagged_md = binder_md_path.read_text(encoding="utf-8")
        self.assertIn("| 牌册 | 规格 | 格位占用 | 张数 | 备注 |", named_untagged_md)
        self.assertIn("一号册 P1-#2 ×2 / 未入册 ×1", named_untagged_md)

        self.call("binder", "update", b1, "--tag", "用途:交换", "--tag", "位置:书架二层")
        self.binder_apply(
            dict(op="update_entry", entry_id=beta_eid, tags=["品相:NM", "展示级"]),
            dict(op="add_entry", tmp_id="tmp_be_untagged_same_pocket", binder_id=b1, page=1, pocket=2, en_name="Beta", qty=1),
        )
        extra_eid = self.call("binder", "show", b1, "--by-id")["entries"][-1]["entry_id"]
        named_tagged_md = binder_md_path.read_text(encoding="utf-8")
        self.assertIn("| 牌册 | 标签 | 规格 | 格位占用 | 张数 | 备注 |", named_tagged_md)
        self.assertIn("| 一号册 | `用途:交换` `位置:书架二层` | 3×3，20 页 | 1/180 | 3 | 主册 |", named_tagged_md)
        self.assertIn("| 二号册 |  | 3×3，20 页 | 0/180 | 0 |  |", named_tagged_md)
        self.assertIn("| 未入册牌仓 |  | — | — |", named_tagged_md)
        # Tagged cell appends （品相:NM、展示级） while untagged entries in same pocket and pool have no parentheses!
        self.assertIn("一号册 P1-#2 ×2（品相:NM、展示级） / 一号册 P1-#2 ×1 / 未入册 ×1", named_tagged_md)

        # Clear binder & entry tags and remove extra copy -> exact named_untagged_md restored!
        self.call("binder", "update", b1, "--tags-json", "[]")
        self.binder_apply(
            dict(op="delete_entry", entry_id=extra_eid),
            dict(op="update_entry", entry_id=beta_eid, tags=[]),
        )
        self.assertEqual(binder_md_path.read_text(encoding="utf-8"), named_untagged_md)

        # 3) Deck note projection: appends - **标签**：... when non-empty; zero drift when cleared; overview/txt/py unchanged.
        overview_before_deck_tags = overview_md_path.read_text(encoding="utf-8")
        self.call("deck", "meta", "01", "--tag", "牌盒:红盒 A", "--tag", "位置:书架二层")
        deck_tagged_md = deck_md_path.read_text(encoding="utf-8")
        self.assertIn("- **标签**：`牌盒:红盒 A`、`位置:书架二层`", deck_tagged_md)
        self.assertEqual(overview_md_path.read_text(encoding="utf-8"), overview_before_deck_tags)
        self.assertEqual(txt_path.read_text(encoding="utf-8"), txt_untagged)
        self.assertEqual(reg_path.read_text(encoding="utf-8"), reg_untagged)

        self.call("deck", "meta", "01", "--tags-json", "[]")
        self.assertEqual(deck_md_path.read_text(encoding="utf-8"), deck_untagged)
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

        # Friend -> owner transition with simultaneous --tag attaches tags cleanly.
        self.call("deck", "meta", "14", "--owner", "--default-source", "unowned", "--tag", "牌盒:转正盒")
        self.assertEqual(self.call("deck", "show", "14")["deck"]["tags"], ["牌盒:转正盒"])
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_sql_constraints_and_audit_tag_invariants(self):
        self.seed_seeded_project()
        bid = self.call("binder", "create", "--name", "校验册")["binder_id"]
        eid = self.call("card", "lookup", "Beta")["binder_entries"][0]["entry_id"]

        # SQLite CHECK constraints reject malformed rows directly.
        with closing(db.connect(self.paths.db)) as conn:
            bad_rows = [
                dict(entity_type="card", entity_id="Beta", tag="闪", tag_key="", tag_value="闪", sort_order=0, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag="", tag_key="", tag_value="", sort_order=0, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag=" 空格 ", tag_key="", tag_value=" 空格 ", sort_order=0, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag="a" * 65, tag_key="", tag_value="a" * 65, sort_order=0, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag="位置:架", tag_key="", tag_value="架", sort_order=0, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag="位置:架", tag_key="位置", tag_value="", sort_order=0, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag="位置:架", tag_key="位置", tag_value="错", sort_order=0, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag="好", tag_key="", tag_value="好", sort_order=-1, created_at="t"),
                dict(entity_type="binder", entity_id=bid, tag="好", tag_key="", tag_value="好", sort_order=1.5, created_at="t"),
            ]
            for bad in bad_rows:
                with self.subTest(bad=bad), self.assertRaises(sqlite3.IntegrityError):
                    db.put(conn, "vault_tags", bad)

        # Invariant checks via validate_all / audit: ORPHAN_TAG, FRIEND_DECK_TAG, INVALID_TAG.
        def check_codes(setup_fn):
            with closing(db.connect(self.paths.db)) as conn:
                conn.execute("DELETE FROM vault_tags")
                setup_fn(conn)
                return {issue["code"] for issue in validate_all(conn)}

        # 1) ORPHAN_TAG across binder, entry, deck
        for etype, missing_id in (("binder", "bd_deadbeef"), ("entry", "be_deadbeef01"), ("deck", "99")):
            self.assertIn(
                "ORPHAN_TAG",
                check_codes(lambda c, t=etype, i=missing_id: db.put(
                    c, "vault_tags",
                    dict(entity_type=t, entity_id=i, tag="孤儿", tag_key="", tag_value="孤儿", sort_order=0, created_at="t"),
                )),
            )

        # 2) FRIEND_DECK_TAG on friend deck '14'
        self.assertIn(
            "FRIEND_DECK_TAG",
            check_codes(lambda c: db.put(
                c, "vault_tags",
                dict(entity_type="deck", entity_id="14", tag="牌友标签", tag_key="", tag_value="牌友标签", sort_order=0, created_at="t"),
            )),
        )

        # 3) INVALID_TAG cases: non-contiguous sort_order, duplicate casefold, duplicate SINGLE_VALUE_KEYS,
        #    fullwidth colon bypassing parse_tag, key > 24 chars, > 20 tags.
        invalid_scenarios = [
            # Non-zero starting sort_order
            lambda c: db.put(c, "vault_tags", dict(entity_type="binder", entity_id=bid, tag="主力", tag_key="", tag_value="主力", sort_order=1, created_at="t")),
            # Case-insensitive duplicate tag
            lambda c: (
                db.put(c, "vault_tags", dict(entity_type="binder", entity_id=bid, tag="EDH", tag_key="", tag_value="EDH", sort_order=0, created_at="t")),
                db.put(c, "vault_tags", dict(entity_type="binder", entity_id=bid, tag="edh", tag_key="", tag_value="edh", sort_order=1, created_at="t")),
            ),
            # Duplicate SINGLE_VALUE_KEYS ("位置")
            lambda c: (
                db.put(c, "vault_tags", dict(entity_type="deck", entity_id="01", tag="位置:A", tag_key="位置", tag_value="A", sort_order=0, created_at="t")),
                db.put(c, "vault_tags", dict(entity_type="deck", entity_id="01", tag="位置:B", tag_key="位置", tag_value="B", sort_order=1, created_at="t")),
            ),
            # Un-normalized fullwidth colon or colon tag stored with empty tag_key
            lambda c: db.put(c, "vault_tags", dict(entity_type="entry", entity_id=eid, tag="位置：书架", tag_key="", tag_value="位置：书架", sort_order=0, created_at="t")),
            lambda c: db.put(c, "vault_tags", dict(entity_type="entry", entity_id=eid, tag="位置:书架", tag_key="", tag_value="位置:书架", sort_order=0, created_at="t")),
            # Key length > 24
            lambda c: db.put(c, "vault_tags", dict(entity_type="entry", entity_id=eid, tag=f"{'k'*25}:v", tag_key="k" * 25, tag_value="v", sort_order=0, created_at="t")),
            # > 20 tags on one entity
            lambda c: [
                db.put(c, "vault_tags", dict(entity_type="binder", entity_id=bid, tag=f"t{i}", tag_key="", tag_value=f"t{i}", sort_order=i, created_at="t"))
                for i in range(21)
            ],
        ]
        for idx, scenario in enumerate(invalid_scenarios):
            with self.subTest(scenario=idx):
                self.assertIn("INVALID_TAG", check_codes(scenario))

        with closing(db.connect(self.paths.db)) as conn:
            conn.execute("DELETE FROM vault_tags")
        self.assertEqual(self.call("audit")["errors"], [])


if __name__ == "__main__":
    unittest.main()
