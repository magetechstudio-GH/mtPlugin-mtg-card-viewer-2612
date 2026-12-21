"""Explicit project schema migration and protected pre-migration snapshots."""
import base64
import json
import os
import re
import sqlite3
import tempfile
import uuid
from contextlib import ExitStack, closing
from copy import copy
from datetime import datetime, timezone
from pathlib import Path

from . import db, printings, projections as proj
from .config import CONFIG_NAME, VaultError, assert_not_redirected
from .invariants import validate_all

LOCAL_COLUMNS = {
    "card_printings": set("en_name printing_id oracle_id set_code set_name set_name_zh collector_number "
                          "rarity released_at finishes has_zhs_image image_en image_zh fetched_at".split()),
    "deck_card_printings": set("deck_id en_name role printing_id lang finish qty".split()),
    "item_printings": set("location en_name printing_id lang finish qty".split()),
}
BACKFILL = re.compile(r"^(?=[A-Za-z0-9]*[A-Za-z])([A-Za-z0-9]{2,10})[\s#:/-]+([A-Za-z0-9★☆†‡._-]+)$")


def origin(conn):
    info = db.raw_schema_info(conn)
    if info["schema_version"] != "3-local":
        db.assert_schema_lineage(conn)
        return info
    if info["objects"] or set(info["tables"]) != db.V3_TABLES | LOCAL_COLUMNS.keys():
        raise VaultError("SCHEMA_COLLISION", "3-local 对象集合不符", objects=info["objects"])
    for table, expected in {**db.V3_TABLE_COLUMNS, **LOCAL_COLUMNS}.items():
        actual = db._table_columns(conn, table)
        if table == "decks" and db.LEGACY_NOTE_COL in actual and "note_filename" not in actual:
            actual = actual - {db.LEGACY_NOTE_COL} | {"note_filename"}
        if actual != expected:
            raise VaultError("SCHEMA_COLLISION", "3-local 列集合不符", table=table,
                             missing_columns=sorted(expected - actual), extra_columns=sorted(actual - expected))
    return info


def import_allocation(conn, ref, name, spec, qty):
    if ref != "binder":
        printings.assign(conn, ref, name, spec, qty)
        return
    attrs = printings.ensure_printing(conn, name, spec)
    stamp = db.now()
    conn.execute("INSERT INTO item_printings VALUES ('binder',?,?,?,?,?,?,?,?) "
                 "ON CONFLICT DO UPDATE SET qty=qty+excluded.qty,updated_at=excluded.updated_at",
                 (name, *attrs.values(), qty, stamp, stamp))


def convert_local(conn):
    for table in LOCAL_COLUMNS:
        conn.execute(f"ALTER TABLE {table} RENAME TO _legacy_{table}")
    db.upgrade_in_memory(conn, defer_indexes=True, defer_v5_backfill=True)
    for table in ("deck_card_printings", "item_printings"):
        for allocation in db.rows(conn, f"SELECT * FROM _legacy_{table} ORDER BY en_name,printing_id"):
            name = allocation["en_name"]
            parents = db.rows(conn, "SELECT * FROM _legacy_card_printings WHERE en_name=? AND printing_id=?",
                              (name, allocation["printing_id"]))
            if len(parents) != 1:
                raise ValueError(f"{name} 旧版本引用缺失或不唯一")
            parent = parents[0]
            qty = allocation["qty"]
            if type(qty) is not int or qty < 1:
                raise VaultError("INVALID_PRINTING_QTY", "旧分配张数无效")
            spec = dict(parent, lang=allocation["lang"], finish=allocation["finish"],
                        scryfall_id=parent["printing_id"])
            ref = ((allocation["deck_id"], allocation["role"]) if table == "deck_card_printings"
                   else allocation["location"])
            import_allocation(conn, ref, name, spec, qty)
    for table in reversed(LOCAL_COLUMNS):
        conn.execute(f"DROP TABLE _legacy_{table}")
    for ddl in db.ddl_statements(db.V4_ADDITIONS_DDL + db.V5_ADDITIONS_DDL + db.V6_ADDITIONS_DDL):
        if ddl.startswith(("CREATE INDEX", "CREATE UNIQUE INDEX")):
            conn.execute(ddl)
    skipped = import_collector_numbers(conn)
    db.backfill_binder_entries(conn, strict=True)
    return skipped


def convert(conn):
    version = origin(conn)["schema_version"]
    if version == "3-local":
        return convert_local(conn)
    if version in ("4", "5", "6"):
        db.upgrade_in_memory(conn, strict_backfill=True)
        return []
    db.upgrade_in_memory(conn, defer_v5_backfill=True)
    skipped = import_collector_numbers(conn)
    db.backfill_binder_entries(conn, strict=True)
    return skipped


