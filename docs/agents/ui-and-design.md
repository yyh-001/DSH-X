# 前端界面、设计变量与多语言规范

> 何时阅读：修改 `src/public/` 页面、CSS 样式、图标、弹窗交互或中英文文案时。

## 1. 反 AI 味视觉原则

- **有背景填充不加冗余描边**：卡片、状态胶囊、徽章、列表项若已有柔和背景填充（`var(--bg-subtle)` / `color-mix(...)`），去掉多余 `1px solid` 边框线，用底色层次和克制过渡区分状态。
- **统一设计变量**：颜色、圆角、字号、动效时长一律消费 `launcher.css` 变量，避免手写魔法值。
- **图标自解释不硬配文字**：图标一眼能看懂的按钮（如刷新、关闭、`+`、左上角更新图标）只放图标，状态和说明放 `title` / `aria-label`。

## 2. 图标与资源

- 全部 UI 图标走 Lucide 雪碧图：`scripts/icons/lucide-1.69.0/` → `npm run icons` → `src/public/icons.svg`，页面写 `<svg><use href="/icons.svg#lucide-xxx"/></svg>`。
- 窗口控制按钮、下拉小三角、实心 Star、播放箭头是少数自绘例外。

## 3. 状态机、防溢出与双语

- 多阶段 UI 状态优先用单一枚举（例如 `SELF_UPDATE_PHASE` + `resolveSelfUpdateState()`），避免散落布尔值相互打架。
- 顶栏标签、列表标题、弹窗按钮必须考虑窄屏与英文长文案：`min-width: 0`、`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`、操作栏 `flex-wrap: wrap`。
- 所有用户可见中文文案必须成对补齐 `src/public/i18n-en.js` 且不重复键，改完跑 `test/i18n-integrity.test.mjs` 与 `test/ui-anti-slop-and-overflow.test.mjs`。
