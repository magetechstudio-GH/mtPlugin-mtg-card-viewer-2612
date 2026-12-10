"""Project-only acceptance tests. All databases, lock files and documents are temporary."""
import ast
import hashlib
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from test_card_vault import ROOT, tree
from card_vault import cli, db, deck_input, projections
from card_vault.config import CONFIG_NAME, DEFAULT_CONFIG, Paths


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
        config.write_text(json.dumps(dict(DEFAULT_CONFIG, engine_min_version="5")))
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
                db.set_meta(conn, key, "4" if key == "schema_version" else "logical")

    def test_init_conflicts_and_empty_vault(self):
        for name in ("deck_lists.py", "vault", "01_x.txt", "dk_abcdef12_x.txt"):
            path = self.repo/name
            if name == "vault":
                path.mkdir()
            else:
                path.write_text("original")
            self.call("init", "--force-overwrite", ok=False)
            self.assertTrue(path.exists())
            self.assertFalse(self.database.exists())
            path.rmdir() if path.is_dir() else path.unlink()
        ignore = self.repo/".gitignore"
        ignore.write_text("user\n")
        self.assertEqual(len(self.call("init")["data"]["gitignore_recommended"]), 4)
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
        self.call("init")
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
        self.audit()

    def test_v3_migration_preserves_slot_identity_and_checks_backup_ddl(self):
        self.call("init")
        did = self.import_deck("--owner")["data"]["deck_id"]
        with closing(db.connect(self.database)) as conn:
            # A v1-origin table acquired collector_number after note via ALTER TABLE.
            conn.execute("ALTER TABLE deck_cards RENAME TO fixture_slots")
            conn.execute(f"CREATE TABLE deck_cards {db.DECK_CARDS_DEFINITION}".replace("'unowned', ", "").replace(
                "    collector_number TEXT NOT NULL DEFAULT '',\n", ""))
            conn.execute("ALTER TABLE deck_cards ADD COLUMN collector_number TEXT NOT NULL DEFAULT ''")
            cols = ", ".join(r[1] for r in conn.execute("PRAGMA table_info(deck_cards)"))
            conn.execute(f"INSERT INTO deck_cards(rowid, {cols}) SELECT rowid * 3, {cols} FROM fixture_slots")
            conn.execute("DROP TABLE fixture_slots")
            conn.execute("UPDATE deck_cards SET note='旧备注', collector_number='007'")
            db.set_meta(conn, "schema_version", "3")
            query = "SELECT rowid, en_name, qty, physical_status, collector_number, note FROM deck_cards ORDER BY rowid"
            before = list(conn.execute(query))
            conn.execute("BEGIN IMMEDIATE")
            self.assertTrue(db.ensure_schema(conn)["v4"])
            self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
            self.assertFalse(db.ensure_schema(conn)["v4"])
            self.assertEqual(list(conn.execute(query)), before)
            conn.rollback()
            self.assertEqual(db.assert_schema_lineage(conn), "3")

        self.call("deck", "set-slot", did, "Forest", "--status", "unowned", "--dry-run")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(db.meta(conn, "schema_version"), "3")
            self.assertEqual(list(conn.execute(query)), before)
        backup_id = self.call("binder", "add", "Forest")["data"]["backup_id"]
        folder = self.database.parent/"backups"/backup_id
        with closing(db.connect(self.database)) as main:
            self.assertEqual(db.assert_schema_lineage(main), "4")
            self.assertEqual(list(main.execute(query)), before)
            with closing(db.connect(folder/"vault.sqlite3")) as saved:
                self.assertEqual(db.assert_schema_lineage(saved), "3")
                db.set_meta(saved, "schema_version", "4")
            with self.assertRaisesRegex(db.VaultError, "SCHEMA_COLLISION"):
                cli.restore(main, folder)
            self.assertEqual(list(main.execute(query)), before)

    def test_planned_deck_import_notes_and_inventory(self):
        self.call("init")
        notes = self.base/"slot-notes.json"
        args = ("--owner", "--default-source", "unowned", "--slot-notes-json", notes)
        for invalid in ([], {"Forest": 1}, {"Front": "a", "Front // Back": "b"}, {"Absent": "x"}):
            notes.write_text(json.dumps(invalid))
            self.import_deck(*args, ok=False)
        notes.write_text('{"Forest":"a","Forest":"b"}')
        self.assertIn("重复", str(self.import_deck(*args, ok=False)["errors"]))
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
        self.call("deck", "set-slot", did, "Forest", "--status", "genuine", "--source", "new")
        self.assertIn("、在用：", binder.read_text())
        self.assertIn("｜3 张未持有", binder.read_text())
        self.call("deck", "set-slot", did, "Forest", "--status", "unowned")
        self.call("deck", "set-slot", did, "Front", "--status", "unowned", "--note", "  待购  ")
        self.call("transit", "add", "Front", "--deck-id", did, "--notes", "订单备注")
        lookup = self.call("card", "lookup", "Front")["data"]
        self.assertEqual(lookup["deck_cards"][0]["note"], "待购")
        self.assertEqual(lookup["in_transit_items"][0]["note"], "订单备注")
        self.call("transit", "cancel", "Front", "--source", "unowned")
        swap = ("deck", "swap", did, "--out", "Sol Ring", "--in-spec",
                json.dumps([{"name": "Planned Artifact", "source": "unowned", "category": "神器"}]))
        self.assertIn("不能流向", str(self.call(*swap, "--out-dest", "binder", ok=False)["errors"]))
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

    def test_schema_v2_to_v4_migration_readonly_and_rollback(self):
        self.call("init")
        did = self.import_deck("--owner", "--title", "测试 (森)")["data"]["deck_id"]
        # Simulate a legacy schema v2 database on disk with the old column name and bootstrapped_at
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

        # First write command upgrades disk DB to v4 with zero phantom deck updates in audit_log
        write_res = self.call("binder", "add", "Forest", "--qty", "1")
        tx_id = write_res["tx_id"]
        backup_id = write_res["data"]["backup_id"]
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(db.meta(conn, "schema_version"), "4")
            self.assertTrue(db.meta(conn, "initialized_at"))
            cols = {r["name"] for r in db.rows(conn, "PRAGMA table_info(decks)")}
            self.assertIn("note_filename", cols)
            self.assertNotIn(legacy_col, cols)
            deck_logs = db.rows(conn, "SELECT * FROM audit_log WHERE tx_id=? AND entity_type='decks'", (tx_id,))
            self.assertEqual(deck_logs, [])

        # Rollback to the pre-upgrade v2 backup must map legacy column and re-ensure schema v4
        self.call("rollback", backup_id, "--sync")
        with closing(db.connect(self.database)) as conn:
            self.assertEqual(db.meta(conn, "schema_version"), "4")
            self.assertEqual(db.rows(conn, "SELECT note_filename FROM decks")[0]["note_filename"], f"{did}_测试 (森).md")
        self.assertFalse(self.call("inventory", "search", "--scope", "binder")["data"])
        self.audit()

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
        def fetch(names):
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

    def test_first_publication_failure_can_retry(self):
        real_replace = os.replace
        def fail(src, dest):
            if dest == self.database:
                raise PermissionError("模拟首次数据库发布失败")
            return real_replace(src, dest)
        with patch.object(os, "replace", fail):
            self.call("init", ok=False)
        for path in (self.database, self.repo/CONFIG_NAME, self.repo/"deck_lists.py", self.repo/"vault"):
            self.assertFalse(path.exists(), path)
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

    def test_populated_extra_column_refuses_read_and_restore_before_delete(self):
        self.call("init")
        self.import_deck("--owner")
        backup_id = self.call("binder", "add", "Forest")["data"]["backup_id"]
        db_path = self.database
        folder = db_path.parent/"backups"/backup_id
        saved = folder/"vault.sqlite3"
        with closing(db.connect(saved)) as backup:
            backup.execute("ALTER TABLE deck_cards ADD COLUMN edition TEXT")
            count = backup.execute("UPDATE deck_cards SET edition='archived'").rowcount
            self.assertGreater(count, 0)
            for version in ("1", "2", "3", "4"):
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
            cli.db.initialize(conn)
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

        # Authentic v3 with sqlite_sequence and sqlite_stat1 must remain valid.
        with closing(db.connect(self.database)) as conn:
            db.set_meta(conn, "schema_version", "3")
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
        with closing(db.connect(bad_backup / "vault.sqlite3")) as saved_conn:
            saved_conn.execute(extra_ddl[0])
        err = self.call("rollback", bad_backup.name, ok=False)
        self.assertEqual(err["data"]["error_code"], "SCHEMA_COLLISION", err)
        self.assertEqual(err["data"]["extra_tables"], ["card_printings"], err)
        self.audit()
