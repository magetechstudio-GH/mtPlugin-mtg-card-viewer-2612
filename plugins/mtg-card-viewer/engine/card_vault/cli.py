"""Command line and transaction boundary for the local vault."""
import argparse
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import uuid
from contextlib import ExitStack, closing
from datetime import datetime, timezone
from pathlib import Path

from . import db, operations as ops, projections as proj, queries
from .colors import fetch_scryfall_colors, parse_color_snapshot
from .config import BUCKETS, CATEGORIES, CONFIG_NAME, DEFAULT_CONFIG, Paths, VaultError
from .db import read_connection
from .invariants import validate_all

COMMANDS = """init
checkpoint
status
card lookup
deck list
deck show
deck diff
deck swap
deck set-slot
deck import
deck copy
deck meta
inventory search
binder add
binder remove
binder set
transit add
transit arrive
transit cancel
proxy add
proxy remove
precon promote
precon add
precon remove
catalog upsert
catalog sync-gc
catalog sync-colors
history
audit
sync
backup list
backup create
rollback""".splitlines()

READ = {"status", "card lookup", "deck list", "deck show",
        "deck diff", "inventory search", "history", "audit", "backup list"}


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def parser():
    # Suppressed defaults on every parser preserve options supplied at any level.
    global_opts = argparse.ArgumentParser(add_help=False, argument_default=argparse.SUPPRESS)
    for name in ("db", "docs-dir", "repo-dir", "agent", "reason"):
        global_opts.add_argument("--"+name)
    for name in ("json", "dry-run", "no-sync", "force-overwrite", "sync-tactics"):
        global_opts.add_argument("--"+name, action="store_true")
    root = ArgumentParser(prog="mtg-vault-cli", parents=[global_opts])
    top = root.add_subparsers(required=True)
    groups = {}
    parsers = {}
    for cmd in COMMANDS:
        parts = cmd.split()
        parent = top
        if len(parts) == 2:
            if parts[0] not in groups:
                groups[parts[0]] = top.add_parser(
                    parts[0], parents=[global_opts]).add_subparsers(required=True)
            parent = groups[parts[0]]
        p = parent.add_parser(parts[-1], parents=[global_opts])
        p.set_defaults(command=cmd)
        parsers[cmd] = p

    def arg(commands, *flags, **kwargs):
        for command in commands.split("|"):
            parsers[command].add_argument(*flags, **kwargs)

    arg("deck show|deck diff|deck swap|deck set-slot|deck meta|deck copy", "deck_id")
    arg("card lookup|deck set-slot|binder remove|transit add|transit arrive|transit cancel|proxy add|proxy remove|precon add|precon promote|precon remove|catalog upsert", "card")
    arg("binder add|binder set", "card", nargs="?")
    arg("deck list", "--owner-only", action="store_true")
    arg("deck show", "--by-id", action="store_true")
    arg("deck diff", "--file")
    arg("deck diff", "--other")
    arg("deck swap", "--out", action="extend", nargs="+", required=True)
    arg("deck swap", "--in", dest="in_cards", action="extend", nargs="+", default=[])
    arg("deck swap", "--in-spec")
    arg("deck swap", "--source", default="binder")
    arg("deck swap", "--out-dest", choices=["binder", "idle_proxy", "remove"])
    arg("deck set-slot", "--status", required=True, choices=["genuine", "proxy", "in_transit", "unowned"])
    arg("deck set-slot", "--source", choices=ops.IMPORT_SOURCES)
    arg("deck set-slot", "--note", dest="slot_note")
    arg("transit cancel", "--source", choices=["new", "binder", "proxy_new", "idle_proxy", "unowned"])
    for flag in ("--consume-binder", "--return-proxy"):
        arg("deck set-slot", flag, action="store_true")
    arg("deck import", "inputs", nargs="*")
    arg("deck import", "--deck-id")
    arg("deck import", "--file")
    for cmd in ("deck import", "deck meta", "deck copy"):
        authors = parsers[cmd].add_mutually_exclusive_group(required=cmd == "deck import")
        authors.add_argument("--author")
        authors.add_argument("--owner", action="store_true")
        authors.add_argument("--friend")
    arg("deck import", "--commander", action="append", default=[])
    arg("deck import|deck meta|deck copy", "--default-source", choices=ops.IMPORT_SOURCES)
    arg("deck import", "--slot-notes-json", type=Path)
    arg("deck import|deck meta|deck copy", "--source-json", type=Path)
    arg("deck import", "--metadata-json", type=Path)
    arg("deck import", "--fetch-scryfall", action="store_true")
    arg("deck import", "--commanders", type=int, choices=[1, 2], default=1)
    arg("deck import", "--repo-txt-file")
    for flag in ("--title", "--short-name"):
        arg("deck import|deck meta|deck copy", flag)
    for flag, default in (("--colors", ""), ("--bracket", ""), ("--group-tag", "待分档")):
        arg("deck import", flag, default=default)
        arg("deck meta|deck copy", flag)
    arg("deck meta", "--release-to", choices=("binder", "remove"))
    arg("deck meta|deck copy", "--binder-short-label")
    arg("deck meta|deck copy", "--notes", "--notes-markdown", dest="notes_markdown")
    arg("deck meta", "--binder-intro-note")
    arg("inventory search", "term", nargs="?", default="")
    arg("inventory search", "--scope", choices=["all", *queries.INVENTORY_TABLES], default="all")
    arg("inventory search", "--bucket", choices=BUCKETS)
    arg("inventory search", "--color")
    arg("inventory search", "--within-colors")
    arg("inventory search", "--gc", action="store_true")
    arg("inventory search", "--unverified", action="store_true")
    arg("inventory search", "--include-unowned", action="store_true", help="在库存结果中包含未持有的规划槽位")
    arg("inventory search|precon promote", "--source", default="")
    arg("history", "--card")
    arg("history", "--deck")
    arg("sync", "--target", choices=("all", "docs", "repo", "tactics"), default="all")
    arg("sync", "--check", action="store_true")
    arg("binder add|binder set|binder remove|proxy add|proxy remove|transit add|precon promote", "--qty", default="1")
    arg("binder add|binder set", "--batch-json")
    arg("binder add|binder set|precon add", "--bucket", choices=BUCKETS, default="")
    arg("binder add|binder set", "--source", default="")
    arg("precon add", "--source", required=True)
    arg("binder add|binder set", "--zh-name", default="")
    arg("binder add|binder set", "--cost", default="")
    for cmd in ("binder add", "binder set", "precon promote"):
        group = parsers[cmd].add_mutually_exclusive_group()
        group.add_argument("--verified", dest="verified", action="store_true", default=None)
        group.add_argument("--unverified", dest="verified", action="store_false")
    arg("binder add|binder set|precon promote|deck set-slot", "--collector-number", "--card-no", "--code",
        dest="collector_number", default=None)
    arg("binder add|binder set", "--merge-mode", choices=["add", "keep-verified", "max"], default="add")
    arg("binder add|binder set|transit add|proxy add|precon add|precon promote|deck import", "--notes", "--note", default="")
    arg("transit add", "--deck-id", "--target-deck", dest="deck_id")
    arg("catalog upsert", "--zh-name")
    arg("catalog upsert", "--cost", "--mana-cost", dest="mana_cost")
    arg("catalog upsert", "--category", dest="primary_category", choices=CATEGORIES[1:])
    arg("catalog upsert", "--bucket", dest="binder_bucket", choices=BUCKETS)
    arg("catalog upsert|binder add|binder set|precon add", "--color-identity")
    source = parsers["catalog sync-colors"].add_mutually_exclusive_group(required=True)
    source.add_argument("--from-scryfall", action="store_true")
    source.add_argument("--from-json", type=Path)
    arg("catalog sync-colors", "--all", action="store_true")
    arg("catalog sync-colors", "--save-json", type=Path)
    arg("catalog upsert", "--scryfall-uri")
    for flag in ("saga", "mdfc", "enchantment"):
        arg("catalog upsert", "--is-"+flag, type=int, choices=(0, 1))
    arg("history", "--limit", type=int, default=30)
    arg("history", "--tx-id")
    arg("audit", "--check-projections", action="store_true")
    arg("rollback", "backup_id")
    arg("rollback", "--sync", action="store_true", help="恢复后同步投影")
    return root


