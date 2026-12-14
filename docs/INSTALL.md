# 安装、订阅与配置指南

## 环境要求

- **WorkBuddy**：`5.12.3` 或更高版本（支持 Agent Plugins 1.0.0）
- **Node.js**：`20+`（运行本地查牌 MCP 服务与 HTTP/SSE 面板；零 npm 第三方依赖）
- **Python**：`3.10+`（含 SQLite `>= 3.25`，仅在启用本地项目牌册时需要；macOS 下插件会自动优先探测 `MTG_PYTHON` 与 WorkBuddy 内置 Python `<workbuddy>/binaries/python/versions/<ver>/bin/python3`，规避系统 `/usr/bin/python3` 3.9）

> 平台说明：**macOS** 已实机验证，**Linux** 通过 CI 全量测试，**Windows** 当前为实验性支持（`write_command_shell_prefix` 仅保证 POSIX 引用，Windows 端程序化调用请使用 `write_command_prefix` 数组）。

---

## 独立面板

独立面板可以在 WorkBuddy 关闭后继续使用。单卡页可查卡图、规则、裁定和库存。套牌页可浏览、复制和下载文本牌表。牌册页可查看和管理牌册、调整格位和数量，保存前先预演再确认。未建册的项目也能查单卡。

1. 在源码根目录或市场压缩包解压后的根目录打开终端。若采用本地安装，可进入下方的市场安装目录。确认目录里有 `plugins/mtg-card-viewer`。
2. 用实际项目的绝对路径替换引号里的内容。请保留引号，以便路径里可以有空格。

   ```sh
   node plugins/mtg-card-viewer/server/manual_viewer.mjs --repo-dir "项目绝对路径"
   ```

3. 核对终端显示的模式和项目牌册状态。按需收藏单卡 `/`、套牌 `/decks`、牌册 `/binders` 的完整链接，保留链接中的 `project` 参数。
4. 保持终端运行。按 Ctrl+C 停止时，服务会拒绝新写入并等待已开始的写入完成。用同一命令重启后，原页面会自动重连。若提示写入令牌已失效，刷新页面后重新预演，确认草稿再保存。

以下选项可以追加到命令末尾。

| 选项 | 用途 |
| --- | --- |
| `--read-only` | 只浏览三页，仍可导出套牌。牌册页禁用编辑，服务端拒绝牌册预演和正式写入。 |
| `--allow-translate` | 允许使用已配置的 AI 裁定翻译服务，默认关闭。外部翻译服务可能收费。 |
| `--port 47001` | 指定空闲端口。默认按项目路径在 47000–47999 选取，避开对话服务的 48000–48999。 |

独立面板仅在本机前台运行，不自动后台常驻，也不接管对话链接或同步提及记录。查牌仍可能联网读取卡图与规则，并使用本地缓存。端口被占用时先确认是否已启动。移动项目或改变端口后，请重新收藏终端输出的链接。升级插件后请先停止旧进程，再从新版目录运行同一命令。

## 方式一：本地源码安装（推荐国内网络与开发者）

```bash
git clone https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612.git
cd mtPlugin-mtg-card-viewer-2612
npm run build
npm run install:local
```

- `install:local` 会把构建好的市场复制到 `<WORKBUDDY_CONFIG_DIR>/plugins/marketplaces/magetechstudio-mtg-plugins/`（默认 `~/.workbuddy/...`），并在 `settings.json` 注册 `magetechstudio-mtg-plugins` 市场与启用 `mtg-card-viewer@magetechstudio-mtg-plugins`，**不会污染全局 `mcp.json` 或 `skills/`**。
- 如果本机已通过在线 Zip 订阅安装过同名市场，`install:local` 会主动拒绝覆盖以防双源冲突；如需切换，请先移除在线订阅或显式追加 `-- --force`。
- 安装后重启 WorkBuddy，在目标项目目录中发送「查牌 Sol Ring」或「检查项目牌册」，确认工作区路径后即可开始使用。
- 升级：`git pull && npm run build && npm run install:local`，再重启 WorkBuddy。

---

## 方式二：WorkBuddy 市场 Zip 在线订阅

每次发布正式 Tag（`v*`）时，GitHub Actions 会构建确定性市场压缩包（根目录直接包含 `.codebuddy-plugin/marketplace.json` 与 `plugins/mtg-card-viewer/`）：

