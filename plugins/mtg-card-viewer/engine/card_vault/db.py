"""SQLite schema, schema lineage, and transaction support."""
import hashlib
import json
import os
import shutil
import sqlite3
import unicodedata
import uuid
from contextlib import ExitStack, closing, contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath

from .config import VaultError, assert_not_redirected, guard_location

BUSY_TIMEOUT_MS = 5000
STATE_TABLE = "sync_state"
LEGACY_NOTE_COL = "obsi" + "dian_note_name"

DECK_CARDS_V3_DEFINITION = """(
    deck_id TEXT NOT NULL,
    en_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('commander', 'main')),
    qty INTEGER NOT NULL CHECK(qty >= 1),
    binder_section_label TEXT NOT NULL DEFAULT '',
    note_section_label TEXT NOT NULL DEFAULT '',
    physical_status TEXT NOT NULL DEFAULT 'genuine'
        CHECK(physical_status IN ('genuine', 'proxy', 'in_transit', 'untracked')),
    collector_number TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (deck_id, en_name, role),
    FOREIGN KEY (deck_id) REFERENCES decks(deck_id) ON DELETE CASCADE,
    FOREIGN KEY (en_name) REFERENCES cards(en_name)
)"""
DECK_CARDS_V4_DEFINITION = DECK_CARDS_V3_DEFINITION.replace("'untracked'", "'unowned', 'untracked'")

V3_SCHEMA = f"""
CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE cards (
    en_name TEXT PRIMARY KEY,
    zh_name TEXT NOT NULL DEFAULT '',
    mana_cost TEXT NOT NULL DEFAULT '',
    color_identity TEXT NOT NULL DEFAULT '',
    primary_category TEXT NOT NULL DEFAULT '',
    binder_bucket TEXT NOT NULL DEFAULT '',
    is_mdfc INTEGER NOT NULL DEFAULT 0,
    is_enchantment INTEGER NOT NULL DEFAULT 0 CHECK(is_enchantment IN (0,1)),
    is_saga INTEGER NOT NULL DEFAULT 0,
    is_basic_land INTEGER NOT NULL DEFAULT 0,
    is_game_changer INTEGER NOT NULL DEFAULT 0,-- 1=官方 Game Changer
    scryfall_uri TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);
CREATE TABLE decks (
    deck_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    short_name TEXT NOT NULL,
    note_filename TEXT NOT NULL,
    repo_txt_file TEXT NOT NULL UNIQUE,
    author TEXT NOT NULL,
    is_owner_deck INTEGER NOT NULL DEFAULT 0,
    num_commanders INTEGER NOT NULL DEFAULT 1 CHECK(num_commanders IN (1, 2)),
    colors TEXT NOT NULL DEFAULT '',
    bracket TEXT NOT NULL DEFAULT '',
    group_tag TEXT NOT NULL DEFAULT '待分档',
    binder_section_order INTEGER,
    binder_short_label TEXT NOT NULL DEFAULT '',
    binder_intro_note TEXT NOT NULL DEFAULT '',
    notes_markdown TEXT NOT NULL DEFAULT '',
    deck_layout_mode TEXT NOT NULL DEFAULT 'standard'
        CHECK(deck_layout_mode IN ('standard', 'garnet_saga')),
    updated_at TEXT NOT NULL
);
CREATE TABLE deck_cards {DECK_CARDS_V3_DEFINITION};
CREATE TABLE binder_items (
    en_name TEXT PRIMARY KEY,
    bucket TEXT NOT NULL CHECK(bucket IN ('地牌','白色','蓝色','黑色','红色','绿色','多色','神器与无色')),
    qty INTEGER NOT NULL CHECK(qty >= 1),
    qty_at_least INTEGER NOT NULL DEFAULT 0 CHECK(qty_at_least IN (0, 1)),
    qty_verified INTEGER NOT NULL DEFAULT 1 CHECK(qty_verified IN (0, 1)),
    collector_number TEXT NOT NULL DEFAULT '',
    cost_or_color TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    display_zh_override TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (en_name) REFERENCES cards(en_name)
);
CREATE TABLE in_transit_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    en_name TEXT NOT NULL,
    qty INTEGER NOT NULL DEFAULT 1 CHECK(qty >= 1),
    target_deck_id TEXT,
    status TEXT NOT NULL DEFAULT 'ordered' CHECK(status IN ('ordered', 'arrived', 'cancelled')),
    status_label TEXT NOT NULL DEFAULT '在途（已购）',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (en_name) REFERENCES cards(en_name),
    FOREIGN KEY (target_deck_id) REFERENCES decks(deck_id)
);
CREATE TABLE precon_maybe_items (
    en_name TEXT PRIMARY KEY,
    bucket TEXT NOT NULL CHECK(bucket IN ('地牌','白色','蓝色','黑色','红色','绿色','多色','神器与无色')),
    precon_sources TEXT NOT NULL,
    cost_or_color TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    FOREIGN KEY (en_name) REFERENCES cards(en_name)
);
CREATE TABLE idle_proxies (
    en_name TEXT PRIMARY KEY,
    qty INTEGER NOT NULL CHECK(qty >= 1),
    cost_or_color TEXT NOT NULL DEFAULT '',
    status_label TEXT NOT NULL DEFAULT '闲置代牌',
    notes TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (en_name) REFERENCES cards(en_name)
);
CREATE TABLE audit_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    tx_id TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    agent TEXT NOT NULL,
    command TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    entity_type TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    action TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT
);

CREATE TABLE sync_state (
    target_path TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    tx_id TEXT NOT NULL DEFAULT ''
);
"""

