# MTG 查牌与项目牌册（WorkBuddy 插件）

首次使用先设定工作区并向用户展示、确认完整项目路径。未建册时可选择「创建本地牌册」或「暂时只查牌」。

## 独立面板

在本插件目录手动启动独立面板，退出 WorkBuddy 后仍可使用。请先将参数换成已确认的项目绝对路径。

```sh
node server/manual_viewer.mjs --repo-dir "项目绝对路径"
```

打开并收藏终端打印的三个链接。单卡页可查牌和库存，套牌页可浏览、复制和下载牌表，牌册页可查看、编辑、预演并确认保存。加 `--read-only` 后，服务端会拒绝牌册预演和正式写入。AI 裁定翻译默认禁用，配置翻译服务后可加 `--allow-translate` 开启。

默认端口为 47000–47999，避开对话服务。端口被占用时可在命令末尾加 `--port 47001`，以后沿用同一命令。面板不同步对话，也不会自动后台常驻。保持终端运行，按 Ctrl+C 停止并等待已开始的写入完成。

## 对话查牌

在 WorkBuddy 中输入「查牌 Sol Ring」可查看卡图与规则说明。插件依次查询 Scryfall 简中印刷、mtgch.com 中文规则与 Scryfall 繁中印刷，缺中文的牌面显示英文 Oracle。

点击「展开规则」可查看 Scryfall 官方裁定。配置翻译服务后，英文裁定自动译为简体中文，开头标注「原文无中文，AI 翻译」。可切换查看英文原文，翻译失败时可重试。

工作区内的讨论和库存汇报默认给正文中每张牌的牌名加查牌链接。所有链接打开同一个右侧面板，面板聚焦主讨论牌，「本对话提及」列出本轮全部牌。

输入「创建本地牌册」可在当前项目建册。「录入本人套牌」「录入牌友套牌」和「查库存」由 `mtg-project-vault` 技能处理，牌册数据完全保存在当前项目目录内。

本地连接器需要 Node.js 20+，项目牌册引擎需要 Python 3.10+。连接器无需密钥即可启动。完整安装、订阅与可选翻译配置请参见项目仓库文档：<https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612/blob/main/docs/INSTALL.md>。

v1.5.0 中，单卡页 `/`、套牌页 `/decks`、牌册页 `/binders` 在同一浏览器来源和项目下各保留一个活跃页面。点击牌张可以预览或跳转单卡页。再次打开已有草稿的牌册时，原标签页保留草稿并接收定位指令。

使用 `mtg_list_binders` 查询牌册目录，再用 `mtg_open_binder_viewer` 传入 `binder_id` 打开指定牌册，也可传 `pool`（未入册牌仓）、`decks`（套牌池）或 `all`（全部馆藏）。在文字列表、卡图网格或实体页格中按标识色、法术力值、类别和印刷版本筛选。一个格位可混放多条牌张并调整顺序。

Schema v5 将原有现货及印刷分配迁入未入册牌仓。Schema v4 可只读浏览，先用项目引擎运行 `schema migrate --dry-run`，确认后运行 `schema migrate --apply --agent WorkBuddy --reason "升级项目牌册"`。添加、移动、改数量和调整牌册规格都进入当前标签页的项目草稿。点击「查看变更并确认保存」核对预演，再点「确认写入」。遇到外部修改时可逐项选择保留草稿或采用最新值。

「我的套牌」默认收起。点击套牌名或在途订单的目标编号可打开该套牌。简中规则和部分卡图由大学院废墟提供，社区自制卡图属于非官方粉丝内容，遵循 Wizards of the Coast Fan Content Policy。[mtgch.com](https://mtgch.com/) · [Fan Content Policy](https://company.wizards.com/en/legal/fancontentpolicy)

## 许可证与第三方权利声明

- 本插件源代码采用 [MIT License](LICENSE) 开源，分发副本须保留版权与许可声明。
- **Wizards of the Coast Fan Content Policy**：本插件为非官方粉丝内容（unofficial Fan Content），依据 Wizards of the Coast Fan Content Policy 允许创建，未经威世智批准或背书。万智牌（Magic: The Gathering）相关卡牌名称、卡图、法术力符号与规则文本版权归 Wizards of the Coast LLC 所有，不适用 MIT 协议。
- **第三方数据源**：卡牌元数据、卡图与官方裁定来自 [Scryfall API](https://scryfall.com/docs/api)，可选战术组合来自 [Commander Spellbook](https://commanderspellbook.com/)。

## 副本版本与旧牌册升级

v1.3.0 的卡表按首条版本分配显示卡图和角标，可按系列、编号、语言或工艺筛选。单卡面板与套牌弹窗列出本人套牌、卡本、闲置代牌和未绑定在途的版本数量。版本资料不全时仍可查看牌名、余量和可用的默认图。

使用项目引擎前缀运行 `doctor` 或 `schema status` 核对旧库。先运行 `schema migrate --dry-run`，核对预览后执行 `schema migrate --apply --agent WorkBuddy --reason "升级项目牌册"`。迁移前备份存放在项目的 `.mtg-vault/migrations/`。用 `printing list "Sol Ring"` 查询各位置的分配。
