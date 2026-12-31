# src/public/AGENTS.md

> 何时阅读：修改 `src/public/` 下任何页面、样式、图标或前端脚本时。

- **增量模块化**：新功能优先抽成独立 `.js` 模块，不再往 `index.html` 内联脚本继续堆大块代码。
- **设计变量与反 AI 味**：颜色/圆角/间距/字体一律走 `launcher.css` 变量，**增量改动禁新增硬编码 `#hex` 色值**（`:root` 主题定义块除外）；有背景填充的卡片/胶囊/状态条不加冗余 `1px` 边框；图标自解释的按钮不硬配文字。
- **图标生成规范**：统一使用 `<svg><use href="/icons.svg#lucide-xxx"/></svg>`；**严禁手改生成文件 `src/public/icons.svg`**，增删图标请改 `scripts/icons/lucide-1.69.0/` 后跑 `npm run icons`。窗口按钮、下拉小三角、实心 Star、播放图标为既定例外。
- **状态与防溢出**：多阶段状态优先用单一枚举（如 `SELF_UPDATE_PHASE`）；标题/次要文字/窄屏按钮必须带 `min-width: 0`、`text-overflow: ellipsis` 或 `flex-wrap: wrap`。
- **中英成对**：所有新增中文界面文案必须同步写入 `src/public/i18n-en.js` 且不重复键。
- **改动后必跑**：`npm run check` + `npm run test:affected`（至少含 `test/i18n-integrity.test.mjs`、`test/ui-anti-slop-and-overflow.test.mjs`）。
