"""Read exchange formats and obtain an immutable card metadata snapshot before the write lock."""
import json
import re
import time
import tempfile
import urllib.error
import urllib.request
from contextlib import closing
from pathlib import Path
from urllib.parse import urlencode

from . import db
from .colors import normalize_color_identity
from .config import BASICS, GC, USER_AGENT
from .catalog import catalog
from .formats import infer_bucket, normalize_slot_note
from .queries import exact_cards


def parse_list(text):
    section = "deck"
    entries = []
    for line in text.lstrip("\ufeff").splitlines():
        line = re.sub(r"\s+#.*$", "", line).strip()
        if not line or line.startswith(("#", "//")):
            continue
        header = line.rstrip(":").strip().casefold()
        if header in ("commander", "commanders", "deck", "mainboard", "sideboard", "maybeboard"):
            section = header
            continue
        if section in ("sideboard", "maybeboard"):
            continue
        match = re.fullmatch(r"(\d+)[xX]?\s+(.+)", line)
        if not match or int(match[1]) < 1:
            raise ValueError(f"无效牌表行 {line!r}")
        card_text = match[2]
        tags = re.findall(r"\s+\[([^]]+)\]", card_text)
        if any(tag.casefold() in ("sideboard", "maybeboard") for tag in tags):
            continue
        card_text = re.sub(r"(?:\s+\[[^]]+\])+$", "", card_text)
        commander_tag = "*CMDR*" in card_text or any(tag.casefold().startswith("commander") for tag in tags)
        card_text = card_text.replace(" *CMDR*", "")
        name = re.sub(r"\s+\([\w-]+\)(?:\s+[^\s*]+)?(?:\s+\*[^*]+\*)?$|\s+\*F\*$", "", card_text)
        entries.append((name, int(match[1]), commander_tag or section.startswith("commander")))
    return entries


def fetch_metadata(names):
    last = None

    def request(url, data=None):
        nonlocal last
        if last is not None:
            time.sleep(max(0, .101 - (time.monotonic() - last)))
        req = urllib.request.Request(url, data=data, headers={"Accept": "application/json",
                                     "User-Agent": USER_AGENT, "Content-Type": "application/json"})
        last = time.monotonic()
        with urllib.request.urlopen(req, timeout=30) as response:
            return json.load(response)

    cards = {}
    def collect(batch_names):
        for i in range(0, len(batch_names), 75):
            body = {"identifiers": [{"name": n} for n in batch_names[i:i+75]]}
            for card in request("https://api.scryfall.com/cards/collection", json.dumps(body).encode())["data"]:
                cards[card["name"]] = card
    collect(names)
    matches = {n.casefold() for n in cards}
    collect([n.partition(" // ")[0] for n in names if " // " in n and n.casefold() not in matches])
    for name, card in cards.items():
        query = urlencode({"q": 'lang:zhs !"' + name + '"', "unique": "prints"})
        try:
            prints = request("https://api.scryfall.com/cards/search?" + query)["data"]
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
            prints = []
        chinese = next((r for r in prints if r.get("lang") == "zhs" and r["name"] == name), {})
        faces = [f.get("printed_name", "") for f in chinese.get("card_faces", [])]
        card["zh_name"] = chinese.get("printed_name") or (" // ".join(faces) if faces and all(faces) else "")
    return {"data": list(cards.values())}


def snapshot_cards(payload):
    data = payload.get("data", payload.get("cards", payload)) if isinstance(payload, dict) else payload
    if isinstance(data, dict):
        return [dict(v, name=v.get("name", k)) for k, v in data.items()]
    if not isinstance(data, list):
        raise ValueError("metadata-json 需要 cards 对象或 data 数组")
    return data


def slot_notes_object(pairs):
    notes = dict(pairs)
    if len(notes) != len(pairs):
        raise ValueError("slot-notes-json 中牌名重复")
    return notes