V4_ADDITIONS_DDL = """
CREATE TABLE IF NOT EXISTS card_printings (
    en_name          TEXT NOT NULL,
    set_code         TEXT NOT NULL,
    collector_number TEXT NOT NULL,
    set_name         TEXT NOT NULL DEFAULT '',
    rarity           TEXT NOT NULL DEFAULT '',
    released_at      TEXT NOT NULL DEFAULT '',
    scryfall_id      TEXT NOT NULL DEFAULT '', -- 可选：英文或默认基准印刷 UUID（不代表特定语言）
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (en_name, set_code, collector_number),
    CHECK (set_code != '' AND set_code = lower(trim(set_code))),
    CHECK (collector_number != '' AND collector_number = trim(collector_number)),
    FOREIGN KEY (en_name) REFERENCES cards(en_name)
);

CREATE TABLE IF NOT EXISTS deck_card_printings (
    deck_id          TEXT NOT NULL,
    en_name          TEXT NOT NULL,
    role             TEXT NOT NULL CHECK (role IN ('commander', 'main')),
    set_code         TEXT NOT NULL,
    collector_number TEXT NOT NULL,
    lang             TEXT NOT NULL DEFAULT '',
    finish           TEXT NOT NULL DEFAULT '',
    qty              INTEGER NOT NULL CHECK (qty >= 1),
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (deck_id, en_name, role, set_code, collector_number, lang, finish),
    CHECK (lang = lower(trim(lang))),
    CHECK (finish = lower(trim(finish))),
    FOREIGN KEY (deck_id, en_name, role)
        REFERENCES deck_cards(deck_id, en_name, role) ON DELETE CASCADE,
    FOREIGN KEY (en_name, set_code, collector_number)
        REFERENCES card_printings(en_name, set_code, collector_number)
);

CREATE TABLE IF NOT EXISTS item_printings (
    location         TEXT NOT NULL CHECK (location IN ('binder', 'proxy', 'transit')),
    en_name          TEXT NOT NULL,
    set_code         TEXT NOT NULL,
    collector_number TEXT NOT NULL,
    lang             TEXT NOT NULL DEFAULT '',
    finish           TEXT NOT NULL DEFAULT '',
    qty              INTEGER NOT NULL CHECK (qty >= 1),
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (location, en_name, set_code, collector_number, lang, finish),
    CHECK (lang = lower(trim(lang))),
    CHECK (finish = lower(trim(finish))),
    FOREIGN KEY (en_name) REFERENCES cards(en_name),
    FOREIGN KEY (en_name, set_code, collector_number)
        REFERENCES card_printings(en_name, set_code, collector_number)
);

CREATE INDEX IF NOT EXISTS idx_deck_card_printings_printing
    ON deck_card_printings(en_name, set_code, collector_number);
CREATE INDEX IF NOT EXISTS idx_item_printings_printing
    ON item_printings(en_name, set_code, collector_number);
"""
V4_SCHEMA = V3_SCHEMA.replace(DECK_CARDS_V3_DEFINITION, DECK_CARDS_V4_DEFINITION) + V4_ADDITIONS_DDL