- **稳定订阅地址（GitHub Pages，HTTP 200 + ETag）**：
  `https://magetechstudio-gh.github.io/mtPlugin-mtg-card-viewer-2612/marketplace.zip`
- **版本归档（GitHub Releases）**：
  <https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612/releases>

若所在网络直连 `github.io` 较慢或超时，请改用上面的「方式一：本地源码安装」或从 Release 手动下载压缩包离线解压。

<details>
<summary>可选高级供应链校验（GitHub Build Provenance Attestation）</summary>

如本机已安装并登录 GitHub CLI（`gh`），可对从 GitHub Pages 或 Release 下载的市场压缩包验证构建来源证明（确认产物由本仓库 `release.yml` 工作流原样构建）：

```bash
gh attestation verify mtg-card-viewer-marketplace-v1.2.0.zip \
  --repo magetechstudio-GH/mtPlugin-mtg-card-viewer-2612
```

也可对照同版本 Release 中的 `SHA256SUMS.txt` 校验传输完整性：

```bash
shasum -a 256 -c SHA256SUMS.txt
```

</details>

---

## 工作区绑定与日常用法

1. 首次调用会读取宿主工作区变量（`CODEBUDDY_PROJECT_DIR`、`CLAUDE_PROJECT_DIR`、`WORKBUDDY_WORKSPACE_DIR`、`MTG_WORKBUDDY_REPO_DIR`），并展示完整真实路径请用户确认。
2. 未建册项目可通过 `/mtg-setup` 二选一：**创建本地牌册**（执行 `/mtg-init`，生成 `.mtg-vault.json`、`.mtg-vault/vault.sqlite3` 与 `vault/` Markdown）或 **暂时只查牌**。
3. 录入套牌使用 `/mtg-deck-import`（`--owner` 录入本人套牌，`--friend <姓名>` 录入牌友套牌不计入个人资产）。
4. 若将 `.mtg-vault/vault.sqlite3` 纳入 Git 在多台机器同步：从旧版升级到 `1.1.0`（Schema v3）并推送后，请同步将其他机器上的插件升级至 `1.1.0+`。

---

## 可选环境变量配置

所有密钥仅通过 WorkBuddy 启动 MCP 时继承的私密环境变量传入，**严禁写入 `mcp.json` 或 `.mtg-vault.json`**。

| 环境变量 | 说明 |
| --- | --- |
| `MTG_TRANSLATE_DISABLED` | 设为 `1` / `true` 可彻底禁用官方裁定 AI 翻译，避免自动消耗宿主已有的 Gemini/OpenAI 密钥额度。 |
| `MTG_TRANSLATE_API_KEY` | 官方裁定 AI 翻译专用密钥（优先于宿主通用的 `GEMINI_API_KEY`、`GOOGLE_API_KEY`、`OPENAI_API_KEY`）。 |
| `MTG_TRANSLATE_PROVIDER` | 默认 `gemini`；设为 `openai`（或配置 `MTG_TRANSLATE_OPENAI_BASE_URL`）切换至 OpenAI 兼容通道。 |
| `MTG_TRANSLATE_API_BASE` / `MTG_TRANSLATE_OPENAI_BASE_URL` | 自定义服务端根地址，必须使用 `https://`（仅 `127.0.0.1` / `localhost` / `::1` 允许 `http://`）。 |
| `MTG_TRANSLATE_MODEL` | 翻译模型名（Gemini 默认 `gemini-2.5-flash`，OpenAI 默认 `gpt-4o-mini`）。 |
| `MTG_PYTHON` | 显式指定 Python 3.10+ 可执行文件路径（macOS 从 Finder 启动 WorkBuddy 找不到 Homebrew Python 时尤为有用）。 |
| `MTG_VAULT_PROTECTED_PATHS` | 额外禁止建册的本机路径列表（macOS/Linux 用 `:` 分隔，Windows 用 `;` 分隔）。 |
| `MTG_VAULT_TIMEOUT_MS` | 牌册引擎子进程超时毫秒数（默认 `8000`）。 |
| `WORKBUDDY_ALLOWED_ORIGINS` | 额外允许跨域访问本地面板的精确 Origin（逗号分隔）。 |
| `WORKBUDDY_MTG_CACHE_DIR` | 自定义本地 Scryfall 与译文缓存目录。 |
