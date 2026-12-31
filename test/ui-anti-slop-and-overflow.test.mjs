/**
 * UI 反 AI 味与极端宽度/多语言防溢出契约测试：
 * - 校验顶栏标签条、新建按钮、更新弹窗、快速启动选择窗在窄屏与英文长文案下的防溢出 CSS 护栏；
 * - 校验“有背景填充不加冗余 1px 描边”原则与自更新单一状态机枚举；
 * - 任何断言失败均直接给出明确修复指引。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const html = readFileSync(fileURLToPath(new URL('../src/public/index.html', import.meta.url)), 'utf8')
const css = readFileSync(fileURLToPath(new URL('../src/public/launcher.css', import.meta.url)), 'utf8')

function ruleBody(selectorRe) {
  const match = css.match(selectorRe)
  return match ? match[1] : ''
}

test('顶栏标签条与「+」新建按钮在窄屏/多标签下防溢出且不挤压右侧工具栏', () => {
  const area = ruleBody(/\.internal-tabs-area\s*\{([^}]*)\}/)
  assert.match(area, /min-width:\s*0/, '修复：在 .internal-tabs-area 保留 min-width: 0，防止标签条撑爆顶栏')

  const list = ruleBody(/^\.internal-tab-list\s*\{([^}]*)\}/m)
  assert.match(list, /flex:\s*0\s+1\s+auto/, '修复：.internal-tab-list 应使用 flex: 0 1 auto，使「+」紧贴末张标签且多标签时自动收缩')
  assert.match(list, /min-width:\s*0/, '修复：在 .internal-tab-list 保留 min-width: 0')
  assert.match(list, /overflow-x:\s*auto/, '修复：在 .internal-tab-list 保留 overflow-x: auto 允许超量标签横向滚动')

  const tabLabelSpan = ruleBody(/\.internal-tab-label span\s*\{([^}]*)\}/)
  assert.match(tabLabelSpan, /overflow:\s*hidden/, '修复：.internal-tab-label span 必须 overflow: hidden 防标题溢出')
  assert.match(tabLabelSpan, /text-overflow:\s*ellipsis/, '修复：.internal-tab-label span 必须 text-overflow: ellipsis 截断长标题')
  assert.match(tabLabelSpan, /white-space:\s*nowrap/, '修复：.internal-tab-label span 必须 white-space: nowrap 禁止折行撑高顶栏')

  const addBtn = ruleBody(/^\.internal-tab-add\s*\{([^}]*)\}/m)
  assert.match(addBtn, /flex:\s*0\s+0\s+auto/, '修复：.internal-tab-add 必须 flex: 0 0 auto，避免窄屏下被压扁')
  assert.match(css, /\.internal-tabs:not\(\.has-tabs\)\s+\.internal-tab-add\s*\{\s*display:\s*none;\s*\}/, '修复：零标签主页时必须隐藏 .internal-tab-add')
})

test('更新弹窗与快速新建选择窗在中英文长文案下防溢出且遵循“有填充不加冗余描边”', () => {
  const askActions = ruleBody(/\.ask-actions\s*\{([^}]*)\}/)
  assert.match(askActions, /flex-wrap:\s*wrap/, '修复：.ask-actions 必须 flex-wrap: wrap，避免英文长按钮文案在小窗下溢出')

  const askStatus = ruleBody(/\.ask-status-banner\s*\{([^}]*)\}/)
  assert.match(askStatus, /border:\s*0/, '修复：.ask-status-banner 已有柔和背景填充，应设 border: 0 去掉冗余描边')

  const quickItem = ruleBody(/\.quick-launch-item\s*\{([^}]*)\}/)
  assert.match(quickItem, /border:\s*0/, '修复：.quick-launch-item 已有背景填充，应设 border: 0 去掉冗余描边')

  const quickName = ruleBody(/\.quick-launch-name\s*\{([^}]*)\}/)
  assert.match(quickName, /text-overflow:\s*ellipsis/, '修复：.quick-launch-name 必须截断超长启动项名称')
  const quickSub = ruleBody(/\.quick-launch-sub\s*\{([^}]*)\}/)
  assert.match(quickSub, /text-overflow:\s*ellipsis/, '修复：.quick-launch-sub 必须截断超长版本/profile 信息')
})

test('前端自更新采用单一阶段枚举（SELF_UPDATE_PHASE + resolveSelfUpdateState）', () => {
  assert.match(html, /const SELF_UPDATE_PHASE = Object\.freeze\(/, '修复：保留 SELF_UPDATE_PHASE 枚举定义')
  assert.match(html, /function resolveSelfUpdateState\(\)/, '修复：通过 resolveSelfUpdateState() 统一派生当前更新阶段与层级')
  assert.match(html, /const resolved = resolveSelfUpdateState\(\)/, '修复：paintSelfPill 应消费 resolveSelfUpdateState()，不要重复拼散落布尔分支')
})