V5_ADDITIONS_DDL = """
CREATE TABLE IF NOT EXISTS binders (
    binder_id  TEXT PRIMARY KEY NOT NULL,
    name       TEXT NOT NULL,
    page_rows  INTEGER NOT NULL DEFAULT 3 CHECK (typeof(page_rows)='integer' AND page_rows BETWEEN 1 AND 8),
    page_cols  INTEGER NOT NULL DEFAULT 3 CHECK (typeof(page_cols)='integer' AND page_cols BETWEEN 1 AND 8),
    pages      INTEGER NOT NULL DEFAULT 20 CHECK (typeof(pages)='integer' AND pages BETWEEN 1 AND 200),
    sort_order INTEGER NOT NULL DEFAULT 0 CHECK (typeof(sort_order)='integer'),
    notes      TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (substr(binder_id, 1, 3) = 'bd_' AND length(binder_id) BETWEEN 5 AND 32
           AND substr(binder_id, 4) NOT GLOB '*[^0-9a-f]*'),
    CHECK (length(trim(name)) BETWEEN 1 AND 64 AND name = trim(name))
);

CREATE TABLE IF NOT EXISTS binder_entries (
    entry_id         TEXT PRIMARY KEY NOT NULL,
    binder_id        TEXT,
    page             INTEGER,
    pocket           INTEGER,
    slot_order       INTEGER NOT NULL DEFAULT 0 CHECK (typeof(slot_order)='integer' AND slot_order >= 0),
    en_name          TEXT NOT NULL,
    qty              INTEGER NOT NULL CHECK (typeof(qty)='integer' AND qty >= 1),
    set_code         TEXT,
    collector_number TEXT,
    lang             TEXT NOT NULL DEFAULT '',
    finish           TEXT NOT NULL DEFAULT '',
    note             TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    CHECK (substr(entry_id, 1, 3) = 'be_' AND length(entry_id) BETWEEN 5 AND 40
           AND substr(entry_id, 4) NOT GLOB '*[^0-9a-f]*'),
    CHECK ((binder_id IS NULL AND page IS NULL AND pocket IS NULL)
           OR (binder_id IS NOT NULL AND page IS NOT NULL AND pocket IS NOT NULL
               AND typeof(page)='integer' AND page >= 1
               AND typeof(pocket)='integer' AND pocket >= 1)),
    CHECK ((set_code IS NULL AND collector_number IS NULL AND lang = '' AND finish = '')
           OR (set_code IS NOT NULL AND collector_number IS NOT NULL
               AND set_code != '' AND set_code = lower(trim(set_code))
               AND collector_number != '' AND collector_number = trim(collector_number))),
    CHECK (lang = lower(trim(lang))),
    CHECK (finish = lower(trim(finish))),
    FOREIGN KEY (binder_id) REFERENCES binders(binder_id) ON DELETE RESTRICT,
    FOREIGN KEY (en_name) REFERENCES cards(en_name),
    FOREIGN KEY (en_name, set_code, collector_number)
        REFERENCES card_printings(en_name, set_code, collector_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_binders_name_nocase
    ON binders(lower(name));
CREATE INDEX IF NOT EXISTS idx_binder_entries_loc
    ON binder_entries(binder_id, page, pocket, slot_order, entry_id);
CREATE INDEX IF NOT EXISTS idx_binder_entries_card
    ON binder_entries(en_name);
CREATE INDEX IF NOT EXISTS idx_binder_entries_printing
    ON binder_entries(en_name, set_code, collector_number)
    WHERE set_code IS NOT NULL;
"""
V5_SCHEMA = V4_SCHEMA + V5_ADDITIONS_DDL

V6_ADDITIONS_DDL = """
CREATE TABLE IF NOT EXISTS vault_tags (
    entity_type TEXT NOT NULL CHECK (entity_type IN ('binder', 'deck', 'entry')),
    entity_id   TEXT NOT NULL,
    tag         TEXT NOT NULL,
    tag_key     TEXT NOT NULL DEFAULT '',
    tag_value   TEXT NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(sort_order)='integer' AND sort_order >= 0),
    created_at  TEXT NOT NULL,
    PRIMARY KEY (entity_type, entity_id, tag),
    CHECK (length(tag) BETWEEN 1 AND 64 AND tag = trim(tag)),
    CHECK ((tag_key = '' AND tag_value = tag)
           OR (tag_key != '' AND tag_value != '' AND tag = tag_key || ':' || tag_value))
);
CREATE INDEX IF NOT EXISTS idx_vault_tags_lookup
    ON vault_tags(entity_type, entity_id, sort_order, tag);
CREATE INDEX IF NOT EXISTS idx_vault_tags_key
    ON vault_tags(tag_key, tag_value);
"""
SCHEMA = V5_SCHEMA + V6_ADDITIONS_DDL