def import_collector_numbers(conn):
    skipped = []
    for table in ("binder_items", "deck_cards"):
        for row in db.rows(conn, f"SELECT * FROM {table} WHERE collector_number!=''"):
            name, value = row["en_name"], row["collector_number"]
            ref = "binder" if table == "binder_items" else (row["deck_id"], row["role"])
            match = BACKFILL.fullmatch(value)
            if (not match or len(match[2]) > 32 or row.get("physical_status") in ("untracked", "unowned")
                    or printings.allocations(conn, ref, name)):
                skipped.append(dict(location=ref, en_name=name, collector_number=value))
                continue
            spec = dict(set_code=match[1], collector_number=match[2])
            import_allocation(conn, ref, name, spec, row["qty"])
    return skipped


def check(conn, p):
    db.validate_database(conn, p)
    issues = validate_all(conn)
    if issues:
        raise VaultError(issues[0]["code"], "数据未通过迁移校验", issues=issues)


def preflight(source, p, *, read_file=proj.disk):
    with closing(db.connect(":memory:")) as trial:
        source.backup(trial)
        trial.execute("PRAGMA foreign_keys=OFF")
        trial.execute("BEGIN")
        skipped = convert(trial)
        check(trial, p)
        projection_changes(trial, p, read_file=read_file)
    return skipped


def projection_changes(conn, p, *, read_file=proj.disk):
    # Update tracked projections whose rendering changes with the printing schema.
    tracked = db.load_state(conn, p)
    if not any(path.suffix in (".md", ".txt", ".py") for path in tracked):
        return {}
    outputs = {path: data for path, data in proj.render(conn, p).items() if path in tracked}
    changes, _ = proj.changes(conn, p, outputs, read_file=read_file)
    return changes


def backup(source, p):
    folder = p.db.parent / "migrations"
    assert_not_redirected(folder, "迁移备份目录不能重定向")
    folder.mkdir(exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    path = folder / f"pre-v6-{stamp}.sqlite3"
    tmp = path.with_suffix(".sqlite3.tmp")
    try:
        with closing(db.connect(tmp)) as dest:
            source.backup(dest)
            if dest.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or origin(dest) != origin(source):
                raise ValueError("迁移备份校验失败")
        with tmp.open("rb") as handle:
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    config = p.repo / CONFIG_NAME
    sha = proj.digest(path.read_bytes())
    if config.exists():
        proj.atomic(path.with_suffix(".mtg-vault.json"), config.read_bytes())
    return backup_receipt(p, path, sha)


def backup_receipt(p, path, sha):
    instructions = ["停止所有使用项目牌库的程序，等进程退出。",
                    f"将现有主库 {p.db} 及 {p.db}-journal、{p.db}-wal、{p.db}-shm"
                    "（如存在）一起移到别处保存。"]
    receipt = dict(backup_path=str(path), restore_steps=instructions)
    if sha is not None:
        receipt["backup_sha256"] = sha
        instructions.append(f"核对 SHA-256 {sha} 后，将 {path} 复制至 {p.db}。")
    else:
        instructions.insert(0, f"备份 {path} 无法读取，请先恢复读取权限并重新取得 SHA-256，再执行恢复。")
        instructions.append(f"核对 SHA-256 后，将 {path} 复制至 {p.db}。")
    saved_config = path.with_suffix(".mtg-vault.json")
    if saved_config.is_file():
        instructions.append(f"将 {saved_config} 复制至 {p.repo / CONFIG_NAME}。")
    instructions.append(f"回读 {p.db} 的 schema 版本并与迁移前版本核对，"
                        "运行 PRAGMA integrity_check，确认返回 ok。")
    return receipt


def latest_backup_receipt(p, folder):
    # The UTC timestamp in the filename preserves creation order across retries.
    path = max((f for f in folder.glob("pre-v*-*.sqlite3") if not f.is_symlink() and f.is_file()),
               key=lambda f: f.stem.split("-", 2)[-1], default=None)
    if path is None:
        return {}
    try:
        sha = proj.digest(path.read_bytes())
    except OSError:
        sha = None
    receipt = backup_receipt(p, path, sha)
    saved = path.with_suffix(".projections")
    for file in sorted(saved.rglob("*")):
        if file.is_file() and not file.is_symlink():
            key = file.relative_to(saved).as_posix().replace("/", ":", 1)
            dest = db.resolve_state_key(key, p)
            receipt["restore_steps"].append(f"将 {file} 复制至 {dest}。")
    return receipt


def config_change(conn, p, *, read_file=proj.disk):
    path = p.repo / CONFIG_NAME
    old = read_file(path)
    if old is None:
        return {}
    data = json.loads(old)
    new = old
    if int(data["engine_min_version"]) < 6:
        data["engine_min_version"] = "6"
        new = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()
    if new == old and db.load_state(conn, p).get(path) == proj.digest(old):
        return {}
    return {path: (old, new)}


def save_pending(pending, conn, p, tx, changes):
    files = []
    for path, (old, new) in changes.items():
        if old != new:
            files.append(dict(key=db.state_key(path, p), after=proj.digest(new),
                              before=None if old is None else base64.b64encode(old).decode("ascii")))
    journal = dict(tx_id=tx, vault_id=db.meta(conn, "vault_id"), files=files)
    proj.atomic(pending, json.dumps(journal).encode())


def checkpoint(conn, pending, result):
    try:
        checkpointed = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
        if checkpointed:
            pending.unlink()
        delete_mode = db.switch_to_delete(conn, raise_on_error=True)
        if checkpointed and delete_mode:
            return
    except (sqlite3.Error, OSError) as exc:
        result["checkpoint_error"] = str(exc)
    warnings = result.setdefault("warnings", [])
    if "WAL_NOT_CHECKPOINTED" not in warnings:
        warnings.append("WAL_NOT_CHECKPOINTED")


def pending_restore_plan(pending, conn, p):
    """Return files to restore, or None if the migration already committed."""
    journal = json.loads(pending.read_bytes())
    info = origin(conn)
    if journal["vault_id"] != db.meta(conn, "vault_id"):
        raise ValueError("迁移 pending 清单与当前库不匹配")
    if "audit_log" in info["tables"] and conn.execute(
            "SELECT 1 FROM audit_log WHERE tx_id=? AND command='schema migrate'", (journal["tx_id"],)).fetchone():
        return None
    config = p.repo / CONFIG_NAME
    config_key = db.state_key(config, p)
    tracked = db.load_state(conn, p) if any(f["key"] != config_key for f in journal["files"]) else {}
    restore = []
    for entry in journal["files"]:
        path = db.resolve_state_key(entry["key"], p)
        old = None if entry["before"] is None else base64.b64decode(entry["before"], validate=True)
        if path != config and (path not in tracked or proj.digest(old) != tracked[path]):
            raise ValueError(f"迁移 pending 副本与登记投影不匹配 {path}")
        actual = proj.disk(path)
        if actual != old:
            if proj.digest(actual) != entry["after"]:
                raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, p))
            restore.append((path, old, entry["after"]))
    return restore


