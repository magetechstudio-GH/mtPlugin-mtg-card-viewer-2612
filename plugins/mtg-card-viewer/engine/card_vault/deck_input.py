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
from .formats import (canonical_reversible_name, infer_bucket, is_reversible_duplicate_name,
                      normalize_dfc_slash, normalize_slot_note)
from .queries import exact_cards, reversible_cards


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
        name = PRINTING_SUFFIX.sub("", card_text).strip()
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


def _canonical_record_name(record):
    raw = (record.get("name") or record.get("en_name") or "").strip()
    canon = canonical_reversible_name(raw)
    if record.get("layout") == "reversible_card" and canon == raw:
        faces = record.get("card_faces") or []
        names = [f["name"].strip() for f in faces if isinstance(f, dict) and f.get("name")]
        if names:
            return canonical_reversible_name(" // ".join(names))
    return canon


def _record_flavor_names(record):
    def clean(value):
        return value.strip() if isinstance(value, str) else ""

    names = [clean(record.get("flavor_name"))]
    extra = record.get("flavor_names")
    if isinstance(extra, list):
        names.extend(clean(n) for n in extra)
    faces = record.get("card_faces")
    if isinstance(faces, list) and faces:
        flavors = [clean(f.get("flavor_name")) if isinstance(f, dict) else "" for f in faces]
        if all(flavors):
            names.append(" // ".join(flavors))
        if record.get("layout") == "reversible_card":
            names.extend(flavors)
        else:
            names.append(flavors[0])
    return list(dict.fromkeys(n for n in names if n))


def _record_matches_raw_name(record, raw_name):
    raw_cf = raw_name.strip().casefold()
    norm_cf = normalize_dfc_slash(raw_name).casefold()
    keys = {raw_cf, norm_cf, canonical_reversible_name(raw_name).casefold()}
    raw = (record.get("name") or record.get("en_name") or "").strip()
    for name in (raw, _canonical_record_name(record)):
        if name and keys.intersection((name.casefold(), name.partition(" // ")[0].casefold())):
            return True
    return any(fn.casefold() in keys or normalize_dfc_slash(fn).casefold() in keys
               for fn in _record_flavor_names(record))


def fetch_metadata(names, hints=None):
    def request(url, data=None):
        return colors.scryfall_json_request(url, data=data, urlopen=urllib.request.urlopen,
                                            sleep=time.sleep, monotonic=time.monotonic)

    def search(url, data=None):
        try:
            return request(url, data)
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
            exc.close()
            return {"data": []}

    cards = {}
    mismatched_printings = []

    def _store_card(card):
        name = _canonical_record_name(card)
        if name not in cards:
            cards[name] = dict(card, name=name)
        else:
            existing = cards[name]
            flavors = _record_flavor_names(existing) + _record_flavor_names(card)
            if flavors:
                existing["flavor_names"] = list(dict.fromkeys(flavors))

    def _is_matched(raw_name):
        return any(_record_matches_raw_name(c, raw_name) for c in cards.values())

    def collect(identifiers, *, fetch=request):
        for i in range(0, len(identifiers), 75):
            body = {"identifiers": identifiers[i:i+75]}
            yield from fetch("https://api.scryfall.com/cards/collection", json.dumps(body).encode())["data"]

    normalized = {n: canonical_reversible_name(normalize_dfc_slash(n)) for n in names}
    for card in collect([{"name": n} for n in normalized.values()]):
        _store_card(card)
    fronts = [n.partition(" // ")[0] for raw, n in normalized.items() if " // " in n and not _is_matched(raw)]
    for card in collect([{"name": n} for n in fronts]):
        _store_card(card)

    # Check only name misses, freezing all pending lines before accepting a printing.
    # A missing printing batch still leaves the exact-name fallback available.
    pending = {}
    for raw, choices in (hints or {}).items():
        if raw in normalized and not _is_matched(raw):
            for code, cn in choices:
                pending[raw, code.lower(), cn] = None
    pairs = dict.fromkeys((code, cn) for _, code, cn in pending)
    printings = {}
    for card in collect([{"set": code, "collector_number": cn} for code, cn in pairs], fetch=search):
        code = card.get("set", "").lower()
        cn = str(card.get("collector_number", "")).strip()
        printings[code, cn] = card
        printings.setdefault((code, cn.casefold()), card)
    for raw, code, cn in pending:
        card = printings.get((code, cn)) or printings.get((code, cn.casefold()))
        if not card:
            continue
        if _record_matches_raw_name(card, raw):
            _store_card(card)
        else:
            mismatched_printings.append(dict(raw_name=raw, set_code=code, collector_number=cn,
                                              actual_name=card.get("name", "")))

    for raw in normalized:
        if not _is_matched(raw):
            card = search("https://api.scryfall.com/cards/named?" + urlencode({"exact": raw}))
            if card.get("name") and _record_matches_raw_name(card, raw):
                _store_card(card)

    by_name = {name: _oracle_id(card) for name, card in cards.items()}
    zh_by_oracle = {}
    truncated_ids = set()
    for batch in _oracle_batches(by_name.values()):
        url = _search_url(_oracle_query(batch))
        for _ in range(20):
            page = search(url)
            for record in page.get("data", []):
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
            prints = search(_search_url(f'lang:zhs !"{escaped}"')).get("data", [])
            zh_name = next((zh for r in prints if r.get("lang") == "zhs" and r.get("name") == name
                            and (zh := _printed_zh_name(r))), "")
        cards[name]["zh_name"] = zh_name
    result = {"data": list(cards.values())}
    if mismatched_printings:
        result["mismatched_printings"] = mismatched_printings
    return result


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


