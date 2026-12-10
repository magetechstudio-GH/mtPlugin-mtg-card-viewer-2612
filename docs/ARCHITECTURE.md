# 架构与项目牌册引擎说明

## 整体架构

本插件由三层组成，全部封装在 `plugins/mtg-card-viewer/` 运行时目录内：

1. **MCP 服务与本地面板（`server/` + `core/`，Node.js 20+）**：
   - `server/mcp_server.mjs` 通过 stdio 向 WorkBuddy 暴露 8 个只读/聚焦工具（`mtg_vault_status`、`mtg_lookup_card`、`mtg_get_rulings`、`mtg_open_viewer`、`mtg_vault_search`、`mtg_record_mentions`、`mtg_list_decks`、`mtg_open_deck_viewer`），启动时从 `.codebuddy-plugin/plugin.json` 动态读取版本号。
   - `server/http_server.mjs` 仅在 `127.0.0.1` 监听本地端口，提供查牌面板静态资源、REST API 及 `GET /api/events` SSE 推送，使对话中的所有查牌链接复用同一个右侧预览标签页并在切牌时原地聚焦。
   - `core/scryfall_client.mjs` 与 `core/cache_store.mjs` 负责 Scryfall 卡面/官方裁定拉取与本地持久化缓存；`core/translator.mjs` 仅负责可选的官方裁定 AI 简体中文翻译（卡面文字直接显示官方印刷中文或英文 Oracle）。
2. **WorkBuddy 技能层（`skills/`）**：
   - `skills/mtg-card-viewer/SKILL.md`：规范工作区确认、默认正文牌名加链、单标签页原地聚焦与查牌体验。
   - `skills/mtg-project-vault/SKILL.md`：规范本地建册、本人/牌友套牌录入、卡本重叠确认、换牌与库存查询（改名避开外部同名牌册技能冲突）。
3. **项目内牌册引擎（`engine/`，Python 3.10+ + SQLite >= 3.25）**：
   - 入口为 `engine/mtg_cards.py`（CLI `prog="mtg-vault-cli"`），以项目根目录 `.mtg-vault.json` 与 `.mtg-vault/vault.sqlite3` 为唯一事实源。
   - 使用逻辑状态键（`docs:...` / `repo:...`）追踪已生成投影，防止路径移动或外部手动修改导致静默覆盖（`EXTERNAL_DRIFT`）。

## 卡表面板与不可变 ID

卡表链接以 `deck_id` 定位。自动导入和复制分配新 ID，改名、改作者都保留 ID。面板通过 `GET /api/decks` 列出套牌，用 `GET /api/deck?id=…` 严格按 ID 读取。同一项目的两个面板共享 HTTP 服务、令牌、库存字典与 Scryfall 缓存。会话分别广播单卡 `focus` 和套牌 `deck_focus` 事件。

卡表响应包含槽位、按张数统计的非地法术力曲线、MDFC 地牌数和本地战术快照。缺失的卡面元数据按批补齐，失败的牌名冷却五分钟。卡图仅在靠近视口时加载，打开单卡浮窗会中止网格图片请求。浮窗按需读取裁定和库存。

跨归属更新在一个引擎事务内完成。本人转牌友先退回或移除实体，再解除追踪。牌友转本人先明确来源，再按本人身份取得实体。复制时先建目标套牌，再向目标槽位结算；默认副本为参考牌表。改标题会更新 Markdown 文件名，指向原文件名的手写链接需要同步修改。

| 设计沿革 | 索引与浏览方式 |
| --- | --- |
| 既有实现 | 自动分配两位数字编号，对话聚焦单卡面板。 |
| Rev 2 | 自动生成不可变短 ID，独立卡表面板按 ID 定位，跨归属变更逐槽结算。 |
| 宿主接入 | 嵌入面板可使用宿主查询服务，并将当前套牌交给浏览器打开。 |
| Rev 2 修订 | MCP 将一位数字补齐到两位，将字母转为小写，再按规范 ID 去重、生成链接并聚焦套牌。 |
| Schema v4 | 本人套牌可按张数统计、筛选未持有牌，并在卡表和查询面板显示槽位备注。 |