TABLE_KEYS = {
    "meta": ("key",),
    "cards": ("en_name",),
    "card_printings": ("en_name", "set_code", "collector_number"),
    "decks": ("deck_id",),
    "deck_cards": ("deck_id", "en_name", "role"),
    "deck_card_printings": ("deck_id", "en_name", "role", "set_code", "collector_number", "lang", "finish"),
    "binders": ("binder_id",),
    "binder_items": ("en_name",),
    "binder_entries": ("entry_id",),
    "item_printings": ("location", "en_name", "set_code", "collector_number", "lang", "finish"),
    "in_transit_items": ("id",),
    "precon_maybe_items": ("en_name",),
    "idle_proxies": ("en_name",),
    "vault_tags": ("entity_type", "entity_id", "tag"),
}

SCHEMA_FAMILY = "upstream"
SCHEMA_VERSION = "6"
SUPPORTED_SCHEMA_VERSIONS = ("1", "2", "3", "4", "5", SCHEMA_VERSION)
LEGACY_COLUMN_ALIASES = {"decks": {LEGACY_NOTE_COL: "note_filename"}}
V3_TABLES = frozenset(("meta", "cards", "decks", "deck_cards", "binder_items", "in_transit_items",
                       "precon_maybe_items", "idle_proxies", "audit_log", "sync_state"))
V4_TABLES = frozenset(("meta", "cards", "decks", "deck_cards", "binder_items", "in_transit_items",
                       "precon_maybe_items", "idle_proxies", "card_printings", "deck_card_printings",
                       "item_printings", "audit_log", "sync_state"))
V5_TABLES = V4_TABLES | {"binders", "binder_entries"}
V6_TABLES = V5_TABLES | {"vault_tags"}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def rows(conn, sql, params=()):
    return [dict(r) for r in conn.execute(sql, params)]


def one(conn, sql, params=()):
    row = conn.execute(sql, params).fetchone()
    return dict(row) if row else {}


def put(conn, table, values):
    cols = list(values)
    conn.execute(f"INSERT INTO {table} ({','.join(cols)}) VALUES ({','.join('?'*len(cols))})",
                 [values[c] for c in cols])


def meta(conn, key, default=""):
    return one(conn, "SELECT value FROM meta WHERE key=?", (key,)).get("value", default)


def initialized_at(conn):
    return meta(conn, "initialized_at") or meta(conn, "bootstrapped_at")


