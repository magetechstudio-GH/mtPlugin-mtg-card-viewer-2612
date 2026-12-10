# 架构与项目牌册引擎说明

## 整体架构

本插件由三层组成，全部封装在 `plugins/mtg-card-viewer/` 运行时目录内：

1. **MCP 服务与本地面板（`server/` + `core/`，Node.js 20+）**：
   - `server/mcp_server.mjs` 通过 stdio 向 WorkBuddy 暴露 8 个只读/聚焦工具（`mtg_vault_status`、`mtg_lookup_card`、`mtg_get_rulings`、`mtg_open_viewer`、`mtg_vault_search`、`mtg_record_mentions`、`mtg_list_decks`、`mtg_open_deck_viewer`），启动时从 `.codebuddy-plugin/plugin.json` 动态读取版本号。
   - `server/http_server.mjs` 仅在 `127.0.0.1` 监听本地端口，提供查牌面板静态资源、REST API 及 `GET /api/events` SSE 推送，使对话中的所有查牌链接复用同一个右侧预览标签页并在切牌时原地聚焦。
   - `core/scryfall_client.mjs` 与 `core/cache_store.mjs` 负责 Scryfall 卡面/官方裁定拉取与本地持久化缓存；`core/translator.mjs` 仅负责可选的官方裁定 AI 简体中文翻译（卡面中文依序查询 Scryfall 简中、mtgch.com 与 Scryfall 繁中）。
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
| v1.3.0 | 套牌槽位与库存按副本分配印刷版本。卡表和单卡面板优先取已登记版本图，卡表支持按版本搜索。 |
| Schema v4 迁移修订 | 中断后按事务记录恢复投影与配置。重复核对卡本版本保留已分配数量。版本图查询按请求校验牌名。 |
| Schema v4 规划槽位整合 | 本人套牌可记录未持有的牌。迁移保留槽位顺序、备注和已有字段，库存查询默认排除规划槽位。 |
| Schema v4 批次与回执修订 | 合并库存前逐条校验版本张数。迁移重跑时从最近一次迁移前备份补齐恢复信息。 |
| Schema v4 槽位版本修订 | 同状态改备注时拒绝同时指定版本。部分换出按转出张数结算版本。规划槽位隐藏旧收藏编号。 |
| Schema v4 规划导入修订 | 纯规划导入保留现役牌名、版本分配与投影。备注逐行校验，词典区分本人规划与牌友持有。 |
| Schema v4 导入别名修订 | 来源可引用快照中的唯一中文名。双面牌按大小写无关的英文名匹配，主将回执使用补齐后的标识色。 |
| Schema v4 英文名优先级修订 | 精确英文名优先于共享正面名和快照译名。 |
| v1.4.1 | 同源同项目的单卡页和套牌页各保留一个活跃页面。套牌弹窗可直接聚焦单卡页。复用命名窗口前先检查目标文档是否已开始监听，重载中的窗口直接前往所点链接。通过广播或存储事件协调接管，按序号、时间戳和实例 ID 仲裁。页面从浏览器缓存恢复时先核对所有者，再决定是否恢复订阅。 |
| v1.4.1 标签页修订 | 只有顶层页参与接管，嵌入帧随页面隐藏和显示暂停或恢复订阅。缓存恢复时若存储无法确认归属，先询问同类页并默认等待 80 毫秒；期间按最新所有者追踪应答与释放，等待结束时若最新所有者未释放则休眠，否则恢复。若无法设置计时器，页面保持休眠以待手动接管；若探测发送失败则直接恢复。聚焦命令使用目标文档当前登记的实例 ID，跨源窗口交由调用方处理。 |
| v1.4.0 | 两个面板均可从资产行打开对应套牌。中文查询独立限流，临时故障十分钟后重试。图片按实际格式校验，元数据升级会清除旧图。 |
| v1.4.0 中文缓存修订 | 单卡与指定印刷从 mtgch 的图片尺寸对象选图。响应结构错误时保留十分钟退避；停用 mtgch 时，Scryfall 仍按期重试。读到签名无效的缓存图时，从原图源补取并覆盖。 |
| v1.4.0 中文图与并发刷新修订 | 中文图可来自字符串、数组或尺寸对象，按优先级取首个可信图源。指定印刷按布局共用图片或保留缺图的牌面。mtgch 结果项或副面结构无效时退避十分钟。同牌并发查询按发起顺序保护已写入的结果，临时故障保留有效期内已确认的 v2 缓存。 |
| 宿主接入 | 嵌入面板可使用宿主查询服务，并将当前套牌交给浏览器打开。 |
| Rev 2 修订 | MCP 将一位数字补齐到两位，将字母转为小写，再按规范 ID 去重、生成链接并聚焦套牌。 |

