"""Structured, read-only views of the vault."""
import json
from collections import Counter
from pathlib import Path
from .colors import normalize_color_identity
from .config import VaultError
from .db import one, rows
from .formats import txt_entries


def exact_cards(conn, value):
    # A full English name wins even when a translation or front face has the same name.
    key = value.strip().casefold()
    criteria = (("en_name", key), ("zh_name", key), ("rtrim(zh_name, '*')", key.rstrip("*")),
                ("substr(en_name, 1, instr(en_name, ' // ')-1)", key))
    for expression, expected in criteria:
        if not expected:
            continue
        found = rows(conn, f"SELECT en_name,zh_name FROM cards WHERE casefold({expression})=? ORDER BY en_name",
                     (expected,))
        if found:
            return found
    return []


def resolve(conn, value, *, allow_new=False):
    found = exact_cards(conn, value)
    if not found and allow_new:
        return value
    if len(found) != 1:
        raise ValueError(f"需要唯一牌名 {value!r}：{[r['en_name'] for r in found]}")
    return found[0]["en_name"]


def lookup(conn, value):
    found = exact_cards(conn, value)
    if not found:
        key = value.strip().casefold()
        found = rows(conn, "SELECT en_name,zh_name FROM cards WHERE instr(casefold(en_name),?) "
                     "OR instr(casefold(zh_name),?) ORDER BY en_name", (key, key))
    if not found:
        raise VaultError("CARD_NOT_FOUND", "未知牌名 "+value)
    if len(found) > 1:
        return {"ambiguous": True, "query": value, "candidates": found}
    name = found[0]["en_name"]
    data = {"card": one(conn, "SELECT * FROM cards WHERE en_name=?", (name,))}
    for table in ("binder_items", "idle_proxies", "precon_maybe_items", "in_transit_items", "deck_cards"):
        data[table] = rows(conn, f"SELECT * FROM {table} WHERE en_name=? ORDER BY rowid", (name,))
    data["owned"] = bool(data["binder_items"]) or any(r["physical_status"] == "genuine" for r in data["deck_cards"])
    return data


def deck_by_id(conn, deck_id):
    key = deck_id.strip().lower()
    if len(key) == 1 and key.isdecimal():
        key = key.zfill(2)
    d = one(conn, "SELECT * FROM decks WHERE deck_id=?", (key,)) if key else None
    if not d:
        raise VaultError("DECK_NOT_FOUND", f"未知套牌 ID {deck_id}")
    return d


def deck_list(conn, owner_only=False):
    result = rows(conn, """SELECT d.*,
        (SELECT coalesce(sum(qty),0) FROM deck_cards WHERE deck_id=d.deck_id) AS card_count,
        (SELECT json_group_array(json_object('en_name',en_name,'zh_name',zh_name))
         FROM (SELECT dc.en_name,c.zh_name FROM deck_cards dc JOIN cards c USING(en_name)
               WHERE dc.deck_id=d.deck_id AND dc.role='commander' ORDER BY dc.rowid)) AS commanders
        FROM decks d WHERE (?=0 OR is_owner_deck=1) ORDER BY d.deck_id""", (owner_only,))
    for d in result:
        d["commanders"] = json.loads(d["commanders"])
    return result


def deck(conn, ref):
    ref = ref.strip()
    try:
        return deck_by_id(conn, ref)
    except VaultError:
        pass
    fields = ("repo_txt_file", "short_name", "binder_short_label", "title")
    condition = " OR ".join(f"casefold({field})=:ref" for field in fields)
    matches = rows(conn, "SELECT * FROM decks WHERE "+condition+" ORDER BY deck_id", {"ref": ref.casefold()})
    if not matches:
        raise ValueError("未知套牌 "+ref)
    if len(matches) > 1:
        raise VaultError("AMBIGUOUS_DECK_REF", f"套牌名称不唯一 {ref!r}：请改用 deck_id",
                         candidates=[{k: d[k] for k in ("deck_id", "title", "author")} for d in matches])
    return matches[0]


def slots(conn, did):
    return rows(conn, "SELECT dc.*, c.primary_category,c.zh_name,c.mana_cost,c.color_identity,c.is_game_changer,c.is_mdfc,c.is_saga,c.is_enchantment "
                "FROM deck_cards dc JOIN cards c USING(en_name) WHERE deck_id=? ORDER BY dc.rowid", (did,))


def deck_diff(conn, did, file, other, paths):
    current = deck(conn, did)

    def counts(d):
        return Counter({(r["en_name"], r["role"]): r["qty"] for r in slots(conn, d)})
    did = current["deck_id"]
    a = counts(did)
    if other:
        b = counts(deck(conn, other)["deck_id"])
    else:
        path = Path(file) if file else paths.repo/current["repo_txt_file"]
        b = Counter()
        for name, q, role in txt_entries(path.read_text(encoding="utf-8"), current["num_commanders"]):
            b[resolve(conn, name, allow_new=True), role] += q

    def entries(c):
        return [dict(en_name=n, role=r, qty=q) for (n, r), q in sorted(c.items())]
    missing = entries(b-a)
    for entry in missing:
        entry["availability"] = availability(conn, entry["en_name"], did)
    return {"only_in_vault": entries(a-b), "only_in_comparison": missing}