def set_meta(conn, key, value):
    conn.execute("INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                 (key, value))


_read_locks = ContextVar("read_locks", default={})


@contextmanager
def _file_lock(path, write):
    assert_not_redirected(path, "锁文件不能重定向")
    mode = "a+b" if write else "rb"
    with path.open(mode) as handle:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK if write else msvcrt.LK_RLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        yield


@contextmanager
def lock(paths, write):
    path = paths.db.with_name(paths.db.name + ".lock")
    guard_location(path)
    if write:
        path.parent.mkdir(parents=True, exist_ok=True)
        with _file_lock(path, write=True):
            yield
        return
    with ExitStack() as stack:
        acquired = False

        def acquire():
            nonlocal acquired
            if not acquired and (path.is_symlink() or path.exists()):
                stack.enter_context(_file_lock(path, write=False))
                acquired = True
            return acquired

        acquire()
        token = _read_locks.set({**_read_locks.get(), path: acquire})
        try:
            yield
        finally:
            _read_locks.reset(token)


def ensure_read_lock(paths):
    """Acquire the shared lock if available. Return whether the reader holds it."""
    path = paths.db.with_name(paths.db.name + ".lock")
    acquire = _read_locks.get().get(path)
    return acquire() if acquire else False


def connect(database):
    conn = sqlite3.connect(database, uri=True, isolation_level=None)
    conn.create_function("casefold", 1, str.casefold, deterministic=True)
    conn.row_factory = sqlite3.Row
    conn.execute(f"PRAGMA busy_timeout={int(BUSY_TIMEOUT_MS)}")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def switch_to_delete(conn, *, raise_on_error=False) -> bool:
    try:
        if conn.execute("PRAGMA journal_mode").fetchone()[0] == "delete":
            return True
        return conn.execute("PRAGMA journal_mode=DELETE").fetchone()[0] == "delete"
    except sqlite3.OperationalError:
        if raise_on_error:
            raise
        return False


def initialize(conn):
    conn.executescript(SCHEMA)
    for key, value in (("vault_id", str(uuid.uuid4())), ("state_key_mode", "logical"),
                       ("schema_version", SCHEMA_VERSION), ("schema_family", SCHEMA_FAMILY), ("gc_list_date", "2026-02-09"),
                       ("gc_list_count", "53")):
        set_meta(conn, key, value)


def _table_columns(conn, table, schema="main"):
    return {r[1] for r in conn.execute(f"PRAGMA {schema}.table_xinfo({table})")}


def _reference_columns(ddl, tables):
    with closing(sqlite3.connect(":memory:")) as reference:
        reference.executescript(ddl)
        return {table: frozenset(_table_columns(reference, table)) for table in tables}


V3_TABLE_COLUMNS = _reference_columns(V3_SCHEMA, V3_TABLES)
V4_TABLE_COLUMNS = _reference_columns(V4_SCHEMA, V4_TABLES)
V5_TABLE_COLUMNS = _reference_columns(V5_SCHEMA, V5_TABLES)
V6_TABLE_COLUMNS = _reference_columns(SCHEMA, V6_TABLES)
VERSION_TABLE_COLUMNS = {
    "3": V3_TABLE_COLUMNS,
    "4": V4_TABLE_COLUMNS,
    "5": V5_TABLE_COLUMNS,
    "6": V6_TABLE_COLUMNS,
}


def raw_schema_info(conn, *, schema="main"):
    """Check table and column names before reading, migrating or restoring a vault."""
    if schema not in ("main", "saved"):
        raise ValueError(f"非法数据库 schema {schema!r}")
    tables = {
        r["name"]
        for r in rows(
            conn,
            f"SELECT name FROM {schema}.sqlite_master "
            "WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
        )
    }
    fields = {}
    if "meta" in tables:
        if not {"key", "value"} <= _table_columns(conn, "meta", schema):
            raise VaultError("SCHEMA_COLLISION", "数据库版本表缺少必要列", table="meta")
        fields = dict(conn.execute(f"SELECT key,value FROM {schema}.meta "
                                   "WHERE key IN ('schema_version','schema_family')"))
    objects = rows(conn, f"SELECT type,name FROM {schema}.sqlite_master WHERE type IN ('view','trigger') ORDER BY name")
    version = (fields.get("schema_version") or "1") if "meta" in tables else None
    return dict(schema_version=version,
                schema_family=fields.get("schema_family"), tables=sorted(tables), objects=objects)


def _supports_unowned(conn, schema="main"):
    ddl = conn.execute(f"SELECT sql FROM {schema}.sqlite_master WHERE type='table' AND name='deck_cards'").fetchone()
    return ddl is not None and "'unowned'" in ddl[0]


def assert_schema_lineage(conn, *, schema="main"):
    info = raw_schema_info(conn, schema=schema)
    version = info["schema_version"]
    tables = set(info["tables"])
    if version is None:
        raise VaultError("SCHEMA_COLLISION", "数据库缺少版本表")
    if version not in SUPPORTED_SCHEMA_VERSIONS:
        raise VaultError("UNSUPPORTED_SCHEMA", f"不支持的 schema_version {version!r}")
    legacy = version in ("1", "2")
    if version in ("4", "5", "6") and info["schema_family"] != SCHEMA_FAMILY:
        raise VaultError("SCHEMA_COLLISION", "schema_family 与官方版本不符")
    columns = VERSION_TABLE_COLUMNS.get(version, V3_TABLE_COLUMNS)
    extra = tables - columns.keys()
    missing = set() if legacy else columns.keys() - tables
    if extra or missing:
        raise VaultError("SCHEMA_COLLISION", "数据库表与声明的版本不符",
                         extra_tables=sorted(extra), missing_tables=sorted(missing))
    for table in sorted(tables):
        actual = _table_columns(conn, table, schema)
        expected = columns[table]
        allowed = expected | LEGACY_COLUMN_ALIASES.get(table, {}).keys() if legacy else expected
        extra = actual - allowed
        missing = set() if legacy else expected - actual
        if extra or missing:
            raise VaultError("SCHEMA_COLLISION", "数据库列与声明的版本不符", table=table,
                             extra_columns=sorted(extra), missing_columns=sorted(missing))
    if version in ("4", "5", "6") and not _supports_unowned(conn, schema):
        raise VaultError("SCHEMA_COLLISION", "槽位表缺少未持有状态", table="deck_cards")
    return version


def ensure_schema(conn):
    if assert_schema_lineage(conn) != SCHEMA_VERSION:
        raise VaultError("SCHEMA_MIGRATION_REQUIRED", "请先执行 schema migrate")


def ddl_statements(script):
    for statement in script.split(";"):
        if statement.strip():
            yield statement.strip()


def backfill_binder_entries(conn, *, strict=True):
    if conn.execute("SELECT 1 FROM binder_entries LIMIT 1").fetchone():
        return
    if not conn.execute("SELECT 1 FROM binder_items LIMIT 1").fetchone():
        return
    vault_id = meta(conn, "vault_id") or "vault"
    slot_seq = 0
    for row in rows(conn, "SELECT * FROM binder_items ORDER BY sort_order,en_name"):
        name = row["en_name"]
        groups = rows(conn, "SELECT set_code,collector_number,lang,finish,qty,created_at,updated_at "
                      "FROM item_printings WHERE location='binder' AND en_name=? "
                      "ORDER BY set_code,collector_number,lang,finish", (name,))
        remaining = row["qty"]
        overflow = sum(g["qty"] for g in groups) > remaining
        if strict and overflow:
            raise VaultError("PRINTING_OVERFLOW", f"{name} 版本分配超过卡本库存")
        groups.append(dict(qty=remaining, created_at=row["updated_at"], updated_at=row["updated_at"]))
        for idx, group in enumerate(groups):
            if not remaining:
                break
            group["qty"] = min(group["qty"], remaining)
            digest = hashlib.sha256(f"{vault_id}:{name}:{idx}".encode("utf-8")).hexdigest()
            put(conn, "binder_entries", dict(entry_id="be_" + digest[:12], en_name=name, slot_order=slot_seq, **group))
            slot_seq += 1
            remaining -= group["qty"]
        if overflow:
            # Only the disposable read copy may reconcile an over-allocated legacy row.
            from . import binders, printings
            binders.sync_binder_rollups(conn, [name])
            printings.prune_unused_printings(conn)


def upgrade_in_memory(conn, *, defer_indexes=False, defer_v5_backfill=False, strict_backfill=True):
    """Build the current schema on a private copy or in a validated migration transaction."""
    for ddl in ddl_statements(V3_SCHEMA):
        table = ddl.split()[2]
        if not _table_columns(conn, table):
            conn.execute(ddl)
    prior_version = meta(conn, "schema_version") or "1"
    if LEGACY_NOTE_COL in _table_columns(conn, "decks"):
        conn.execute(f"ALTER TABLE decks RENAME COLUMN {LEGACY_NOTE_COL} TO note_filename")
    with closing(sqlite3.connect(":memory:")) as reference:
        for ddl in ddl_statements(V3_SCHEMA):
            reference.execute(ddl)
        for table in V3_TABLES:
            existing = _table_columns(conn, table)
            for _, name, dtype, required, default, pk in reference.execute(f"PRAGMA table_info({table})"):
                if name in existing:
                    continue
                if pk:
                    raise VaultError("SCHEMA_COLLISION", "旧表缺少主键列", table=table, column=name)
                definition = dtype + (" NOT NULL" if required else "")
                if default is not None:
                    definition += " DEFAULT " + default
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
    if not meta(conn, "initialized_at") and meta(conn, "bootstrapped_at"):
        set_meta(conn, "initialized_at", meta(conn, "bootstrapped_at"))
    if not _supports_unowned(conn):
        conn.execute(f"CREATE TABLE deck_cards_v4 {DECK_CARDS_V4_DEFINITION}")
        columns = ("rowid, deck_id, en_name, role, qty, binder_section_label, note_section_label, "
                   "physical_status, collector_number, note")
        conn.execute(f"INSERT INTO deck_cards_v4 ({columns}) SELECT {columns} FROM deck_cards ORDER BY rowid")
        conn.execute("DROP TABLE deck_cards")
        conn.execute("ALTER TABLE deck_cards_v4 RENAME TO deck_cards")
    for ddl in ddl_statements(V4_ADDITIONS_DDL + V5_ADDITIONS_DDL + V6_ADDITIONS_DDL):
        if not (defer_indexes and ddl.startswith(("CREATE INDEX", "CREATE UNIQUE INDEX"))):
            conn.execute(ddl)
    if not defer_v5_backfill and prior_version not in ("5", "6"):
        backfill_binder_entries(conn, strict=strict_backfill)
    set_meta(conn, "schema_version", SCHEMA_VERSION)
    set_meta(conn, "schema_family", SCHEMA_FAMILY)


def snapshot(conn):
    return {table: {tuple(row[k] for k in keys): row for row in rows(conn, f"SELECT * FROM {table}")}
            for table, keys in TABLE_KEYS.items()}


def record_changes(conn, before, after, tx, args, command):
    changes = 0

    def log(table, key, action, old, new):
        def encode(obj): return None if obj is None else json.dumps(obj, ensure_ascii=False)
        conn.execute("INSERT INTO audit_log(tx_id,timestamp,agent,command,reason,entity_type,entity_key,"
                     "action,before_json,after_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
                     (tx, now(), args.agent, command, args.reason, table, "/".join(map(str, key)),
                      action, encode(old), encode(new)))
    for table, current in after.items():
        prior = before[table]
        for key in sorted(prior.keys() | current.keys()):
            old, new = prior.get(key), current.get(key)
            if old == new:
                continue
            action = "insert" if old is None else "delete" if new is None else "update"
            if table == "precon_maybe_items" and new is None and key in after["binder_items"]:
                action = "auto_removed_from_precon"
            log(table, key, action, old, new)
            changes += 1
    if not changes:
        log("sync" if command == "sync" else "vault", (command,), command, None, None)
    return changes


def _components(rel):
    parts = rel.split("/")
    if (any(s in ("", ".", "..") for s in parts) or "\\" in rel or "\x00" in rel
            or any(PureWindowsPath(s).drive for s in parts)):
        raise ValueError(f"非法状态键 {rel!r}")
    return [unicodedata.normalize("NFC", s) for s in parts]


def resolve_state_key(key, paths):
    prefix, _, rel = key.partition(":")
    roots = {"repo": paths.repo, "docs": paths.docs}
    if prefix not in roots:
        raise ValueError(f"非法状态键 {key!r}")
    root = roots[prefix]
    path = root
    for segment in _components(rel):
        if path.is_dir():
            matches = [entry.name for entry in path.iterdir()
                       if unicodedata.normalize("NFC", entry.name).casefold() == segment.casefold()]
            if len(matches) > 1 or (matches and unicodedata.normalize("NFC", matches[0]) != segment):
                raise ValueError(f"文件名大小写或 NFC 冲突 {key}")
            if matches:
                segment = matches[0]
        path = path / segment
        if path.is_symlink():
            raise ValueError(f"状态键重定向或越界 {key}")
    if path.resolve() != path or not path.resolve().is_relative_to(root):
        raise ValueError(f"状态键重定向或越界 {key}")
    if prefix == "repo" and path.is_relative_to(paths.docs):
        raise ValueError(f"状态键根目录重叠 {key}")
    return guard_location(path)


def state_key(path, paths):
    path = Path(path)
    if path.resolve() != path:
        raise ValueError(f"状态路径重定向或越界 {path}")
    for prefix, root in (("docs", paths.docs), ("repo", paths.repo)):
        if path.is_relative_to(root):
            key = prefix + ":" + "/".join(_components(path.relative_to(root).as_posix()))
            resolve_state_key(key, paths)
            return key
    raise ValueError(f"无法映射状态路径 {path}")


def load_state(conn, paths):
    result = {}
    seen = set()
    for key, sha in conn.execute("SELECT target_path,sha256 FROM sync_state"):
        path = resolve_state_key(key, paths)
        canonical = state_key(path, paths)
        if canonical != key or canonical.casefold() in seen:
            raise ValueError(f"状态键冲突或未归一化 {key}")
        seen.add(canonical.casefold())
        result[path] = sha
    return result


def save_state(conn, paths, path, sha, tx):
    key = state_key(path, paths)
    conflict = conn.execute("SELECT target_path FROM sync_state WHERE casefold(target_path)=? AND target_path!=?",
                            (key.casefold(), key)).fetchone()
    if conflict:
        raise ValueError(f"状态键冲突 {key} / {conflict[0]}")
    conn.execute("INSERT INTO sync_state VALUES (?,?,?,?) ON CONFLICT(target_path) DO UPDATE SET "
                 "sha256=excluded.sha256,synced_at=excluded.synced_at,tx_id=excluded.tx_id "
                 "WHERE sync_state.sha256!=excluded.sha256", (key, sha, now(), tx))


def delete_state(conn, paths, path):
    conn.execute("DELETE FROM sync_state WHERE target_path=?", (state_key(path, paths),))


def is_tracked_state(conn, paths, path):
    return path in load_state(conn, paths)


def clear_state(conn):
    conn.execute("DELETE FROM sync_state")


def validate_database(conn, paths):
    if meta(conn, "state_key_mode") != "logical":
        raise ValueError("项目库必须使用 logical 状态键")
    version = meta(conn, "schema_version")
    if version not in SUPPORTED_SCHEMA_VERSIONS:
        raise VaultError("UNSUPPORTED_SCHEMA", "数据库版本不受支持，请升级插件")
    assert_schema_lineage(conn)
    if uuid.UUID(meta(conn, "vault_id")).version != 4:
        raise ValueError("无效 vault_id")
    load_state(conn, paths)


def _needs_memory_migration(conn):
    return (meta(conn, "schema_version") or "1") in ("1", "2", "3", "4", "5")


def _copy_read_database(source, dest, sidecars):
    for _ in range(2):
        shutil.copyfile(source, dest)
        retry = False
        for sidecar, copy in sidecars:
            copy.unlink(missing_ok=True)
            if sidecar.exists():
                try:
                    shutil.copyfile(sidecar, copy)
                except FileNotFoundError:
                    retry = True
        if not retry:
            break


def needs_private_read(database):
    with database.open("rb") as handle:
        handle.seek(18)
        header_modes = handle.read(2)
    return header_modes != b"\x01\x01" or Path(f"{database}-wal").exists() or Path(f"{database}-journal").exists()


def raw_read_connection(p, tmp):
    locked = ensure_read_lock(p)
    recover_journal = False
    path = p.db
    if not locked or needs_private_read(p.db):
        # SQLite can create shared memory in read-only WAL mode. Keep sidecars private.
        path = Path(tmp) / "read.sqlite3"
        copy_journal = Path(str(path) + "-journal")
        sidecars = ((Path(f"{p.db}-wal"), Path(f"{path}-wal")), (Path(f"{p.db}-journal"), copy_journal))
        Path(str(path) + "-shm").unlink(missing_ok=True)
        _copy_read_database(p.db, path, sidecars)
        if not locked and ensure_read_lock(p):
            # The first writer may have modified the files during the first copy.
            _copy_read_database(p.db, path, sidecars)
        recover_journal = copy_journal.exists()
    conn = connect(path.as_uri() + ("" if recover_journal else "?mode=ro"))
    try:
        if path == p.db:
            conn.execute("BEGIN")
        if recover_journal:
            conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
        conn.execute("PRAGMA query_only=ON")
    except BaseException:
        conn.close()
        raise
    return conn


def read_connection(p, tmp, *, writable_copy=False, allow_memory_upgrade=True, disk_info=None):
    source = raw_read_connection(p, tmp)
    try:
        assert_schema_lineage(source)
        if disk_info is not None:
            disk_info.update(raw_schema_info(source))
        migrate_in_mem = allow_memory_upgrade and _needs_memory_migration(source)
    except BaseException:
        source.close()
        raise
    if not writable_copy and not migrate_in_mem:
        return source
    with closing(source):
        conn = connect(":memory:")
        source.backup(conn)
    if migrate_in_mem:
        try:
            conn.execute("BEGIN")
            upgrade_in_memory(conn, strict_backfill=False)
            conn.commit()
        except BaseException:
            conn.close()
            raise
    return conn
