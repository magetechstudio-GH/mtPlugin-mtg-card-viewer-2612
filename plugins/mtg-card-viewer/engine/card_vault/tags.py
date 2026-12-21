"""Tag parsing, normalization, and vault_tags persistence helpers."""
import json
import re
import unicodedata
from pathlib import Path

from . import db
from .config import VaultError

SINGLE_VALUE_KEYS = ("位置", "牌盒", "用途")
PURPOSE_PRESETS = ("自用", "交换", "展示")
ENTITY_TYPES = ("binder", "deck", "entry")

MAX_KEY_LEN = 24
MAX_TAG_LEN = 64
MAX_TAGS_PER_ENTITY = 20
MAX_RAW_TAGS = 100

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f\u0085\u2028\u2029]")
_COLON_RE = re.compile(r"[:：]")
_KEY_FORBIDDEN_RE = re.compile(r"[\s:：]")


def _check_entity_type(entity_type):
    if entity_type not in ENTITY_TYPES:
        raise ValueError(f"非法标签实体类型 {entity_type!r}")


def parse_tag(raw):
    if not isinstance(raw, str):
        raise VaultError("INVALID_INPUT", "标签必须是字符串")
    if _CONTROL_RE.search(raw):
        raise VaultError("INVALID_INPUT", "标签包含非法控制字符或换行")
    text = unicodedata.normalize("NFC", raw).strip()
    if not text:
        raise VaultError("INVALID_INPUT", "标签不能为空")
    match = _COLON_RE.search(text)
    if match:
        idx = match.start()
        key = text[:idx].strip()
        val = text[idx + 1:].strip()
        if not key or not val:
            raise VaultError("INVALID_INPUT", "键值标签的键和值均不能为空")
        if _KEY_FORBIDDEN_RE.search(key) or len(key) > MAX_KEY_LEN:
            raise VaultError("INVALID_INPUT", "标签键名不能包含空白或冒号，且长度不超过 24")
        canonical = f"{key}:{val}"
        if len(canonical) > MAX_TAG_LEN:
            raise VaultError("INVALID_INPUT", "标签长度不能超过 64 个字符")
        return {"tag": canonical, "key": key, "value": val}
    if len(text) > MAX_TAG_LEN:
        raise VaultError("INVALID_INPUT", "标签长度不能超过 64 个字符")
    return {"tag": text, "key": "", "value": text}


def _normalize_parsed(raw_list):
    if not isinstance(raw_list, (list, tuple)):
        raise VaultError("INVALID_INPUT", "标签列表必须是数组")
    if len(raw_list) > MAX_RAW_TAGS:
        raise VaultError("INVALID_INPUT", f"输入标签数量不能超过 {MAX_RAW_TAGS} 个")
    items = []
    for raw in raw_list:
        parsed = parse_tag(raw)
        if parsed["key"] in SINGLE_VALUE_KEYS:
            idx = next((i for i, item in enumerate(items) if item["key"] == parsed["key"]), None)
            if idx is not None:
                items[idx] = parsed
            else:
                items.append(parsed)
        else:
            tag_cf = parsed["tag"].casefold()
            if any(item["tag"].casefold() == tag_cf for item in items):
                continue
            items.append(parsed)
    if len(items) > MAX_TAGS_PER_ENTITY:
        raise VaultError("INVALID_INPUT", f"单个对象最多可挂 {MAX_TAGS_PER_ENTITY} 个标签")
    return items


def normalize_tags(raw_list):
    return [item["tag"] for item in _normalize_parsed(raw_list)]


def normalize_tag_rows(raw_list):
    return [(item["tag"], item["key"], item["value"]) for item in _normalize_parsed(raw_list)]


def validate_tag_key(raw_key):
    if not isinstance(raw_key, str):
        raise VaultError("INVALID_INPUT", "标签键名必须是字符串")
    if _CONTROL_RE.search(raw_key):
        raise VaultError("INVALID_INPUT", "标签键名包含非法控制字符或换行")
    key = unicodedata.normalize("NFC", raw_key).strip()
    if not key or _KEY_FORBIDDEN_RE.search(key) or len(key) > MAX_KEY_LEN:
        raise VaultError("INVALID_INPUT", "标签键名无效")
    return key


def parse_tags_json(raw):
    if isinstance(raw, Path):
        try:
            text = raw.read_text(encoding="utf-8")
        except OSError as exc:
            raise VaultError("INVALID_INPUT", f"无法读取标签 JSON：{exc}") from exc
    elif isinstance(raw, str):
        stripped = raw.lstrip()
        if stripped.startswith(("[", "{")):
            text = raw
        else:
            try:
                text = Path(raw).read_text(encoding="utf-8")
            except OSError as exc:
                raise VaultError("INVALID_INPUT", f"无法读取标签 JSON：{exc}") from exc
    else:
        raise VaultError("INVALID_INPUT", "--tags-json 参数无效")
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise VaultError("INVALID_INPUT", f"标签 JSON 格式无效：{exc}") from exc
    if not isinstance(data, list):
        raise VaultError("INVALID_INPUT", "--tags-json 需要标签字符串数组")
    return normalize_tags(data)


