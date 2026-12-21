"""Project-only configuration, path guards, and domain constants for the local vault."""
import json
import os
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_VERSION_FALLBACK = "1.9.0"


def _load_plugin_version():
    manifest = ROOT.parent / ".codebuddy-plugin" / "plugin.json"
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
        if isinstance(data.get("version"), str) and data["version"].strip():
            return data["version"].strip()
    except OSError:
        pass
    except ValueError:
        pass
    return PLUGIN_VERSION_FALLBACK


PLUGIN_VERSION = _load_plugin_version()
USER_AGENT = f"mtPlugin-mtg-card-viewer/{PLUGIN_VERSION}"

BUCKETS = ("地牌", "白色", "蓝色", "黑色", "红色", "绿色", "多色", "神器与无色")
CATEGORIES = ("主将", "生物", "鹏洛客", "结界", "神器", "瞬间与法术", "战役", "地牌")
GC = frozenset(json.loads((ROOT / "card_vault/data/game_changers.json").read_text(encoding="utf-8")))
BASICS = {prefix + name for prefix in ("", "Snow-Covered ") for name in
          ("Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes")}
UNLIMITED = BASICS | {"Relentless Rats", "Rat Colony", "Shadowborn Apostle", "Persistent Petitioners",
                      "Dragon's Approach", "Slime Against Humanity", "Hare Apparent", "Tempest Hawk",
                      "Cid, Timeless Artificer"}
LIMITS = {"Seven Dwarves": 7, "Nazgûl": 9}


DECK_ID_RE = re.compile(r"(?:dk_[0-9a-f]{8}|[0-9]{2})\Z")
DECK_PREFIX_RE = re.compile(r"^(?:dk_[0-9a-f]{8}|[0-9]{2})_")


def safe_stem(text, fallback="deck", max_len=60):
    name = unicodedata.normalize("NFC", text.strip())
    name = re.sub(r'[/\\:*?"<>|\x00-\x1f]', "_", name)
    name = " ".join(name.split()).strip(" .")
    end = min(len(name), max_len)
    # Leave space for the ID, underscore and extension on byte-limited filesystems.
    while len(name[:end].encode("utf-8")) > 239:
        end -= 1
    while 0 < end < len(name) and unicodedata.combining(name[end]):
        end -= 1
    return name[:end].rstrip(" .") or fallback


CONFIG_NAME = ".mtg-vault.json"
ENGINE_VERSION = 6
DEFAULT_CONFIG = {"schema": "mtg-vault.config.v1", "mode": "project",
                  "engine_min_version": "6", "db": ".mtg-vault/vault.sqlite3",
                  "docs_dir": "vault", "markdown_style": "standard"}


class VaultError(ValueError):
    def __init__(self, code, message, **details):
        self.code = code
        self.details = details
        super().__init__(f"{code} {message}")


def assert_not_redirected(path, message, *, canonical=False, root=None):
    if canonical:
        redirected = path.resolve() != path
    else:
        redirected = (root is not None and not path.resolve().is_relative_to(root)) or path.is_symlink()
    if redirected:
        raise ValueError(message)


def _protected_roots():
    wb_env = (os.getenv("WORKBUDDY_CONFIG_DIR") or "").strip()
    wb_root = Path(wb_env).expanduser().resolve() if wb_env else (Path.home() / ".workbuddy").resolve()
    roots = [wb_root]
    raw_extra = os.getenv("MTG_VAULT_PROTECTED_PATHS") or ""
    for item in raw_extra.split(os.pathsep):
        cleaned = item.strip()
        if cleaned:
            roots.append(Path(cleaned).expanduser().resolve())
    return roots


def guard_location(path):
    resolved = Path(path).resolve()
    home = Path.home().resolve()
    if resolved == resolved.parent or resolved == home:
        raise VaultError("UNSAFE_VAULT_LOCATION", "项目路径不能指向系统根目录或用户主目录")
    for root in _protected_roots():
        if resolved == root or resolved.is_relative_to(root):
            raise VaultError("UNSAFE_VAULT_LOCATION", "项目路径指向受保护配置目录")
    return path


@dataclass(frozen=True)
class Paths:
    db: Path
    docs: Path
    repo: Path

    @classmethod
    def from_args(cls, args):
        fields = ("repo_dir", "db", "docs_dir")
        cli = [getattr(args, key, None) for key in fields]
        env = [os.getenv("MTG_CARD_VAULT_" + key.upper()) for key in fields]
        values = cli if any(cli) else env
        partial_paths = any(values[1:]) and not all(values)
        mixed_env = values is cli and not all(cli) and any(env[1:])
        if partial_paths or mixed_env:
            raise VaultError("VAULT_PATHS_MIXED_SOURCE", "请同时指定同源 repo、db 与 docs")
        cwd = Path.cwd()
        repo = Path(values[0]).expanduser().resolve() if values[0] else next(
            (p for p in (cwd, *cwd.parents) if (p / CONFIG_NAME).is_file()), None)
        init = getattr(args, "command", None) == "init"
        if repo is None and init:
            repo = cwd
        if repo is None:
            raise VaultError("PROJECT_VAULT_NOT_INITIALIZED", "未找到项目配置")
        guard_location(repo)
        conf = repo / CONFIG_NAME
        config = DEFAULT_CONFIG
        if conf.is_file():
            if not conf.resolve().is_relative_to(repo):
                raise ValueError("项目配置逃出根目录")
            config = json.loads(conf.read_text(encoding="utf-8"))
            if any(config[k] != DEFAULT_CONFIG[k] for k in ("mode", "schema", "markdown_style")):
                raise ValueError("不支持的项目配置")
            if int(config["engine_min_version"]) > ENGINE_VERSION:
                raise ValueError("请升级 WorkBuddy 插件")
        elif not init and not all(values):
            raise VaultError("PROJECT_VAULT_NOT_INITIALIZED", "未找到项目配置")
        if all(values):
            db, docs = (Path(v).expanduser() for v in values[1:])
        else:
            db, docs = ((repo / config[k]) for k in ("db", "docs_dir"))
            if not all(p.resolve().is_relative_to(repo) for p in (db, docs)):
                raise ValueError("配置路径逃出项目根目录")
        if getattr(args, "command", "") == "doctor":
            assert_not_redirected(db, "数据库文件不能重定向")
        return cls(guard_location(db.resolve()), guard_location(docs.resolve()), repo)

    @property
    def backups(self):
        path = self.db.parent / "backups"
        assert_not_redirected(path, "备份目录不能重定向", canonical=True)
        return guard_location(path)


def filename(name, suffix):
    if not name or Path(name).name != name or not name.endswith(suffix) or any(c in name for c in ("\\", "\x00", ":")):
        raise ValueError(f"无效文件名 {name!r}")
    return name