def check_backup_pending(conn, p):
    if any((f / "pending").exists() for f in proj.backups(p, db.meta(conn, "vault_id"))):
        raise ValueError("存在未完成的 pending 事务")


def preflight_pending(pending, source, p):
    # Read the config first: it may be listed in pending but still hold its old bytes.
    config_seen = proj.digest(proj.disk(p.repo / CONFIG_NAME))
    restore = pending_restore_plan(pending, source, p)
    restored = {path: old for path, old, _ in restore or ()}

    # Check the database's registered hashes against the files recovery would leave behind.
    def expected_file(path):
        return restored[path] if path in restored else proj.disk(path)

    info = db.raw_schema_info(source)
    config = p.repo / CONFIG_NAME
    # Digest each file must still have when the original database is opened.
    expected = {path: after for path, _, after in restore or ()}
    if db.STATE_TABLE in info["tables"]:
        marker = proj.digest(proj.DIRECTORY_MARKER)
        for path, sha in db.load_state(source, p).items():
            # Git does not carry empty directories; a missing registered directory is not drift.
            if sha == marker and not path.exists() and not path.is_symlink():
                continue
            if path != config and proj.digest(expected_file(path)) != sha:
                raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, p))
            if path != config:
                expected.setdefault(path, sha)

    check_backup_pending(source, p)
    if info["schema_version"] == db.SCHEMA_VERSION:
        check(source, p)
        config_change(source, p, read_file=expected_file)
        latest_backup_receipt(p, pending.parent)
    else:
        preflight(source, p, read_file=expected_file)
    expected.setdefault(config, config_seen)
    return restore, expected


def verify_unchanged(expected, p):
    # Re-read every checked file right before opening the original database read-write.
    for path, sha in expected.items():
        if proj.digest(proj.disk(path)) != sha:
            raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, p))


def recover_pending(pending, conn, restore, result, p):
    # Let SQLite recover a hot journal before restoring files or removing pending.
    conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
    if restore is None:
        checkpoint(conn, pending, result)
        return
    # Files may have been saved after the private-copy preflight: verify all, then compare before each write.
    for path, _, after in restore:
        if proj.digest(proj.disk(path)) != after:
            raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, p))
    proj.rollback_pending_entries(restore, p, allow_restored=False)
    pending.unlink()