def availability(conn, name, did):
    stock = one(conn, "SELECT qty,qty_at_least FROM binder_items WHERE en_name=?", (name,))
    others = rows(conn, "SELECT dc.deck_id,d.title,dc.qty,dc.physical_status FROM deck_cards dc "
                  "JOIN decks d USING(deck_id) WHERE en_name=? AND deck_id!=? AND is_owner_deck=1 "
                  "ORDER BY deck_id,role", (name, did))
    proxy = one(conn, "SELECT qty FROM idle_proxies WHERE en_name=?", (name,)).get("qty", 0)
    transit = conn.execute("SELECT coalesce(sum(qty),0) FROM in_transit_items WHERE en_name=? "
                           "AND status='ordered'", (name,)).fetchone()[0]
    precon = bool(one(conn, "SELECT 1 FROM precon_maybe_items WHERE en_name=?", (name,)))
    states = [(stock, "in_binder"), (any(r["physical_status"] == "genuine" for r in others), "in_other_deck"),
              (proxy, "idle_proxy_only"), (precon, "precon_maybe_only")]
    return dict(binder_qty=stock.get("qty", 0), binder_at_least=bool(stock.get("qty_at_least")),
                in_other_decks=others, idle_proxy_qty=proxy, in_transit_qty=transit, in_precon_maybe=precon,
                status=next((state for present, state in states if present), "need_to_buy"))


def status(conn):
    return {t: conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in
            ("cards", "decks", "deck_cards", "binder_items", "precon_maybe_items", "idle_proxies", "in_transit_items")}


INVENTORY_TABLES = {"binder": "binder_items", "precon": "precon_maybe_items", "proxy": "idle_proxies",
                    "transit": "in_transit_items", "deck": "deck_cards"}


def inventory(conn, term, *, bucket=None, gc=False, unverified=False, source=None, scope="all",
              color=None, within_colors=None, include_unowned=False):
    filters = []
    color_params = {}
    for flag, raw in (("--color", color), ("--within-colors", within_colors)):
        if raw is None:
            continue
        identity = normalize_color_identity(raw)
        if not identity:
            raise ValueError(f"{flag} 需要非空标识色")
        if flag == "--color":
            filters.append("c.color_identity=:color")
            color_params["color"] = identity
        elif identity == "C":
            filters.append("c.color_identity='C'")
        else:
            filters.append("(c.color_identity='C' OR (c.color_identity!='' AND c.color_identity NOT GLOB :outside))")
            color_params["outside"] = f"*[^{identity}]*"
    matches = []
    for location, table in INVENTORY_TABLES.items():
        if scope not in ("all", location) or (unverified and location != "binder"):
            continue
        term_expr = "(instr(casefold(i.en_name),:term) OR instr(casefold(c.zh_name),:term)"
        if location in ("binder", "deck"):
            cols = {r["name"] for r in rows(conn, f"PRAGMA table_info({table})")}
            if "collector_number" in cols:
                term_expr += " OR instr(casefold(i.collector_number),:term)"
        clauses = [term_expr + ")", *filters]
        if location == "deck" and not include_unowned:
            clauses.append("i.physical_status <> 'unowned'")
        params = {"term": term.casefold(), **color_params}
        if gc:
            clauses.append("c.is_game_changer=1")
        if unverified:
            clauses.append("i.qty_verified=0")
        if bucket:
            column = "i.bucket" if location in ("binder", "precon") else "c.binder_bucket"
            clauses.append(column+"=:bucket")
            params["bucket"] = bucket
        if source:
            column = {"binder": "i.source", "precon": "i.precon_sources"}.get(location)
            if not column:
                continue
            clauses.append(f"instr(casefold({column}),:source)")
            params["source"] = source.casefold()
        sql = f"SELECT i.*,c.zh_name,c.color_identity FROM {table} i JOIN cards c USING(en_name) WHERE "
        matches.extend({"location": table, **r} for r in rows(conn, sql+" AND ".join(clauses)+
                       " ORDER BY i.en_name,i.rowid", params))
    return matches


def history(conn, tx_id, deck_ref, card_ref, limit):
    clauses = []
    params = {"limit": limit}
    if tx_id:
        clauses.append("tx_id=:tx")
        params["tx"] = tx_id
    for ref, fields, param in [(deck_ref, ("deck_id", "target_deck_id"), "deck"),
                               (card_ref, ("en_name",), "card")]:
        if ref:
            params[param] = deck(conn, ref)["deck_id"] if param == "deck" else resolve(conn, ref, allow_new=True)
            # Include both sides of updates, as well as deleted entities.
            clauses.append("("+" OR ".join(f"json_extract({side}, '$.{field}')=:{param}"
                           for side in ("before_json", "after_json") for field in fields)+")")
    where = " WHERE "+" AND ".join(clauses) if clauses else ""
    return rows(conn, "SELECT * FROM audit_log"+where+" ORDER BY seq DESC LIMIT :limit", params)
