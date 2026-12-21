"""Read-only diagnostics on a private copy of a project vault."""
import platform
import sqlite3
import stat
import sys
import tempfile
import uuid
from contextlib import closing
from pathlib import Path

from . import db, migrate
from .config import ENGINE_VERSION, Paths
from .invariants import validate_all

ERRORS = (ValueError, OSError, sqlite3.Error, KeyError, TypeError)


def run(args):
    checks = []

    def add(name, status, detail):
        checks.append(dict(name=name, status=status, detail=detail))

    def test(name, function):
        try:
            detail = function()
            add(name, "PASS", detail if detail is not None else "正常")
        except ERRORS as exc:
            add(name, "FAIL", str(exc))

    def file_mode(path):
        try:
            mode = path.lstat().st_mode
        except FileNotFoundError:
            return 0
        if stat.S_ISLNK(mode):
            raise ValueError(f"符号链接 {path}")
        return mode

    def files(p):
        if not stat.S_ISREG(file_mode(p.db)):
            raise ValueError("数据库文件缺失")
        add("vault_file", "PASS", str(p.db))
        for suffix in (".lock", "-wal", "-shm", "-journal"):
            path = Path(str(p.db) + suffix)
            mode = file_mode(path)
            if mode and not stat.S_ISREG(mode):
                raise ValueError(f"附属文件类型异常 {path}")
            add("sidecar", "PASS", f"{suffix} {'存在' if mode else '无'}")
        for name in ("backups", "migrations"):
            folder = p.db.parent / name
            present = file_mode(folder)
            if present and not stat.S_ISDIR(present):
                raise ValueError(f"备份路径不是目录 {folder}")
            size = count = 0
            if present:
                for child in folder.rglob("*"):
                    if stat.S_ISREG(file_mode(child)):
                        size += child.lstat().st_size
                        if child.suffix == ".sqlite3":
                            count += 1
            add(name, "WARN" if name == "backups" and count > 50 else "PASS",
                f"{count} 份，{size} 字节" + ("，请核查自动清理" if name == "backups" and count > 50 else ""))

    def database(conn, p):
        info = db.raw_schema_info(conn)
        v = info["schema_version"]
        legacy = v in db.SUPPORTED_SCHEMA_VERSIONS and v != db.SCHEMA_VERSION
        level = "PASS" if v == db.SCHEMA_VERSION else "WARN" if legacy else "FAIL"
        add("schema_version", level, f"{v}，可执行 schema migrate" if legacy or v == "3-local" else v)
        add("schema_family", ("PASS" if info["schema_family"] == db.SCHEMA_FAMILY else "FAIL")
            if v in ("4", "5", "6") else "SKIP", info["schema_family"])
        columns = ({**db.V3_TABLE_COLUMNS, **migrate.LOCAL_COLUMNS} if v == "3-local"
                   else db.VERSION_TABLE_COLUMNS.get(v, db.V3_TABLE_COLUMNS))
        actual = set(info["tables"])
        extra = sorted(actual - columns.keys())
        missing = sorted(columns.keys() - actual)
        mismatch = extra or (missing and v not in ("1", "2"))
        add("schema_tables", "FAIL" if mismatch else "PASS", dict(extra=extra, missing=missing))
        differences = {}
        for table in sorted(actual & columns.keys()):
            names = db._table_columns(conn, table)
            if table == "decks" and v in ("1", "2", "3-local") and db.LEGACY_NOTE_COL in names:
                names = names - {db.LEGACY_NOTE_COL} | {"note_filename"}
            extra = sorted(names - columns[table])
            missing = sorted(columns[table] - names)
            if extra or (missing and v not in ("1", "2")):
                differences[table] = dict(extra=extra, missing=missing)
        add("schema_columns", "FAIL" if differences else "PASS", differences)
        if v in db.SUPPORTED_SCHEMA_VERSIONS:
            test("schema_lineage", lambda: db.assert_schema_lineage(conn))
        else:
            add("schema_lineage", "SKIP", v)
        def identity():
            if (db.meta(conn, "state_key_mode") != "logical" or uuid.UUID(db.meta(conn, "vault_id")).version != 4
                    or not db.initialized_at(conn)):
                raise ValueError("项目身份、状态键模式或初始化时间无效")
        test("meta_identity", identity)
        test(db.STATE_TABLE, lambda: len(db.load_state(conn, p)))
        integrity = [r[0] for r in conn.execute("PRAGMA integrity_check")]
        add("integrity", "PASS" if integrity == ["ok"] else "FAIL", integrity)
        foreign = db.rows(conn, "PRAGMA foreign_key_check")
        add("foreign_keys", "FAIL" if foreign else "PASS", foreign)
        if level == "FAIL" or any(c["status"] == "FAIL" for c in checks):
            add("invariants", "SKIP", "需先修复结构或迁移")
        elif legacy:
            with closing(db.connect(":memory:")) as trial:
                conn.backup(trial)
                trial.execute("BEGIN")
                db.upgrade_in_memory(trial)
                issues = validate_all(trial)
                add("invariants", "FAIL" if issues else "PASS", issues)
        else:
            issues = validate_all(conn)
            add("invariants", "FAIL" if issues else "PASS", issues)

    add("platform", "PASS", platform.system())
    add("python", "PASS" if sys.version_info >= (3, 10) else "FAIL", platform.python_version())
    add("sqlite", "PASS" if sqlite3.sqlite_version_info >= (3, 25) else "FAIL", sqlite3.sqlite_version)
    add("engine", "PASS", ENGINE_VERSION)
    stage = "project"
    try:
        p = Paths.from_args(args)
        add(stage, "PASS", str(p.repo))
        stage = "vault_file"
        files(p)
        stage = "database"
        with db.lock(p, False), tempfile.TemporaryDirectory() as tmp:
            try:
                conn = db.read_connection(p, tmp, allow_memory_upgrade=False)
            except ERRORS as exc:
                add("read_path", "WARN", str(exc))
                conn = db.raw_read_connection(p, tmp)
            with closing(conn):
                database(conn, p)
    except ERRORS as exc:
        add(stage, "FAIL", str(exc))
    counts = {level: sum(c["status"] == level for c in checks) for level in ("PASS", "WARN", "FAIL", "SKIP")}
    report = "\n".join(f"{c['status']} {c['name']}  {c['detail']}" for c in checks)
    return None, dict(report=report, checks=checks, counts=counts,
                      errors=[c for c in checks if c["status"] == "FAIL"])
