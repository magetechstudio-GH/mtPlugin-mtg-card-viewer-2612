"""Read exchange formats and obtain an immutable card metadata snapshot before the write lock."""
import json
import re
import time
import tempfile
import urllib.error
import urllib.request
from collections import defaultdict
from contextlib import closing
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from . import binders, colors, db
from .colors import normalize_color_identity
from .config import BASICS, GC
from .catalog import catalog
from .formats import infer_bucket, normalize_slot_note
from .queries import exact_cards


PRINTING_SUFFIX = re.compile(
    r"\s+\((?P<set_code>[\w-]+)\)(?:\s+(?P<collector_number>[^\s*]+))?"
    r"(?:\s+\*(?P<mark>[^*]+)\*)?$|\s+\*(?P<bare_mark>F)\*$")


def _parse_lines(text):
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
        suffix = PRINTING_SUFFIX.search(card_text)
        name = PRINTING_SUFFIX.sub("", card_text)
        hint = None
        if suffix and suffix["set_code"]:
            hint = {"set_code": suffix["set_code"], "collector_number": suffix["collector_number"],
                    "mark": suffix["mark"] or suffix["bare_mark"] or ""}
        entries.append((name, int(match[1]), commander_tag or section.startswith("commander"), hint))
    return entries


def parse_list(text):
    return [(name, qty, head) for name, qty, head, _ in _parse_lines(text)]


def parse_list_with_printings(text):
    return _parse_lines(text)


def _printed_zh_name(record):
    top = (record.get("printed_name") or "").strip()
    if top:
        return top
    faces = [(f.get("printed_name") or "").strip() for f in record.get("card_faces") or ()]
    return " // ".join(faces) if faces and all(faces) else ""


def _oracle_id(card):
    oid = card.get("oracle_id") or (card.get("card_faces") or [{}])[0].get("oracle_id")
    return oid.lower() if isinstance(oid, str) and re.fullmatch(r"[0-9a-fA-F-]{8,64}", oid) else None


def _oracle_query(batch):
    return "(" + " OR ".join(f"oracleid:{oid}" for oid in batch) + ") lang:zhs"


def _oracle_batches(ids):
    batch = []
    for oid in dict.fromkeys(ids):
        if not oid:
            continue
        if len(batch) == 16 or len(_oracle_query([*batch, oid])) > 900:
            yield batch
            batch = []
        batch.append(oid)
    if batch:
        yield batch


def _search_url(query):
    return "https://api.scryfall.com/cards/search?" + urlencode({
        "q": query, "unique": "prints", "order": "released", "dir": "desc"})


def _valid_search_page(url):
    return colors.is_scryfall_url(url) and urlsplit(url).path.startswith("/cards/search")


def fetch_metadata(names):
    def request(url, data=None):
        return colors.scryfall_json_request(url, data=data, urlopen=urllib.request.urlopen,
                                            sleep=time.sleep, monotonic=time.monotonic)

    def search(url):
        try:
            return request(url)
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
            exc.close()
            return {"data": []}

    cards = {}

    def collect(batch_names):
        for i in range(0, len(batch_names), 75):
            body = {"identifiers": [{"name": n} for n in batch_names[i:i+75]]}
            for card in request("https://api.scryfall.com/cards/collection", json.dumps(body).encode())["data"]:
                cards[card["name"]] = card
    collect(names)
    matches = {n.casefold() for n in cards}
    collect([n.partition(" // ")[0] for n in names if " // " in n and n.casefold() not in matches])

    by_name = {name: _oracle_id(card) for name, card in cards.items()}
    zh_by_oracle = {}
    truncated_ids = set()
    for batch in _oracle_batches(by_name.values()):
        url = _search_url(_oracle_query(batch))
        for _ in range(20):
            page = search(url)
            for record in page["data"]:
                oid = _oracle_id(record)
                if record.get("lang") == "zhs" and oid in batch and (zh := _printed_zh_name(record)):
                    zh_by_oracle.setdefault(oid, zh)
            url = page.get("next_page")
            if not page.get("has_more") or not _valid_search_page(url):
                break
        else:
            truncated_ids.update(set(batch).difference(zh_by_oracle))

    for name, oid in by_name.items():
        zh_name = zh_by_oracle.get(oid, "")
        if oid is None or oid in truncated_ids:
            escaped = name.replace("\\", "\\\\").replace('"', '\\"')
            prints = search(_search_url(f'lang:zhs !"{escaped}"'))["data"]
            zh_name = next((zh for r in prints if r.get("lang") == "zhs" and r.get("name") == name
                            and (zh := _printed_zh_name(r))), "")
        cards[name]["zh_name"] = zh_name
    return {"data": list(cards.values())}


