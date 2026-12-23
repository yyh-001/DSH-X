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

test('数据目录卡片与实例页同一套紧凑卡片：标题行右侧徽标、摘要+路径收成一行副标题', () => {
  const pageJs = readFileSync(new URL('../src/public/sessions-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const card = rule('.sess-home-card')
  assert.doesNotMatch(card, /min-height:\s*calc\(126px/, '不再用 126px 最小高度把卡片撑成大卡')
  assert.match(pageJs, /<div class="profile-card sess-home-card">/)
  assert.match(pageJs, /<div class="pack-card-head">[\s\S]{0,320}?<div class="pack-card-tags sess-home-card-tags">/, '徽标放到标题行右侧')
  assert.match(pageJs, /<div class="pack-card-meta sess-home-card-meta">/, '摘要与路径合成一行副标题')
  assert.match(pageJs, /<span class="pack-tag sess-card-tag/, '徽标复用实例页 pack-tag 尺寸')
  const tag = rule('.sess-card-tag')
  assert.match(tag, /height:\s*20px/)
  assert.match(tag, /text-overflow:\s*ellipsis/, '徽标过长时省略，不撑高卡片')
  assert.match(css, /\.pack-card-tags \{[^}]*flex-wrap:\s*nowrap/, '右侧徽标组与实例页一致单行')
})
