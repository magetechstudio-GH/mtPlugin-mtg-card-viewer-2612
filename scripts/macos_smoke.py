"""Run this repository's owner PR checks on Mac Studio and report commit status."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import platform
import re
import signal
import subprocess
import tempfile
import time


REPO = "magetechstudio-GH/mtPlugin-mtg-card-viewer-2612"
REPO_ID = 1489550531
OWNER_ID = 366828612
CONTEXT = "Mac Studio / macOS Smoke"
GIT = ("/usr/bin/git", "-c", "core.hooksPath=/dev/null")


def github(*args: str, paginate: bool = False):
    command = ["/opt/homebrew/bin/gh", "api", "--hostname", "github.com"]
    if paginate:
        command.extend(("--paginate", "--slurp"))
    result = json.loads(subprocess.check_output([*command, *args], timeout=45))
    if paginate:
        return [entry for page in result for entry in page]
    return result


def eligible(pr: dict) -> bool:
    return (
        pr["state"] == "open"
        and (pr["user"] or {}).get("id") == OWNER_ID
        and (pr["head"]["repo"] or {}).get("id") == REPO_ID
        and pr["base"]["repo"]["id"] == REPO_ID
        and pr["base"]["ref"] == "main"
        and re.fullmatch(r"[0-9a-f]{40}", pr["head"]["sha"]) is not None
    )


def status(sha: str, state: str, description: str) -> None:
    github(
        f"repos/{REPO}/statuses/{sha}", "--method", "POST",
        "-f", f"context={CONTEXT}", "-f", f"state={state}",
        "-f", f"description={description}",
    )


def build(number: int, sha: str, args: argparse.Namespace) -> bool:
    with tempfile.TemporaryDirectory(prefix="mtg-macos-", dir="/private/tmp") as directory:
        job = Path(directory)
        work = job / "checkout"
        work.mkdir()
        for name in ("home", "tmp"):
            (job / name).mkdir()
        env = {
            "PATH": f"{args.node_bin}:{args.python_bin}:/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": str(job / "home"),
            "TMPDIR": str(job / "tmp"),
            "CI": "true",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_TERMINAL_PROMPT": "0",
            "PYTHONNOUSERSITE": "1",
        }
        log_path = args.state_dir / f"pr-{number}-{sha}.log"
        with log_path.open("w", encoding="utf-8") as log:
            print(f"PR {number} {sha} on {platform.node()} {platform.machine()}", file=log, flush=True)
            for command in (
                ("init", "--quiet"),
                ("fetch", "--quiet", "--depth=1", "--no-tags", f"https://github.com/{REPO}.git", sha),
                ("checkout", "--quiet", "--detach", sha),
            ):
                subprocess.run(
                    [*GIT, *command], cwd=work, env=env, stdout=log,
                    stderr=subprocess.STDOUT, check=True, timeout=90,
                )
            profile = "\n".join((
                "(version 1)",
                "(allow default)",
                "(deny file-write*)",
                f"(allow file-write* (subpath {json.dumps(str(job))}) (literal \"/dev/null\"))",
                f"(deny file-read-data (subpath {json.dumps(str(Path.home()))}))",
                f"(allow file-read-data (subpath {json.dumps(str(args.node_bin.resolve().parent))}))",
            ))
            command = [
                "/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-ec",
                "node --version; python3 --version; npm run test",
            ]
            with subprocess.Popen(
                command, cwd=work, env=env, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=True,
            ) as process:
                try:
                    return process.wait(timeout=900) == 0
                except subprocess.TimeoutExpired:
                    print("macOS smoke timed out after 15 minutes.", file=log, flush=True)
                    return False
                finally:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass


def scan(args: argparse.Namespace) -> None:
    if github("user")["id"] != OWNER_ID:
        raise RuntimeError("GitHub CLI is not using the repository owner account")
    params = "state=open&base=main&per_page=100"
    prs = github(f"repos/{REPO}/pulls?{params}", paginate=True)
    print(f"Found {sum(map(eligible, prs))} eligible owner PRs out of {len(prs)}.", flush=True)
    for pr in prs:
        if not eligible(pr):
            continue
        number, sha = pr["number"], pr["head"]["sha"]
        entries = github(f"repos/{REPO}/commits/{sha}/statuses?per_page=100", paginate=True)
        last_status = next((
            entry["state"] for entry in entries
            if entry["context"] == CONTEXT and (entry["creator"] or {}).get("id") == OWNER_ID
        ), None)
        if last_status in {"success", "failure"}:
            continue

        collaborators = github(f"repos/{REPO}/collaborators?per_page=100", paginate=True)
        writer_ids = {user["id"] for user in collaborators if user["permissions"]["push"]}
        if writer_ids != {OWNER_ID}:
            raise RuntimeError("The owner must be the only collaborator who can push")

        current = github(f"repos/{REPO}/pulls/{number}")
        if not eligible(current) or current["head"]["sha"] != sha:
            continue
        print(f"Running macOS smoke for PR {number} at {sha}.", flush=True)
        status(sha, "pending", "Mac Studio is running Node 22 and Python 3.13 checks")
        passed = build(number, sha, args)
        outcome = "success" if passed else "failure"
        status(sha, outcome, f"Mac Studio ARM64: Node 22 and Python 3.13 checks {outcome}")
        print(f"PR {number} {sha}: {outcome}.", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node-bin", required=True, type=Path)
    parser.add_argument("--python-bin", required=True, type=Path)
    parser.add_argument("--state-dir", required=True, type=Path)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        parser.error("The worker requires macOS on Apple Silicon")
    versions = (
        (args.node_bin / "node", "v22."),
        (args.python_bin / "python3", "Python 3.13."),
    )
    for binary, prefix in versions:
        if not subprocess.check_output([binary, "--version"], text=True).startswith(prefix):
            parser.error(f"{binary} must report {prefix}")
    args.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    while True:
        try:
            scan(args)
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            if args.once:
                raise
            print(f"Scan failed: {error}", flush=True)
        if args.once:
            return
        time.sleep(60)


if __name__ == "__main__":
    main()
