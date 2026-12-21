"""Slot edit and swap contracts against disposable project vaults."""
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


def outgoing(name="Alpha", qty=1, dest="binder", **fields):
    return dict(en_name=name, qty=qty, out_dest=dest, **fields)


def incoming(name="Beta", qty=1, source="binder", **fields):
    return dict(en_name=name, qty=qty, source=source, **fields)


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
        return self.apply(payload, error=error, dry=dry)

    def swap(self, out, into, *, error=None, dry=False, **kwargs):
        payload = dict(op="swap", deck_id="01", outgoing=out, incoming=into)
        payload.update(kwargs)
        result = self.apply(payload, error=error, dry=dry)
        if not error:
            self.assertEqual((result["deck_id"], result["op"]), ("01", "swap"))
            self.assertEqual(set(result["summary"]), {"outgoing", "incoming", "binder_movements",
                                                      "transit_updates", "proxy_updates", "printing_changes"})
        return result

    def apply(self, payload, *, error=None, dry=False):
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

    def test_swap_binder_preview_and_commit(self):
        with closing(db.connect(self.path)) as conn:
            bid = binders.create_binder(conn, "现货")["binder_id"]
            binders.entries_add(conn, "Beta", 1, printing=FIRST, binder_id=bid, page=3, pocket=5)
            printings.assign(conn, ("01", "main"), "Alpha", SECOND, 1)
        before = tree(self.root)
        preview = self.swap([outgoing()], [incoming("  beta ", printing=dict(FIRST, set_code="M21"),
                                                   slot_note="  已核对  ")], dry=True)
        self.assertIsNone(preview["deck_edit_revision"])
        self.assertIsNone(preview["binder_state_revision"])
        self.assertEqual(tree(self.root), before)
        frozen = preview["normalized_payload"]
        self.assertEqual(frozen["incoming"], [incoming(printing=dict(FIRST, qty=1), note="已核对", role="main")])
        result = self.apply(frozen)
        self.assertEqual(result["normalized_payload"], frozen)
        returned, taken = result["summary"]["binder_movements"]
        self.assertEqual((returned["action"], returned["binder_id"], returned["printing"]), ("return", None, SECOND))
        self.assertEqual((taken["action"], taken["binder_id"], taken["page"], taken["pocket"], taken["printing"]),
                         ("take", bid, 3, 5, FIRST))
        self.assertEqual(self.slot("Beta")["note"], "已核对")
        with closing(db.connect(self.path)) as conn:
            row = db.one(conn, "SELECT * FROM binder_entries WHERE en_name='Alpha'")
            self.assertEqual((row["binder_id"], row["collector_number"], row["qty"]), (None, "266", 1))
            self.assertEqual(printings.capacity(conn, "binder", "Beta"), 2)
            self.assertFalse(db.rows(conn, "SELECT * FROM binder_entries WHERE binder_id=?", (bid,)))
        self.apply(frozen, error="VAULT_CONFLICT")

    def test_swap_multiple_sources_and_destinations(self):
        with closing(db.connect(self.path)) as conn:
            printings.assign(conn, "proxy", "Ancient Tomb", FIRST, 1)
            printings.assign(conn, ("01", "main"), "Chrome Mox", SECOND, 1)
        out = [outgoing("Chrome Mox", dest="idle_proxy"), outgoing("Darksteel Mutation"), outgoing("Forest", 2)]
        into = [incoming("Ancient Tomb", source="idle_proxy", printing=FIRST), incoming(),
                incoming("Academy Ruins"), incoming("Maybe", source="unowned")]
        self.swap(out, [dict(into[0], printing=SECOND), *into[1:]], error="PRINTING_STOCK_INSUFFICIENT")
        data = self.swap(out, into)["summary"]
        self.assertEqual([r["qty"] for r in data["outgoing"]], [1, 1, 2])
        self.assertEqual([r["qty"] for r in data["incoming"]], [1, 1, 1, 1])
        self.assertEqual(data["transit_updates"][0]["action"], "unbound")
        self.assertEqual({r["en_name"]: r["qty_after"] for r in data["proxy_updates"]},
                         {"Chrome Mox": 1, "Ancient Tomb": 0})
        self.assertEqual(self.slot("Ancient Tomb")["printings"][0]["collector_number"], "265")
        self.assertEqual(self.slot("Maybe")["physical_status"], "unowned")
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(deck_edits._allocations(conn, "proxy", "Chrome Mox"), [dict(SECOND, qty=1)])
            self.assertEqual(printings.capacity(conn, "binder", "Forest"), 2)
            self.assertEqual(printings.capacity(conn, "binder", "Beta"), 1)

    def test_swap_structure(self):
        for out, into, code in (
                ([], [incoming()], "INVALID_INPUT"),
                ([outgoing()], [incoming()] * 101, "INVALID_INPUT"),
                ([outgoing()] * 101, [incoming()], "INVALID_INPUT"),
                ([outgoing()], [], "INVALID_INPUT"),
                ([outgoing()], [incoming(qty=2)], "SWAP_QTY_MISMATCH"),
                ([outgoing("Captain", role="commander")], [incoming()], "COMMANDER_EDIT_UNSUPPORTED"),
                ([outgoing()], [incoming(role="commander")], "COMMANDER_EDIT_UNSUPPORTED"),
                ([outgoing()], [incoming(source="deck:14")], "CROSS_DECK_UNSUPPORTED"),
                ([outgoing(), outgoing(" alpha / Back ")], [incoming(qty=2)], "DUPLICATE_SWAP_ENTRY"),
                ([outgoing("Forest", 2)], [incoming(), incoming("BETA")], "DUPLICATE_SWAP_ENTRY"),
                ([outgoing("Captain")], [incoming()], "SLOT_NOT_FOUND"),
                ([outgoing(qty=2)], [incoming(qty=2)], "INVALID_INPUT"),
                ([outgoing(dest="idle_proxy")], [incoming()], "INVALID_INPUT"),
                ([outgoing(qty=True)], [incoming()], "INVALID_INPUT"),
                ([outgoing(role="side")], [incoming()], "INVALID_INPUT"),
                ([outgoing()], [incoming(source="unowned", printing=FIRST)], "UNOWNED_DECK_PRINTING"),
                ([outgoing("Forest", 2)], [incoming(qty=2, printing=dict(FIRST, qty=1))], "INVALID_PRINTING_QTY")):
            with self.subTest(out=out, into=into):
                self.swap(out, into, error=code)
        for item in (None, {}, incoming(" "), incoming(qty=0), incoming(source="other"), incoming(note="a\nb"),
                     incoming(slot_note=10), incoming(transit_note={}), incoming(category="主将"), incoming(category="X")):
            with self.subTest(item=item):
                self.swap([outgoing()], [item], error="INVALID_INPUT")
        self.swap([outgoing()], [incoming()], deck_id="14", error="FRIEND_DECK_READONLY")

    def test_swap_alias_ambiguity_on_both_sides(self):
        with closing(db.connect(self.path)) as conn:
            binders.upsert_card(conn, dict(en_name="Alpha // Back", primary_category="生物"))
        before = tree(self.root)
        for out, into in ((outgoing("Alpha"), incoming()), (outgoing("Forest"), incoming("ALPHA  /  Back"))):
            error = self.swap([out], [into], error="AMBIGUOUS_CARD_ALIAS")
            self.assertEqual(error["candidates"], ["Alpha", "Alpha // Back"])
        self.assertEqual(tree(self.root), before)

    def test_swap_unrelated_retained_main_aliases(self):
        with closing(db.connect(self.path)) as conn:
            binders.upsert_card(conn, dict(en_name="Alpha // Back", primary_category="生物"))
            conn.execute("UPDATE deck_cards SET en_name='Alpha // Back' WHERE deck_id='01' AND en_name='Chrome Mox'")
        before = tree(self.root)
        error = self.swap([outgoing("Forest")], [incoming()], error="AMBIGUOUS_CARD_ALIAS")
        self.assertEqual(error["candidates"], ["Alpha", "Alpha // Back"])
        self.assertEqual(tree(self.root), before)

    def test_swap_unrelated_commander_alias_in_catalog(self):
        with closing(db.connect(self.path)) as conn:
            binders.upsert_card(conn, dict(en_name="Captain // Back", primary_category="生物"))
        error = self.swap([outgoing()], [incoming()], error="AMBIGUOUS_CARD_ALIAS")
        self.assertEqual(error["en_name"], "Captain")
        self.assertEqual(error["candidates"], ["Captain", "Captain // Back"])

    def test_swap_singleton_including_retained_aliases_and_commander(self):
        before = tree(self.root)
        for name, expected in (("Alpha", "Alpha"), ("ALPHA / Back", "Alpha"), ("Captain // Back", "Captain")):
            data = self.swap([outgoing("Forest")], [incoming(name, source="new")],
                             upsert_cards=[dict(en_name=name, primary_category="生物")], error="INVARIANT_VIOLATION")
            self.assertIn(dict(code="SINGLETON", deck_id="01", en_name=expected, qty=2), data["issues"])
        self.assertEqual(tree(self.root), before)

    def test_swap_register_and_resolve_full_name(self):
        card = dict(en_name="Front / Back", zh_name="正面", primary_category="生物", is_mdfc=1,
                    mana_cost="{G}", color_identity="G")
        result = self.swap([outgoing()], [incoming("front", source="new")], upsert_cards=[card], skip_enrich=True)
        payload = result["normalized_payload"]
        self.assertEqual(payload["incoming"][0]["en_name"], "Front // Back")
        self.assertEqual(payload["upsert_cards"], [dict(card, en_name="Front // Back")])
        with closing(db.connect(self.path)) as conn:
            row = db.one(conn, "SELECT * FROM cards WHERE en_name='Front // Back'")
            self.assertEqual((row["zh_name"], row["primary_category"], row["is_mdfc"]), ("正面", "生物", 1))
        self.swap([outgoing("FRONT")], [incoming("Alpha")])
        self.swap([outgoing("Forest")], [incoming("front", source="new")],
                  upsert_cards=[dict(en_name="Front // Different")], error="INVALID_INPUT")
        preview = self.swap([outgoing("Forest")], [incoming("front", source="new")],
                            upsert_cards=[dict(en_name="front", zh_name="覆盖")], dry=True)
        self.assertEqual(preview["normalized_payload"]["incoming"][0]["en_name"], "Front // Back")

    def test_swap_existing_cards_missing_categories(self):
        with closing(db.connect(self.path)) as conn:
            for name in ("First", "Second"):
                binders.upsert_card(conn, dict(en_name=name))
        before = tree(self.root)
        into = [incoming(name, source="new") for name in ("First", "Second")]
        error = self.swap([outgoing("Forest", 2)], into, error="CATEGORY_REQUIRED")
        self.assertEqual(error["cards"], ["First", "Second"])
        self.assertEqual(tree(self.root), before)
        self.swap([outgoing("Forest", 2)], [dict(item, category="生物") for item in into], dry=True)

    def test_swap_rejects_incoming_allocations(self):
        self.swap([outgoing()], [incoming(printing_allocations=[dict(FIRST, qty=1)])],
                  error="INVALID_PRINTING_SPEC")

    def test_swap_category_batch_and_metadata_validation(self):
        before = tree(self.root)
        data = self.swap([outgoing("Forest", 3)], [incoming(n, source="new") for n in ("Z", "A", "z")],
                         upsert_cards=[dict(en_name="Z // Q")], error="CATEGORY_REQUIRED")
        self.assertEqual(data["cards"], ["Z // Q", "A"])
        for raw in (None, [None], [dict(en_name="Alpha")], [dict(en_name="Beta", is_game_changer=1)],
                    [dict(en_name="Beta", zh_name=1)], [dict(en_name="Beta", is_mdfc=True)],
                    [dict(en_name="Beta", color_identity="GG")], [dict(en_name="Beta", binder_bucket="X")],
                    [dict(en_name="Beta", scryfall_uri="https://example.test/")], [dict(en_name="Beta", cmc=1)],
                    [dict(en_name="Beta", primary_category="无效")], [dict(en_name="Beta", type_line="Creature")],
                    [dict(en_name="Beta", note_section_label="生物")]):
            with self.subTest(raw=raw):
                self.swap([outgoing()], [incoming()], upsert_cards=raw, skip_enrich=True, error="INVALID_INPUT")
        self.assertEqual(tree(self.root), before)
        with closing(db.connect(self.path)) as conn:
            original = db.one(conn, "SELECT * FROM cards WHERE en_name='Beta'")
        self.swap([outgoing("Forest", 2)], [incoming("Beta / Back"), incoming("Fresh", source="new", category="神器")],
                  upsert_cards=[dict(en_name="Beta // Back", zh_name="覆盖", primary_category="神器")])
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(db.one(conn, "SELECT * FROM cards WHERE en_name='Beta'"), original)
            self.assertFalse(db.one(conn, "SELECT * FROM cards WHERE en_name='Beta // Back'"))
            self.assertEqual(db.one(conn, "SELECT primary_category FROM cards WHERE en_name='Fresh'"),
                             dict(primary_category="神器"))

    def test_swap_whole_mixed_slot(self):
        with closing(db.connect(self.path)) as conn:
            printings.assign(conn, ("01", "main"), "Forest", FIRST, 94)
            printings.assign(conn, ("01", "main"), "Forest", SECOND, 1)
        into = [incoming("Island", 96, "new", category="地牌")]
        before = tree(self.root)
        self.swap([outgoing("Forest", 96, printing=FIRST)], into, error="INVALID_PRINTING_SPEC")
        self.assertEqual(tree(self.root), before)
        allocations = [dict(SECOND, qty=1), dict(unassigned=True, qty=1), dict(FIRST, qty=94)]
        self.swap([outgoing("Forest", 96, printing_allocations=allocations)], into, dry=True)
        summary = self.swap([outgoing("Forest", 96)], into)["summary"]
        self.assertTrue(summary["printing_changes"][0]["cleared"])
        with closing(db.connect(self.path)) as conn:
            rows = db.rows(conn, "SELECT * FROM binder_entries WHERE en_name='Forest'")
            self.assertTrue(all(r["binder_id"] is None for r in rows))
            self.assertEqual({r["collector_number"]: r["qty"] for r in rows}, {"265": 94, "266": 1, None: 1})
            self.assertEqual(printings.capacity(conn, "binder", "Forest"), 96)

    def test_swap_partial_mixed_slot(self):
        third = dict(FIRST, lang="fr")
        with closing(db.connect(self.path)) as conn:
            for spec in (FIRST, SECOND, third):
                printings.assign(conn, ("01", "main"), "Forest", spec, 1)
        into = [incoming("Island", 2, "new", category="地牌")]
        data = self.swap([outgoing("Forest", 2)], into, error="AMBIGUOUS_PRINTING")
        self.assertEqual((data["side"], data["en_name"], data["qty"]), ("outgoing", "Forest", 2))
        self.assertCountEqual(data["candidates"], [dict(r, available=1) for r in (FIRST, SECOND, third)] +
                              [dict(unassigned=True, available=93)])
        one = dict(FIRST, qty=1)
        unmarked = dict(unassigned=True, qty=1)
        for fields, code in (
                (dict(printing=FIRST, printing_allocations=[one, unmarked]), "INVALID_PRINTING_SPEC"),
                (dict(printing_allocations=[one, dict(one, set_code="M21")]), "INVALID_PRINTING_SPEC"),
                (dict(printing_allocations=[unmarked, unmarked]), "INVALID_PRINTING_SPEC"),
                (dict(printing_allocations=[dict(one, qty=True)]), "INVALID_PRINTING_QTY"),
                (dict(printing_allocations=[one]), "INVALID_PRINTING_QTY"),
                (dict(printing=FIRST), "PRINTING_STOCK_INSUFFICIENT")):
            with self.subTest(fields=fields):
                self.swap([outgoing("Forest", 2, **fields)], into, error=code)
        self.swap([outgoing("Forest", 94, printing_allocations=[dict(unmarked, qty=94)])],
                  [incoming("Island", 94, "new", category="地牌")], error="PRINTING_STOCK_INSUFFICIENT")
        self.swap([outgoing("Forest", 2, printing_allocations=[one, dict(third, qty=1)])], into)
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(deck_edits._allocations(conn, ("01", "main"), "Forest"), [dict(SECOND, qty=1)])
            self.assertCountEqual(deck_edits._allocations(conn, "binder", "Forest"), [one, dict(third, qty=1)])
        self.swap([outgoing("Forest", 2, printing_allocations=[dict(SECOND, qty=1), unmarked])], into)
        self.assertEqual((self.slot("Forest")["qty"], self.slot("Forest")["printings"]), (92, []))
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.capacity(conn, "binder", "Forest"), 4)
            self.assertCountEqual(deck_edits._allocations(conn, "binder", "Forest"),
                                  [dict(r, qty=1) for r in (FIRST, SECOND, third)])
            self.assertEqual(db.one(conn, "SELECT qty FROM binder_entries WHERE set_code IS NULL AND en_name='Forest'"),
                             dict(qty=1))

    def test_swap_same_card_reacquire_and_change_status(self):
        self.edit(printing=FIRST)
        result = self.swap([outgoing(printing=FIRST)], [incoming("Alpha", printing=FIRST)])
        returned, taken = result["summary"]["binder_movements"]
        self.assertEqual((returned["entry_id"], returned["printing"]), (taken["entry_id"], FIRST))
        self.assertEqual(self.slot("Alpha")["printings"][0]["collector_number"], "265")
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.capacity(conn, "binder", "Alpha"), 0)
        self.swap([outgoing()], [incoming("Alpha", source="proxy_new", printing=SECOND)])
        slot = self.slot("Alpha")
        self.assertEqual((slot["physical_status"], slot["printings"][0]["collector_number"]), ("proxy", "266"))
        self.swap([outgoing(dest="idle_proxy")], [incoming("Alpha", source="unowned")])
        self.swap([outgoing(dest=None)], [incoming("Alpha", source="idle_proxy", printing=SECOND)])
        self.assertEqual(self.slot("Alpha")["physical_status"], "proxy")

    def test_swap_increment_preserves_slot_and_adds_printings(self):
        self.edit("Forest", slot_note="留存", printing=FIRST)
        self.swap([outgoing()], [incoming("Forest", source="proxy_new")], error="STATUS_MISMATCH")
        self.swap([outgoing("Forest", 2)], [incoming("Forest", 2, "proxy_new")], error="STATUS_MISMATCH")
        self.swap([outgoing("Forest", 2)], [incoming("Forest", 2, "new", printing=dict(SECOND, qty=1))])
        result = self.swap([outgoing()], [incoming("Forest", source="new", category="神器", note=" ", printing=FIRST)])
        self.assertEqual(result["summary"]["incoming"][0]["printings"], [dict(FIRST, qty=1)])
        slot = self.slot("Forest")
        self.assertEqual((slot["qty"], slot["note"], slot["note_section_label"]), (97, "留存", "地牌"))
        self.assertEqual({r["collector_number"]: r["qty"] for r in slot["printings"]}, {"265": 95, "266": 1})
        self.swap([outgoing("Chrome Mox", dest="idle_proxy")], [incoming("Forest", source="new", note="  改备注 ")])
        self.assertEqual(self.slot("Forest")["note"], "改备注")

    def test_swap_partial_transit_split_and_cancel(self):
        self.edit("Forest", status="in_transit", source="in_transit", out_dest="binder",
                  transit_note="原订单", printing=FIRST)
        order, = self.slot("Forest")["transit_orders"]
        into = [incoming("Island", 3, "new", category="地牌")]
        result = self.swap([outgoing("Forest", 3)], into)
        self.assertEqual(len(result["summary"]["transit_updates"]), 2)
        self.swap([outgoing("Forest", 3, "remove")], into)
        slot = self.slot("Forest")
        self.assertEqual(slot["transit_orders"], [dict(order, qty=90)])
        self.assertEqual((slot["qty"], slot["printings"][0]["qty"]), (90, 90))
        with closing(db.connect(self.path)) as conn:
            rows = db.rows(conn, "SELECT * FROM in_transit_items WHERE en_name='Forest' ORDER BY id")
            self.assertEqual([(r["target_deck_id"], r["status"], r["qty"], r["note"]) for r in rows],
                             [("01", "ordered", 90, "原订单"), (None, "ordered", 3, "原订单"),
                              ("01", "cancelled", 3, "原订单")])
            self.assertEqual(deck_edits._allocations(conn, "transit", "Forest"), [dict(FIRST, qty=3)])
            conn.execute("UPDATE in_transit_items SET qty=89 WHERE id=?", (order["id"],))
            db.put(conn, "in_transit_items", dict(en_name="Forest", qty=1, target_deck_id="01",
                                                  created_at="t", updated_at="t"))
        before = tree(self.root)
        self.swap([outgoing("Forest", 3)], into, error="TRANSIT_MULTI_ORDER")
        self.assertEqual(tree(self.root), before)

    def test_swap_partial_transit_orders_before_mixed_printings(self):
        self.edit("Forest", status="in_transit", source="in_transit", out_dest="binder", printing=FIRST)
        with closing(db.connect(self.path)) as conn:
            conn.execute("UPDATE in_transit_items SET qty=95 WHERE en_name='Forest'")
            db.put(conn, "in_transit_items", dict(en_name="Forest", qty=1, target_deck_id="01",
                                                  created_at="t", updated_at="t"))
            printings.deduct(conn, ("01", "main"), "Forest", FIRST, 1)
            printings.assign(conn, ("01", "main"), "Forest", SECOND, 1)
        before = tree(self.root)
        self.swap([outgoing("Forest")], [incoming()], error="TRANSIT_MULTI_ORDER")
        self.assertEqual(tree(self.root), before)

    def test_swap_incoming_transit(self):
        with closing(db.connect(self.path)) as conn:
            binders.upsert_card(conn, dict(en_name="Island", primary_category="地牌"))
            operations.order(conn, "Island", 1, note="第一单")
            printings.assign(conn, "transit", "Island", FIRST, 1)
        result = self.swap([outgoing("Forest", 3)], [incoming("Island", 3, "in_transit", printing=FIRST)])
        update, = result["summary"]["transit_updates"]
        self.assertEqual((update["reused_qty"], update["created_qty"]), (1, 2))
        self.swap([outgoing("Forest", 2)], [incoming("Island", 2, "in_transit", transit_note="第二单",
                                                      printing=dict(SECOND, qty=1))])
        slot = self.slot("Island")
        self.assertEqual(slot["transit_orders"][0]["qty"], 5)
        self.assertIn("第二单", slot["transit_orders"][0]["note"])
        self.assertEqual({r["collector_number"]: r["qty"] for r in slot["printings"]}, {"265": 3, "266": 1})

    def test_swap_removal_requires_payload_reason(self):
        out = [outgoing("Chrome Mox", dest="remove"), outgoing(dest="remove")]
        into = [incoming(), incoming("Izzet Charm")]
        for fields in ({}, dict(reason="  "), dict(reason=1), dict(reason=None)):
            self.swap(out, into, error="REASON_REQUIRED", **fields)
        result = self.swap(out, into, reason="  已转赠  ")
        self.assertEqual(result["normalized_payload"]["reason"], "已转赠")
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(db.rows(conn, "SELECT DISTINCT reason FROM audit_log WHERE command='deck apply'"),
                             [dict(reason="已转赠")])

    def test_swap_limited_card_and_partial_proxy_return(self):
        into = incoming("Seven Dwarves", 7, "proxy_new", category="生物", printing=FIRST)
        self.swap([outgoing("Forest", 7)], [into])
        data = self.swap([outgoing("Forest")], [dict(into, qty=1)], error="INVARIANT_VIOLATION")
        self.assertIn(dict(code="SINGLETON", deck_id="01", en_name="Seven Dwarves", qty=8), data["issues"])
        self.swap([outgoing("Seven Dwarves", 2, "idle_proxy", printing=FIRST)], [incoming("Forest", 2)])
        self.assertEqual(self.slot("Seven Dwarves")["qty"], 5)
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(deck_edits._allocations(conn, "proxy", "Seven Dwarves"), [dict(FIRST, qty=2)])
            self.assertEqual(deck_edits._allocations(conn, ("01", "main"), "Seven Dwarves"), [dict(FIRST, qty=5)])

    def test_swap_rejects_ambiguous_general_transit_after_release(self):
        with closing(db.connect(self.path)) as conn:
            for note in ("第一笔", "第二笔"):
                operations.order(conn, "Beta", 1, note=note)
            printings.assign(conn, "transit", "Beta", FIRST, 1)
        before = tree(self.root)
        self.swap([outgoing()], [incoming(source="in_transit", printing=FIRST)], error="TRANSIT_MULTI_ORDER")
        self.assertEqual(tree(self.root), before)

    def test_swap_exact_single_slash_outgoing_with_double_slash_in_catalog(self):
        with closing(db.connect(self.path)) as conn:
            for name in ("X / X", "X // X"):
                binders.upsert_card(conn, dict(en_name=name, primary_category="生物"))
            conn.execute("UPDATE deck_cards SET en_name='X / X' WHERE deck_id='01' AND en_name='Alpha'")
        frozen = self.swap([outgoing("X / X")], [incoming()], dry=True)["normalized_payload"]
        self.assertEqual(frozen["outgoing"][0]["en_name"], "X / X")
        self.apply(dict(frozen, skip_enrich=True))
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.capacity(conn, "binder", "X / X"), 1)
            self.assertEqual(printings.capacity(conn, "binder", "X // X"), 0)

    def test_reversible_swap_preview_and_frozen_commit(self):
        with closing(db.connect(self.path)) as conn:
            for name in ("A // B // A", "X", "X // X", "Y / Y"):
                binders.upsert_card(conn, dict(en_name=name, primary_category="生物"))
                binders.entries_add(conn, name, 1)
        previous = "Alpha"
        for raw, expected in (("Essence Flux // Essence Flux", "Essence Flux"), ("A // B", "A // B // A"),
                              ("X // X", "X"), ("Y", "Y / Y")):
            new = expected == "Essence Flux"
            preview = self.swap([outgoing(previous)], [incoming(raw, source="new" if new else "binder")],
                                upsert_cards=[dict(en_name=raw, primary_category="瞬间与法术")] if new else [], dry=True)
            frozen = preview["normalized_payload"]
            self.assertEqual(frozen["incoming"][0]["en_name"], expected)
            self.assertEqual([c["en_name"] for c in frozen["upsert_cards"]], [expected] if new else [])
            self.apply(dict(frozen, skip_enrich=True))
            self.assertEqual(self.slot(expected)["qty"], 1)
            previous = expected
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(printings.capacity(conn, "binder", "X // X"), 1)
            self.assertIsNone(conn.execute("SELECT 1 FROM cards WHERE en_name='A // B'").fetchone())

    def test_swap_legacy_dfc_keeps_stock_and_slot_on_original_key(self):
        legacy = "Twin / One"
        with closing(db.connect(self.path)) as conn:
            binders.upsert_card(conn, dict(en_name=legacy, primary_category="生物"))
            binders.entries_add(conn, legacy, 1)
        meta = [dict(en_name="Twin", primary_category="神器")]
        preview = self.swap([outgoing()], [incoming("Twin", source="new")], upsert_cards=meta, dry=True)
        frozen = preview["normalized_payload"]
        self.assertEqual(frozen["incoming"][0]["en_name"], legacy)
        self.assertEqual(frozen["upsert_cards"], [])
        self.apply(frozen)
        self.assertEqual(self.slot(legacy)["note_section_label"], "生物")
        result = self.swap([outgoing("TWIN")], [incoming("Twin // One")])
        self.assertEqual([(m["action"], m["en_name"]) for m in result["summary"]["binder_movements"]],
                         [("return", legacy), ("take", legacy)])
        with closing(db.connect(self.path)) as conn:
            self.assertEqual([n for n, in conn.execute("SELECT en_name FROM cards WHERE en_name LIKE 'Twin%'")],
                             [legacy])
            self.assertEqual(printings.capacity(conn, "binder", legacy), 1)

    def test_swap_legacy_dfc_is_a_full_name_when_front_is_shared(self):
        with closing(db.connect(self.path)) as conn:
            binders.upsert_card(conn, dict(en_name="Twin / One", primary_category="生物"))
        result = self.swap([outgoing("Forest", 2)], [incoming("Twin // One", source="new"),
                           incoming("Twin // Two", source="new", category="神器")])
        names = ["Twin / One", "Twin // Two"]
        self.assertEqual([r["en_name"] for r in result["summary"]["incoming"]], names)
        before = tree(self.root)
        for out, into in [(outgoing("Twin"), incoming()), (outgoing(), incoming("Twin", source="new"))]:
            error = self.swap([out], [into], error="AMBIGUOUS_CARD_ALIAS")
            self.assertEqual(error["candidates"], names)
        self.assertEqual(tree(self.root), before)

    def test_swap_distinct_full_dfcs_sharing_front_face(self):
        into = [
            incoming("Twin // One", 1, "new", category="生物"),
            incoming("Twin // Two", 1, "new", category="神器"),
        ]
        upserts = [
            dict(en_name="Twin // One", primary_category="生物"),
            dict(en_name="Twin // Two", primary_category="神器"),
        ]
        result = self.swap([outgoing("Forest", 2)], into, upsert_cards=upserts)
        self.assertEqual([r["en_name"] for r in result["summary"]["incoming"]], ["Twin // One", "Twin // Two"])
        self.assertEqual(self.slot("Twin // One")["qty"], 1)
        self.assertEqual(self.slot("Twin // Two")["qty"], 1)
        # Explicit full name still resolves cleanly, while ambiguous short front 'Twin' is rejected.
        self.swap([outgoing("Twin // One")], [incoming("Forest")], dry=True)
        err = self.swap([outgoing("Twin")], [incoming("Forest")], dry=True, error="AMBIGUOUS_CARD_ALIAS")
        self.assertEqual(err["candidates"], ["Twin // One", "Twin // Two"])
        # Legacy short name in DB + dual full DFCs in one batch raises AMBIGUOUS_CARD_ALIAS (not DUPLICATE_SWAP_ENTRY).
        with closing(db.connect(self.path)) as conn:
            binders.upsert_card(conn, dict(en_name="Legacy", primary_category="生物"))
        err2 = self.swap(
            [outgoing("Forest", 2)],
            [incoming("Legacy // One", 1, "new", category="生物"), incoming("Legacy // Two", 1, "new", category="神器")],
            upsert_cards=[dict(en_name="Legacy // One", primary_category="生物"), dict(en_name="Legacy // Two", primary_category="神器")],
            dry=True,
            error="AMBIGUOUS_CARD_ALIAS",
        )
        self.assertEqual(err2["candidates"], ["Legacy", "Legacy // One", "Legacy // Two"])
