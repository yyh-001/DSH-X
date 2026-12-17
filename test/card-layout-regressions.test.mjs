import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const css = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))
  assert.ok(match, `缺少样式规则 ${selector}`)
  return match[1].replace(/\/\*[\s\S]*?\*\//g, '')
}

test('远程设备卡片锁在列表宽度内，长元信息不再把卡片撑出容器或挤掉设备名', () => {
  const list = rule('.remote-device-list')
  const card = rule('.remote-device-card')
  const meta = rule('.remote-device-identity small')
  assert.match(list, /display:\s*grid/)
  assert.match(list, /grid-template-columns:\s*minmax\(0,\s*1fr\)/, '隐式列必须锁定在容器宽度内，不能被卡片的 min-content 撑宽')
  assert.match(card, /min-width:\s*0/)
  assert.match(meta, /flex:\s*1 1 0/, '元信息以 0 为基准占用剩余空间，优先保留完整的设备名')
})

test('数据目录卡片标签可换行，卡片随内容长高而不是裁掉末尾徽章', () => {
  const card = rule('.sess-home-card')
  const tags = rule('.sess-home-card-tags')
  assert.match(card, /min-height:\s*calc\(126px \* var\(--font-scale, 1\)\)/)
  assert.doesNotMatch(card, /(?:^|;)\s*height\s*:/, '不能再用固定高度限制多行标签')
  assert.match(tags, /flex-wrap:\s*wrap/)
  assert.doesNotMatch(tags, /nowrap/)
  assert.doesNotMatch(tags, /overflow:\s*hidden/)
})