def apply(p, args, current, result, pending):
    tx = uuid.uuid4().hex
    with closing(db.connect(p.db)) as conn:
        conn.execute("PRAGMA foreign_keys=OFF")
        conn.execute("BEGIN IMMEDIATE")
        try:
            changes = {}
            if current:
                db.ensure_schema(conn)
            else:
                result["skipped_collector_numbers"] = convert(conn)
                changes.update(projection_changes(conn, p))
                saved = Path(result["backup_path"]).with_suffix(".projections")
                for path, (old, _) in changes.items():
                    prefix, relative = db.state_key(path, p).split(":", 1)
                    copy = saved / prefix / relative
                    if old is not None:
                        proj.atomic(copy, old)
                        result["restore_steps"].append(f"将 {copy} 复制至 {path}。")
            changes.update(config_change(conn, p))
            check(conn, p)
            conn.execute("INSERT INTO audit_log(tx_id,timestamp,agent,command,reason,entity_type,entity_key,action) "
                         "VALUES (?,?,?,?,?,?,?,?)",
                         (tx, db.now(), args.agent, "schema migrate", args.reason, "meta", "schema_version", "update"))
            save_pending(pending, conn, p, tx, changes)
            for path, (old, new) in changes.items():
                if proj.disk(path) != old:
                    raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, p))
                if old != new:
                    proj.atomic(path, new)
                db.save_state(conn, p, path, proj.digest(new), tx)
            assert conn.in_transaction
            conn.commit()
        except BaseException:
            conn.rollback()
            if pending.exists():
                restore = pending_restore_plan(pending, conn, p)
                recover_pending(pending, conn, restore, result, p)
            raise
        conn.execute("PRAGMA foreign_keys=ON")
        checkpoint(conn, pending, result)
    result.update(from_schema_version=result["schema_version"], schema_version=db.SCHEMA_VERSION,
                  schema_family=db.SCHEMA_FAMILY, migration_required=False, tables=sorted(db.V6_TABLES))
    return tx, result


def failure(exc, result):
    issue = str(exc)
    data = dict(result, blocking_issues=[issue], errors=[issue])
    if isinstance(exc, VaultError):
        data.update(error_code=exc.code, **exc.details)
    return None, data


def run(p, args, *, precheck_retry=False):
    status = args.command == "schema status"
    if not status:
        if args.dry_run == args.apply:
            raise ValueError("请选择 --dry-run 或 --apply")
        if args.apply and not args.reason.strip():
            raise ValueError("迁移需要 --reason")
    write = not status and args.apply
    if write and not Path(str(p.db) + ".lock").exists():
        # Keep a rejected preflight byte-for-byte read-only even in a project without a lock file.
        preview = copy(args)
        preview.apply, preview.dry_run = False, True
        _, report = run(p, preview, precheck_retry=True)
        if report["blocking_issues"]:
            return None, report
    result = {}
    try:
        with db.lock(p, write), tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            pending = p.db.parent / "migrations" / "pending"
            if not status:
                assert_not_redirected(pending.parent, "迁移清单不能重定向")
                assert_not_redirected(pending, "迁移清单不能重定向")
                if pending.exists():
                    if write or precheck_retry:
                        # The write path uses a private database copy under the write lock.
                        with closing(db.raw_read_connection(p, tmp)) as snapshot:
                            restore, expected = preflight_pending(pending, snapshot, p)
                    if not write:
                        return None, dict(dry_run=True, pending_migration=True, blocking_issues=[],
                                          warnings=["检测到未完成迁移，运行 schema migrate --apply 恢复后继续。"])
                    verify_unchanged(expected, p)
                    with closing(db.connect(p.db)) as live:
                        recover_pending(pending, live, restore, result, p)
                    if pending.exists():
                        raise ValueError("未完成迁移仍在等待 WAL checkpoint，请稍后重试")
            source = stack.enter_context(closing(db.raw_read_connection(p, tmp)))
            info = db.raw_schema_info(source)
            current = info["schema_version"] == db.SCHEMA_VERSION
            result.update(info, migration_required=not current, blocking_issues=[])
            origin(source)
            if status:
                return None, result
            check_backup_pending(source, p)
            if current:
                check(source, p)
                reconcile = bool(config_change(source, p))
                if reconcile:
                    result["reconciled_config" if write else "would_reconcile_config"] = True
                else:
                    result["already_migrated"] = True
                if write or not reconcile:
                    result.update(latest_backup_receipt(p, pending.parent))
                if not write or not reconcile:
                    return None, result
            else:
                result["skipped_collector_numbers"] = preflight(source, p)
                if not write:
                    return None, dict(result, dry_run=True)
                result.update(backup(source, p))
            # Release the source before apply opens the live database for writing.
            stack.close()
            return apply(p, args, current, result, pending)
    except (sqlite3.Error, ValueError, OSError, KeyError, TypeError) as exc:
        return failure(exc, result)