def apply_tag_mutations(existing_tags=(), *, tags_json=None, add_tags=(), remove_tags=(), clear_keys=()):
    if tags_json is not None:
        if isinstance(tags_json, (str, Path)):
            current = parse_tags_json(tags_json)
        elif isinstance(tags_json, list):
            current = normalize_tags(tags_json)
        else:
            raise VaultError("INVALID_INPUT", "--tags-json 需要标签字符串数组")
    else:
        current = normalize_tags(list(existing_tags))
    if clear_keys:
        if not isinstance(clear_keys, (list, tuple)):
            raise VaultError("INVALID_INPUT", "clear_keys 必须是列表")
        folded_keys = {validate_tag_key(k).casefold() for k in clear_keys}
        current = [t for t in current if parse_tag(t)["key"].casefold() not in folded_keys]
    if remove_tags:
        if not isinstance(remove_tags, (list, tuple)):
            raise VaultError("INVALID_INPUT", "remove_tags 必须是列表")
        folded_remove = {parse_tag(r)["tag"].casefold() for r in remove_tags}
        current = [t for t in current if t.casefold() not in folded_remove]
    if add_tags:
        if not isinstance(add_tags, (list, tuple)):
            raise VaultError("INVALID_INPUT", "add_tags 必须是列表")
        current = normalize_tags([*current, *add_tags])
    return current


def has_tag_flags(args):
    return bool(
        getattr(args, "tags_json", None) is not None
        or getattr(args, "tag", None)
        or getattr(args, "remove_tag", None)
        or getattr(args, "clear_tag_key", None)
    )


def resolve_cli_tags(existing_tags, args):
    return apply_tag_mutations(
        existing_tags,
        tags_json=getattr(args, "tags_json", None),
        add_tags=getattr(args, "tag", None) or (),
        remove_tags=getattr(args, "remove_tag", None) or (),
        clear_keys=getattr(args, "clear_tag_key", None) or (),
    )


def get_tags(conn, entity_type, entity_id):
    _check_entity_type(entity_type)
    return [
        r[0]
        for r in conn.execute(
            "SELECT tag FROM vault_tags WHERE entity_type=? AND entity_id=? ORDER BY sort_order, tag",
            (entity_type, entity_id),
        )
    ]


def get_tags_map(conn, entity_type, entity_ids=None):
    _check_entity_type(entity_type)
    result = {}
    if entity_ids is None:
        for eid, tag in conn.execute(
            "SELECT entity_id, tag FROM vault_tags WHERE entity_type=? ORDER BY entity_id, sort_order, tag",
            (entity_type,),
        ):
            result.setdefault(eid, []).append(tag)
        return result
    ids = sorted(set(entity_ids))
    for start in range(0, len(ids), 500):
        batch = ids[start:start + 500]
        placeholders = ",".join("?" * len(batch))
        for eid, tag in conn.execute(
            f"SELECT entity_id, tag FROM vault_tags WHERE entity_type=? AND entity_id IN ({placeholders}) "
            "ORDER BY entity_id, sort_order, tag",
            (entity_type, *batch),
        ):
            result.setdefault(eid, []).append(tag)
    return result


def replace_tags(conn, entity_type, entity_id, raw_tags):
    _check_entity_type(entity_type)
    if not isinstance(entity_id, str) or not entity_id:
        raise VaultError("INVALID_INPUT", "实体 ID 不能为空")
    rows_to_write = normalize_tag_rows(raw_tags)
    if entity_type == "deck" and rows_to_write:
        deck_row = db.one(conn, "SELECT is_owner_deck FROM decks WHERE deck_id=?", (entity_id,))
        if deck_row and deck_row["is_owner_deck"] != 1:
            raise VaultError("FRIEND_DECK_READONLY", "牌友套牌为只读，无法编辑标签")
    existing = {
        r["tag"]: r
        for r in db.rows(
            conn,
            "SELECT * FROM vault_tags WHERE entity_type=? AND entity_id=? ORDER BY sort_order, tag",
            (entity_type, entity_id),
        )
    }
    old_order = list(existing.keys())
    new_order = [t for t, _, _ in rows_to_write]
    if old_order == new_order and all(
        (existing[t]["tag_key"], existing[t]["tag_value"], existing[t]["sort_order"]) == (k, v, idx)
        for idx, (t, k, v) in enumerate(rows_to_write)
    ):
        return False
    for removed in set(existing) - set(new_order):
        conn.execute(
            "DELETE FROM vault_tags WHERE entity_type=? AND entity_id=? AND tag=?",
            (entity_type, entity_id, removed),
        )
    stamp = db.now()
    for idx, (tag, key, val) in enumerate(rows_to_write):
        if tag in existing:
            old = existing[tag]
            if (old["tag_key"], old["tag_value"], old["sort_order"]) != (key, val, idx):
                conn.execute(
                    "UPDATE vault_tags SET tag_key=?, tag_value=?, sort_order=? "
                    "WHERE entity_type=? AND entity_id=? AND tag=?",
                    (key, val, idx, entity_type, entity_id, tag),
                )
        else:
            db.put(
                conn,
                "vault_tags",
                dict(
                    entity_type=entity_type,
                    entity_id=entity_id,
                    tag=tag,
                    tag_key=key,
                    tag_value=val,
                    sort_order=idx,
                    created_at=stamp,
                ),
            )
    return True


def delete_tags(conn, entity_type, entity_id):
    _check_entity_type(entity_type)
    cur = conn.execute("DELETE FROM vault_tags WHERE entity_type=? AND entity_id=?", (entity_type, entity_id))
    return cur.rowcount > 0


def clone_tags(conn, entity_type, source_id, target_id):
    _check_entity_type(entity_type)
    source_tags = get_tags(conn, entity_type, source_id)
    if source_tags:
        replace_tags(conn, entity_type, target_id, source_tags)
    else:
        delete_tags(conn, entity_type, target_id)
    return source_tags
