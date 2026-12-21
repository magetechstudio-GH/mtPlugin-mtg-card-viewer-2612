"""Checks shared by mutations and the audit command."""
import re

from .colors import CANONICAL_IDENTITY
from .config import GC, UNLIMITED, LIMITS
from .db import rows
from .formats import normalize_slot_note
from . import binders, printings, tags as vault_tags


def validate_all(conn):
    errors = []

    def check(code, sql):
        errors.extend({"code": code, **row} for row in rows(conn, sql))

    check("DECK_SIZE", """SELECT d.deck_id, coalesce(sum(qty),0) total,
        sum(CASE WHEN role='commander' THEN qty ELSE 0 END) commanders, num_commanders
        FROM decks d LEFT JOIN deck_cards c USING(deck_id) GROUP BY d.deck_id
        HAVING total!=100 OR commanders!=num_commanders OR
        max(CASE WHEN role='commander' AND qty!=1 THEN 1 ELSE 0 END)=1""")
    for r in rows(conn, "SELECT deck_id,en_name,sum(qty) qty FROM deck_cards GROUP BY deck_id,en_name HAVING sum(qty)>1"):
        if r["en_name"] not in UNLIMITED and r["qty"] > LIMITS.get(r["en_name"], 1):
            errors.append({"code": "SINGLETON", **r})
    for row in rows(conn, "SELECT deck_id,en_name,note FROM deck_cards WHERE note!=''"):
        try:
            normalize_slot_note(row.pop("note"))
        except ValueError:
            errors.append({"code": "INVALID_SLOT_NOTE", **row})
    check("PRECON_OVERLAP", "SELECT en_name FROM binder_items INNER JOIN precon_maybe_items USING(en_name)")
    check("PHYSICAL_STATUS", """SELECT deck_id,en_name FROM deck_cards JOIN decks USING(deck_id)
        WHERE is_owner_deck=(physical_status='untracked')""")
    check("TRANSIT_MISMATCH", """WITH slots AS (
        SELECT deck_id,en_name,sum(qty) q FROM deck_cards WHERE physical_status='in_transit' GROUP BY 1,2
        ), orders AS (SELECT target_deck_id deck_id,en_name,sum(qty) q FROM in_transit_items
        WHERE status='ordered' AND target_deck_id IS NOT NULL GROUP BY 1,2)
        SELECT * FROM (SELECT * FROM slots EXCEPT SELECT * FROM orders)
        UNION SELECT * FROM (SELECT * FROM orders EXCEPT SELECT * FROM slots)""")
    for row in rows(conn, "SELECT en_name,is_game_changer,color_identity FROM cards"):
        name = row["en_name"]
        identity = row["color_identity"]
        if not isinstance(identity, str) or not CANONICAL_IDENTITY.fullmatch(identity):
            errors.append({"code": "INVALID_COLOR_IDENTITY", "en_name": name, "color_identity": identity})
        if not name or name != name.strip():
            errors.append({"code": "INVALID_NAME", "en_name": name})
        if row["is_game_changer"] != int(name in GC):
            errors.append({"code": "GC_MISMATCH", "en_name": name})
    check("FOREIGN_KEY", "PRAGMA foreign_key_check")
    for table in ("binder_items", "idle_proxies", "deck_cards", "in_transit_items"):
        check("INVALID_QTY", f"SELECT en_name,qty FROM {table} WHERE typeof(qty)!='integer' OR qty<1")
    check("PRINTING_OVERFLOW", """SELECT p.deck_id,p.role,p.en_name,sum(p.qty) allocated
        FROM deck_card_printings p LEFT JOIN deck_cards c USING(deck_id,role,en_name)
        GROUP BY p.deck_id,p.role,p.en_name HAVING allocated > coalesce(c.qty,0)""")
    check("PRINTING_OVERFLOW", """WITH caps(location,en_name,qty) AS (
        SELECT 'binder',en_name,qty FROM binder_items UNION ALL
        SELECT 'proxy',en_name,qty FROM idle_proxies UNION ALL
        SELECT 'transit',en_name,sum(qty) FROM in_transit_items
        WHERE status='ordered' AND target_deck_id IS NULL GROUP BY en_name)
        SELECT p.location,p.en_name,sum(p.qty) allocated FROM item_printings p
        LEFT JOIN caps c USING(location,en_name) GROUP BY p.location,p.en_name
        HAVING allocated > coalesce(c.qty,0)""")
    check("FRIEND_DECK_PRINTING", """SELECT p.deck_id,p.en_name,p.role FROM deck_card_printings p
        JOIN decks USING(deck_id) JOIN deck_cards c USING(deck_id,role,en_name)
        WHERE NOT is_owner_deck OR physical_status='untracked'""")
    check("UNOWNED_DECK_PRINTING", """SELECT p.deck_id,p.en_name,p.role FROM deck_card_printings p
        JOIN decks USING(deck_id) JOIN deck_cards c USING(deck_id,role,en_name)
        WHERE is_owner_deck=1 AND physical_status='unowned'""")
    for table in ("deck_card_printings", "item_printings", "card_printings"):
        if table != "card_printings":
            check("INVALID_PRINTING_QTY", f"SELECT en_name,qty FROM {table} WHERE typeof(qty)!='integer' OR qty<1")
        for row in rows(conn, f"SELECT * FROM {table}"):
            try:
                normalized = printings.attributes(row)
                valid = all(row.get(k, "") == v for k, v in normalized.items())
            except ValueError:
                valid = False
            if not valid:
                errors.append(dict(code="INVALID_PRINTING_ATTR", **row))
    seen_names = set()
    for binder in rows(conn, "SELECT * FROM binders"):
        try:
            if not re.fullmatch(r"bd_[0-9a-f]{2,29}", binder["binder_id"] or ""):
                raise ValueError("无效牌册 ID")
            fields = binders.binder_fields(binder)
            folded = fields["name"].casefold()
            if folded in seen_names or any(binder[k] != v for k, v in fields.items()):
                raise ValueError("名称重复或文本未归一化")
            seen_names.add(folded)
        except ValueError:
            errors.append(dict(code="BINDER_SPEC_INVALID", binder_id=binder["binder_id"]))
    check("BINDER_SLOT_OUT_OF_RANGE", """SELECT e.entry_id FROM binder_entries e LEFT JOIN binders b USING(binder_id)
        WHERE (e.binder_id IS NULL AND (page IS NOT NULL OR pocket IS NOT NULL))
           OR (e.binder_id IS NOT NULL AND (b.binder_id IS NULL OR typeof(page)!='integer' OR page NOT BETWEEN 1 AND pages
               OR typeof(pocket)!='integer' OR pocket NOT BETWEEN 1 AND page_rows*page_cols))""")
    check("BINDER_ENTRY_TOTAL_MISMATCH", """WITH stock AS (SELECT en_name,qty FROM binder_items),
        entries AS (SELECT en_name,sum(qty) qty FROM binder_entries GROUP BY en_name)
        SELECT * FROM (SELECT * FROM stock EXCEPT SELECT * FROM entries)
        UNION SELECT * FROM (SELECT * FROM entries EXCEPT SELECT * FROM stock)""")
    check("BINDER_ENTRY_PRINTING_MISMATCH", """WITH stock AS (
        SELECT en_name,set_code,collector_number,lang,finish,qty FROM item_printings WHERE location='binder'),
        entries AS (SELECT en_name,set_code,collector_number,lang,finish,sum(qty) FROM binder_entries
        WHERE set_code IS NOT NULL GROUP BY en_name,set_code,collector_number,lang,finish)
        SELECT * FROM (SELECT * FROM stock EXCEPT SELECT * FROM entries)
        UNION SELECT * FROM (SELECT * FROM entries EXCEPT SELECT * FROM stock)""")
    for row in rows(conn, "SELECT * FROM binder_entries"):
        try:
            binders.integer(row["qty"], "qty")
            binders.integer(row["slot_order"], "slot_order", 0)
            attrs = binders.EMPTY_PRINTING if row["set_code"] is None else printings.attributes(row)
            valid = (re.fullmatch(r"be_[0-9a-f]{2,37}", row["entry_id"] or "")
                     and all(row[k] == v for k, v in attrs.items())
                     and binders.string(row["note"], "note", 300) == row["note"]
                     and binders.string(row["en_name"], "en_name", 200, required=True, normalize=False) == row["en_name"])
        except ValueError:
            valid = False
        if not valid:
            errors.append(dict(code="BINDER_ENTRY_INVALID_ATTR", entry_id=row["entry_id"]))
    check("ORPHAN_CARD_PRINTING", """SELECT en_name,set_code,collector_number FROM card_printings
        EXCEPT SELECT en_name,set_code,collector_number FROM deck_card_printings
        EXCEPT SELECT en_name,set_code,collector_number FROM item_printings
        EXCEPT SELECT en_name,set_code,collector_number FROM binder_entries WHERE set_code IS NOT NULL""")
    check("ORPHAN_TAG", """SELECT t.entity_type, t.entity_id, t.tag FROM vault_tags t
        WHERE (t.entity_type='binder' AND NOT EXISTS (SELECT 1 FROM binders b WHERE b.binder_id=t.entity_id))
           OR (t.entity_type='entry' AND NOT EXISTS (SELECT 1 FROM binder_entries e WHERE e.entry_id=t.entity_id))
           OR (t.entity_type='deck' AND NOT EXISTS (SELECT 1 FROM decks d WHERE d.deck_id=t.entity_id))
        ORDER BY t.entity_type, t.entity_id, t.sort_order, t.tag""")
    check("FRIEND_DECK_TAG", """SELECT t.entity_id AS deck_id, t.tag FROM vault_tags t
        JOIN decks d ON t.entity_type='deck' AND d.deck_id=t.entity_id
        WHERE d.is_owner_deck != 1
        ORDER BY t.entity_id, t.sort_order, t.tag""")
    tags_by_entity = {}
    for row in rows(conn, "SELECT * FROM vault_tags ORDER BY entity_type, entity_id, sort_order, tag"):
        tags_by_entity.setdefault((row["entity_type"], row["entity_id"]), []).append(row)
    for (etype, eid), group in tags_by_entity.items():
        valid_group = etype in vault_tags.ENTITY_TYPES and 0 < len(group) <= vault_tags.MAX_TAGS_PER_ENTITY
        seen_tags = set()
        seen_single_keys = set()
        for idx, row in enumerate(group):
            if not valid_group:
                break
            if type(row["sort_order"]) is not int or row["sort_order"] != idx:
                valid_group = False
                break
            if not isinstance(row["created_at"], str) or not row["created_at"].strip():
                valid_group = False
                break
            try:
                parsed = vault_tags.parse_tag(row["tag"])
            except ValueError:
                valid_group = False
                break
            if (parsed["tag"], parsed["key"], parsed["value"]) != (row["tag"], row["tag_key"], row["tag_value"]):
                valid_group = False
                break
            folded = row["tag"].casefold()
            if folded in seen_tags:
                valid_group = False
                break
            seen_tags.add(folded)
            if row["tag_key"] in vault_tags.SINGLE_VALUE_KEYS:
                if row["tag_key"] in seen_single_keys:
                    valid_group = False
                    break
                seen_single_keys.add(row["tag_key"])
        if not valid_group:
            errors.append({"code": "INVALID_TAG", "entity_type": etype, "entity_id": eid})
    return errors
