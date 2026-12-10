"""SQLite schema, safe schema migrations, and transaction support."""
import json
import os
import shutil
import sqlite3
import unicodedata
import uuid
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath

from .config import VaultError, guard_location

LEGACY_NOTE_COL = "obsi" + "dian_note_name"

DECK_CARDS_DEFINITION = """(
    deck_id TEXT NOT NULL,
    en_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('commander', 'main')),
    qty INTEGER NOT NULL CHECK(qty >= 1),
    binder_section_label TEXT NOT NULL DEFAULT '',
    note_section_label TEXT NOT NULL DEFAULT '',
    physical_status TEXT NOT NULL DEFAULT 'genuine'
        CHECK(physical_status IN ('genuine', 'proxy', 'in_transit', 'unowned', 'untracked')),
    collector_number TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (deck_id, en_name, role),
    FOREIGN KEY (deck_id) REFERENCES decks(deck_id) ON DELETE CASCADE,
    FOREIGN KEY (en_name) REFERENCES cards(en_name)
)"""

SCHEMA = f"""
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
CREATE TABLE deck_cards {DECK_CARDS_DEFINITION};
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

TABLE_KEYS = {
    "cards": ("en_name",), "decks": ("deck_id",), "deck_cards": ("deck_id", "en_name", "role"),
    "binder_items": ("en_name",), "in_transit_items": ("id",), "precon_maybe_items": ("en_name",),
    "idle_proxies": ("en_name",), "meta": ("key",),
}

SCHEMA_VERSION = "4"
SUPPORTED_SCHEMA_VERSIONS = ("1", "2", "3", SCHEMA_VERSION)
LEGACY_COLUMN_ALIASES = {"decks": {LEGACY_NOTE_COL: "note_filename"}}
V3_TABLES = frozenset(TABLE_KEYS) | {"audit_log", "sync_state"}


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


@contextmanager
def lock(paths, write):
    path = paths.db.with_name(paths.db.name + ".lock")
    guard_location(path)
    if path.is_symlink():
        raise ValueError("锁文件不能重定向")
    if write:
        path.parent.mkdir(parents=True, exist_ok=True)
    if not write and not path.exists():
        yield
        return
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


def connect(database):
    conn = sqlite3.connect(database, uri=True, isolation_level=None)
    conn.create_function("casefold", 1, str.casefold, deterministic=True)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def initialize(conn):
    conn.executescript(SCHEMA)
    for key, value in (("vault_id", str(uuid.uuid4())), ("state_key_mode", "logical"),
                       ("schema_version", SCHEMA_VERSION), ("gc_list_date", "2026-02-09"),
                       ("gc_list_count", "53")):
        set_meta(conn, key, value)


def _table_columns(conn, table, schema="main"):
    return {r[1] for r in conn.execute(f"PRAGMA {schema}.table_xinfo({table})")}


def _v3_table_columns():
    with closing(sqlite3.connect(":memory:")) as reference:
        reference.executescript(SCHEMA)
        return {table: frozenset(_table_columns(reference, table)) for table in V3_TABLES}


V3_TABLE_COLUMNS: dict[str, frozenset[str]] = _v3_table_columns()


def _supports_unowned(conn, schema):
    ddl = conn.execute(f"SELECT sql FROM {schema}.sqlite_master WHERE type='table' AND name='deck_cards'").fetchone()
    return ddl is not None and "'unowned'" in ddl[0]


def assert_schema_lineage(conn, *, schema="main"):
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
    if "meta" not in tables:
        return None
    if not {"key", "value"} <= _table_columns(conn, "meta", schema):
        raise VaultError("SCHEMA_COLLISION", "数据库版本表缺少必要列", table="meta")
    version = one(conn, f"SELECT value FROM {schema}.meta WHERE key='schema_version'").get("value") or "1"
    if version not in SUPPORTED_SCHEMA_VERSIONS:
        raise VaultError("UNSUPPORTED_SCHEMA", f"不支持的 schema_version {version!r}")
    legacy = version in ("1", "2")
    extra = tables - V3_TABLES
    missing = set() if legacy else V3_TABLES - tables
    if extra or missing:
        raise VaultError("SCHEMA_COLLISION", "数据库表与声明的版本不符",
                         extra_tables=sorted(extra), missing_tables=sorted(missing))
    for table in sorted(tables):
        actual = _table_columns(conn, table, schema)
        expected = V3_TABLE_COLUMNS[table]
        allowed = expected | LEGACY_COLUMN_ALIASES.get(table, {}).keys() if legacy else expected
        extra = actual - allowed
        missing = set() if legacy else expected - actual
        if extra or missing:
            raise VaultError("SCHEMA_COLLISION", "数据库列与声明的版本不符", table=table,
                             extra_columns=sorted(extra), missing_columns=sorted(missing))
    if version == SCHEMA_VERSION and not _supports_unowned(conn, schema):
        raise VaultError("SCHEMA_COLLISION", "槽位表缺少未持有状态", table="deck_cards")
    return version


def ensure_schema(conn):
    """Idempotently migrate schema v1/v2/v3 databases to v4; reject newer or colliding schemas."""
    raw_version = meta(conn, "schema_version") or "1"
    try:
        numeric = int(raw_version)
    except ValueError as err:
        raise VaultError("UNSUPPORTED_SCHEMA", f"不支持的 schema_version {raw_version!r}") from err
    if numeric > int(SCHEMA_VERSION):
        raise VaultError("UNSUPPORTED_SCHEMA", "数据库版本高于当前插件，请升级插件")
    if raw_version not in SUPPORTED_SCHEMA_VERSIONS:
        raise VaultError("UNSUPPORTED_SCHEMA", f"不支持的 schema_version {raw_version!r}")
    assert_schema_lineage(conn)

    migrated = {"v2": False, "v3": False, "v4": False, "meta_updated": False}
    for table in ("binder_items", "deck_cards"):
        cols = _table_columns(conn, table)
        if "collector_number" not in cols:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN collector_number TEXT NOT NULL DEFAULT ''")
            migrated["v2"] = True

    deck_cols = _table_columns(conn, "decks")
    if LEGACY_NOTE_COL in deck_cols and "note_filename" not in deck_cols:
        if sqlite3.sqlite_version_info < (3, 25, 0):
            raise VaultError("SQLITE_TOO_OLD", "当前 Python 链接的 SQLite 低于 3.25，请升级 Python 后重试迁移")
        conn.execute(f"ALTER TABLE decks RENAME COLUMN {LEGACY_NOTE_COL} TO note_filename")
        migrated["v3"] = True

    if not _supports_unowned(conn, "main"):
        conn.execute(f"CREATE TABLE deck_cards_v4 {DECK_CARDS_DEFINITION}")
        columns = ("rowid, deck_id, en_name, role, qty, binder_section_label, note_section_label, "
                   "physical_status, collector_number, note")
        conn.execute(f"INSERT INTO deck_cards_v4 ({columns}) SELECT {columns} FROM deck_cards ORDER BY rowid")
        conn.execute("DROP TABLE deck_cards")
        conn.execute("ALTER TABLE deck_cards_v4 RENAME TO deck_cards")
        migrated["v4"] = True

    if not meta(conn, "initialized_at") and meta(conn, "bootstrapped_at"):
        set_meta(conn, "initialized_at", meta(conn, "bootstrapped_at"))
        migrated["meta_updated"] = True

    if raw_version != SCHEMA_VERSION:
        set_meta(conn, "schema_version", SCHEMA_VERSION)
        migrated["meta_updated"] = True

    assert_schema_lineage(conn)
    return migrated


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
    tables = {r["name"] for r in rows(conn, "SELECT name FROM sqlite_master WHERE type='table'")}
    if "meta" not in tables or "decks" not in tables:
        return False
    version = meta(conn, "schema_version")
    return version in ("1", "2", "3")


def read_connection(p, tmp, *, writable_copy=False):
    # SQLite can create a shared-memory sidecar even in ro mode. Snapshot both
    # files under the vault lock, then open the private bytes with the WAL visible.
    path = Path(tmp) / "read.sqlite3"
    wal = Path(str(p.db) + "-wal")
    dst_wal = Path(str(path) + "-wal")
    for attempt in range(2):
        shutil.copyfile(p.db, path)
        if dst_wal.exists():
            dst_wal.unlink()
        if wal.exists():
            try:
                shutil.copyfile(wal, dst_wal)
            except FileNotFoundError:
                if attempt == 0:
                    continue
        break
    source = connect(path.as_uri() + "?mode=ro")
    try:
        assert_schema_lineage(source)
        migrate_in_mem = _needs_memory_migration(source)
    except BaseException:
        source.close()
        raise
    if not writable_copy and not migrate_in_mem:
        return source
    with closing(source):
        conn = connect(":memory:")
        source.backup(conn)
    if migrate_in_mem and not writable_copy:
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            ensure_schema(conn)
    return conn