本人套牌取得在途牌时，按订单 ID 顺序认领同牌名、未绑定的有效订单。部分认领保留原单余量，已绑定同套牌的订单合并数量，只有缺口增加全库在途总量。

卡面预取进行中或仍缺元数据时，面板最多重拉五次。印刷变化会更新牌名、费用与图源，释放不再使用的旧图，并重新加载视口附近的卡图。刷新浮窗单卡时，已展开的裁定也会随卡面刷新。每次写入图片后，缓存都会扫描共享目录中的 JPG 文件，按实际大小合计容量。超限时，优先淘汰最久未访问的图片。

嵌入面板可通过 `window.__MTG_HOST__` 提供查询请求、卡图请求、初始查询参数及会话 ID，并控制粘贴区和事件订阅。宿主提供带有效端口的本机 HTTP 卡表地址时，顶栏显示「大屏打开」和「复制大屏链接」，切换套牌时同步更新链接。自动复制失败时，顶栏会显示并选中完整链接供手动复制。WorkBuddy 继续使用项目令牌、浏览器请求和事件流。

`VaultClient` 默认调用项目 Python 引擎。宿主可传入 `cliCommand` 与 `isInitializedFn` 指定查询命令和建册状态。共享 API 默认从项目的 `tactics/` 读取快照，也接受独立的 `tacticsDir`。

## 项目内生成文件约定

在用户确认的项目根目录执行 `init` 后，引擎管理以下文件：

- `.mtg-vault.json`：项目配置（`schema: "mtg-vault.config.v1"`, `mode: "project"`, `engine_min_version: "4"`）。
- `.mtg-vault/vault.sqlite3`：权威 SQLite 数据库（Schema v4）。读取和回滚逐表核对 v3/v4 的全部列名，并校验 v4 槽位表支持 `unowned`，回滚在删除当前数据前完成核对。旧版备份允许已知旧列名与缺列默认值。
- `.mtg-vault/backups/`：本机写前快照目录（最多保留最近 50 份，建议 `.gitignore`，仅承担本机撤销 `rollback`）。
- `vault/我的牌册.md`、`vault/套牌总览.md`、`vault/套牌/*.md`：标准 Markdown 只读投影。
- `dk_<8hex>_*.txt`、历史 `NN_*.txt` 与 `deck_lists.py`（`DECK_REGISTRY`）：面向套牌文本交换与可选 Commander Spellbook 战术同步的机器生成牌表及登记表。

## 灾备与撤销分工

- **跨机器与完整灾备**：将 `.mtg-vault.json`、`.mtg-vault/vault.sqlite3`、`vault/` 与套牌 `.txt` 提交进项目的 Git 仓库（写入前先 `git pull`，提交前确认 `checkpoint` 清理 `-wal`）。
- **本机误操作撤销**：使用 `backup list` 与 `rollback <backup_id> --sync` 从 `.mtg-vault/backups/` 还原。

## Schema 演进与兼容性（v4）

- v3 将历史表列升级为 `decks.note_filename`，并记录 `initialized_at`。
- v4 保持外键开启，以显式列名和原 `rowid` 重建槽位表。`unowned` 表示本人套牌中尚未购入或划拨的张数。纯规划导入（`--owner --default-source unowned` 且逐牌来源均为 `unowned`）复用已在套牌中的目录记录，双面牌全名可映射到已有正面名，保留现役套牌投影。
- `--slot-notes-json <文件>` 按牌名导入单行备注，也可用 `deck set-slot <编号> <牌名> --status unowned --note "待购"` 更新。Markdown 表格支持竖线、数字标签和手写反引号往返。
- `inventory search` 默认排除 `unowned` 槽位。需要同时查看规划时传 `--include-unowned`。同名卡本库存独立计数。移除规划槽位不会增加库存。
- 写命令在 `BEGIN IMMEDIATE` 事务内、对旧库先完成 `before` 快照与预写备份后幂等执行 `ensure_schema()`，并在 `restore()` 还原旧版备份时通过 `LEGACY_COLUMN_ALIASES` 自动做列名映射且重跑 `ensure_schema()`。
- 只读命令遇到未升级的 v1/v2/v3 库时自动在内存副本完成迁移，不触碰磁盘。
- 历史 `deck_layout_mode` 枚举值保留以保证既有数据兼容，后续版本可平滑演进。
