import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function parseEnEntries(source) {
  const entries = []
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^  ("(?:[^"\\]|\\.)*"):\s*("(?:[^"\\]|\\.)*"),?\s*(?:\/\/.*)?$/)
    if (!match) continue
    entries.push({ line: i + 1, key: JSON.parse(match[1]), value: JSON.parse(match[2]) })
  }
  return entries
}

function placeholdersOf(text) {
  return [...new Set([...String(text).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))].sort()
}

test('src/public/i18n-en.js 无重复键且可正常解析', () => {
  const src = read('../src/public/i18n-en.js')
  assert.doesNotThrow(() => new vm.Script(src), 'i18n-en.js 语法必须合法')

  const entries = parseEnEntries(src)
  assert.ok(entries.length > 500, '应解析出全部英文词典条目')

  const seen = new Map()
  const duplicates = []
  for (const entry of entries) {
    if (seen.has(entry.key)) {
      duplicates.push(`${JSON.stringify(entry.key)} (L${seen.get(entry.key)} & L${entry.line})`)
    } else {
      seen.set(entry.key, entry.line)
    }
  }
  assert.deepEqual(duplicates, [], `i18n-en.js 存在重复键：\n${duplicates.join('\n')}`)
})

test('src/public/i18n-en.js 中英文占位符集合完全一致', () => {
  const src = read('../src/public/i18n-en.js')
  const entries = parseEnEntries(src)
  const mismatches = []
  for (const { line, key, value } of entries) {
    const keyPh = placeholdersOf(key)
    const valPh = placeholdersOf(value)
    if (keyPh.join(',') !== valPh.join(',')) {
      mismatches.push(`L${line}: ${JSON.stringify(key)} (${keyPh.join(',')}) !== ${JSON.stringify(value)} (${valPh.join(',')})`)
    }
  }
  assert.deepEqual(mismatches, [], `占位符不匹配：\n${mismatches.join('\n')}`)
})

test('src/public/index.html 全部静态 data-i18n* 标记在 EN 词典中有对应条目', () => {
  const src = read('../src/public/i18n-en.js')
  const dict = new Map(parseEnEntries(src).map((e) => [e.key, e.value]))
  const html = read('../src/public/index.html')
  // 只扫描静态 HTML 片段，跳过内联 <script> 里的模板字符串
  const markup = html.slice(html.indexOf('<body'), html.indexOf('<script src="/log-view.js"'))
  const attrRe = /data-(?:i18n|placeholder-i18n|i18n-title|i18n-aria-label)="([^"]+)"/g
  const missing = new Set()
  for (const match of markup.matchAll(attrRe)) {
    const key = match[1]
      .replaceAll('&quot;', '"')
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
    const val = dict.get(key)
    if (typeof val !== 'string' || !val.trim()) missing.add(key)
  }
  assert.deepEqual([...missing], [], `index.html 静态翻译标记缺少英文条目：${[...missing].join(', ')}`)
})

test('全部桌面端前端脚本中的静态中文 t()/tr() 调用均已收录进 EN', () => {
  const src = read('../src/public/i18n-en.js')
  const dict = new Set(parseEnEntries(src).map((e) => e.key))
  const targets = [
    ['../src/public/index.html', 't'],
    ['../src/public/diagnostics-repair.js', 't'],
    ['../src/public/launch-log-modal.js', 't'],
    ['../src/public/version-manager.js', 't'],
    ['../src/public/versions-page.js', 't'],
    ['../src/public/connections-remote.js', 't'],
    ['../src/public/guided-launch.js', 't'],
    ['../src/public/profile-picker.js', 't'],
    ['../src/public/mcp-skills-page.js', 't'],
    ['../src/public/environments-page.js', 't'],
    ['../src/public/env-launch-config.js', 't'],
    ['../src/public/app-market-page.js', 't'],
    ['../src/public/remote-access.js', 'tr'],
    ['../src/public/sessions-page.js', 'tr'],
  ]
  const missing = []
  for (const [rel, fn] of targets) {
    const code = read(rel)
    const re = new RegExp(`(?:^|[^\\w$.])${fn}\\(\\s*('(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")`, 'gm')
    for (const m of code.matchAll(re)) {
      const lit = m[1]
      let text
      try {
        text = lit.startsWith('"') ? JSON.parse(lit) : new vm.Script(`(${lit})`).runInNewContext({})
      } catch {
        continue
      }
      if (/[\u4e00-\u9fff]/.test(text) && !dict.has(text)) {
        missing.push(`${rel}: ${text}`)
      }
    }
  }
  assert.deepEqual([...new Set(missing)], [], `发现未收录的中文翻译键：\n${[...new Set(missing)].join('\n')}`)
})
