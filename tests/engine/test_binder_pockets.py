"""Physical copy edits in disposable project vaults."""
import io
import json
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from test_card_vault import tree
from card_vault import binders, cli, db
from card_vault.config import DEFAULT_CONFIG, VaultError


PRINTING = dict(set_code="tst", collector_number="007a", lang="zhs", finish="etched", set_name="样例系列")
OTHER = dict(PRINTING, collector_number="008", lang="en", finish="foil")


def split(source, target, qty=1):
    return dict(op="split_entry", entry_id=source, tmp_id=target, qty=qty)


class BinderPocketsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name).resolve()
        self.path = self.repo / DEFAULT_CONFIG["db"]
        self.call("init")

    def call(self, *args, payload=None, error=None):
        out = io.StringIO()
        with redirect_stdout(out), patch.object(sys, "stdin", io.StringIO(json.dumps(payload))):
            rc = cli.main(["--repo-dir", str(self.repo), "--json", "--agent", "test", "--reason", "fixture", *args])
        reply = json.loads(out.getvalue())
        self.assertEqual((rc, reply["ok"]), (int(error is not None), error is None), reply)
        if error:
            self.assertEqual(reply["data"]["error_code"], error, reply)
        return reply["data"]

    def apply(self, *ops, cards=(), revision=None, dry=False, error=None):
        if revision is None:
            revision = self.call("binder", "list")["state_revision"]
        payload = dict(expected_revision=revision, operations=ops, upsert_cards=cards)
        return self.call("binder", "apply", "--payload-stdin", *(["--dry-run"] if dry else []),
                         payload=payload, error=error)

    def check_slot(self, ref, expected):
        rows = self.call("binder", "show", ref)["entries"]
        self.assertEqual([(r["entry_id"], r["qty"]) for r in rows], expected)
        self.assertEqual([r["slot_order"] for r in rows], list(range(len(expected))))
        return rows

    def test_split_in_place_preserves_order_printing_and_revision_contract(self):
        bid = self.call("binder", "create", "--name", "样册", "--cols", "4")["binder_id"]
        loc = dict(binder_id=bid, page=2, pocket=12)
        add = dict(op="add_entry", en_name="Alpha", **loc)
        seeded = self.apply(
            dict(add, tmp_id="tmp_be_head"), dict(add, tmp_id="tmp_be_src", qty=5, note="原注", **PRINTING),
            dict(add, tmp_id="tmp_be_tail", **OTHER), cards=[dict(en_name="Alpha")])
        src = seeded["entry_id_map"]["tmp_be_src"]
        revision = seeded["state_revision"]
        before = self.call("card", "lookup", "Alpha")["binder_items"]
        initial = tree(self.repo)
        op = split(src, "tmp_be_cut", 2)
        preview = self.apply(op, revision=revision, dry=True)
        self.assertTrue(preview["dry_run"])
        self.assertFalse(preview["total_qty_changed"])
        self.assertEqual(tree(self.repo), initial)

        saved = self.apply(op, revision=revision)
        cut = saved["entry_id_map"]["tmp_be_cut"]
        self.assertRegex(cut, r"^be_[0-9a-f]+$")
        self.assertNotEqual(cut, src)
        self.assertFalse(saved["total_qty_changed"])
        self.assertNotEqual(saved["state_revision"], revision)
        self.assertEqual(saved["state_revision"], self.call("binder", "list")["state_revision"])
        self.apply(op, revision=revision, error="VAULT_CONFLICT")
        ids = seeded["entry_id_map"]
        rows = self.check_slot(bid, [(ids["tmp_be_head"], 1), (src, 3), (cut, 2), (ids["tmp_be_tail"], 1)])
        expected = dict(en_name="Alpha", note="原注", **PRINTING, **loc)
        for row in rows[1:3]:
            self.assertEqual({k: row[k] for k in expected}, expected)
        self.assertEqual(self.call("card", "lookup", "Alpha")["binder_items"], before)

    def test_split_pool_swap_one_copy_into_middle_and_return_one(self):
        bid = self.call("binder", "create", "--name", "样册")["binder_id"]
        loc = dict(binder_id=bid, page=1, pocket=3)
        add = dict(op="add_entry", en_name="Alpha")
        ids = self.apply(dict(add, tmp_id="tmp_be_pool", qty=4, note="仓", **PRINTING),
                         dict(add, tmp_id="tmp_be_tail"),
                         dict(add, tmp_id="tmp_be_slot", qty=4, note="册", **OTHER, **loc),
                         cards=[dict(en_name="Alpha")])["entry_id_map"]
        pool, slot = ids["tmp_be_pool"], ids["tmp_be_slot"]
        before = self.call("card", "lookup", "Alpha")["binder_items"][0]
        saved = self.apply(
            split(pool, "tmp_be_pair", 2), split("tmp_be_pair", "tmp_be_in"),
            split(slot, "tmp_be_suffix", 2), split("tmp_be_suffix", "tmp_be_out"),
            dict(op="move_entry", entry_id="tmp_be_out", binder_id=None),
            dict(op="move_entry", entry_id="tmp_be_in", slot_order=1, **loc))
        self.assertFalse(saved["total_qty_changed"])
        new = saved["entry_id_map"]
        loose = self.check_slot("--pool", [(pool, 2), (new["tmp_be_pair"], 1), (ids["tmp_be_tail"], 1),
                                            (new["tmp_be_out"], 1)])
        placed = self.check_slot(bid, [(slot, 2), (new["tmp_be_in"], 1), (new["tmp_be_suffix"], 1)])
        for row in loose:
            self.assertEqual([row[k] for k in binders.LOCATION], [None, None, None])
        for row, attrs, note in [(loose[-1], OTHER, "册"), (placed[1], PRINTING, "仓")]:
            self.assertEqual({k: row[k] for k in attrs}, attrs)
            self.assertEqual(row["note"], note)
        after = self.call("card", "lookup", "Alpha")["binder_items"][0]
        self.assertEqual(after, before)
        self.assertEqual(after["qty"], 9)
        self.assertEqual({r["collector_number"]: r["qty"] for r in after["printings"]}, {"007a": 4, "008": 4})
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])

    def test_split_new_unspecified_entry_and_reorder(self):
        ids = self.apply(dict(op="add_entry", tmp_id="tmp_be_src", en_name="Alpha", qty=3),
                         split("tmp_be_src", "tmp_be_cut"),
                         dict(op="reorder_slot", binder_id=None, entry_ids=["tmp_be_cut", "tmp_be_src"]),
                         cards=[dict(en_name="Alpha")])["entry_id_map"]
        rows = self.check_slot("--pool", [(ids["tmp_be_cut"], 1), (ids["tmp_be_src"], 2)])
        for row in rows:
            self.assertEqual({k: row[k] for k in binders.EMPTY_PRINTING}, binders.EMPTY_PRINTING)

    def test_invalid_splits_and_later_failure_roll_back_entire_batch(self):
        seeded = self.apply(dict(op="add_entry", en_name="Alpha", tmp_id="tmp_be_src", qty=4, **PRINTING),
                            cards=[dict(en_name="Alpha")])
        src = seeded["entry_id_map"]["tmp_be_src"]
        first = split(src, "tmp_be_first")
        valid = split(src, "tmp_be_next")
        invalid = [dict(valid, qty=q) for q in (0, -1, 3, 4, 1.5, "1", True, None)]
        invalid += [dict(valid, tmp_id=t) for t in ("be_ab", "tmp_bd_a", "tmp_be_", "tmp_be_first")]
        invalid += [dict(valid, note="改注"), dict(valid, set_code="abc"), dict(valid, binder_id=None),
                    dict(valid, en_name="Beta"), dict(valid, type="add_entry"), split("tmp_be_first", "tmp_be_one")]
        invalid += [{k: v for k, v in valid.items() if k != key} for key in ("qty", "tmp_id", "entry_id")]
        cases = [(op, "INVALID_INPUT") for op in invalid]
        cases += [(split("tmp_be_missing", "tmp_be_cut"), "ENTRY_NOT_FOUND"),
                  (dict(op="reorder_slot", entry_ids=[src]), "BINDER_REORDER_MISMATCH")]
        with closing(db.connect(self.path)) as conn:
            before = db.snapshot(conn)
            for op, code in cases:
                with self.subTest(op=op):
                    payload = dict(expected_revision=seeded["state_revision"], operations=[first, op])
                    with self.assertRaises(VaultError) as raised:
                        binders.apply_batch(conn, payload)
                    self.assertEqual(raised.exception.code, code)
                    self.assertEqual(db.snapshot(conn), before)

    def test_page_limit_uses_defaults_and_current_dimensions(self):
        create = dict(op="create_binder", name="样册", tmp_id="tmp_bd_a")
        for fields in [dict(page_rows=5), dict(page_cols=5), dict(page_rows=4, page_cols=4),
                       dict(page_rows=9, page_cols=1), dict(page_rows=1, page_cols=0)]:
            self.apply(dict(create, **fields), error="INVALID_INPUT")
        self.apply(dict(create, page_cols=4), dict(op="update_binder", binder_id="tmp_bd_a", page_rows=4),
                   error="INVALID_INPUT")
        self.assertEqual(self.call("binder", "list")["binders"], [])
        bid = self.apply(dict(create, page_rows=2, page_cols=6))["binder_id_map"]["tmp_bd_a"]
        self.call("binder", "update", bid, "--rows", "3", error="INVALID_INPUT")
        self.call("binder", "update", bid, "--rows", "1")
        self.call("binder", "update", bid, "--cols", "8")
        current = self.call("binder", "show", bid)["binder"]
        self.assertEqual((current["page_rows"], current["page_cols"]), (1, 8))

    def test_legacy_layout_keeps_high_pockets_until_explicit_resize(self):
        bid = "bd_ab"
        with closing(db.connect(self.path)) as conn:
            db.put(conn, "binders", dict(binder_id=bid, name="旧册", page_rows=4, page_cols=4,
                                         created_at="t", updated_at="t"))
        legacy = self.call("binder", "show", bid)["binder"]
        self.assertEqual((legacy["page_rows"], legacy["page_cols"]), (4, 4))
        loc = dict(binder_id=bid, page=1, pocket=16)
        src = self.apply(dict(op="add_entry", en_name="Alpha", tmp_id="tmp_be_src", qty=3, **loc),
                         cards=[dict(en_name="Alpha")])["entry_id_map"]["tmp_be_src"]
        update = dict(op="update_binder", binder_id=bid)
        result = self.apply(dict(update, name="保留旧册"), split(src, "tmp_be_cut"),
                            dict(op="reorder_slot", entry_ids=["tmp_be_cut", src], **loc))
        self.apply(dict(update, page_rows=4, page_cols=4, notes="原样"))
        self.apply(dict(update, page_rows=5), error="INVALID_INPUT")
        self.apply(dict(update, page_rows=8, page_cols=2), error="INVALID_INPUT")
        self.apply(dict(update, page_rows=3), error="BINDER_CAPACITY_TOO_SMALL")
        rows = self.check_slot("保留旧册", [(result["entry_id_map"]["tmp_be_cut"], 1), (src, 2)])
        self.assertEqual([r["pocket"] for r in rows], [16, 16])
        self.assertEqual(self.call("audit", "--check-projections")["errors"], [])
        self.apply(dict(update, page_rows=3, overflow="pool"))
        self.assertEqual(self.call("binder", "list")["pool"]["total_qty"], 3)
