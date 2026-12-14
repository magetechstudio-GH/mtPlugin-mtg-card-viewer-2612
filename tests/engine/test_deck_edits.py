"""Whole-slot edit contracts against disposable project vaults."""
import io
import json
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from test_card_vault import seed_vault, tree
from card_vault import binders, cli, db, deck_edits, operations, printings

FIRST = dict(set_code="m21", collector_number="265", lang="en", finish="foil")
SECOND = dict(FIRST, collector_number="266")


class DeckEditTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.path = self.root / "data/vault.sqlite3"
        self.docs = self.root / "docs"
        self.repo = self.root / "repo"
        seed_vault(self.path, self.docs, self.repo)
        self.call("sync", "--force-overwrite")

    def call(self, *args, stdin="", error=None):
        output = io.StringIO()
        with redirect_stdout(output), patch.object(sys, "stdin", io.StringIO(stdin)):
            rc = cli.main(["--db", str(self.path), "--docs-dir", str(self.docs), "--repo-dir", str(self.repo),
                           "--json", "--agent", "test", "--reason", "默认原因", *args])
        reply = json.loads(output.getvalue())
        self.assertEqual((rc, reply["ok"]), (int(error is not None), error is None), reply)
        if error:
            self.assertEqual(reply["data"].get("error_code"), error, reply)
        return reply["data"]

    def show(self, did="01"):
        return self.call("deck", "show", did, "--by-id")

    def slot(self, name):
        return next(r for r in self.show()["cards"] if r["en_name"] == name)

    def edit(self, name="Alpha", *, error=None, dry=False, **kwargs):
        payload = dict(op="update_slot", deck_id="01", en_name=name, role="main")
        payload.update(kwargs)
        if "expected_revision" not in payload:
            payload["expected_revision"] = self.show()["deck_edit_revision"]
        result = self.call("deck", "apply", "--payload-stdin", *(["--dry-run"] if dry else []),
                           stdin=json.dumps(payload), error=error)
        if not error:
            self.assertEqual(result["previous_revision"], payload["expected_revision"])
            self.assertTrue(result["tactics_stale"])
            if not dry:
                self.assertEqual(result["deck_edit_revision"], self.show()["deck_edit_revision"])
                self.assertEqual(result["binder_state_revision"], self.call("binder", "list")["state_revision"])
                self.assertEqual(self.call("audit", "--check-projections")["errors"], [])
        return result

    def test_revision_scope_order_and_conflict(self):
        with closing(db.connect(self.path)) as conn:
            binders.create_binder(conn, "库存")
            printings.assign(conn, ("01", "main"), "Forest", FIRST, 1)
            printings.assign(conn, "proxy", "Ancient Tomb", SECOND, 1)
            revision = deck_edits.compute_deck_edit_revision(conn, "01")
            self.assertRegex(revision, "^[0-9a-f]{64}$")
            conn.execute("PRAGMA reverse_unordered_selects=ON")
            self.assertEqual(revision, deck_edits.compute_deck_edit_revision(conn, "01"))
            for table in ("decks", "deck_cards", "deck_card_printings", "cards", "card_printings",
                          "binders", "binder_entries", "binder_items", "idle_proxies", "in_transit_items",
                          "item_printings", "precon_maybe_items"):
                with self.subTest(table=table):
                    conn.execute("SAVEPOINT revision")
                    field = "note" if table == "deck_cards" else "updated_at"
                    conn.execute(f"UPDATE {table} SET {field}='changed'")
                    self.assertNotEqual(revision, deck_edits.compute_deck_edit_revision(conn, "01"))
                    conn.execute("ROLLBACK TO revision")
                    conn.execute("RELEASE revision")
            conn.execute("UPDATE decks SET updated_at='other' WHERE deck_id='14'")
            conn.execute("UPDATE deck_cards SET note='elsewhere' WHERE deck_id='14'")
            conn.execute("UPDATE audit_log SET reason='other'")
            conn.execute("UPDATE sync_state SET tx_id='other'")
            db.set_meta(conn, "extra", "other")
            db.put(conn, "in_transit_items", dict(en_name="Alpha", qty=1, status="arrived",
                                                 created_at="t", updated_at="t"))
            self.assertEqual(revision, deck_edits.compute_deck_edit_revision(conn, "01"))
        self.edit(expected_revision=revision, slot_note="有效")
        self.edit(expected_revision=revision, slot_note="过期", error="VAULT_CONFLICT")

    def test_validation_and_commander(self):
        for raw in ("{", "[]", "{}", '{"op":"swap"}'):
            self.call("deck", "apply", "--payload-stdin", stdin=raw, error="INVALID_INPUT")
        for bad in (dict(role="side"), dict(expected_revision="x" * 64), dict(slot_note="a\nb"),
                    dict(op="swap"), dict(op="transit_arrive", order_id=True), dict(en_name=None)):
            self.edit(error="INVALID_INPUT", **bad)
        self.edit(deck_id="00", error="DECK_NOT_FOUND")
        self.edit("Forest", deck_id="14", error="FRIEND_DECK_READONLY")
        self.edit("Captain", slot_note="错误角色", error="SLOT_NOT_FOUND")
        self.edit(printing=dict(FIRST, finish="wrong"), error="INVALID_PRINTING_ATTR")
        self.edit(status="proxy", source="new", out_dest="binder", error="INVALID_INPUT")
        self.edit(status="proxy", source="proxy_new", error="INVALID_INPUT")
        self.edit(status="unowned", source="unowned", out_dest="binder", printing=FIRST,
                  error="UNOWNED_DECK_PRINTING")
        data = self.edit("Captain", role="commander", slot_note="  主将备注 ", printing=dict(FIRST, set_code="M21"))
        self.assertEqual(data["normalized_payload"]["slot_note"], "主将备注")
        self.assertEqual(data["normalized_payload"]["printing"]["set_code"], "m21")
        self.assertEqual(self.slot("Captain")["note"], "主将备注")
        self.assertEqual(self.slot("Captain")["printings"][0]["qty"], 1)

    def test_replace_and_clear(self):
        for qty in (0, -1, True, 97, "1"):
            self.edit("Forest", printing=dict(FIRST, qty=qty), error="INVALID_PRINTING_QTY")
        self.edit("Forest", printing=FIRST)
        data = self.edit("Forest", printing=dict(SECOND, qty=2), slot_note="两张")
        change, = data["summary"]["printing_changes"]
        self.assertEqual(change["before"], [dict(FIRST, qty=96)])
        self.assertEqual(change["after"], [dict(SECOND, qty=2)])
        self.assertFalse(change["cleared"])
        data = self.edit("Forest", printing=None)
        self.assertTrue(data["summary"]["printing_changes"][0]["cleared"])
        self.assertEqual(self.slot("Forest")["printings"], [])
        self.assertEqual(self.slot("Forest")["note"], "两张")
        with closing(db.connect(self.path)) as conn:
            self.assertFalse(db.rows(conn, "SELECT * FROM card_printings"))

    def test_explicit_clear_on_status_change(self):
        with closing(db.connect(self.path)) as conn:
            operations.add_proxy(conn, "Alpha", 1)
            printings.assign(conn, "proxy", "Alpha", FIRST, 1)
        before = self.show()["deck_edit_revision"]
        args = dict(status="proxy", source="idle_proxy", out_dest="binder")
        self.edit(printing=None, error="INVALID_PRINTING_SPEC", **args)
        self.assertEqual(self.show()["deck_edit_revision"], before)
        self.edit(**args)
        self.assertEqual(self.slot("Alpha")["printings"][0]["collector_number"], "265")
        self.edit(status="unowned", source="unowned", out_dest="idle_proxy", printing=None)
        self.assertEqual(self.slot("Alpha")["printings"], [])

    def test_dry_run_and_last_binder_copy(self):
        with closing(db.connect(self.path)) as conn:
            bid = binders.create_binder(conn, "牌册")["binder_id"]
            binders.entries_add(conn, "Chrome Mox", 1, printing=FIRST, binder_id=bid, page=2, pocket=4)
            printings.assign(conn, ("01", "main"), "Chrome Mox", SECOND, 1)
        args = dict(status="genuine", source="binder", out_dest="remove", printing=FIRST)
        before = tree(self.root)
        preview = self.edit("Chrome Mox", dry=True, **args)
        self.assertIsNone(preview["deck_edit_revision"])
        self.assertIsNone(preview["binder_state_revision"])
        self.assertEqual(tree(self.root), before)
        result = self.edit("Chrome Mox", **args)
        move, = result["summary"]["binder_movements"]
        self.assertEqual((move["binder_id"], move["page"], move["pocket"], move["qty"]), (bid, 2, 4, 1))
        self.assertEqual(move["printing"], FIRST)
        with closing(db.connect(self.path)) as conn:
            for table in ("binder_entries", "binder_items", "item_printings"):
                self.assertFalse(db.rows(conn, f"SELECT * FROM {table} WHERE en_name='Chrome Mox'"))
            self.assertEqual(db.rows(conn, "SELECT collector_number FROM card_printings"), [{"collector_number": "265"}])

    def test_no_invented_source_printing(self):
        with closing(db.connect(self.path)) as conn:
            binders.entries_add(conn, "Chrome Mox", 1)
            operations.add_proxy(conn, "Alpha", 1)
            operations.order(conn, "Forest", 10)
        for marked in (False, True):
            if marked:
                with closing(db.connect(self.path)) as conn:
                    binders.entries_set_printing(conn, "Chrome Mox", SECOND, 1)
                    printings.assign(conn, "proxy", "Alpha", SECOND, 1)
                    printings.assign(conn, "transit", "Forest", SECOND, 10)
            for name, status, source, dest, required in (
                    ("Chrome Mox", "genuine", "binder", "idle_proxy", 1),
                    ("Alpha", "proxy", "idle_proxy", "binder", 1),
                    ("Forest", "in_transit", "in_transit", "binder", 10)):
                with self.subTest(marked=marked, source=source):
                    before = self.show()["deck_edit_revision"]
                    data = self.edit(name, status=status, source=source, out_dest=dest, printing=FIRST,
                                     error="PRINTING_STOCK_INSUFFICIENT")
                    self.assertEqual((data["available"], data["required"]), (0, required))
                    self.assertEqual(self.show()["deck_edit_revision"], before)

    def test_mixed_slot_roundtrip_with_unmarked_remainder(self):
        with closing(db.connect(self.path)) as conn:
            printings.assign(conn, ("01", "main"), "Forest", FIRST, 94)
            printings.assign(conn, ("01", "main"), "Forest", SECOND, 1)
        data = self.edit("Forest", status="unowned", source="unowned", out_dest="binder")
        self.assertEqual([r["qty"] for r in data["summary"]["binder_movements"]], [94, 1, 1])
        with closing(db.connect(self.path)) as conn:
            rows = db.rows(conn, "SELECT * FROM binder_entries WHERE en_name='Forest'")
            self.assertEqual({r["collector_number"]: r["qty"] for r in rows}, {"265": 94, "266": 1, None: 1})
            self.assertTrue(all(r["binder_id"] is None for r in rows))
        self.edit("Forest", status="genuine", source="binder", printing=FIRST, error="PRINTING_STOCK_INSUFFICIENT")
        self.edit("Forest", status="genuine", source="binder")
        self.assertEqual({r["collector_number"]: r["qty"] for r in self.slot("Forest")["printings"]},
                         {"265": 94, "266": 1})

    def test_binder_exact_attributes_and_partial_entry(self):
        with closing(db.connect(self.path)) as conn:
            for spec in (dict(FIRST, lang="fr"), dict(FIRST, finish="etched"), FIRST):
                binders.entries_add(conn, "Chrome Mox", 2, printing=spec)
        data = self.edit("Chrome Mox", status="genuine", source="binder", out_dest="idle_proxy", printing=FIRST)
        move, = data["summary"]["binder_movements"]
        self.assertEqual(move["printing"], FIRST)
        with closing(db.connect(self.path)) as conn:
            rows = binders.printing_groups(conn, "Chrome Mox")
            self.assertEqual({(r["lang"], r["finish"]): r["qty"] for r in rows},
                             {("fr", "foil"): 2, ("en", "etched"): 2, ("en", "foil"): 1})

    def test_proxy_full_distribution_and_new_stock(self):
        self.edit("Forest", status="proxy", source="proxy_new", out_dest="binder", printing=FIRST)
        with closing(db.connect(self.path)) as conn:
            printings.deduct(conn, ("01", "main"), "Forest", FIRST, 3)
            printings.assign(conn, ("01", "main"), "Forest", SECOND, 2)
        self.edit("Forest", status="genuine", source="new", out_dest="idle_proxy", printing=SECOND)
        self.edit("Forest", status="proxy", source="idle_proxy", out_dest="binder")
        self.assertEqual({r["collector_number"]: r["qty"] for r in self.slot("Forest")["printings"]},
                         {"265": 93, "266": 2})

    def test_proxy_exact_stock_before_total_capacity(self):
        with closing(db.connect(self.path)) as conn:
            operations.add_proxy(conn, "Forest", 1)
            conn.execute("DELETE FROM in_transit_items WHERE target_deck_id='01'")
            conn.execute("DELETE FROM deck_cards WHERE deck_id='01' AND role='main' AND en_name!='Forest'")
            conn.execute("UPDATE deck_cards SET qty=99 WHERE deck_id='01' AND en_name='Forest'")
        data = self.edit("Forest", status="proxy", source="idle_proxy", out_dest="binder",
                         printing=FIRST, error="PRINTING_STOCK_INSUFFICIENT")
        self.assertEqual((data["available"], data["required"]), (0, 99))

    def test_proxy_selection_and_return(self):
        args = dict(status="proxy", source="idle_proxy", out_dest="binder")
        self.edit(error="INVARIANT_VIOLATION", **args)
        with closing(db.connect(self.path)) as conn:
            operations.add_proxy(conn, "Alpha", 2)
            printings.assign(conn, "proxy", "Alpha", FIRST, 1)
        data = self.edit(error="AMBIGUOUS_PRINTING", **args)
        self.assertEqual((data["side"], data["qty"], len(data["candidates"])), ("source", 1, 2))
        data = self.edit(printing=FIRST, **args)
        self.assertEqual(data["summary"]["proxy_updates"][0]["qty_after"], 1)
        self.edit(status="genuine", source="binder", out_dest="idle_proxy")
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.capacity(conn, "proxy", "Alpha"), 2)
            self.assertEqual(printings.allocations(conn, "proxy", "Alpha")[0]["qty"], 1)

    def test_reason_comes_only_from_payload(self):
        args = dict(status="unowned", source="unowned", out_dest="remove")
        self.edit(error="REASON_REQUIRED", **args)
        for reason in (None, 1, " ", ""):
            self.edit(reason=reason, error="REASON_REQUIRED", **args)
        self.edit(reason="  已转赠  ", **args)
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(db.rows(conn, "SELECT DISTINCT reason FROM audit_log WHERE command='deck apply'"),
                             [dict(reason="已转赠")])

    def test_transit_reuse_and_new_then_arrive(self):
        with closing(db.connect(self.path)) as conn:
            operations.order(conn, "Forest", 20, note="第一批")
            printings.assign(conn, "transit", "Forest", FIRST, 20)
        data = self.edit("Forest", status="in_transit", source="in_transit", out_dest="binder", printing=FIRST)
        update, = data["summary"]["transit_updates"]
        self.assertEqual((update["action"], update["qty_before"], update["qty_after"], update["reused_qty"],
                          update["created_qty"], update["note"]), ("rebound", 20, 96, 20, 76, "第一批"))
        oid = update["order_id"]
        slot = self.slot("Forest")
        self.assertEqual(slot["transit_orders"], [dict(id=oid, qty=96, note="第一批")])
        self.assertEqual(slot["printings"][0]["qty"], 96)
        self.edit("Forest", op="transit_arrive", order_id=oid + 1, error="TRANSIT_MULTI_ORDER")
        data = self.edit("Forest", op="transit_arrive", order_id=oid, slot_note=" 已签收 ")
        self.assertEqual(data["summary"]["transit_updates"][0]["action"], "arrived")
        current = self.slot("Forest")
        self.assertEqual((current["physical_status"], current["note"]), ("genuine", "已签收"))
        self.assertEqual(current["printings"], slot["printings"])
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(db.one(conn, "SELECT status FROM in_transit_items WHERE id=?", (oid,))["status"], "arrived")
            self.assertEqual(printings.allocations(conn, "transit", "Forest"), [])

    def test_transit_split_merge_unbind_cancel(self):
        with closing(db.connect(self.path)) as conn:
            operations.order(conn, "Alpha", 3, note="同批")
            printings.assign(conn, "transit", "Alpha", FIRST, 3)
            for qty in (30, 66):
                operations.order(conn, "Forest", qty, note="同批")
        args = dict(status="in_transit", source="in_transit", out_dest="binder")
        data = self.edit(**args)
        split, target = data["summary"]["transit_updates"]
        self.assertEqual((split["action"], split["qty_before"], split["qty_after"]), ("split", 3, 2))
        self.assertEqual((target["action"], target["qty_before"], target["qty_after"],
                          target["reused_qty"], target["created_qty"]), ("created", 0, 1, 1, 0))
        self.edit(status="unowned", source="unowned", error="INVALID_INPUT")
        data = self.edit(status="unowned", source="unowned", out_dest="binder")
        self.assertEqual(data["summary"]["transit_updates"][0]["action"], "unbound")
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.allocations(conn, "transit", "Alpha")[0]["qty"], 3)
        data = self.edit("Forest", **args)
        target, merged = data["summary"]["transit_updates"]
        self.assertEqual((merged["action"], merged["qty_before"], merged["qty_after"]), ("merged", 66, 0))
        self.assertEqual((target["action"], target["reused_qty"], target["created_qty"]), ("rebound", 96, 0))
        data = self.edit("Forest", status="genuine", source="binder", out_dest="remove")
        self.assertEqual(data["summary"]["transit_updates"][0]["action"], "cancelled")

    def test_transit_mixed_printings_do_not_extend_to_new_copies(self):
        with closing(db.connect(self.path)) as conn:
            operations.order(conn, "Forest", 15)
            printings.assign(conn, "transit", "Forest", FIRST, 12)
            printings.assign(conn, "transit", "Forest", SECOND, 3)
        data = self.edit("Forest", status="in_transit", source="in_transit", out_dest="binder")
        change, = data["summary"]["transit_updates"]
        self.assertEqual((change["reused_qty"], change["created_qty"]), (15, 81))
        self.assertEqual({r["collector_number"]: r["qty"] for r in self.slot("Forest")["printings"]},
                         {"265": 12, "266": 3})
        self.edit("Forest", status="unowned", source="unowned", out_dest="binder")
        with closing(db.connect(self.path)) as conn:
            rows = printings.allocations(conn, "transit", "Forest")
            self.assertEqual({r["collector_number"]: r["qty"] for r in rows}, {"265": 12, "266": 3})
            self.assertEqual(printings.capacity(conn, "transit", "Forest"), 96)

    def test_new_transit_and_multiple_bound_orders(self):
        result = self.edit("Forest", status="in_transit", source="in_transit", out_dest="binder",
                           transit_note="新订单", printing=SECOND)
        update, = result["summary"]["transit_updates"]
        self.assertEqual((update["action"], update["reused_qty"], update["created_qty"]), ("created", 0, 96))
        with closing(db.connect(self.path)) as conn:
            conn.execute("UPDATE in_transit_items SET qty=95 WHERE en_name='Forest'")
            db.put(conn, "in_transit_items", dict(en_name="Forest", target_deck_id="01", qty=1,
                                                 created_at="t", updated_at="t"))
        orders = self.slot("Forest")["transit_orders"]
        self.assertEqual([r["qty"] for r in orders], [95, 1])
        self.edit("Forest", op="transit_arrive", order_id=orders[0]["id"], error="TRANSIT_MULTI_ORDER")
        self.assertEqual(self.slot("Forest")["transit_orders"], orders)

    def test_mixed_general_orders(self):
        with closing(db.connect(self.path)) as conn:
            operations.order(conn, "Alpha", 1, note="甲")
            operations.order(conn, "Alpha", 1, note="乙")
        args = dict(status="in_transit", source="in_transit", out_dest="binder")
        self.edit(error="TRANSIT_MULTI_ORDER", **args)
        with closing(db.connect(self.path)) as conn:
            conn.execute("UPDATE in_transit_items SET note='甲' WHERE en_name='Alpha'")
            printings.assign(conn, "transit", "Alpha", FIRST, 1)
            printings.assign(conn, "transit", "Alpha", SECOND, 1)
        self.edit(printing=FIRST, error="TRANSIT_MULTI_ORDER", **args)

    def test_partial_reuse_of_identical_notes_with_unmarked_copy(self):
        with closing(db.connect(self.path)) as conn:
            for _ in range(2):
                operations.order(conn, "Alpha", 1, note="同批")
            printings.assign(conn, "transit", "Alpha", FIRST, 1)
        before = self.show()["deck_edit_revision"]
        for extra in ({}, dict(printing=FIRST)):
            self.edit(status="in_transit", source="in_transit", out_dest="binder",
                      error="TRANSIT_MULTI_ORDER", **extra)
            self.assertEqual(self.show()["deck_edit_revision"], before)

    def test_full_reuse_of_mixed_general_orders(self):
        with closing(db.connect(self.path)) as conn:
            operations.order(conn, "Forest", 48, note="甲")
            operations.order(conn, "Forest", 48, note="乙")
            printings.assign(conn, "transit", "Forest", FIRST, 48)
        args = dict(status="in_transit", source="in_transit", out_dest="binder")
        self.edit("Forest", error="TRANSIT_MULTI_ORDER", **args)
        with closing(db.connect(self.path)) as conn:
            conn.execute("UPDATE in_transit_items SET note='甲' WHERE en_name='Forest'")
        error = self.edit("Forest", printing=FIRST, error="PRINTING_STOCK_INSUFFICIENT", **args)
        self.assertEqual((error["available"], error["required"]), (48, 96))
        result = self.edit("Forest", **args)
        self.assertEqual(result["summary"]["incoming"][0]["printings"], [dict(FIRST, qty=48)])
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.allocations(conn, "transit", "Forest"), [])

    def test_full_reuse_with_different_notes_and_uniform_printing(self):
        with closing(db.connect(self.path)) as conn:
            for note in ("甲", "乙"):
                operations.order(conn, "Forest", 48, note=note)
            printings.assign(conn, "transit", "Forest", FIRST, 96)
        self.edit("Forest", status="in_transit", source="in_transit", out_dest="binder", printing=FIRST)
        order, = self.slot("Forest")["transit_orders"]
        self.assertEqual(order["qty"], 96)
        self.assertIn("甲", order["note"])
        self.assertIn("乙", order["note"])

    def test_general_printings_are_independent_of_bound_printings(self):
        with closing(db.connect(self.path)) as conn:
            db.put(conn, "decks", dict(deck_id="02", title="另一个套牌", short_name="另一个",
                                       note_filename="02.md", repo_txt_file="02.txt", author="本人",
                                       is_owner_deck=1, binder_section_order=2, updated_at="t"))
            db.put(conn, "deck_cards", dict(deck_id="02", en_name="Alpha", role="main", qty=1,
                                            physical_status="in_transit"))
            db.put(conn, "deck_cards", dict(deck_id="02", en_name="Captain", role="commander", qty=1))
            db.put(conn, "deck_cards", dict(deck_id="02", en_name="Forest", role="main", qty=98))
            operations.order(conn, "Alpha", 1, "02")
            printings.assign(conn, ("02", "main"), "Alpha", FIRST, 1)
            operations.order(conn, "Alpha", 1)
            printings.assign(conn, "transit", "Alpha", FIRST, 1)
        result = self.edit(status="in_transit", source="in_transit", out_dest="binder", printing=FIRST)
        self.assertEqual(result["summary"]["transit_updates"][0]["reused_qty"], 1)
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.allocations(conn, "transit", "Alpha"), [])
            for did in ("01", "02"):
                self.assertEqual(deck_edits._allocations(conn, (did, "main"), "Alpha"), [dict(FIRST, qty=1)])

    def test_external_drift(self):
        path = self.docs / "套牌/01 测试.md"
        path.write_text(path.read_text() + "\n人工更新\n")
        before = tree(self.root)
        self.edit(slot_note="变动", error="EXTERNAL_DRIFT")
        self.assertEqual(tree(self.root), before)

    def test_v4_is_read_only(self):
        legacy = self.path.with_name("v4.sqlite3")
        with closing(db.connect(legacy)) as conn:
            conn.executescript(db.V4_SCHEMA)
            conn.execute("ATTACH DATABASE ? AS fixture", (str(self.path),))
            conn.execute("PRAGMA foreign_keys=OFF")
            for table in db.V4_TABLES:
                conn.execute(f"INSERT INTO main.{table} SELECT * FROM fixture.{table}")
            db.set_meta(conn, "schema_version", "4")
        legacy.replace(self.path)
        before = tree(self.root)
        data = self.show()
        self.assertTrue(data["migration_required"])
        self.assertIsNone(data["deck_edit_revision"])
        self.edit(expected_revision="0" * 64, slot_note="旧库", error="SCHEMA_MIGRATION_REQUIRED")
        self.assertEqual(tree(self.root), before)
