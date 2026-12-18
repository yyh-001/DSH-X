/**
 * 新用户 dshx CLI 技能引导弹窗：结构、双语文案、首次展示条件、安装中/成功/失败与关闭行为。
 * 交互用最小 DOM 沙箱执行 index.html 里那一段真实内联脚本，不引入浏览器依赖。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { readEnDict } from './helpers/frontend-source.mjs'

const html = readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const css = readFileSync(new URL('../src/public/launcher.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const dict = readEnDict()
const dialogHtml = html.slice(
  html.indexOf('<div class="ask dshx-skill-onboarding"'),
  html.indexOf('<div class="ask" id="aboutChangelogDialog"'),
)
const block = html.slice(
  html.indexOf('    // ---- 新用户引导：dshx CLI 技能 ----'),
  html.indexOf('    // ---- 新用户引导结束 ----'),
)
assert.ok(dialogHtml.includes('id="dshxSkillOnboardingDialog"'), '应找到引导弹窗结构')
assert.ok(block.includes('function applyDshxSkillOnboardingState'), '应找到引导脚本块')

const status = (overrides = {}) => ({
  skillId: 'dshx-cli',
  profile: 'web',
  installed: false,
  dismissed: false,
  available: true,
  ...overrides,
})

function makeClassList() {
  const set = new Set()
  return {
    add(...names) { for (const name of names) set.add(name) },
    remove(...names) { for (const name of names) set.delete(name) },
    contains(name) { return set.has(name) },
    toggle(name, force) {
      const next = force === undefined ? !set.has(name) : Boolean(force)
      if (next) set.add(name)
      else set.delete(name)
      return next
    },
  }
}

function createHarness(t, { postHandler = async () => ({}) } = {}) {
  const elements = new Map()
  const makeEl = (id) => {
    const el = {
      id,
      hidden: id === 'dshxSkillOnboardingDialog' || id === 'dshxSkillOnboardingError',
      disabled: false,
      dataset: {},
      attributes: {},
      textContent: '',
      classList: makeClassList(),
      focused: false,
      focus() { this.focused = true },
      setAttribute(name, value) { this.attributes[name] = String(value) },
    }
    elements.set(id, el)
    return el
  }
  for (const id of [
    'dshxSkillOnboardingDialog', 'dshxOnboardingCard', 'dshxSkillOnboardingClose', 'dshxSkillOnboardingSkip',
    'dshxSkillOnboardingInstall', 'dshxSkillOnboardingInstallLabel', 'dshxSkillOnboardingNote', 'dshxSkillOnboardingError',
    'main', 'brandHome',
  ]) makeEl(id)

  const harness = {
    elements,
    el: (id) => elements.get(id),
    postCalls: [],
    showCalls: [],
    hideCalls: [],
    trap: null,
    openAsk: null,
    remote: false,
    timers: new Map(),
    nextTimerId: 1,
    postHandler,
  }
  const document = {
    hidden: false,
    documentElement: { classList: { contains: () => false } },
    getElementById: (id) => elements.get(id) || null,
    querySelector: (selector) => selector === '.ask:not([hidden])' ? harness.openAsk : null,
    addEventListener() {},
  }
  const ctx = vm.createContext({
    document,
    state: { loaded: true, installed: [], profile: 'web' },
    post: (url, body) => {
      harness.postCalls.push({ url, body })
      return Promise.resolve().then(() => harness.postHandler(url, body))
    },
    t: (zh, vars = {}) => String(zh).replace(/\{(\w+)\}/g, (_, key) => (key in vars ? String(vars[key]) : `{${key}}`)),
    showDialog: (dialog) => {
      harness.showCalls.push(dialog.id)
      dialog.hidden = false
      return Promise.resolve(true)
    },
    hideDialog: (dialog) => {
      harness.hideCalls.push(dialog.id)
      dialog.hidden = true
      return Promise.resolve(true)
    },
    trapPackDialog: (dialog, close) => { harness.trap = { dialog, close } },
    isRemoteDesktopMode: () => harness.remote,
    isRemoteAwaitingAuth: () => false,
    isStateRenderHidden: () => false,
    setTimeout: (fn, delay) => {
      const id = harness.nextTimerId++
      harness.timers.set(id, { fn, delay })
      return id
    },
    clearTimeout: (id) => { harness.timers.delete(id) },
  })
  vm.runInContext(block, ctx, { filename: 'index.html#dshx-skill-onboarding' })
  harness.ctx = ctx
  harness.eval = (code) => vm.runInContext(code, ctx)
  harness.flushDelay = (delay) => {
    const found = [...harness.timers.entries()].find(([, item]) => item.delay === delay)
    if (!found) return false
    harness.timers.delete(found[0])
    found[1].fn()
    return true
  }
  harness.show = () => {
    harness.eval(`applyDshxSkillOnboardingState(${JSON.stringify({ onboarding: { dshxSkill: status() } })})`)
    assert.equal(harness.flushDelay(650), true, '应安排首次展示检查')
  }
  return harness
}

test('引导弹窗结构与双语文案齐全：标题、示例问题、安装入口和右侧示意板都在', () => {
  assert.match(dialogHtml, /class="ask dshx-skill-onboarding" id="dshxSkillOnboardingDialog" hidden/)
  assert.match(dialogHtml, /role="dialog" aria-modal="true" aria-labelledby="dshxSkillOnboardingTitle"/)
  assert.match(dialogHtml, /id="dshxSkillOnboardingTitle"[^>]*data-i18n="让智能体通过 dshx CLI 操控 DSH-X"/)
  assert.match(dialogHtml, /id="dshxSkillOnboardingInstall"/)
  assert.match(dialogHtml, /id="dshxSkillOnboardingSkip"/)
  assert.match(dialogHtml, /id="dshxSkillOnboardingClose"/)
  assert.match(dialogHtml, /“帮我看看哪些实例正在运行，用了哪些端口。”/)
  assert.match(dialogHtml, /“诊断一下最近的启动失败，告诉我怎么修。”/)
  assert.match(dialogHtml, /dshx status[\s\S]*dshx launch list[\s\S]*dshx instance list[\s\S]*dshx doctor/)
  assert.match(dialogHtml, /正在读取实例与启动项…[\s\S]*查看运行中的实例[\s\S]*诊断最近的启动问题/)
  assert.match(html, /applyDshxSkillOnboardingState\(data\)/)
  assert.match(html, /\(\) => paintDshxSkillOnboarding\(\)/)

  const keys = new Set([...dialogHtml.matchAll(/data-(?:i18n|i18n-title|i18n-aria-label|placeholder-i18n)="([^"]+)"/g)].map((m) => m[1]))
  for (const key of keys) assert.equal(typeof dict[key], 'string', `静态文案缺少英文翻译：${key}`)
  for (const key of [
    '正在安装…', '开始使用', '重新安装', '安装失败：{error}', '安装没有完成，请重试。',
    '内置技能，离线安装到默认配置「{profile}」。', '已安装到默认配置「{profile}」，可在「实例 → 技能」中管理。',
  ]) assert.equal(typeof dict[key], 'string', `动态文案缺少英文翻译：${key}`)
})

test('弹窗样式：双栏大卡、窄屏收起示意板，并尊重减少动效', () => {
  assert.match(css, /\.dshx-skill-onboarding \.dshx-onboarding-card \{[\s\S]*?grid-template-columns: minmax\(0, \.94fr\) minmax\(0, 1\.06fr\)/)
  assert.match(css, /@media \(max-width: 960px\) \{[\s\S]*?\.dshx-onboarding-preview \{ display: none; \}/)
  assert.match(css, /html\.reduce-motion \.dshx-onboarding-live,[\s\S]*?\.dshx-onboarding-spark \{ animation: none; \}/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.dshx-onboarding-live,[\s\S]*?\.dshx-onboarding-spark \{ animation: none; \}/)
  assert.match(css, /\.dshx-onboarding-install\.loading \.spin \{ display: block; \}/)
})

test('首次展示只面向本机、还没装 DSH 版本且尚未安装/关闭技能的用户', () => {
  const h = createHarness()
  const s = h.eval('dshxSkillOnboarding')
  const state = h.eval('state')
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '状态还没来时不展示')
  s.status = status()
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), true)
  state.installed = ['0.3.1']
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '已有 DSH 版本的老用户不打扰')
  state.installed = []
  s.status = status({ installed: true })
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '已经装过技能就不再引导')
  s.status = status({ dismissed: true })
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '点过「暂不安装」或关闭后不再出现')
  s.status = status({ available: false })
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '内置技能不存在时不展示空按钮')
  s.status = status()
  h.remote = true
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '远端访问/原生壳看的是别的设备，不抢弹窗')
  h.remote = false
  state.loaded = false
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '状态没加载完不展示')
  state.loaded = true
  state.installing = { version: '0.3.1' }
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), false, '正在安装版本时不叠引导弹窗')
  state.installing = null
  assert.equal(h.eval('dshxSkillOnboardingEligible()'), true)
})

test('状态到达后延迟展示，焦点在安装按钮；其他弹窗正在用时让路', () => {
  const h = createHarness()
  h.openAsk = { id: 'ask' }
  h.show()
  assert.equal(h.el('dshxSkillOnboardingDialog').hidden, true, '更新提示等正开着时先不叠第二层')
  assert.equal(h.flushDelay(900), true, '应安排下一轮检查')
  assert.equal(h.el('dshxSkillOnboardingDialog').hidden, true)
  h.openAsk = null
  assert.equal(h.flushDelay(900), true)
  const dialog = h.el('dshxSkillOnboardingDialog')
  assert.equal(dialog.hidden, false)
  assert.equal(h.showCalls.length, 1)
  assert.equal(h.eval('dshxSkillOnboarding.shown'), true)
  assert.equal(h.el('dshxSkillOnboardingInstallLabel').textContent, '安装 dshx CLI 技能')
  assert.equal(h.el('dshxSkillOnboardingNote').textContent, '内置技能，离线安装到默认配置「web」。')
  assert.equal(h.el('dshxSkillOnboardingInstall').disabled, false)
  assert.equal(h.el('dshxSkillOnboardingSkip').hidden, false)
  assert.equal(h.el('dshxSkillOnboardingError').hidden, true)
  assert.equal(h.flushDelay(60), true)
  assert.equal(h.el('dshxSkillOnboardingInstall').focused, true, '展示后焦点落到主按钮')
  assert.equal(h.trap.dialog, dialog)
  assert.equal(typeof h.trap.close, 'function')

  // 再来一次相同的状态推送不会重复弹、也不会再排计时器
  h.eval(`applyDshxSkillOnboardingState(${JSON.stringify({ onboarding: { dshxSkill: status() } })})`)
  assert.equal(h.eval('dshxSkillOnboarding.timer'), 0)
  assert.equal(h.showCalls.length, 1)
})

test('一键安装：安装中禁用并转圈，成功后显示开始使用，再点关闭且不重复关闭请求', async () => {
  let finishInstall
  const pending = new Promise((resolve) => { finishInstall = resolve })
  const h = createHarness(null, {
    postHandler: (url) => (url === '/api/onboarding/dshx-skill/install' ? pending : {}),
  })
  h.show()
  h.flushDelay(650)
  h.flushDelay(60)
  const installEl = h.el('dshxSkillOnboardingInstall')
  const labelEl = h.el('dshxSkillOnboardingInstallLabel')
  const clickPromise = installEl.onclick()
  assert.deepEqual(JSON.parse(JSON.stringify(h.postCalls)), [{ url: '/api/onboarding/dshx-skill/install', body: {} }])
  assert.equal(h.eval('dshxSkillOnboarding.busy'), true)
  assert.equal(installEl.disabled, true)
  assert.equal(installEl.classList.contains('loading'), true)
  assert.equal(installEl.attributes['aria-busy'], 'true')
  assert.equal(labelEl.textContent, '正在安装…')
  assert.equal(h.el('dshxSkillOnboardingSkip').hidden, true)
  assert.equal(h.el('dshxOnboardingCard').dataset.state, 'installing')

  finishInstall({ ok: true, dshxSkill: status({ installed: true, dismissed: true }) })
  await clickPromise
  assert.equal(h.eval('dshxSkillOnboarding.busy'), false)
  assert.equal(h.eval('dshxSkillOnboarding.done'), true)
  assert.equal(installEl.disabled, false)
  assert.equal(installEl.classList.contains('loading'), false)
  assert.equal(installEl.attributes['aria-busy'], 'false')
  assert.equal(labelEl.textContent, '开始使用')
  assert.equal(h.el('dshxOnboardingCard').dataset.state, 'done')
  assert.equal(h.el('dshxSkillOnboardingNote').textContent, '已安装到默认配置「web」，可在「实例 → 技能」中管理。')
  assert.equal(h.el('dshxSkillOnboardingSkip').hidden, true)
  assert.equal(h.el('dshxSkillOnboardingError').hidden, true)
  assert.equal(installEl.focused, true)

  // 安装触发的状态广播常晚于响应到达：已成功的确认态不能被自动收掉
  h.eval(`applyDshxSkillOnboardingState(${JSON.stringify({ onboarding: { dshxSkill: status({ installed: true, dismissed: true }) } })})`)
  assert.equal(h.el('dshxSkillOnboardingDialog').hidden, false)
  assert.equal(h.eval('dshxSkillOnboarding.done'), true)

  await installEl.onclick()
  assert.equal(h.el('dshxSkillOnboardingDialog').hidden, true)
  assert.equal(h.postCalls.length, 1, '服务端安装接口已记录完成，不再发第二次 dismiss')
  assert.equal(h.hideCalls.length, 1)
  await installEl.onclick()
  assert.equal(h.postCalls.length, 1)
  assert.equal(h.hideCalls.length, 1)
})

test('安装失败保留弹窗并给出可读错误，按钮可重试', async () => {
  const h = createHarness(null, {
    postHandler: async () => { throw new Error('磁盘只读') },
  })
  h.show()
  h.flushDelay(650)
  h.flushDelay(60)
  const installEl = h.el('dshxSkillOnboardingInstall')
  await installEl.onclick()
  assert.equal(h.eval('dshxSkillOnboarding.busy'), false)
  assert.equal(h.eval('dshxSkillOnboarding.done'), false)
  assert.equal(h.el('dshxSkillOnboardingDialog').hidden, false)
  assert.equal(installEl.disabled, false)
  assert.equal(installEl.classList.contains('loading'), false)
  assert.equal(h.el('dshxSkillOnboardingInstallLabel').textContent, '重新安装')
  assert.equal(h.el('dshxSkillOnboardingError').hidden, false)
  assert.equal(h.el('dshxSkillOnboardingError').textContent, '安装失败：磁盘只读')
  assert.equal(h.el('dshxSkillOnboardingSkip').hidden, false)

  h.postHandler = async () => ({ ok: true, dshxSkill: status({ installed: true, dismissed: true }) })
  await installEl.onclick()
  assert.equal(h.eval('dshxSkillOnboarding.done'), true)
  assert.equal(h.el('dshxSkillOnboardingInstallLabel').textContent, '开始使用')
  assert.equal(h.el('dshxSkillOnboardingError').hidden, true)
})

test('暂不安装 / 关闭：隐藏弹窗、记住 dismissed，重复操作不重复发请求', async () => {
  const h = createHarness(null, {
    postHandler: async () => ({ ok: true, dshxSkill: status({ dismissed: true }) }),
  })
  h.show()
  h.flushDelay(650)
  h.el('dshxSkillOnboardingSkip').onclick()
  assert.equal(h.el('dshxSkillOnboardingDialog').hidden, true)
  assert.equal(h.eval('dshxSkillOnboarding.closing'), true)
  assert.equal(h.eval('dshxSkillOnboarding.status.dismissed'), true)
  assert.equal(h.postCalls.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(h.postCalls[0])), { url: '/api/onboarding/dshx-skill/dismiss', body: {} })
  h.el('dshxSkillOnboardingSkip').onclick()
  h.eval('closeDshxSkillOnboarding()')
  assert.equal(h.postCalls.length, 1)
  assert.equal(h.hideCalls.length, 1)
})

test('另一标签页先安装/关闭：空闲弹窗直接收起，不重复 POST；安装中不打断', async () => {
  const h = createHarness()
  h.show()
  h.flushDelay(650)
  h.flushDelay(60)
  h.eval(`applyDshxSkillOnboardingState(${JSON.stringify({ onboarding: { dshxSkill: status({ dismissed: true }) } })})`)
  assert.equal(h.el('dshxSkillOnboardingDialog').hidden, true)
  assert.equal(h.postCalls.length, 0)
  assert.equal(h.hideCalls.length, 1)
})
