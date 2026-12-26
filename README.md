# MTG Card Viewer & Project Vault (WorkBuddy Plugin)

面向 **WorkBuddy**（Agent Plugins 1.0.0）的万智牌（Magic: The Gathering）查牌、官方裁定译文与项目内指挥官牌册管理插件。

当前只提供 **Agent 插件**。在 WorkBuddy 对话里输入「查牌 Sol Ring」「打开套牌」或「打开牌册」，点击回复中的链接，在宿主（harness）内建浏览窗口中使用面板。链接由当前插件会话提供，服务退出后请回到对话重新获取。项目不再提供独立网页入口。

在单卡、套牌或牌册顶栏点击 **大屏展开**。宿主允许时进入全屏，否则在当前窗口内扩展内容区。点击 **收起大屏** 即可恢复。展开和收起都保留当前项目、筛选和草稿。

单卡页 `/`、套牌页 `/decks`、牌册页 `/binders` 在同一浏览器来源和项目下各保留一个活跃页面。点击牌张可以预览或跳转单卡页。再次打开已有草稿的牌册时，原标签页保留草稿并接收定位指令。

使用 `mtg_list_binders` 查询牌册目录，再用 `mtg_open_binder_viewer` 传入 `binder_id` 打开指定牌册，也可传 `pool`（未入册牌仓）、`decks`（套牌池）或 `all`（全部馆藏）。在文字列表、卡图网格或实体页格中按标识色、法术力值、类别和印刷版本筛选。新建或修改布局时，每页最多 12 格。9 格和 12 格可直接选，也可以自定义行列。每格能放多张牌。旧牌册可保留原先更大的布局。

- **看一张牌**。在非空格上悬停、聚焦或轻点，选择「放大」看封面和单卡详情。
- **整理一格**。选择「展开」，按住牌面拖动，移到第一位的牌会成为封面。触屏长按后拖动，也可直接选「设为封面」。同版多张可单独替换或移除，原牌回到未入册牌仓。撤销可还原刚才的一次操作。
- **给套牌换牌**。在本人的主牌详情里选「更换此牌」，或从工具栏选「预演换牌」。输入部分中英文牌名，核对换出、换入和实物来源，点「预演变更」比较卡图和套牌统计。检查无误后再点「确认写入」。

Schema v5 将原有现货及印刷分配迁入未入册牌仓。Schema v4 可只读浏览，先用项目引擎运行 `schema migrate --dry-run`，确认后运行 `schema migrate --apply --agent WorkBuddy --reason "升级项目牌册"`。添加、移动、改数量和调整牌册规格都进入当前标签页的项目草稿。点击「查看变更并确认」核对预演，再点「确认写入」。遇到外部修改时可逐项选择保留草稿或采用最新值。

「我的套牌」默认收起。点击套牌名或在途订单的目标编号可打开该套牌。简中规则和部分卡图由大学院废墟提供，社区自制卡图属于非官方粉丝内容，遵循 Wizards of the Coast Fan Content Policy。[mtgch.com](https://mtgch.com/) · [Fan Content Policy](https://company.wizards.com/en/legal/fancontentpolicy)

参见[界面与格位操作设计](docs/VIEWER_DESIGN.md)和[换牌功能整合说明](docs/PR70_REVIEW.md)。

## 核心能力

- **单标签页实时查牌面板**：对话中提及的所有单卡牌名默认自动附带逐牌直达链接，点击即展示对应单卡；宿主若新开顶层页，同一本地服务实例内按页面类型由单页接管机制至多登记一条活跃顶层 SSE 连接（新页接管后旧页休眠）；活跃单卡页内由 SSE 推送主卡焦点并通过「本对话提及」原地切牌，展开筛选可调整排序和持有条件。
- **卡面规则与官方裁定**：依次查询 Scryfall 简中印刷、mtgch.com 中文规则与 Scryfall 繁中印刷，缺中文的牌面展示英文 Oracle；官方 Scryfall 裁定支持按需配置 Gemini / OpenAI 兼容服务进行 AI 简体中文翻译（带缓存与原译切换，无密钥也可正常使用）。
- **项目内本地牌册引擎（SQLite + 标准 Markdown）**：在用户确认的项目目录内维护本人卡本、本人套牌、牌友套牌（不计入个人资产）、闲置代牌、在途订单与预组可能清单，自动生成 `vault/我的牌册.md`、`vault/套牌总览.md` 与 `vault/套牌/*.md`。
- **强工作区确认与安全边界**：首次使用必须向用户展示并确认完整工作区路径；拒绝初始化在系统根目录、用户主目录本身或 WorkBuddy 配置目录内。

- **套牌卡表面板**。点击已入库的套牌名称，在 `/decks` 切换卡图与文本视图，按类别、法术力或实体状态浏览，并在同窗查看单卡、官方裁定与持有情况。自动导入与复制使用不可变 ID，改名后链接继续指向原套牌。

插件提供 10 个 MCP 工具：`mtg_vault_status`、`mtg_lookup_card`、`mtg_get_rulings`、`mtg_open_viewer`、`mtg_vault_search`、`mtg_record_mentions`、`mtg_list_decks`、`mtg_open_deck_viewer`、`mtg_list_binders`、`mtg_open_binder_viewer`。用 `mtg_list_decks` 获取当前会话的卡表链接，或用 `mtg_open_deck_viewer` 按 ID 聚焦。

## 平台支持

- **macOS**：已实机验证（WorkBuddy 5.12.3 + Node.js 20+ + Python 3.10+）
- **Linux**：GitHub Actions 在 Ubuntu 上运行 Node 20、22 与 Python 3.10、3.12、3.13、3.14 的测试。各次提交的结果见[持续集成记录](https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612/actions/workflows/ci.yml)。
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
