# MTG 查牌与项目牌册（WorkBuddy 插件）

首次使用先设定工作区并向用户展示、确认完整项目路径。未建册时可选择「创建本地牌册」或「暂时只查牌」。

请从 WorkBuddy 对话打开单卡、套牌或牌册，在宿主内建浏览窗口中使用。面板随插件会话运行。服务退出后，在对话中重新查牌或检查项目牌册，使用新返回的链接。

三个面板都可以在顶栏点击「大屏展开」。宿主允许时进入全屏，否则在当前窗口内展开。点击「收起大屏」恢复，当前选择和草稿保留。

## 对话查牌

在 WorkBuddy 中输入「查牌 Sol Ring」可查看卡图与规则说明。插件依次查询 Scryfall 简中印刷、mtgch.com 中文规则与 Scryfall 繁中印刷，缺中文的牌面显示英文 Oracle。

点击「展开规则」可查看 Scryfall 官方裁定。配置翻译服务后，英文裁定自动译为简体中文，开头标注「原文无中文，AI 翻译」。可切换查看英文原文，翻译失败时可重试。

工作区内的讨论和库存汇报默认给正文中每张牌的牌名加查牌链接。每个链接直达对应单卡；宿主若新开顶层页，同一本地服务实例内按页面类型由单页接管机制至多登记一条活跃顶层 SSE 连接（新页接管后旧页休眠）。活跃页通过「本对话提及」或 SSE 推送切换单卡，主讨论牌作为会话焦点，「本对话提及」列出当前会话已登记的提及。

输入「创建本地牌册」可在当前项目建册。「录入本人套牌」「录入牌友套牌」和「查库存」由 `mtg-project-vault` 技能处理，牌册数据完全保存在当前项目目录内。

本地连接器需要 Node.js 20+，项目牌册引擎需要 Python 3.10+。连接器无需密钥即可启动。完整安装、订阅与可选翻译配置请参见项目仓库文档：<https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612/blob/main/docs/INSTALL.md>。

单卡页 `/`、套牌页 `/decks`、牌册页 `/binders` 在同一浏览器来源和项目下各保留一个活跃页面。点击牌张可以预览或跳转单卡页。再次打开已有草稿的牌册时，原标签页保留草稿并接收定位指令。

使用 `mtg_list_binders` 查询牌册目录，再用 `mtg_open_binder_viewer` 传入 `binder_id` 打开指定牌册，也可传 `pool`（未入册牌仓）、`decks`（套牌池）或 `all`（全部馆藏）。在文字列表、卡图网格或实体页格中按标识色、法术力值、类别和印刷版本筛选。新建或修改布局时，每页最多 12 格。9 格和 12 格可直接选，也可以自定义行列。每格能放多张牌。旧牌册可保留原先更大的布局。

- **看一张牌**。在非空格上悬停、聚焦或轻点，选择「放大」看封面和单卡详情。
- **整理一格**。选择「展开」，按住牌面拖动，移到第一位的牌会成为封面。触屏长按后拖动，也可直接选「设为封面」。同版多张可单独替换或移除，原牌回到未入册牌仓。撤销可还原刚才的一次操作。
- **给套牌换牌**。在本人的主牌详情里选「更换此牌」，或从工具栏选「预演换牌」。输入部分中英文牌名，核对换出、换入和实物来源，点「预演变更」比较卡图和套牌统计。检查无误后再点「确认写入」。

Schema v5 将原有现货及印刷分配迁入未入册牌仓。Schema v4 可只读浏览，先用项目引擎运行 `schema migrate --dry-run`，确认后运行 `schema migrate --apply --agent WorkBuddy --reason "升级项目牌册"`。添加、移动、改数量和调整牌册规格都进入当前标签页的项目草稿。点击「查看变更并确认」核对预演，再点「确认写入」。遇到外部修改时可逐项选择保留草稿或采用最新值。

「我的套牌」默认收起。点击套牌名或在途订单的目标编号可打开该套牌。简中规则和部分卡图由大学院废墟提供，社区自制卡图属于非官方粉丝内容，遵循 Wizards of the Coast Fan Content Policy。[mtgch.com](https://mtgch.com/) · [Fan Content Policy](https://company.wizards.com/en/legal/fancontentpolicy)

## 许可证与第三方权利声明

- 本插件源代码采用 [MIT License](LICENSE) 开源，分发副本须保留版权与许可声明。
- **Wizards of the Coast Fan Content Policy**：本插件为非官方粉丝内容（unofficial Fan Content），依据 Wizards of the Coast Fan Content Policy 允许创建，未经威世智批准或背书。万智牌（Magic: The Gathering）相关卡牌名称、卡图、法术力符号与规则文本版权归 Wizards of the Coast LLC 所有，不适用 MIT 协议。
- **第三方数据源**：卡牌元数据、卡图与官方裁定来自 [Scryfall API](https://scryfall.com/docs/api)，可选战术组合来自 [Commander Spellbook](https://commanderspellbook.com/)。

## 副本版本与旧牌册升级

v1.3.0 的卡表按首条版本分配显示卡图和角标，可按系列、编号、语言或工艺筛选。单卡面板与套牌弹窗列出本人套牌、卡本、闲置代牌和未绑定在途的版本数量。版本资料不全时仍可查看牌名、余量和可用的默认图。

使用项目引擎前缀运行 `doctor` 或 `schema status` 核对旧库。先运行 `schema migrate --dry-run`，核对预览后执行 `schema migrate --apply --agent WorkBuddy --reason "升级项目牌册"`。迁移前备份存放在项目的 `.mtg-vault/migrations/`。用 `printing list "Sol Ring"` 查询各位置的分配。
