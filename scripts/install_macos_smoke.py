"""Install the owner PR macOS checks as a LaunchAgent for the current user."""

import argparse
import os
from pathlib import Path
import platform
import plistlib
import subprocess
import sys


def install() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node-bin", type=Path, required=True)
    parser.add_argument("--gh-config-dir", type=Path, required=True)
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        parser.error("Mac Studio requires macOS on Apple Silicon")
    if sys.version_info[:2] != (3, 13):
        parser.error("Run the installer with Python 3.13")
    node = args.node_bin / "node"
    if not subprocess.check_output([node, "--version"], text=True).startswith("v22."):
        parser.error("Node.js 22 is required")

    label = "com.magetechstudio.mtg-macos-smoke"
    domain = f"gui/{os.getuid()}"
    target = f"{domain}/{label}"
    prefix = Path.home() / ".local/share/mtg-macos-ci"
    prefix.mkdir(parents=True, mode=0o700, exist_ok=True)
    worker = prefix / "macos_smoke.py"
    service = Path.home() / "Library/LaunchAgents" / f"{label}.plist"
    service.parent.mkdir(parents=True, exist_ok=True)
    config = {
        "Label": label,
        "ProgramArguments": [
            sys.executable, "-B", str(worker),
            "--node-bin", str(args.node_bin.resolve()),
            "--python-bin", str(Path(sys.executable).parent),
            "--state-dir", str(prefix / "logs"),
        ],
        "EnvironmentVariables": {
            "GH_CONFIG_DIR": str(args.gh_config_dir.resolve()),
            "GH_PROMPT_DISABLED": "1",
        },
        "RunAtLoad": True,
        "KeepAlive": True,
        "StandardOutPath": str(prefix / "service.log"),
        "StandardErrorPath": str(prefix / "service.log"),
    }

    subprocess.run(["/bin/launchctl", "print", domain], check=True, stdout=subprocess.DEVNULL)
    running = subprocess.run(
        ["/bin/launchctl", "print", target],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if running.returncode == 0:
        subprocess.run(["/bin/launchctl", "bootout", target], check=True)
    worker.write_bytes(Path(__file__).with_name(worker.name).read_bytes())
    service.write_bytes(plistlib.dumps(config))
    subprocess.run(["/bin/launchctl", "bootstrap", domain, str(service)], check=True)
    print(f"Mac Studio service loaded. Logs: {prefix}")


if __name__ == "__main__":
    install()