def inspect(conn, a, p):
    cmd = a.command
    if cmd == "status":
        return queries.status(conn)
    if cmd == "card lookup":
        return queries.lookup(conn, a.card)
    if cmd == "deck list":
        return queries.deck_list(conn, a.owner_only)
    if cmd == "deck show":
        d = (queries.deck_by_id if a.by_id else queries.deck)(conn, a.deck_id)
        return {"deck": d, "cards": queries.slots(conn, d["deck_id"])}
    if cmd == "deck diff":
        return queries.deck_diff(conn, a.deck_id, a.file, a.other, p)
    if cmd == "inventory search":
        return queries.inventory(conn, a.term, scope=a.scope, gc=a.gc, unverified=a.unverified,
                                 include_unowned=a.include_unowned,
                                 source=a.source, bucket=a.bucket, color=a.color, within_colors=a.within_colors)
    if cmd == "history":
        return queries.history(conn, a.tx_id, a.deck, a.card, a.limit)
    if cmd == "audit":
        issues = validate_all(conn)
        outputs = targets(conn, p)
        if a.check_projections:
            _, file_issues = proj.changes(conn, p, outputs, check=True)
            issues.extend(file_issues)
        link_errors, warnings = proj.audit_links(conn, p, outputs)
        return {"errors": issues + link_errors, "warnings": warnings, "counts": queries.status(conn)}
    raise ValueError(cmd)