def mismatch_keys(raw_name, set_code, collector_number):
    code, cn = set_code.strip().lower(), collector_number.strip()
    return ((raw_name.strip().casefold(), code, cn), (normalize_dfc_slash(raw_name).casefold(), code, cn))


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
    parsed = parse_list_with_printings(text)
    a._parsed_entries = parsed
    a.list_entries = [(name, qty, head) for name, qty, head, _ in parsed]
    a.printing_hints = [hint for _, _, _, hint in parsed] if a.import_printings else []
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
            found = (exact_cards(conn, name) or exact_cards(conn, canonical_reversible_name(name))
                     or reversible_cards(conn, name))
            if not found or conn.execute("SELECT primary_category='' OR color_identity='' FROM cards WHERE en_name=?",
                                         (found[0]["en_name"],)).fetchone()[0]:
                needed.append(name)
    return needed


def prepare_import(a, paths):
    if a.fetch_scryfall and not a.metadata_json:
        needed = import_fetch_names(a, paths)
        hints_by_name = {}
        needed_names = set(needed)
        for name, _, _, hint in a._parsed_entries:
            if name in needed_names and hint and hint["set_code"] and hint["collector_number"]:
                pair = (hint["set_code"], hint["collector_number"])
                pairs = hints_by_name.setdefault(name, [])
                if pair not in pairs:
                    pairs.append(pair)
        payload = fetch_metadata(needed, hints=hints_by_name) if hints_by_name else fetch_metadata(needed)
    else:
        prepare_import_input(a)
        payload = json.loads(a.metadata_json.read_text(encoding="utf-8")) if a.metadata_json else []
    a.mismatched_printings = {}
    a.mismatched_printings_norm = {}
    mismatches = payload.get("mismatched_printings") if isinstance(payload, dict) else None
    if isinstance(mismatches, list):
        for item in mismatches:
            if not isinstance(item, dict) or not all(isinstance(item.get(k), str) and item[k].strip()
                                                     for k in ("raw_name", "set_code", "collector_number")):
                continue
            key, norm_key = mismatch_keys(item["raw_name"], item["set_code"], item["collector_number"])
            actual = item.get("actual_name")
            a.mismatched_printings[key] = actual.strip() if isinstance(actual, str) else ""
            a.mismatched_printings_norm[norm_key] = a.mismatched_printings[key]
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


