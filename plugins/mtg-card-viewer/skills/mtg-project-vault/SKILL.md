---
name: mtg-project-vault
description: 当用户说“检查项目牌册”“创建本地牌册”“初始化牌册”“录入本人套牌”“录入朋友套牌”“录入牌友套牌”“换牌”“查库存”，或输入 /mtg-setup、/mtg-init、/mtg-deck-import、/mtg-vault 时使用。
---

**1. 设定并确认工作区。** 首次使用先调用 `mtg_vault_status` 读取 `workspace_dir`。缺少有效工作区时，请用户指定或新建项目目录并确认其绝对路径，然后在同一会话用该路径作 `repo_dir` 重试。获得目录前暂停查牌和建册。向用户展示工具返回的完整真实路径，核对是否为其选定的项目。若要切换已绑定的目录，请在目标工作区重连服务。

若 `vault_initialized === false`，在初始化或首次使用前询问「当前工作区为 `<workspace_dir>`，请确认是否在该项目目录初始化/使用，或切换至其他目录？」将占位符替换为实际路径。用户明确确认后，按其选择执行 `init` 或仅在该项目查牌。确认只查牌仅授权查牌。

**2. 工作区内牌名默认带查牌链接。** 查库存、套牌录入汇报、卡本重叠清单、换牌结果和预组候选都适用。回复前必须调用 `mtg_open_viewer`，将本轮正文提及的全部单卡英文名放入 `cards`，主讨论牌放入 `card`。即使本轮已逐张查过，也要在最终回复前登记完整清单，使「本对话提及」覆盖每一张牌，并让已开的面板原地切到主讨论牌。

正文中每一张单卡的牌名本身都要链接到工具返回的固定 `panel_url`（或 `viewer_url`）。双名写作 `[中文名 (English Name)](<panel_url>)`，单名写作 `[English Name](<panel_url>)` 或 `[中文名](<panel_url>)`。用实际返回的 `http://127.0.0.1:<port>/?project=<project_id>` 替换占位符，所有牌名复用同一个右侧预览标签页。文末单放入口不能替代正文逐牌加链。仅平原、海岛、沼泽、山脉、树林这五种基本地可省略链接，代码块与纯英文牌表块保留原样。同一段内紧邻重复的同一张牌可只在首次出现时加链。

使用 `mtg-card-viewer` 连接器。若宿主提示需要授权，停止重试并提示用户检查连接器状态。核对 `python_available`。所有写操作都从状态工具取本项目最新的 `write_command_shell_prefix`，在 POSIX shell 原样作为命令前缀，再追加下面的子命令与 `--agent WorkBuddy --reason "实际业务依据" --json`。Windows 程序化调用请传递 `write_command_prefix` 的可执行文件与分段参数。前缀为空时先解决 Python 或项目绑定。用户数据只在项目内，SQLite 由引擎管理，查看标准 Markdown 请打开 `vault/我的牌册.md`、`vault/套牌总览.md` 和 `vault/套牌/`。

**检查项目（`/mtg-setup`）**。报告当前项目、Python 和建册状态。未建册时请用户选择「创建本地牌册」或「暂时只查牌」。选择纯查牌时按 `mtg-card-viewer` 技能处理 `/mtg-card 牌名`。

**初始化（`/mtg-init`）**。确认目标项目与建册意图后用上述前缀执行 `init`，再用 `mtg_vault_status` 核对 `vault_initialized`。已开面板可点「刷新库存」。

**套牌录入（`/mtg-deck-import`）**

1. 确认归属、主将英文名和牌表。将用户提供的纯文本或 Moxfield、Archidekt 导出保存为临时文本。双主将分别传两次 `--commander`。从项目 Git 管理的数据开始写前先 `git pull`，同一时刻由一台机器写入。
2. 本人套牌追加 `deck import --deck-id auto --file <文件> --owner --commander <主将> --fetch-scryfall --dry-run`。离线时用 `--metadata-json <快照>` 替代联网参数。牌友套牌将 `--owner` 换成 `--friend <姓名>`，所有槽位为 `untracked`，归入牌友牌表，不计入个人资产。
3. 遇到 `BINDER_OVERLAP`，把 `data.overlap` 逐张列给用户看，包括牌名、所需数量和卡本可用数量。每张由用户选 `binder`（从卡本取）或 `new`（另有实体）。将确认结果写为英文牌名到来源的 JSON 对象，追加 `--source-json <文件>` 重跑预演。仅当用户明确声明整套来源才使用 `--default-source`。保留真实来源，核对预演数量和主将。
4. 用户确认预演后，正式执行同一条命令去掉 `--dry-run`，查看返回编号与 warnings。用 `deck show <编号>`、`card lookup <牌名>` 和 `audit --check-projections` 回读归属、实体变化与投影。发生 `EXTERNAL_DRIFT` 时停下核对差异。

**规划本人套牌。** 待购或尚未划拨的槽位使用 `unowned`。整套规划导入时给 `deck import` 追加 `--owner --default-source unowned`。可用 `--slot-notes-json <文件>` 提供英文牌名到单行备注的 JSON 对象，双面牌用正面名或全名择一填写。单独调整槽位用 `deck set-slot <编号> <牌名> --status unowned --note "待购"`。

**换牌。** 用 `deck show <编号>` 核对当前槽位，与用户确认换入来源和换出去向。使用 `deck swap <编号> --out <牌名> --in <牌名> --source <来源> --out-dest <去向> --dry-run` 预演，确认后去掉 `--dry-run` 执行，并回读套牌和库存。

**查库存（`/mtg-vault`）**。查牌选牌用 `mtg_vault_search`，可传 `color` 或 `within_colors`。`inventory search` 默认排除未持有槽位。需要同时查看规划时用 `inventory search --include-unowned`。卡本、本人套牌、代牌、在途和牌友槽位要按来源说明。预组行必须写「可能存在（预组出处）」并列具体出处，找到实物后才用 `precon promote`。卡本用 `binder add`，闲置代牌用 `proxy add`，订单用 `transit add/arrive/cancel`。每个写操作均沿用状态返回的前缀和审计参数。提交前确认 `.mtg-vault/vault.sqlite3-wal` 不存在或为空。有内容或收到 `WAL_NOT_CHECKPOINTED` 时用同一前缀运行 `checkpoint` 再检查。将项目数据库、配置和投影一起提交，忽略 backups、lock、wal、shm。

**卡表名称默认带链接。** 输出或列举已入库套牌时，先调用 `mtg_list_decks`，把名称本身写成 `[套牌名称](<deck_url>)`，使用该行返回的真实链接。同名套牌按 `deck_id` 和作者区分。需要聚焦某套时调用 `mtg_open_deck_viewer` 并传 `deck_id`。链接以当前服务会话为准，服务重启后端口可能变化，应重新调用 `mtg_list_decks`。

使用引擎前缀执行 `deck meta <ID> --title <新名>` 或 `--author <作者>`。本人转牌友需指定 `--friend <姓名> --release-to binder|remove`，移除正版需给出业务原因。牌友转本人用 `--owner`，明确 `--default-source` 或用 `--source-json` 覆盖每张牌。改名保留 ID，并更新 Markdown 文件名。`deck copy <ID>` 默认创建独立参考牌表；复制成本人套牌同样需要显式来源。自动 ID 形如 `dk_a1b2c3d4`，预演返回的 ID 仅在本次预演有效。