本人套牌取得在途牌时，按订单 ID 顺序认领同牌名、未绑定的有效订单。部分认领保留原单余量，已绑定同套牌的订单合并数量，只有缺口增加全库在途总量。

卡面预取进行中或仍缺元数据时，面板最多重拉五次。印刷变化会更新牌名、费用与图源，释放不再使用的旧图，并重新加载视口附近的卡图。刷新浮窗单卡时，已展开的裁定也会随卡面刷新。每次写入图片后，缓存都会扫描共享目录中的 JPG 文件，按实际大小合计容量。超限时，优先淘汰最久未访问的图片。

嵌入面板可通过 `window.__MTG_HOST__` 提供查询请求、卡图请求、初始查询参数及会话 ID，并控制粘贴区和事件订阅。宿主提供带有效端口的本机 HTTP 卡表地址时，顶栏显示「大屏打开」和「复制大屏链接」，切换套牌时同步更新链接。自动复制失败时，顶栏会显示并选中完整链接供手动复制。WorkBuddy 继续使用项目令牌、浏览器请求和事件流。

`VaultClient` 默认调用项目 Python 引擎。宿主可传入 `cliCommand` 与 `isInitializedFn` 指定查询命令和建册状态。共享 API 默认从项目的 `tactics/` 读取快照，也接受独立的 `tacticsDir`。

## 项目内生成文件约定

在用户确认的项目根目录执行 `init` 后，引擎管理以下文件：

- `.mtg-vault.json`：项目配置（`schema: "mtg-vault.config.v1"`, `mode: "project"`, `engine_min_version: "4"`）。
- `.mtg-vault/vault.sqlite3`：权威 SQLite 数据库（Schema v4，upstream）。引擎在读取、写入和回滚前核对表、列与库的来源标记。
- `.mtg-vault/backups/`：本机写前快照目录（最多保留最近 50 份，建议 `.gitignore`，仅承担本机撤销 `rollback`）。
- `vault/我的牌册.md`、`vault/套牌总览.md`、`vault/套牌/*.md`：标准 Markdown 只读投影。
- `dk_<8hex>_*.txt`、历史 `NN_*.txt` 与 `deck_lists.py`（`DECK_REGISTRY`）：面向套牌文本交换与可选 Commander Spellbook 战术同步的机器生成牌表及登记表。

## 灾备与撤销分工

- **跨机器与完整灾备**：将 `.mtg-vault.json`、`.mtg-vault/vault.sqlite3`、`vault/` 与套牌 `.txt` 提交进项目的 Git 仓库（写入前先 `git pull`，提交前确认 `checkpoint` 清理 `-wal`）。
- **本机误操作撤销**：使用 `backup list` 与 `rollback <backup_id> --sync` 从 `.mtg-vault/backups/` 还原。

## Schema v4 与显式迁移

`card_printings` 用英文名、系列和收藏编号标识印刷版本。`deck_card_printings` 按槽位与角色分配副本，`item_printings` 按卡本、闲置代牌或未绑定在途分配副本。语言、工艺和数量随分配记录。面板把所在位置的总张数减去已分配的张数，显示剩余数量。纯英文牌表保持原格式。