def apply_metadata(conn, records, names, *, preserve_existing_decks=False, mapped_flavors=None):
    active = {n for n, in conn.execute("SELECT DISTINCT en_name FROM deck_cards")}
    aliases = {n.casefold(): n for n in active} if preserve_existing_decks else {}
    active_fronts = defaultdict(set)
    for n in active:
        if " // " in n:
            active_fronts[n.partition(" // ")[0].casefold()].add(n)
    translations = defaultdict(set)
    renamed = {}
    requested = set()
    explicit_raw_names = set()
    reversible_inputs = defaultdict(set)
    explicit_reversible = defaultdict(list)
    for n in names:
        raw = n.strip().casefold()
        requested.add(raw)
        explicit_raw_names.add(raw)
        norm = normalize_dfc_slash(n).casefold()
        canon = canonical_reversible_name(n).casefold()
        exact_raw = exact_cards(conn, n, normalize_slash=False)
        if norm != raw and not exact_raw:
            requested.add(norm)
        if is_reversible_duplicate_name(n):
            requested.add(canon)
            if exact_raw:
                for row in exact_raw:
                    if row["en_name"] not in explicit_reversible[canon]:
                        explicit_reversible[canon].append(row["en_name"])
            else:
                reversible_inputs[canon].update((raw, norm))
    canonical_names = {_canonical_record_name(r).casefold() for r in records}

    def blocked(fkey):
        return fkey in aliases or fkey in canonical_names or bool(exact_cards(conn, fkey, normalize_slash=False))

    # Decide eligibility against the original catalog, before any rename or upsert.
    flavor_owners = defaultdict(set)
    flavor_keys = {}
    for r in records:
        key = _canonical_record_name(r).casefold()
        for flavor in _record_flavor_names(r):
            fkey = flavor.casefold()
            norm_f = normalize_dfc_slash(fkey)
            if blocked(fkey) or (norm_f != fkey and blocked(norm_f) and fkey not in requested):
                continue
            flavor_keys[fkey] = norm_f
            flavor_owners[norm_f].add(key)

    for fkey, norm_f in flavor_keys.items():
        if norm_f in requested and len(flavor_owners[norm_f]) > 1:
            aliases[fkey] = aliases[norm_f] = None

    flavor_candidates = defaultdict(list)
    for r in records:
        name = _canonical_record_name(r)
        front, separator, _ = name.partition(" // ")
        key = name.casefold()
        usable_flavors = [f for f in _record_flavor_names(r)
                          if f.casefold() in flavor_keys and f.casefold() not in aliases]
        candidate_keys = {key, front.casefold()} | {f.casefold() for f in usable_flavors}
        candidate_keys.update(flavor_keys[f.casefold()] for f in usable_flavors)
        if requested.isdisjoint(candidate_keys):
            continue
        # A standalone front is a fallback only after both full-name lookups.
        sql = "SELECT en_name FROM cards WHERE casefold(en_name)=? ORDER BY en_name"
        if key not in explicit_raw_names and explicit_reversible.get(key):
            existing = list(explicit_reversible[key])
        else:
            existing = [n for n, in conn.execute(sql, (key,))]
            if not existing:
                existing = [row["en_name"] for row in reversible_cards(conn, name)]
            if not existing and separator:
                existing = [n for n, in conn.execute(sql, (front.casefold(),))]
        if len(existing) > 1:
            raise ValueError(f"需要唯一牌名 {name!r}：{existing}")
        stored = existing[0] if existing else None
        active_matches = active_fronts.get(key, ())
        if not stored and len(active_matches) > 1:
            raise ValueError(f"需要唯一牌名 {name!r}：{sorted(active_matches)}")
        target = stored or next(iter(active_matches), None)
        zh = r.get("zh_name") or (r.get("printed_name") if r.get("lang") == "zhs" else "") or ""
        protected = preserve_existing_decks and target in active
        if (not protected and separator and stored and not is_reversible_duplicate_name(name)
                and canonical_reversible_name(stored).casefold() != key):
            rename_card(conn, stored, name)
            renamed[stored] = name
            active_fronts[front.casefold()].add(name)
        else:
            name = target or name
        if name.casefold() != key:
            aliases[key] = name
        for spelling in reversible_inputs.get(key, ()):
            aliases[spelling] = name
        for flavor in usable_flavors:
            fkey = flavor.casefold()
            flavor_candidates[fkey].append((flavor, name))
            norm_f = flavor_keys[fkey]
            if norm_f != fkey:
                flavor_candidates[norm_f].append((flavor, name))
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
    for fkey, candidates in flavor_candidates.items():
        if blocked(fkey):
            continue
        # Both spellings must see conflicts in the shared normalized alias.
        variants = flavor_candidates[normalize_dfc_slash(fkey)]
        targets = {renamed.get(n, n) for _, n in variants}
        if len(targets) == 1:
            target = aliases[fkey] = next(iter(targets))
            if mapped_flavors is not None:
                mapped_flavors.append((candidates[0][0], target))
        else:
            aliases[fkey] = None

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