def targets(conn, p, tactics=None, target="all"):
    if target == "tactics":
        return tactics or {}
    outputs = proj.render(conn, p, tactics, target)
    if tactics and target == "all":
        outputs.update(tactics)
    for path in db.load_state(conn, p):
        if path not in outputs and ((target != "repo" and path.parent == p.docs/"套牌" and path.suffix == ".md") or
                                    (target != "docs" and path.parent == p.repo and re.fullmatch(r"(?:\d{2}|dk_[0-9a-f]{8})_.+\.txt", path.name))):
            outputs[path] = None
    return outputs


def restore(conn, folder):
    snapshot = folder/"vault.sqlite3"
    if snapshot.resolve() != snapshot:
        raise ValueError("备份数据库路径重定向")
    conn.execute("ATTACH DATABASE ? AS saved", (snapshot.as_uri()+"?mode=ro",))
    version = db.assert_schema_lineage(conn, schema="saved")
    if version is None:
        raise VaultError("SCHEMA_COLLISION", "备份数据库缺少版本表")
    # The transaction upgrades the destination before restore.
    if db.assert_schema_lineage(conn) != db.SCHEMA_VERSION:
        raise VaultError("SCHEMA_COLLISION", "目标数据库尚未升级到当前版本")
    saved_id = conn.execute("SELECT value FROM saved.meta WHERE key='vault_id'").fetchone()
    if not saved_id or saved_id[0] != db.meta(conn, "vault_id"):
        raise ValueError("备份数据库身份不匹配")
    saved_init = conn.execute("SELECT value FROM saved.meta WHERE key IN ('initialized_at','bootstrapped_at') LIMIT 1").fetchone()
    if not saved_init or not saved_init[0]:
        raise ValueError("不能回滚到初始化前的空快照")
    columns = {}
    for table in db.TABLE_KEYS:
        if version in ("3", db.SCHEMA_VERSION):
            # Both schemas match the same column sets. Select by name so
            # migrated databases can have a different physical column order.
            src = dst = sorted(db.V3_TABLE_COLUMNS[table])
        else:
            src = sorted(db._table_columns(conn, table, "saved"))
            aliases = db.LEGACY_COLUMN_ALIASES.get(table, {})
            dst = [aliases.get(col, col) for col in src]
            if not src or len(set(dst)) != len(src):
                raise VaultError("SCHEMA_COLLISION", "旧版备份缺表或列映射冲突", table=table)
        columns[table] = (", ".join(src), ", ".join(dst))
    for table in reversed(db.TABLE_KEYS):
        conn.execute(f"DELETE FROM main.{table}")
    for table, (src, dst) in columns.items():
        conn.execute(f"INSERT INTO main.{table} ({dst}) SELECT {src} FROM saved.{table}")
    db.ensure_schema(conn)