def snapshot_cards(payload):
    data = payload.get("data", payload.get("cards", payload)) if isinstance(payload, dict) else payload
    if isinstance(data, dict):
        return [dict(v, name=v.get("name", k)) for k, v in data.items()]
    if not isinstance(data, list):
        raise ValueError("metadata-json 需要 cards 对象或 data 数组")
    return data


def unique_json_object(label):
    def check(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError(f"{label} 中牌名重复")
        return obj
    return check


def prepare_import_input(a):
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
    if a.import_printings and a.author != "本人":
        raise ValueError("--import-printings 与 --friend 互斥，牌友套牌不能导入印次")
    if a.default_lang and not a.import_printings:
        raise ValueError("--default-lang 需要与 --import-printings 同用")
    a.default_lang = (a.default_lang or "").strip().lower()
    if a.default_lang and not re.fullmatch(r"[a-z]{2,3}", a.default_lang):
        raise ValueError("--default-lang 需要两到三位语言代码")
    text = Path(a.file).read_text(encoding="utf-8-sig")
    if a.import_printings:
        parsed = parse_list_with_printings(text)
        a.list_entries = [(name, qty, head) for name, qty, head, _ in parsed]
        a.printing_hints = [hint for _, _, _, hint in parsed]
    else:
        a.list_entries = parse_list(text)
        a.printing_hints = []
    a.sources = (json.loads(a.source_json.read_text(encoding="utf-8"),
                            object_pairs_hook=unique_json_object("source-json")) if a.source_json else {})
    if not isinstance(a.sources, dict):
        raise ValueError("source-json 需要牌名与来源的对象")
    a.raw_slot_notes = (json.loads(a.slot_notes_json.read_text(encoding="utf-8"),
                                   object_pairs_hook=unique_json_object("slot-notes-json")) if a.slot_notes_json else {})
    if not isinstance(a.raw_slot_notes, dict):
        raise ValueError("slot-notes-json 需要牌名与备注的对象")
    a.raw_slot_notes = {k: normalize_slot_note(v) for k, v in a.raw_slot_notes.items()}


def import_fetch_names(a, paths):
    with (db.lock(paths, write=False), tempfile.TemporaryDirectory() as tmp,
          closing(db.read_connection(paths, tmp, allow_memory_upgrade=False)) as conn):
        db.ensure_schema(conn)
        prepare_import_input(a)
        db.validate_database(conn, paths)
        names = dict.fromkeys(name for name, _, _ in a.list_entries)
        needed = []
        for name in names:
            found = exact_cards(conn, name)
            if not found or conn.execute("SELECT primary_category='' OR color_identity='' FROM cards WHERE en_name=?",
                                         (found[0]["en_name"],)).fetchone()[0]:
                needed.append(name)
    return needed


def prepare_import(a, paths):
    if a.fetch_scryfall and not a.metadata_json:
        needed = import_fetch_names(a, paths)
        payload = fetch_metadata(needed)
    else:
        prepare_import_input(a)
        payload = json.loads(a.metadata_json.read_text(encoding="utf-8")) if a.metadata_json else []
    a.metadata = snapshot_cards(payload)
    if a.fetch_scryfall or a.metadata_json:
        a.metadata_snapshot = payload


RENAME_TABLES = (
    "deck_cards", "in_transit_items", "precon_maybe_items", "idle_proxies",
    "card_printings", "deck_card_printings",
)


def rename_card(conn, old_name, new_name):
    conn.execute("PRAGMA defer_foreign_keys=ON")
    conn.execute("UPDATE cards SET en_name=?,is_game_changer=? WHERE en_name=?", (new_name, int(new_name in GC), old_name))
    binders.rename_card_stock(conn, old_name, new_name)
    conn.execute("UPDATE item_printings SET en_name=? WHERE location IN ('proxy','transit') AND en_name=?",
                 (new_name, old_name))
    for table in RENAME_TABLES:
        conn.execute(f"UPDATE {table} SET en_name=? WHERE en_name=?", (new_name, old_name))


def metadata_classification(record):
    front = (record.get("card_faces") or [record])[0]
    types = front.get("type_line", record.get("type_line", "")).split(" // ")[0]
    category = record.get("primary_category") or next((value for key, value in (
        ("Land", "地牌"), ("Creature", "生物"), ("Planeswalker", "鹏洛客"), ("Battle", "战役"),
        ("Enchantment", "结界"), ("Artifact", "神器"), ("Instant", "瞬间与法术"), ("Sorcery", "瞬间与法术"))
        if key in types), "")
    return types, category


def apply_metadata(conn, records, names, *, preserve_existing_decks=False):
    active = {n for n, in conn.execute("SELECT DISTINCT en_name FROM deck_cards")}
    aliases = {n.casefold(): n for n in active} if preserve_existing_decks else {}
    active_fronts = defaultdict(set)
    for n in active:
        if " // " in n:
            active_fronts[n.partition(" // ")[0].casefold()].add(n)
    translations = defaultdict(set)
    renamed = {}
    requested = {n.casefold() for n in names}
    for r in records:
        name = r.get("name") or r["en_name"]
        front, separator, _ = name.partition(" // ")
        key = name.casefold()
        if requested.isdisjoint((key, front.casefold())):
            continue
        existing = [n for n, in conn.execute(
            "SELECT en_name FROM cards WHERE casefold(en_name) IN (?,?) ORDER BY en_name", (front.casefold(), key))]
        if len(existing) > 1:
            raise ValueError(f"需要唯一牌名 {name!r}：{existing}")
        stored = existing[0] if existing else None
        active_matches = active_fronts.get(key, ())
        if not stored and len(active_matches) > 1:
            raise ValueError(f"需要唯一牌名 {name!r}：{sorted(active_matches)}")
        target = stored or next(iter(active_matches), None)
        zh = r.get("zh_name") or (r.get("printed_name") if r.get("lang") == "zhs" else "") or ""
        protected = preserve_existing_decks and target in active
        if not protected and separator and stored and stored.casefold() != key:
            rename_card(conn, stored, name)
            renamed[stored] = name
            active_fronts[front.casefold()].add(name)
        else:
            name = target or name
        if zh.strip() and zh != "—":
            translations[zh.strip().casefold()].add(name)
        if protected:
            aliases[key] = name
            continue
        faces = r.get("card_faces") or [r]
        types, category = metadata_classification(r)
        mana = r.get("mana_cost") or faces[0].get("mana_cost", "")
        ci = normalize_color_identity(r.get("color_identity"))
        bucket = r.get("binder_bucket") or infer_bucket(category, ci or mana)
        catalog(conn, name, zh, mana, category, bucket, "Saga" in types,
                r.get("scryfall_uri", ""), color_identity=ci)
        for field, present in (("is_mdfc", r.get("layout") == "modal_dfc"),
                               ("is_basic_land", name in BASICS or "Basic Land" in types),
                               ("is_saga", "Saga" in types), ("is_enchantment", "Enchantment" in types)):
            if present or r.get(field):
                conn.execute(f"UPDATE cards SET {field}=1 WHERE en_name=? AND {field}=0", (name,))
    # Resolve translations after all English names and aliases are known.
    for key, names_seen in translations.items():
        if key in aliases or key in requested or conn.execute(
                "SELECT 1 FROM cards WHERE casefold(en_name)=?", (key,)).fetchone():
            continue
        targets = {renamed.get(n, n) for n in names_seen}
        targets.update(n for n, in conn.execute(
            "SELECT en_name FROM cards WHERE casefold(zh_name)=? OR casefold(rtrim(zh_name, '*'))=NULLIF(?, '')",
            (key, key.rstrip("*"))))
        aliases[key] = next(iter(targets)) if len(targets) == 1 else None
    return aliases
