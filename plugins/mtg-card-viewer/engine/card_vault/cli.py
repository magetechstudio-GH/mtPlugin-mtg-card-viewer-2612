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

from . import binders, db, deck_edits, doctor, migrate, printings, operations as ops, projections as proj, queries
from .colors import fetch_scryfall_colors, parse_color_snapshot
from .config import BUCKETS, CATEGORIES, CONFIG_NAME, DEFAULT_CONFIG, Paths, VaultError, assert_not_redirected
from .db import read_connection
from .invariants import validate_all

COMMANDS = """init
checkpoint
doctor
schema status
schema migrate
printing list
printing set
printing remove
status
card lookup
deck list
deck show
deck apply
deck diff
deck swap
deck set-slot
deck import
deck copy
deck meta
inventory search
binder list
binder show
binder create
binder update
binder delete
binder apply
viewer snapshot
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

READ = {"status", "doctor", "schema status", "printing list", "card lookup", "deck list", "deck show",
        "deck diff", "binder list", "binder show", "inventory search", "viewer snapshot", "history", "audit", "backup list"}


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

    arg("binder show", "binder_ref", nargs="?")
    for flag in ("--pool", "--decks", "--all", "--by-id"):
        arg("binder show", flag, action="store_true")
    arg("binder create", "--name", required=True)
    arg("binder update", "--name")
    for flag, dest, default in (("--rows", "page_rows", 3), ("--cols", "page_cols", 3), ("--pages", "pages", 20)):
        arg("binder create", flag, dest=dest, type=int, default=default)
        arg("binder update", flag, dest=dest, type=int)
    arg("binder create", "--notes", default="")
    arg("binder update", "--notes")
    arg("binder create|binder update", "--sort-order", type=int)
    arg("binder update|binder delete", "binder_id")
    arg("binder create|binder update|binder delete", "--expected-revision")
    arg("binder update", "--overflow", choices=("reject", "pool"), default="reject")
    arg("binder update", "--layout-mode", choices=("preserve", "reflow"), default="preserve")
    arg("binder delete", "--move-to-pool", action="store_true")
    arg("binder create|binder update|deck import|deck copy|deck meta", "--tag", action="append", default=[])
    arg("binder create|binder update|deck import|deck copy|deck meta", "--tags-json")
    arg("binder update|deck meta", "--remove-tag", action="append", default=[])
    arg("binder update|deck meta", "--clear-tag-key", action="append", default=[])
    arg("deck apply", "--payload-stdin", action="store_true", required=True)
    payload = parsers["binder apply"].add_mutually_exclusive_group(required=True)
    payload.add_argument("--payload-stdin", action="store_true")
    payload.add_argument("--payload-file", type=Path)
    arg("binder set", "--replace", action="store_true", help="按指定数量覆盖现货")
    arg("schema migrate", "--apply", action="store_true")
    arg("printing list|printing remove", "card")
    # 单条模式仍要求牌名与版本三要素；批量模式由 --batch-json 逐条提供，缺参在 operations 中显式报错。
    arg("printing set", "card", nargs="?")
    arg("printing remove", "--location", required=True)
    arg("printing set", "--location")
    arg("printing set|printing remove", "--role", choices=("commander", "main"), default="main")
    arg("printing set|printing remove", "--qty", default="1")
    arg("printing remove", "--set", dest="set_code", required=True)
    arg("printing set", "--set", dest="set_code")
    arg("printing remove", "--collector-number", required=True)
    arg("printing set", "--collector-number")
    arg("printing set", "--replace", action="store_true")
    arg("printing set", "--batch-json")
    for flag in ("--set-name", "--released-at", "--scryfall-id", "--rarity"):
        arg("printing set", flag)
    versioned = "binder add|binder set|precon promote|deck set-slot|proxy add|transit add|deck swap"
    arg(versioned, "--set", dest="set_code")
    for flag in ("--lang", "--finish"):
        arg(versioned + "|printing set|printing remove", flag, default="")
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
    arg("deck import", "--import-printings", action="store_true",
        help="把牌表里的 (系列) 收藏编号登记为套牌印次，不覆盖已继承的库存印次")
    arg("deck import", "--default-lang", help="--import-printings 使用的默认语言代码，如 zhs")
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
    arg("inventory search", "--include-unowned", action="store_true")
    arg("inventory search", "--gc", action="store_true")
    arg("inventory search", "--unverified", action="store_true")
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
    arg(versioned, "--collector-number", "--card-no", "--code",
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
        return queries.status(conn, a.disk_info)
    if cmd in ("binder list", "binder show"):
        migration_required = a.disk_info.get("schema_version") != db.SCHEMA_VERSION
        if cmd == "binder list":
            return binders.list_binders(conn, migration_required=migration_required)
        return binders.show_binder(conn, a.binder_ref, pool=a.pool, decks=a.decks, all_entries=a.all,
                                   by_id=a.by_id, migration_required=migration_required)
    if cmd == "printing list":
        return queries.lookup(conn, queries.resolve(conn, a.card))
    if cmd == "card lookup":
        return queries.lookup(conn, a.card)
    if cmd == "deck list":
        return queries.deck_list(conn, a.owner_only)
    if cmd == "deck show":
        d = (queries.deck_by_id if a.by_id else queries.deck)(conn, a.deck_id)
        migration_required = a.disk_info.get("schema_version") != db.SCHEMA_VERSION
        revision = None if migration_required else deck_edits.compute_deck_edit_revision(conn, d["deck_id"])
        return {"deck": d, "cards": queries.deck_detail(conn, d["deck_id"]),
                "migration_required": migration_required, "deck_edit_revision": revision}
    if cmd == "deck diff":
        return queries.deck_diff(conn, a.deck_id, a.file, a.other, p)
    if cmd == "inventory search":
        return queries.inventory(conn, a.term, scope=a.scope, include_unowned=a.include_unowned, gc=a.gc, unverified=a.unverified,
                                 source=a.source, bucket=a.bucket, color=a.color, within_colors=a.within_colors)
    if cmd == "viewer snapshot":
        if not conn.in_transaction:
            conn.execute("BEGIN")
        return queries.viewer_snapshot(conn)
    if cmd == "history":
        return queries.history(conn, a.tx_id, a.deck, a.card, a.limit)
    if cmd == "audit":
        issues = validate_all(conn)
        outputs = targets(conn, p)
        if a.check_projections:
            _, file_issues = proj.changes(conn, p, outputs, check=True)
            issues.extend(file_issues)
        link_errors, warnings = proj.audit_links(conn, p, outputs)
        return {"errors": issues + link_errors, "warnings": warnings, "counts": queries.status(conn, a.disk_info)}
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
    assert_not_redirected(snapshot, "备份数据库路径重定向", canonical=True)
    conn.execute("ATTACH DATABASE ? AS saved", (snapshot.as_uri()+"?mode=ro",))
    version = db.assert_schema_lineage(conn, schema="saved")
    if db.assert_schema_lineage(conn) != version:
        raise VaultError("SCHEMA_VERSION_MISMATCH", "不能跨版本回滚，请使用迁移前备份手工还原")
    saved_id = conn.execute("SELECT value FROM saved.meta WHERE key='vault_id'").fetchone()
    if not saved_id or saved_id[0] != db.meta(conn, "vault_id"):
        raise ValueError("备份数据库身份不匹配")
    saved_init = conn.execute("SELECT value FROM saved.meta WHERE key IN ('initialized_at','bootstrapped_at') LIMIT 1").fetchone()
    if not saved_init or not saved_init[0]:
        raise ValueError("不能回滚到初始化前的空快照")
    for table in reversed(db.TABLE_KEYS):
        conn.execute(f"DELETE FROM main.{table}")
    for table in db.TABLE_KEYS:
        columns = ", ".join(sorted(db.VERSION_TABLE_COLUMNS[version][table]))
        conn.execute(f"INSERT INTO main.{table} ({columns}) SELECT {columns} FROM saved.{table}")
    db.ensure_schema(conn)


def checkpoint(conn, path):
    busy, _, _ = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    wal = Path(str(path) + "-wal")
    return not busy and not (wal.exists() and wal.stat().st_size)


def checkpoint_database(conn, path):
    journal = Path(f"{path}-journal")
    wal = Path(f"{path}-wal")
    error = None
    try:
        checkpointed = conn.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
        if not checkpointed:
            checkpointed = checkpoint(conn, path)
            delete_mode = db.switch_to_delete(conn, raise_on_error=True)
            checkpointed = checkpointed and delete_mode
        if checkpointed and journal.exists():
            # Rewrite the same header value so SQLite removes the journal at commit.
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            conn.execute(f"PRAGMA user_version={version}")
    except (sqlite3.Error, OSError) as exc:
        checkpointed = False
        error = str(exc)

    remaining_files = [str(sidecar) for sidecar in (journal, wal) if sidecar.exists()]
    if checkpointed and not remaining_files:
        return {"checkpointed": True}

    details = dict(checkpointed=False, remaining_files=remaining_files)
    messages = []
    if error is not None:
        details["checkpoint_error"] = error
        messages.append(error)
    if remaining_files:
        messages.append("仍存在数据库附属文件 " + "、".join(remaining_files))
    messages.append("停止所有写入程序后重跑 checkpoint。")
    raise VaultError("WAL_NOT_CHECKPOINTED", "。".join(messages), **details)


def pending_entries(folder, files, p):
    entries = []
    seen = set()
    for f in files:
        path = db.resolve_state_key(f["key"], p)
        if f["key"].casefold() in seen or not (f["after"] is None or re.fullmatch("[0-9a-f]{64}", f["after"])):
            raise ValueError("无效 pending 清单记录")
        seen.add(f["key"].casefold())
        old = None
        if f["copy"] is not None:
            copy = folder / f["copy"]
            assert_not_redirected(copy, "备份副本路径越界", root=folder / "files")
            old = copy.read_bytes()
        entries.append((path, old, f["after"]))
    return entries


def check_init_projection_owner(p):
    config = p.repo/CONFIG_NAME
    if config.is_file():
        configured_db = (p.repo / json.loads(config.read_text(encoding="utf-8"))["db"]).resolve()
        if configured_db != p.db and configured_db.is_file():
            raise ValueError(f"项目投影已归其他数据库 {configured_db}")


def recover_unpublished_init(p):
    for folder in p.backups.glob("*"):
        pending = folder/"pending"
        if not pending.exists():
            continue
        try:
            m = proj.read_manifest(folder)
            if "operation" not in m:
                raise ValueError(
                    f"检测到旧格式中断记录，记录目录为 {folder}。"
                    "若确认这是旧版本留下的首次建册中断记录，且该目录里的投影没有需要保留的内容，"
                    "请删除本次建册留下的投影文件、配置文件，把投影目录里以 tmp 开头、无法确认归属的残留文件移出项目留存，"
                    "再删除这个备份目录，重新执行 init。"
                )
            if m["operation"] != "init" or "init_destination" not in m:
                raise ValueError("无法确认事务属于首次建册")
            if m["init_destination"] != proj.init_destination(p):
                raise ValueError("首次建册的数据库、项目或投影路径不匹配")
            if not re.fullmatch("[0-9a-f]{32}", m["tx_id"]):
                raise ValueError("无效首次建册事务编号")
            entries = pending_entries(folder, m["files"], p)
            temps = []
            for i, (record, (path, _, after)) in enumerate(zip(m["files"], entries)):
                temp = proj.init_temp(path, m["tx_id"], i) if after is not None else None
                if record["temp"] != (db.state_key(temp, p) if temp is not None else None):
                    raise ValueError("无效首次建册投影临时文件")
                if temp is not None:
                    temps.append(temp)
            check_init_projection_owner(p)
        except (ValueError, OSError, KeyError, TypeError) as exc:
            raise ValueError(f"孤立 pending {folder.name}: {exc}") from exc
        proj.rollback_pending_entries(entries, p)
        for temp in temps:
            temp.unlink(missing_ok=True)
        check_init_destination(p)
        pending.unlink()


def recover(conn, p):
    for folder in proj.backups(p, db.meta(conn, "vault_id")):
        pending = folder/"pending"
        if not pending.exists():
            continue
        m = proj.manifest(folder, db.meta(conn, "vault_id"))
        entries = pending_entries(folder, m["files"], p)
        if not db.one(conn, "SELECT seq FROM audit_log WHERE tx_id=? LIMIT 1", (m["tx_id"],)):
            proj.rollback_pending_entries(entries, p)
        pending.unlink()


def prepare_color_sync(a, p):
    a.saved_json = None
    if a.from_json is not None:
        payload = json.loads(a.from_json.read_text(encoding="utf-8"))
    else:
        with db.lock(p, write=False), tempfile.TemporaryDirectory() as tmp:
            with closing(read_connection(p, tmp, allow_memory_upgrade=False)) as conn:
                db.ensure_schema(conn)
                db.validate_database(conn, p)
                if a.save_json is not None:
                    destination = a.save_json.resolve()
                    reserved = {Path(str(p.db) + suffix) for suffix in ("", ".lock", "-wal", "-shm", "-journal")}
                    if (destination in reserved or destination.is_relative_to(p.backups)
                            or destination.is_relative_to(p.db.parent / "migrations")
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


def init_database_exists(p):
    return p.db.exists() or (p.repo / DEFAULT_CONFIG["db"]).exists()


def check_init_destination(p):
    if init_database_exists(p):
        raise ValueError("项目数据库已存在")
    if (p.repo/CONFIG_NAME).exists():
        return
    if ((p.repo/"deck_lists.py").exists() or any(p.repo.glob("dk_*_*.txt"))
            or any(p.repo.glob("[0-9][0-9]_*.txt"))
            or any(path.is_file() or any(child.is_file() for child in path.rglob("*"))
                   for path in (p.repo/"vault", p.docs))):
        raise ValueError("项目含已有牌册文件，请换目录")


def validate_write_source(conn, p, a):
    try:
        db.ensure_schema(conn)
    except VaultError as exc:
        if a.command != "rollback" or exc.code != "SCHEMA_MIGRATION_REQUIRED":
            raise
        # Preserve the backup's lineage error when rolling back an old vault.
        folder = next((f for f in proj.backups(p, db.meta(conn, "vault_id")) if f.name == a.backup_id), None)
        if folder:
            saved = folder / "vault.sqlite3"
            assert_not_redirected(saved, "备份数据库路径重定向", canonical=True)
            with tempfile.TemporaryDirectory() as tmp:
                with closing(read_connection(Paths(saved, p.docs, p.repo), tmp, allow_memory_upgrade=False)):
                    pass
        raise
    db.validate_database(conn, p)


def run(a):
    cmd = a.command
    if cmd == "doctor":
        return doctor.run(a)
    if cmd == "init" and a.no_sync:
        raise ValueError("init 必须同步初始投影")
    if cmd == "binder apply":
        try:
            a.payload = json.load(sys.stdin) if a.payload_stdin else json.loads(a.payload_file.read_text(encoding="utf-8"))
        except (ValueError, OSError) as exc:
            raise VaultError("INVALID_INPUT", f"无法读取牌册批处理 JSON：{exc}") from exc
    p = Paths.from_args(a)
    for suffix in (".lock", "-wal", "-shm", "-journal"):
        assert_not_redirected(Path(f"{p.db}{suffix}"), "数据库附属文件不能重定向")
    checking = cmd == "sync" and a.check
    write = cmd not in READ and not a.dry_run and not checking
    if cmd != "init" and not p.db.is_file():
        raise VaultError("PROJECT_VAULT_NOT_INITIALIZED", "数据库尚未初始化")
    if cmd.startswith("schema "):
        return migrate.run(p, a)
    a.disk_info = {}
    mutation = cmd not in READ and cmd != "init" and not checking
    fetch_colors = cmd == "catalog sync-colors" and a.from_scryfall
    fetch_deck = cmd == "deck import" and a.fetch_scryfall and not a.metadata_json
    if fetch_colors:
        prepare_color_sync(a, p)
    if fetch_deck:
        from .deck_input import prepare_import
        prepare_import(a, p)
    with db.lock(p, write):
        if cmd == "init":
            if write and not init_database_exists(p):
                recover_unpublished_init(p)
            check_init_destination(p)
        creating = write and not p.db.exists()
        # Build a new vault on the destination volume. A rejected import must
        # never publish a partly initialized database under the final name.
        with tempfile.TemporaryDirectory(prefix="mtg-vault-", dir=p.db.parent if creating else None) as tmp, ExitStack() as publication:
            stage = Path(tmp)/"new.sqlite3"
            live_write = write and not creating
            if live_write and db.needs_private_read(p.db):
                # Closing a live SQLite connection can checkpoint an existing WAL even in query_only.
                with closing(db.raw_read_connection(p, tmp)) as check:
                    validate_write_source(check, p, a)
            if write:
                conn = db.connect(stage if creating else p.db)
            elif not p.db.exists():
                conn = db.connect(":memory:")
            else:
                conn = read_connection(p, tmp, writable_copy=a.dry_run and cmd not in READ and not checking,
                                       allow_memory_upgrade=not mutation, disk_info=a.disk_info)
            with closing(conn):
                if live_write:
                    conn.execute("PRAGMA query_only=ON")
                if mutation:
                    validate_write_source(conn, p, a)
                else:
                    if not db.one(conn, "SELECT name FROM sqlite_master WHERE type='table' AND name='meta'"):
                        if cmd != "init":
                            raise ValueError("数据库缺少 schema")
                        db.initialize(conn)
                    db.validate_database(conn, p)
                if cmd == "catalog sync-colors" and not fetch_colors:
                    prepare_color_sync(a, p)
                if cmd == "deck import" and not fetch_deck:
                    from .deck_input import prepare_import
                    prepare_import(a, p)
                if write:
                    recover(conn, p)
                if cmd == "backup list":
                    return None, [f.name for f in proj.backups(p, db.meta(conn, "vault_id"))]
                if cmd == "checkpoint":
                    if a.dry_run:
                        return None, {"checkpointed": False}
                    conn.execute("PRAGMA query_only=OFF")
                    return None, checkpoint_database(conn, p.db)
                if checking:
                    outputs, _ = sync_outputs(conn, p, a, generate=True)
                    changes, issues = proj.changes(conn, p, outputs, check=True, check_unrendered=a.target == "all")
                    return None, {"changed_files": [str(path) for path in changes], "errors": issues}
                if cmd in READ:
                    return None, inspect(conn, a, p)
                if cmd != "init" and not db.initialized_at(conn):
                    raise VaultError("PROJECT_VAULT_NOT_INITIALIZED", "数据库尚未初始化")
                with closing(db.connect(":memory:")) as prior:
                    # prior 在写锁内、事务开始前拍下；写锁保证期间无其他引擎写入。
                    conn.backup(prior)
                    if live_write:
                        conn.execute("PRAGMA query_only=OFF")
                    result = transaction(conn, prior, p, a, write, publication if creating else None)
                if write:
                    try:
                        checkpointed = checkpoint(conn, stage if creating else p.db)
                        delete_mode = db.switch_to_delete(conn, raise_on_error=not creating)
                    except (sqlite3.Error, OSError) as exc:
                        if creating:
                            raise
                        checkpointed = delete_mode = False
                        result[1]["checkpoint_error"] = str(exc)
                    if creating and not checkpointed:
                        raise ValueError("首次建库 WAL checkpoint 未完成")
                    if not (checkpointed and delete_mode):
                        warnings = result[1].setdefault("warnings", [])
                        if "WAL_NOT_CHECKPOINTED" not in warnings:
                            warnings.append("WAL_NOT_CHECKPOINTED")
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
    def undo_files():
        for path, old, new in reversed(applied):
            if proj.disk(path) != new:
                raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, p))
            proj.atomic(path, old)
        if folder:
            (folder/"pending").unlink(missing_ok=True)
    try:
        db.ensure_schema(conn)
        a._warnings = []
        if cmd == "init":
            for key, value in {"initialized_at": db.now(), "binder_yaml": 'title: "我的牌册"',
                    "overview_yaml": 'title: "套牌总览"', "precon_intro": "",
                    "overview_links": "- [我的牌册](我的牌册.md)",
                    "registry_source": "DECK_REGISTRY = [\n]\n"}.items():
                db.set_meta(conn, key, value)
            result["gitignore_recommended"] = [".mtg-vault/migrations/", ".mtg-vault/backups/", ".mtg-vault/*.lock",
                                               ".mtg-vault/*-wal", ".mtg-vault/*-shm", ".mtg-vault/*-journal"]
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
            with binders.defer_stock_rollups(conn):
                stats = deck_edits.apply_payload(conn, a) if cmd == "deck apply" else ops.mutate(conn, a, cmd)
            printings.prune_unused_printings(conn)
            if isinstance(stats, dict):
                result.update(stats)
            today = datetime.now().astimezone().date().isoformat()
            binder_date = today
            if (cmd == "deck import" and a.author != "本人") or getattr(a, "preserve_binder_date", False):
                binder_date = db.meta(conn, "binder_updated_date") or db.meta(conn, "updated_date") or db.initialized_at(conn)[:10]
            db.set_meta(conn, "binder_updated_date", binder_date)
            db.set_meta(conn, "updated_date", today)
        if a._warnings:
            result.setdefault("warnings", []).extend(a._warnings)
        errors = validate_all(conn)
        if errors:
            codes = [issue["code"] for issue in errors]
            priority = ("PRINTING_OVERFLOW", "FRIEND_DECK_PRINTING", "UNOWNED_DECK_PRINTING")
            specific = next((code for code in priority if code in codes), None)
            if specific is None:
                specific = next((code for code in codes if code.startswith("BINDER_")), "INVARIANT_VIOLATION")
            raise VaultError(specific, json.dumps(errors, ensure_ascii=False), issues=errors)
        if cmd == "deck apply":
            result["deck_edit_revision"] = deck_edits.compute_deck_edit_revision(conn, result["deck_id"]) if write else None
            result["binder_state_revision"] = binders.compute_state_revision(conn) if write else None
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
        init_temps = None
        if cmd == "init":
            init_temps = {path: proj.init_temp(path, tx, i)
                          for i, (path, (_, new)) in enumerate(changes.items()) if new is not None}
        folder = proj.backup(p, prior, tx, changes, init_temps=init_temps)
        result["backup_id"] = folder.name
        (folder/"pending").touch()
        for path, (old, new) in changes.items():
            if proj.disk(path) != old:
                raise VaultError("EXTERNAL_DRIFT", "目标投影文件被外部修改", path=db.state_key(path, p))
            if init_temps is not None and path in init_temps:
                proj.atomic(path, new, temp=init_temps[path])
            else:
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
    elif getattr(a, "command", None) == "doctor" and "report" in response["data"]:
        print(response["data"]["report"])
    else:
        print(response["summary"])
        print(json.dumps(response["data"] if response["ok"]
              else response["errors"], ensure_ascii=False, indent=2))
    return 0 if response["ok"] else 1