def checkpoint(conn, path):
    busy, _, _ = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    wal = Path(str(path) + "-wal")
    return not busy and not (wal.exists() and wal.stat().st_size)


def recover(conn, p):
    for folder in proj.backups(p, db.meta(conn, "vault_id")):
        pending = folder/"pending"
        if not pending.exists():
            continue
        m = proj.manifest(folder, db.meta(conn, "vault_id"))
        entries = []
        seen = set()
        for f in m["files"]:
            path = db.resolve_state_key(f["key"], p)
            if f["key"].casefold() in seen or not (f["after"] is None or re.fullmatch("[0-9a-f]{64}", f["after"])):
                raise ValueError("无效 pending 清单记录")
            seen.add(f["key"].casefold())
            old = None
            if f["copy"] is not None:
                copy = folder / f["copy"]
                if not copy.resolve().is_relative_to(folder / "files") or copy.is_symlink():
                    raise ValueError("备份副本路径越界")
                old = copy.read_bytes()
            entries.append((path, old, f["after"]))
        if not db.one(conn, "SELECT seq FROM audit_log WHERE tx_id=? LIMIT 1", (m["tx_id"],)):
            for path, old, after in reversed(entries):
                actual = proj.disk(path)
                if actual == old:
                    continue
                if proj.digest(actual) != after:
                    raise ValueError(f"EXTERNAL_DRIFT 未完成事务 {path}")
                proj.atomic(path, old)
        pending.unlink()