本人套牌可以用 `deck_cards.physical_status='unowned'` 记录未持有槽位。它计入套牌张数，印刷版本容量为零。全为未持有的套牌在牌册中标为「规划」。槽位备注随牌表保留，绑定在途单的备注独立保存。取消订单时可用 `transit cancel --source unowned` 回到规划状态。卡表、卡表弹窗与单卡侧边栏显示规划槽位的备注，并隐藏旧收藏编号。同状态修改备注时，若同时传入 `--set`，命令在更新前报错。

从槽位整批退回卡本、闲置代牌或解除在途绑定时，未指定版本会随牌转移全部版本分配。部分转出时，若全槽均登记为同一版本，该版本按转出张数流转。否则优先转出未登记版本的副本，原槽保留全部已登记版本。若未登记副本不足，命令返回 `AMBIGUOUS_PRINTING`，须用 `--set` 和 `--collector-number` 指定版本，有语言或工艺时一并指定。指定版本的数量须足够覆盖本次部分转出的张数，原槽扣除多少，目标就记入多少。移除副本或取消绑定的在途订单时，原槽可按剩余容量裁剪分配。

本人导入先解析所有来源。最终每张牌均为 `unowned` 时，无论来源取自 `--default-source` 还是逐牌 `--source-json`，都复用现役套牌引用的目录行。双面牌的正面名与全名按大小写无关的方式匹配。牌表明确写出双面牌全名时，忽略快照中额外的正面名记录。若只写正面名，优先匹配库中同名的英文牌名；缺少精确匹配且多张现役双面牌共享该正面名时，要求写出全名。来源优先匹配英文名，也可使用快照中的唯一中文名。译名在快照和牌库中指向多张牌时，要求明确牌名。指向同一现役牌的快照记录按字段取首个非空分类和标识色，在内存中补齐并用于主将标识色回执。现役牌名、印刷分配及 TXT、Markdown 投影保持原样。含实体来源的本人导入会重新解析牌名，将需要扩写的正面名与全部关联记录（含三张印刷表）在同一事务内更新。

`--slot-notes-json` 与 `--source-json` 各自拒绝重复键和指向同一槽位的多个别名。导入、换入与 `deck set-slot --note` 均要求单行文本，去除首尾空白。设置槽位时先校验备注，再校验印刷参数。Markdown 表格保留竖线、数字标签和手写反引号，含歧义的备注使用 HTML 实体以便无损回读。`audit` 用 `INVALID_SLOT_NOTE` 标出已有的非法备注。

`inventory search` 和 MCP 的 `mtg_vault_search` 默认排除规划槽位。前端字典使用 `inventory search --include-unowned` 收录规划牌名，持有提示仍按实际库存计算。仅本人规划时提示为 `none`，同时出现在牌友套牌时为 `friend_deck_only`。

迁移在创建印刷版本外键之前重建槽位表，按列名复制原数据与 `rowid`。声明为 v4 的主库或备份若缺少未持有状态约束，会返回 `SCHEMA_COLLISION`。

`mtg_vault_status` 返回磁盘原始版本和迁移标记。官方 v1 至 v3 可通过内存副本读取，写入前需要显式迁移。使用 `doctor` 只读诊断，运行 `schema migrate --dry-run` 预览。支持的社区 `3-local` 结构也可通过预检迁入。使用 `--apply` 后可在 `.mtg-vault/migrations/` 找到迁移前备份。迁移回执的 `restore_steps` 列出核对哈希以及恢复数据库、配置的步骤。

迁移会在替换投影和配置前把原始字节、目标 SHA-256 和事务编号写入 `.mtg-vault/migrations/pending`。中断后，`--dry-run` 会提示待恢复，`--apply` 会核对审计记录。事务尚未提交时，引擎恢复被该事务替换的文件，再重新迁移。事务已提交时，引擎完成 WAL checkpoint 并检查配置是否需要续补。

