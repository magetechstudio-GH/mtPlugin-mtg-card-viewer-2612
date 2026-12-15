# Contributing

感谢你对 **MTG Card Viewer & Project Vault** 开源插件的贡献！

当前只维护面向宿主内建浏览窗口的 Agent 插件。面板改动请说明如何从对话进入和验证。独立网页、脱离宿主运行的服务和外部浏览器专用入口不在本阶段范围内。参见[面板入口与封存范围](docs/ARCHITECTURE.md#面板入口与封存范围)。

## 开发环境要求

- Node.js `>= 20`（零第三方 npm 依赖，使用原生 `node:test`）
- Python `>= 3.10`（标准库 + SQLite `>= 3.25`）

## 本地验证流程

在提交 Pull Request 前，请确保以下命令全部通过：

```bash
npm run validate
npm run test:js
npm run test:py
npm run build
```

## 代码与安全规范

1. **严禁提交任何敏感信息**：不得在代码、测试夹具或文档中写入真实本机绝对路径、个人账号、API Key、`.env` 文件或未脱敏的私人牌册数据。所有提交必须通过 `npm run validate`。
2. **禁止整目录白名单绕过门禁**：若新增脱敏测试，请使用字符串拼接构造合成样例，切勿放松 `scripts/validate.mjs` 扫描范围。
3. **单一版本真相源**：插件版本号以 `plugins/mtg-card-viewer/.codebuddy-plugin/plugin.json` 为准，修改版本号时同步更新根 `package.json`、插件 `package.json`、`.codebuddy-plugin/marketplace.json`、`engine/card_vault/config.py` 回退常量及 `CHANGELOG.md`。
4. **运行时目录保持纯净**：所有测试脚本放在仓库根目录 `tests/`，构建与安装脚本放在 `scripts/`，不要将测试文件、缓存或数据库产物放入 `plugins/mtg-card-viewer/`。
5. **外部 API 礼仪**：访问 Scryfall 或 Commander Spellbook 时必须复用统一 `USER_AGENT`（`mtPlugin-mtg-card-viewer/<version>`）并遵守本地缓存与限流。
