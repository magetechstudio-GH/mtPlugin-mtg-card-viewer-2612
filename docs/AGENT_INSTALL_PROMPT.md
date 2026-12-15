# WorkBuddy Agent 安装引导提示词

将下方提示词复制发送给 WorkBuddy（**注意：本提示词不会要求 Agent 直接执行从网络下载的任意脚本**）：

---

```text
请帮我安装或升级 WorkBuddy 的「MTG 查牌与项目牌册（mtg-card-viewer）」开源插件（仓库：https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612）。

请按以下两种安全方式之一引导我完成（不要直接下载并执行未知远程脚本）：

1. 【推荐：市场 Zip 在线订阅】
   先确认 WorkBuddy 当前界面是否支持添加第三方市场 Zip URL：
   https://magetechstudio-gh.github.io/mtPlugin-mtg-card-viewer-2612/marketplace.zip
   如果支持，请指导我在插件市场中添加该订阅地址并启用 `mtg-card-viewer@magetechstudio-mtg-plugins`。

2. 【国内网络 / 离线 / 开发者：本地源码审阅安装】
   如果无法直连 github.io 或我想走本地安装，请先询问我存放源码的目录，然后：
   - 执行 `git clone --branch v1.2.0 --depth 1 https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612.git`
   - 先向我展示 `scripts/install_local.mjs` 的作用范围（只写入 `~/.workbuddy/plugins/marketplaces/magetechstudio-mtg-plugins` 与 `settings.json`，不修改全局 `mcp.json` 与 `skills/`）
   - 经我确认后依次运行 `npm run validate`、`npm run build`、`npm run install:local`

安装完成后请提醒我重启 WorkBuddy；重启后在我指定的万智牌项目目录中先调用 `mtg_vault_status` 向我展示并确认完整工作区路径，再决定创建本地牌册或仅查牌。请引导我在 WorkBuddy 内建浏览窗口中打开本次会话返回的面板链接。
```
