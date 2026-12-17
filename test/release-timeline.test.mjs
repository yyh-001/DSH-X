import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createSelfUpdateService } from '../src/services/self-update.js'

function atomEntry({ version, title, updated, content }) {
  return `<entry>
    <title>${title || `DSH-X v${version}`}</title>
    <link rel="alternate" href="https://github.com/yyh-001/DSH-X/releases/tag/v${version}" />
    <updated>${updated}</updated>
    <content type="html">${content}</content>
  </entry>`
}

const OLDER = atomEntry({
  version: '0.3.1-rc.4',
  updated: '2026-12-17T04:13:10Z',
  content: '&lt;p&gt;中文 | English&lt;/p&gt;&lt;h3&gt;问题修复&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;修复远端页面空白&lt;/li&gt;&lt;/ul&gt;',
})
const NEWER = atomEntry({
  version: '0.3.1-rc.5',
  updated: '2026-12-20T08:30:00Z',
  content: '&lt;p&gt;中文 | English&lt;/p&gt;&lt;h3&gt;新增功能&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;只更新核心&lt;/li&gt;&lt;/ul&gt;&lt;p&gt;Full Changelog&lt;/p&gt;&lt;a id="en"&gt;&lt;/a&gt;&lt;h2&gt;English&lt;/h2&gt;&lt;h3&gt;New Features&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;Core-only update&lt;/li&gt;&lt;/ul&gt;',
})
const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Release notes from DSH-X</title>
  ${NEWER}
  ${OLDER}
</feed>`

function makeService(fetchFeed, overrides = {}) {
  return createSelfUpdateService({
    root: process.cwd(),
    appDir: process.cwd(),
    appVersion: '0.3.1-rc.4',
    shellVersion: '0.3.1-rc.4',
    fetchFeed,
    ...overrides,
  })
}

test('关于更新说明：按发布时间给出每个版本的时间、中文正文与 GitHub 链接', async () => {
  let calls = 0
  let lastUrl = ''
  const svc = makeService(async (url) => {
    calls += 1
    lastUrl = url
    return { ok: true, status: 200, text: async () => ATOM }
  })

  const data = await svc.releaseTimeline('self', { refresh: true, lang: 'zh' })
  assert.equal(calls, 1)
  assert.match(lastUrl, /github\.com\/yyh-001\/DSH-X\/releases\.atom$/)
  assert.equal(data.error, undefined)
  assert.equal(data.url, 'https://github.com/yyh-001/DSH-X/releases')
  assert.deepEqual(data.entries.map((entry) => entry.version), ['0.3.1-rc.5', '0.3.1-rc.4'])
  assert.equal(data.entries[0].updated, '2026-12-20T08:30:00Z')
  assert.equal(data.entries[0].url, 'https://github.com/yyh-001/DSH-X/releases/tag/v0.3.1-rc.5')
  assert.deepEqual(data.entries[0].blocks, [
    { type: 'h', text: '新增功能' },
    { type: 'li', text: '只更新核心' },
    { type: 'p', text: 'Full Changelog' },
  ])
  assert.ok(!data.entries[0].blocks.some((block) => /New Features|Core-only/.test(block.text)))
})

test('关于更新说明：英文界面取英文段；点击刷新绕过缓存，普通读取走缓存', async () => {
  let calls = 0
  const svc = makeService(async () => {
    calls += 1
    return { ok: true, status: 200, text: async () => ATOM }
  })

  const first = await svc.releaseTimeline('self', { refresh: true, lang: 'en' })
  assert.equal(calls, 1)
  assert.deepEqual(first.entries[0].blocks, [
    { type: 'h', text: 'New Features' },
    { type: 'li', text: 'Core-only update' },
  ])
  await svc.releaseTimeline('self', { lang: 'en' })
  assert.equal(calls, 1, '30 分钟内的普通读取应命中缓存')
  await svc.releaseTimeline('self', { refresh: true, lang: 'en' })
  assert.equal(calls, 2, '点击时带 refresh=1 应重新从 GitHub 拉取')
  const notes = await svc.releaseNotes('self', '0.3.1-rc.5', { lang: 'en' })
  assert.equal(notes.found, true)
  assert.deepEqual(notes.blocks, first.entries[0].blocks)
  const zhNotes = await svc.releaseNotes('self', '0.3.1-rc.5')
  assert.equal(zhNotes.found, true)
  assert.equal(zhNotes.blocks[0].text, '新增功能')
})

test('关于更新说明：GitHub 读取失败时返回可展示的错误与发布页链接', async () => {
  const svc = makeService(async () => { throw new Error('network down') })
  const data = await svc.releaseTimeline('self', { refresh: true })
  assert.deepEqual(data.entries, [])
  assert.equal(data.error, 'network down')
  assert.equal(data.url, 'https://github.com/yyh-001/DSH-X/releases')
})

test('关于页提供入口，脚本只在点击后请求更新说明', () => {
  const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8')
  const js = readFileSync(new URL('../src/public/about-updates.js', import.meta.url), 'utf8')
  assert.match(html, /id="aboutChangelogBtn"/)
  assert.match(html, /id="aboutChangelogDialog"/)
  assert.match(html, /about-updates\.js\?v=__APP_ASSET_VERSION__/)
  assert.match(js, /openBtn\.addEventListener\('click', open\)/)
  assert.match(js, /\/api\/changelog\?kind=self&list=1&refresh=1&lang=/)
  assert.doesNotMatch(js, /DOMContentLoaded[\s\S]{0,200}\bload\(\)/)
})
