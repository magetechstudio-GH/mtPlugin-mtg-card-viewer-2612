# MTG Card Viewer & Project Vault (WorkBuddy Plugin)

面向 **WorkBuddy**（Agent Plugins 1.0.0）的万智牌（Magic: The Gathering）查牌、官方裁定译文与项目内指挥官牌册管理插件。

**关闭 WorkBuddy 后也能使用三页面板。** 在仓库或市场压缩包解压后的根目录，用 Node.js 20+ 手动启动独立面板。把引号中的内容换成已确认的项目绝对路径。

```sh
node plugins/mtg-card-viewer/server/manual_viewer.mjs --repo-dir "项目绝对路径"
```

终端会打印单卡、套牌和牌册三个固定链接。可以查单卡、浏览和导出套牌、查看和编辑项目牌册。只想浏览时加 `--read-only`，服务端会拒绝牌册预演和正式写入。AI 裁定翻译默认关闭，配置好翻译服务后可加 `--allow-translate` 开启。

默认端口为 47000–47999，避开对话服务。独立面板只在前台运行，不自动后台常驻，也不同步对话。保持终端打开，按 Ctrl+C 停止。详见[独立面板与端口设置](docs/INSTALL.md#独立面板)。

v1.5.0 中，单卡页 `/`、套牌页 `/decks`、牌册页 `/binders` 在同一浏览器来源和项目下各保留一个活跃页面。点击牌张可以预览或跳转单卡页。再次打开已有草稿的牌册时，原标签页保留草稿并接收定位指令。

使用 `mtg_list_binders` 查询牌册目录，再用 `mtg_open_binder_viewer` 传入 `binder_id` 打开指定牌册，也可传 `pool`（未入册牌仓）、`decks`（套牌池）或 `all`（全部馆藏）。在文字列表、卡图网格或实体页格中按标识色、法术力值、类别和印刷版本筛选。一个格位可混放多条牌张并调整顺序。

Schema v5 将原有现货及印刷分配迁入未入册牌仓。Schema v4 可只读浏览，先用项目引擎运行 `schema migrate --dry-run`，确认后运行 `schema migrate --apply --agent WorkBuddy --reason "升级项目牌册"`。添加、移动、改数量和调整牌册规格都进入当前标签页的项目草稿。点击「查看变更并确认保存」核对预演，再点「确认写入」。遇到外部修改时可逐项选择保留草稿或采用最新值。

「我的套牌」默认收起。点击套牌名或在途订单的目标编号可打开该套牌。简中规则和部分卡图由大学院废墟提供，社区自制卡图属于非官方粉丝内容，遵循 Wizards of the Coast Fan Content Policy。[mtgch.com](https://mtgch.com/) · [Fan Content Policy](https://company.wizards.com/en/legal/fancontentpolicy)

## 核心能力

- **单标签页实时查牌面板**：对话中提及的所有单卡牌名默认自动附带查牌链接，点击复用同一个右侧预览面板；后续讨论切换主卡时面板通过 SSE 原地切牌，「本对话提及」默认收起按需展开。
- **卡面规则与官方裁定**：依次查询 Scryfall 简中印刷、mtgch.com 中文规则与 Scryfall 繁中印刷，缺中文的牌面展示英文 Oracle；官方 Scryfall 裁定支持按需配置 Gemini / OpenAI 兼容服务进行 AI 简体中文翻译（带缓存与原译切换，无密钥也可正常使用）。
- **项目内本地牌册引擎（SQLite + 标准 Markdown）**：在用户确认的项目目录内维护本人卡本、本人套牌、牌友套牌（不计入个人资产）、闲置代牌、在途订单与预组可能清单，自动生成 `vault/我的牌册.md`、`vault/套牌总览.md` 与 `vault/套牌/*.md`。
- **强工作区确认与安全边界**：首次使用必须向用户展示并确认完整工作区路径；拒绝初始化在系统根目录、用户主目录本身或 WorkBuddy 配置目录内。

- **套牌卡表面板**。点击已入库的套牌名称，在 `/decks` 切换卡图与文本视图，按类别、法术力或实体状态浏览，并在同窗查看单卡、官方裁定与持有情况。自动导入与复制使用不可变 ID，改名后链接继续指向原套牌。

插件提供 8 个 MCP 工具：`mtg_vault_status`、`mtg_lookup_card`、`mtg_get_rulings`、`mtg_open_viewer`、`mtg_vault_search`、`mtg_record_mentions`、`mtg_list_decks`、`mtg_open_deck_viewer`。用 `mtg_list_decks` 获取当前会话的卡表链接，或用 `mtg_open_deck_viewer` 按 ID 聚焦。

## 平台支持

- **macOS**：已实机验证（WorkBuddy 5.12.3 + Node.js 20+ + Python 3.10+）
- **Linux**：已通过 GitHub Actions CI 全量测试验证（Ubuntu Linux，Node 20/22，Python 3.10–3.14）
- **Windows**：实验性支持（核心引擎与 Node 服务兼容，POSIX shell 前缀与真机流程欢迎社区 PR 完善）

## 安装与订阅（两种一等路径）

详细步骤、升级方式与可选翻译配置见 [docs/INSTALL.md](docs/INSTALL.md)。

### 方式一：本地源码 / 离线包安装（推荐国内网络与开发者）

需要本机已安装 Node.js 20+ 与 Python 3.10+（macOS 若使用 WorkBuddy 内置 Python 3.13 亦可自动探测）：

```bash
git clone https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612.git
cd mtPlugin-mtg-card-viewer-2612
npm run build
npm run install:local
```

安装完成后重启 WorkBuddy，在目标项目目录中输入「查牌 Sol Ring」或「检查项目牌册」即可按引导确认工作区并开始使用。后续升级只需 `git pull && npm run build && npm run install:local`。

### 方式二：WorkBuddy 插件市场 Zip 在线订阅

本仓库在每次正式发布时，通过 GitHub Actions 生成确定性市场归档包并同步发布至 GitHub Pages 与 GitHub Releases：

- **稳定订阅地址（GitHub Pages）**：`https://magetechstudio-gh.github.io/mtPlugin-mtg-card-viewer-2612/marketplace.zip`
- **版本归档与校验和（GitHub Releases）**：<https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612/releases>

如需让 WorkBuddy 助手协助引导配置，可直接复制 [docs/AGENT_INSTALL_PROMPT.md](docs/AGENT_INSTALL_PROMPT.md) 中的提示词。

## 开发与测试

```bash
npm run validate    # 脱敏门禁 + 清单 schema 校验 + 版本一致性检查
npm run test:js     # Node.js 20+ 原生测试套件
npm run test:py     # Python 3.10+ 牌册引擎测试套件
npm run build       # 构建 dist/marketplace 与确定性市场 zip
```

欢迎提交 Issue 和 Pull Request，提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [SECURITY.md](SECURITY.md)。

## 版权与第三方数据声明

- 本仓库源代码采用 [MIT License](LICENSE) 开源。
- **Wizards of the Coast Fan Content Policy**：本项目是非官方粉丝内容（unofficial Fan Content），依据 Wizards of the Coast Fan Content Policy 允许创建，未经威世智批准或背书。万智牌（Magic: The Gathering）相关卡牌名称、卡图、法术力符号及规则文本之版权归 Wizards of the Coast LLC 所有，不适用本仓库的 MIT 协议。
- **第三方数据源**：卡牌元数据、卡图与官方裁定由 [Scryfall API](https://scryfall.com/docs/api) 提供；可选战术组合同步由 [Commander Spellbook](https://commanderspellbook.com/) 提供。本插件内置缓存并遵循官方请求礼仪与自定义 `User-Agent`。
- **本地缓存**：同一缓存根目录下的项目共用 `shared-v3/` 中的卡面、印刷版本、卡图、裁定、译文和牌名目录。卡图合计上限为 500 MiB。升级后按需重新下载，旧缓存不会自动迁移或删除。确认不再使用旧版后，可手动清理各项目目录下的旧卡牌缓存，请保留 `<项目标识>/sessions/` 中的会话记录。