需要手工退回迁移前的项目时，使用同一次迁移回执及其中的备份路径，在项目根目录依序操作。

1. 关闭该项目的看牌面板，停止所有访问牌库的命令，等进程退出。
2. 删除主库旁的 `.mtg-vault/vault.sqlite3-wal` 和 `.mtg-vault/vault.sqlite3-shm`（如存在）。
3. 计算 `.mtg-vault/migrations/pre-v4-<ts>.sqlite3` 的 SHA-256，与回执的 `backup_sha256` 逐字核对。一致后，将这份备份复制到 `.mtg-vault/vault.sqlite3` 并覆盖主库。
4. 将同一时间戳的 `.mtg-vault/migrations/pre-v4-<ts>.mtg-vault.json` 复制回项目根目录的 `.mtg-vault.json`。若 `restore_steps` 还列出投影副本，把每份副本复制回指定位置。运行 `sync --check` 和 `audit --check-projections` 核对恢复结果。

重跑提示已迁移或已修复配置时，若有迁移前备份，回执列出时间戳最新的备份路径、可读取时的 SHA-256，以及同批配置和投影副本的恢复步骤。

批量入册先逐条核对版本张数。版本合计超过该条申报张数时，整批以 `PRINTING_OVERFLOW` 拒绝。校验通过后，卡本按 `max` 或 `keep-verified` 合并时，版本分配受库存实际增量限制。总数未增加时，已登记的同系列、编号、语言和工艺保留原数量，新版本仅可使用尚未分配的张数。

版本图与普通卡图共用本地鉴权的 `GET /api/image`。版本查询以 `set`、`cn`、`lang`、`face` 与英文牌名定位，先查指定语言。简中返回 404 时按系列和编号核对 mtgch.com 中文图，其余情况可回退到同一印刷的默认语言。发生回退时，响应头 `X-Printing-Lang-Fallback` 给出实际语言。版本元数据按系列、编号及请求语言独立缓存 30 天。Scryfall 返回 404 且找不到版本时缓存 24 小时。读取共享版本元数据后，才核对本次请求的英文牌名；不符时返回空。版本图与普通图共用 500 MB 图片缓存。

## macOS 持续集成

仓库所有者从本仓分支发往 `main` 的开放 PR 由 Mac Studio 自动检查。本机服务以 GitHub 的账号与仓库 ID 核对作者和分支来源，并在执行前重新确认 PR 的提交和仓库写权限。它检查该提交的 Node.js 22 和 Python 3.13，用独立工作目录运行 `npm run test`，向 GitHub 回写 `Mac Studio / macOS Smoke` 提交状态。同一提交已有结论时跳过。执行日志位于本机 `~/.local/share/mtg-macos-ci/logs/`。

外部 PR 的 macOS 验证由所有者在 **Actions → macOS Smoke → Run workflow** 手动发起。先审查 PR，选择 `main` 上的工作流，再输入 PR 编号与已审查的完整头提交 SHA。GitHub 托管作业会比对当前提交后执行，结果在相应 Actions 运行页查看。Linux 的自动检查仍由主 CI 工作流执行。

Mac Studio 使用已在钥匙串登录的仓库所有者 CLI 配置。装好并核对 ARM64 Node.js 22 与 Python 3.13 后，用 Python 3.13 运行 `scripts/install_macos_smoke.py --node-bin <Node 22 的 bin 目录> --gh-config-dir <所有者的 gh 配置目录>`。服务随该 macOS 用户登录启动。可通过 `launchctl print gui/<UID>/com.magetechstudio.mtg-macos-smoke` 和 `~/.local/share/mtg-macos-ci/service.log` 核对状态。

| 设计沿革 | macOS 作业调度 |
| --- | --- |
| GitHub 独立检查 | 所有 PR 自动排入 GitHub 托管 macOS 队列。 |
| Mac Studio 检查 | 本仓所有者 PR 自动使用 Mac Studio，外部 PR 的 macOS 检查由所有者手动发起。 |