def prepare_color_sync(a, p):
    a.saved_json = None
    if a.from_json is not None:
        payload = json.loads(a.from_json.read_text(encoding="utf-8"))
    else:
        with db.lock(p, write=False), tempfile.TemporaryDirectory() as tmp:
            with closing(read_connection(p, tmp)) as conn:
                db.validate_database(conn, p)
                if a.save_json is not None:
                    destination = a.save_json.resolve()
                    reserved = {Path(str(p.db) + suffix) for suffix in ("", ".lock", "-wal", "-shm", "-journal")}
                    if (destination in reserved or destination.is_relative_to(p.backups)
                            or db.is_tracked_state(conn, p, destination)):
                        raise ValueError("--save-json 不能覆盖牌册数据库、备份、锁文件或已登记投影")
                condition = "" if a.all else " WHERE color_identity=''"
                names = [name for name, in conn.execute("SELECT en_name FROM cards" + condition + " ORDER BY en_name")]
        payload = fetch_scryfall_colors(names)
        a.saved_json = a.save_json
        if a.saved_json is None and not a.dry_run:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
            a.saved_json = p.db.parent / f"color-identity-{stamp}.json"
    a.color_snapshot = parse_color_snapshot(payload)
    if a.saved_json is not None:
        proj.atomic(a.saved_json, (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode())


def check_init_destination(a, p):
    if p.db.exists() or (p.repo / ".mtg-vault/vault.sqlite3").exists():
        raise ValueError("项目数据库已存在")
    if not (p.repo/CONFIG_NAME).exists() and (any((p.repo/n).exists() for n in ("deck_lists.py", "vault"))
            or p.docs.exists() or any(p.repo.glob("dk_*_*.txt")) or any(p.repo.glob("[0-9][0-9]_*.txt"))):
        raise ValueError("项目含已有牌册文件，请换目录")
    if a.no_sync:
        raise ValueError("init 必须同步初始投影")


def run(a):
    cmd = a.command
    p = Paths.from_args(a)
    for suffix in (".lock", "-wal", "-shm", "-journal"):
        if Path(str(p.db) + suffix).is_symlink():
            raise ValueError("数据库附属文件不能重定向")
    checking = cmd == "sync" and a.check
    write = cmd not in READ and not a.dry_run and not checking
    if cmd != "init" and not p.db.is_file():
        raise VaultError("PROJECT_VAULT_NOT_INITIALIZED", "数据库尚未初始化")
    if cmd == "catalog sync-colors":
        prepare_color_sync(a, p)
    if cmd == "deck import":
        from .deck_input import prepare_import
        prepare_import(a, p)
    if cmd == "init":
        check_init_destination(a, p)
    with db.lock(p, write):
        if cmd == "init":
            check_init_destination(a, p)
        creating = write and not p.db.exists()
        # Build a new vault on the destination volume. A rejected import must
        # never publish a partly initialized database under the final name.
        with tempfile.TemporaryDirectory(prefix="mtg-vault-", dir=p.db.parent if creating else None) as tmp, ExitStack() as publication:
            stage = Path(tmp)/"new.sqlite3"
            if write and not creating:
                with closing(read_connection(p, tmp)) as check:
                    db.validate_database(check, p)
            if write:
                conn = db.connect(stage if creating else p.db)
            elif not p.db.exists():
                conn = db.connect(":memory:")
            else:
                conn = read_connection(p, tmp, writable_copy=a.dry_run and cmd not in READ and not checking)
            with closing(conn):
                if not db.one(conn, "SELECT name FROM sqlite_master WHERE type='table' AND name='meta'"):
                    if cmd != "init":
                        raise ValueError("数据库缺少 schema")
                    db.initialize(conn)
                db.validate_database(conn, p)
                if write:
                    recover(conn, p)
                    conn.execute("PRAGMA journal_mode=WAL")
                if cmd == "backup list":
                    return None, [f.name for f in proj.backups(p, db.meta(conn, "vault_id"))]
                if cmd == "checkpoint":
                    if not a.dry_run and not checkpoint(conn, p.db):
                        raise ValueError("WAL_NOT_CHECKPOINTED")
                    return None, {"checkpointed": not a.dry_run}
                if checking:
                    outputs, _ = sync_outputs(conn, p, a, generate=True)
                    changes, issues = proj.changes(conn, p, outputs, check=True, check_unrendered=a.target == "all")
                    return None, {"changed_files": [str(path) for path in changes], "errors": issues}
                if cmd in READ:
                    return None, inspect(conn, a, p)
                if cmd != "init" and not db.initialized_at(conn):
                    raise VaultError("PROJECT_VAULT_NOT_INITIALIZED", "数据库尚未初始化")
                with closing(db.connect(":memory:")) as prior:
                    conn.backup(prior)
                    result = transaction(conn, prior, p, a, write, publication if creating else None)
                if write and not checkpoint(conn, stage if creating else p.db):
                    if creating:
                        raise ValueError("首次建库 WAL checkpoint 未完成")
                    result[1].setdefault("warnings", []).append("WAL_NOT_CHECKPOINTED")
            if creating:
                os.replace(stage, p.db)
                publication.pop_all()
                (p.backups / result[1]["backup_id"] / "pending").unlink()
            return result


def sync_outputs(conn, p, a, generate):
    target = getattr(a, "target", "all")
    if a.no_sync:
        raise ValueError("sync 与 --no-sync 冲突")
    if target == "repo" or (not a.sync_tactics and target != "tactics"):
        return targets(conn, p, target=target), []
    files = [r[0] for r in conn.execute("SELECT repo_txt_file FROM decks ORDER BY deck_id")]
    if getattr(a, "deck_id", None):
        files = [queries.deck(conn, a.deck_id)["repo_txt_file"]]
    if not generate:
        return targets(conn, p, target=target), files
    inputs = proj.render(conn, p, target="repo")
    tactics = proj.tactics_outputs(p, inputs, files, offline=getattr(a, "check", False))
    return targets(conn, p, tactics, target), []


def transaction(conn, prior, p, a, write, publication=None):
    cmd = a.command
    tx = uuid.uuid4().hex
    conn.execute("BEGIN IMMEDIATE")
    before = db.snapshot(conn)
    result = {}
    applied = []
    folder = None
    dirs_before = {directory for directory in (p.docs, p.docs/"套牌") if directory.exists()}
    def undo_files():
        for path, old, new in reversed(applied):
            if proj.disk(path) != new:
                raise ValueError("EXTERNAL_DRIFT 中断恢复 "+str(path))
            proj.atomic(path, old)
        if cmd == "init":
            for directory in (p.docs/"套牌", p.docs):
                if directory not in dirs_before and directory.is_dir() and not any(directory.iterdir()):
                    directory.rmdir()
        if folder:
            (folder/"pending").unlink(missing_ok=True)
    try:
        migrated = db.ensure_schema(conn)
        if migrated["v2"]:
            for t in ("binder_items", "deck_cards"):
                for row in before[t].values():
                    row.setdefault("collector_number", "")
        if migrated["v3"]:
            for row in before["decks"].values():
                if db.LEGACY_NOTE_COL in row:
                    row["note_filename"] = row.pop(db.LEGACY_NOTE_COL)
        if migrated["meta_updated"]:
            before["meta"] = {tuple(row[k] for k in db.TABLE_KEYS["meta"]): row
                              for row in db.rows(conn, "SELECT * FROM meta")}
        if cmd == "init":
            for key, value in {"initialized_at": db.now(), "binder_yaml": 'title: "我的牌册"',
                    "overview_yaml": 'title: "套牌总览"', "precon_intro": "",
                    "overview_links": "- [我的牌册](我的牌册.md)",
                    "registry_source": "DECK_REGISTRY = [\n]\n"}.items():
                db.set_meta(conn, key, value)
            result["gitignore_recommended"] = [".mtg-vault/backups/", ".mtg-vault/*.lock",
                                               ".mtg-vault/*-wal", ".mtg-vault/*-shm"]
        elif cmd == "rollback":
            folder_to_restore = next((f for f in proj.backups(p, db.meta(conn, "vault_id")) if f.name == a.backup_id), None)
            if not folder_to_restore:
                raise ValueError("找不到当前数据库的备份 "+a.backup_id)
            restore(conn, folder_to_restore)
            db.validate_database(conn, p)
            if not db.initialized_at(conn):
                db.clear_state(conn)
            result = {"restored": a.backup_id}
        elif cmd not in ("sync", "backup create"):
            stats = ops.mutate(conn, a, cmd)
            if isinstance(stats, dict):
                result.update(stats)
            today = datetime.now().astimezone().date().isoformat()
            binder_date = today
            if (cmd == "deck import" and a.author != "本人") or getattr(a, "preserve_binder_date", False):
                binder_date = db.meta(conn, "binder_updated_date") or db.meta(conn, "updated_date") or db.initialized_at(conn)[:10]
            db.set_meta(conn, "binder_updated_date", binder_date)
            db.set_meta(conn, "updated_date", today)
        errors = validate_all(conn)
        if errors:
            raise ValueError(json.dumps(errors, ensure_ascii=False))
        outputs = {}
        sync = (cmd != "backup create" and not a.no_sync and
                (cmd != "rollback" or a.sync or a.force_overwrite))
        if cmd == "sync" and a.no_sync:
            raise ValueError("sync 与 --no-sync 冲突")
        if a.sync_tactics and not sync:
            raise ValueError("--sync-tactics 需要同步投影")
        if sync and db.initialized_at(conn):
            outputs, planned = sync_outputs(conn, p, a, generate=write)
            if planned:
                result["planned_tactics"] = planned
        if cmd == "init":
            config_path = p.repo / CONFIG_NAME
            config = dict(DEFAULT_CONFIG, db=os.path.relpath(p.db, p.repo), docs_dir=os.path.relpath(p.docs, p.repo))
            if not all(path.is_relative_to(p.repo) for path in (p.db, p.docs)):
                raise ValueError("init 配置必须可从项目根解析")
            outputs[config_path] = (config_path.read_bytes() if config_path.exists() else
                                    (json.dumps(config, ensure_ascii=False, indent=2) + "\n").encode())
            if config_path.exists():
                db.save_state(conn, p, config_path, proj.digest(outputs[config_path]), tx)
        if cmd == "deck import" and a.fetch_scryfall and not a.metadata_json:
            snapshot = p.repo / ".mtg-vault" / ("metadata-" + tx + ".json")
            outputs[snapshot] = (json.dumps(a.metadata_snapshot, ensure_ascii=False, indent=2) + "\n").encode()
            result["metadata_file"] = snapshot.relative_to(p.repo).as_posix()
        changes, _ = proj.changes(conn, p, outputs, a.force_overwrite)
        result["changed_files"] = [str(path) for path in changes]
        count = db.record_changes(conn, before, db.snapshot(conn), tx, a, cmd)
        result["changes"] = count
        if not write:
            conn.rollback()
            return None, dict(result, dry_run=True)
        folder = proj.backup(p, prior, tx, changes)
        result["backup_id"] = folder.name
        (folder/"pending").touch()
        for path, (old, new) in changes.items():
            if proj.disk(path) != old:
                raise ValueError("EXTERNAL_DRIFT "+str(path))
            proj.atomic(path, new)
            applied.append((path, old, new))
        for path, data in outputs.items():
            if data is None:
                db.delete_state(conn, p, path)
            else:
                db.save_state(conn, p, path, proj.digest(data), tx)
        if cmd == "init":
            directory = db.resolve_state_key("docs:套牌", p)
            directory.mkdir(exist_ok=True, parents=True)
            db.save_state(conn, p, directory, proj.digest(proj.DIRECTORY_MARKER), tx)
        conn.commit()
    except BaseException:
        conn.rollback()
        undo_files()
        raise
    if publication is None:
        (folder/"pending").unlink()
    else:
        publication.callback(undo_files)
    for old in proj.backups(p, db.meta(conn, "vault_id"))[50:]:
        shutil.rmtree(old)
    return tx, result


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    defaults = dict(db=None, docs_dir=None, repo_dir=None, json=False, dry_run=False, no_sync=False,
                    force_overwrite=False, sync_tactics=False, agent=os.getenv("MTG_CARD_VAULT_AGENT", "user"), reason="")
    a = argparse.Namespace(**defaults)
    response = dict(ok=False, tx_id=None, summary="", warnings=[], errors=[], data={})
    try:
        a = parser().parse_args(argv, namespace=a)
        tx, data = run(a)
        issues = data.get("errors", []) if isinstance(data, dict) else []
        response["warnings"] = data.get("warnings", []) if isinstance(data, dict) else []
        response.update(ok=not issues, tx_id=tx, summary=a.command, errors=issues, data=data)
    except (ValueError, OSError, sqlite3.Error, KeyError, TypeError, IndexError) as exc:
        if isinstance(exc, VaultError):
            response["data"] = dict(error_code=exc.code, **exc.details)
        response.update(summary="操作失败", errors=[str(exc)])
    if a.json or "--json" in argv:
        print(json.dumps(response, ensure_ascii=False))
    else:
        print(response["summary"])
        print(json.dumps(response["data"] if response["ok"]
              else response["errors"], ensure_ascii=False, indent=2))
    return 0 if response["ok"] else 1
