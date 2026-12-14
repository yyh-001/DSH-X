/**
 * 「远程访问 → 高级设置 → 局域网地址」下拉（Issue #139）。
 *
 * 自动选择靠网卡名跳过隧道 / 虚拟网卡，但 OpenP2P、Tailscale 这类组网网卡名字认不全，
 * 挑错时手机就连不上本机——所以这个下拉是用户唯一的纠正入口。这里把挂点、选项来源和保存请求
 * 钉在源码里，免得以后改版把它弄丢。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const html = read('../src/public/index.html')
const ui = read('../src/public/remote-access.js')

test('局域网地址下拉挂在远程访问高级设置里，带英文文案且不覆盖用户正在输入的端口', () => {
  const advanced = html.slice(html.indexOf('id="raAdvanced"'), html.indexOf('id="raAdvSave"'))
  assert.match(advanced, /<select id="raLanHost"/)
  assert.match(advanced, /class="set-name" for="raLanHost" data-i18n="局域网地址"/)
  assert.match(advanced, /id="raLanHostHint"/)
  // 自绘下拉要求 aria-label 与 label 指向同一个字段
  assert.match(advanced, /<select id="raLanHost" aria-label="局域网地址" data-i18n-aria-label="局域网地址">/)
})

test('下拉选项来自状态里的网卡列表，选中即提交 lanHost 并显示当前生效地址', () => {
  assert.match(ui, /lanHost: byId\('raLanHost'\)/)
  assert.match(ui, /createUiSelect\(dom\.lanHost\)/)
  // 选项（自动 + 各网卡 + 已失效地址）由 status.lan.addresses 现拼
  assert.match(ui, /const rows = Array\.isArray\(lan\.addresses\)/)
  assert.match(ui, /tr\('自动选择（\{address\}）', \{ address: auto \}\)/)
  assert.match(ui, /tr\('（当前不可用）'\)/)
  // 选中就走配置接口，网关会重绑到新地址；失败时退回状态里的旧值
  assert.match(ui, /body: \{ lanHost: value \}/)
  assert.match(ui, /tr\('当前生效：\{url\}', \{ url: lanUrl \}\)/)
})