def prepare_import(a, paths):
    positional = iter(a.inputs)
    a.deck_id = a.deck_id or next(positional, None)
    a.file = a.file or next(positional, None)
    if not a.deck_id or not a.file or next(positional, None) is not None:
        raise ValueError("deck import 需要 deck-id 与 file")
    if a.friend is not None and a.friend.strip() in ("", "本人"):
        raise ValueError("--friend 需要牌友姓名")
    a.author = "本人" if a.owner else (a.friend if a.friend is not None else a.author).strip()
    if not a.author or (a.author != "本人" and (a.default_source or a.source_json)):
        raise ValueError("牌友套牌不能指定实体来源")
    if len(a.commander) > 2:
        raise ValueError("需要一至两位主将")
    a.list_entries = parse_list(Path(a.file).read_text(encoding="utf-8-sig"))
    a.sources = json.loads(a.source_json.read_text(encoding="utf-8")) if a.source_json else {}
    if not isinstance(a.sources, dict):
        raise ValueError("source-json 需要牌名与来源的对象")
    a.raw_slot_notes = (json.loads(a.slot_notes_json.read_text(encoding="utf-8"), object_pairs_hook=slot_notes_object)
                        if a.slot_notes_json else {})
    if not isinstance(a.raw_slot_notes, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in a.raw_slot_notes.items()
    ):
        raise ValueError("slot-notes-json 需要牌名与备注均为字符串的对象")
    a.raw_slot_notes = {k: normalize_slot_note(v) for k, v in a.raw_slot_notes.items()}
    names = list(dict.fromkeys(name for name, _, _ in a.list_entries))
    with db.lock(paths, write=False), tempfile.TemporaryDirectory() as tmp, closing(db.read_connection(paths, tmp)) as conn:
        db.validate_database(conn, paths)
        needed = []
        for name in names:
            found = exact_cards(conn, name)
            if not found or conn.execute("SELECT primary_category='' OR color_identity='' FROM cards WHERE en_name=?",
                                         (found[0]["en_name"],)).fetchone()[0]:
                needed.append(name)
    if a.metadata_json:
        payload = json.loads(a.metadata_json.read_text(encoding="utf-8"))
    elif a.fetch_scryfall:
        payload = fetch_metadata(needed)
    else:
        payload = []
    a.metadata = snapshot_cards(payload)
    if a.fetch_scryfall or a.metadata_json:
        a.metadata_snapshot = payload


def metadata_classification(record):
    front = (record.get("card_faces") or [record])[0]
    types = front.get("type_line", record.get("type_line", "")).split(" // ")[0]
    category = record.get("primary_category") or next((value for key, value in (
        ("Land", "地牌"), ("Creature", "生物"), ("Planeswalker", "鹏洛客"), ("Battle", "战役"),
        ("Enchantment", "结界"), ("Artifact", "神器"), ("Instant", "瞬间与法术"), ("Sorcery", "瞬间与法术"))
        if key in types), "")
    return types, category


def apply_metadata(conn, records, names, *, preserve_existing_decks=False):
    active = {}
    if preserve_existing_decks:
        active = {name.casefold(): name for name, in conn.execute("SELECT DISTINCT en_name FROM deck_cards")}
    # Identity aliases mark read-only catalog rows; full DFC names can also point to these rows.
    aliases = active.copy()
    requested = {n.casefold() for n in names}
    for r in records:
        name = r.get("name") or r["en_name"]
        if not {name.casefold(), name.partition(" // ")[0].casefold()} & requested:
            continue
        front, separator, _ = name.partition(" // ")
        front = active.get(front.casefold(), front)
        if separator and db.one(conn, "SELECT 1 FROM cards WHERE en_name=?", (front,)):
            if name.casefold() in active or db.one(conn, "SELECT 1 FROM cards WHERE en_name=?", (name,)):
                raise ValueError(f"同一张双面牌已有两条记录 {name}")
            if front.casefold() in active:
                aliases[name.casefold()] = front
                continue
            # Preserve existing inventory and non-empty metadata under the official name.
            conn.execute("PRAGMA defer_foreign_keys=ON")
            conn.execute("UPDATE cards SET en_name=?,is_game_changer=? WHERE en_name=?", (name, int(name in GC), front))
            for table in ("deck_cards", "binder_items", "in_transit_items", "precon_maybe_items", "idle_proxies"):
                conn.execute(f"UPDATE {table} SET en_name=? WHERE en_name=?", (name, front))
        elif name.casefold() in active:
            continue
        faces = r.get("card_faces") or [r]
        types, category = metadata_classification(r)
        mana = r.get("mana_cost") or faces[0].get("mana_cost", "")
        ci = normalize_color_identity(r.get("color_identity"))
        bucket = r.get("binder_bucket") or infer_bucket(category, ci or mana)
        zh = r.get("zh_name", "") or (r.get("printed_name", "") if r.get("lang") == "zhs" else "")
        catalog(conn, name, zh, mana, category, bucket, "Saga" in types,
                r.get("scryfall_uri", ""), color_identity=ci)
        for field, present in (("is_mdfc", r.get("layout") == "modal_dfc"),
                               ("is_basic_land", name in BASICS or "Basic Land" in types),
                               ("is_saga", "Saga" in types), ("is_enchantment", "Enchantment" in types)):
            if present or r.get(field):
                conn.execute(f"UPDATE cards SET {field}=1 WHERE en_name=? AND {field}=0", (name,))
    return aliases
