"""Checks shared by mutations and the audit command."""
from .colors import CANONICAL_IDENTITY
from .config import GC, UNLIMITED, LIMITS
from .db import rows
from .formats import normalize_slot_note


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
    return errors
