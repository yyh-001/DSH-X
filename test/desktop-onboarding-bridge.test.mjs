/**
 * dshOnboarding.hasApiKey：官方欢迎页用它在「已有 API key」时跳过引导。
 * DSH-X 没有 desktop-host，这里确认预加载只在本机 dsh 页面暴露桥，并且按官方
 * welcome-backend 的同一组 RPC 查 credential 元数据。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

function runPreload({ protocol = 'http:', hostname = '127.0.0.1', fetchImpl } = {}) {
  const exposed = {}
  const electron = {
    contextBridge: {
      exposeInMainWorld(name, value) {
        if (name in exposed) throw new Error(`重复暴露 ${name}`)
        exposed[name] = value
      },
    },
    ipcRenderer: { on() {}, invoke: () => Promise.resolve(), send() {} },
    webUtils: { getPathForFile: () => '' },
  }
  const sandbox = {
    require: (id) => {
      if (id === 'electron') return electron
      throw new Error(`unexpected require: ${id}`)
    },
    location: { protocol, hostname },
    process: { platform: 'win32', argv: ['electron'] },
    document: { documentElement: { classList: { add() {} } }, addEventListener() {} },
    crypto: { randomUUID: () => 'rpc-test-id' },
    fetch: fetchImpl,
    console,
  }
  new vm.Script(read('shell/preload-browser.cjs'), { filename: 'shell/preload-browser.cjs' }).runInNewContext(sandbox)
  return exposed
}

function rpcFetch(views, calls = []) {
  return async (url, options = {}) => {
    const body = JSON.parse(options.body)
    calls.push({ url: String(url), options, body })
    assert.equal(options.credentials, 'same-origin')
    assert.equal(body.type, 'client-request')
    const value = views[String(url)]
    if (value instanceof Error) throw value
    return {
      ok: true,
      status: 200,
      json: async () => ({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }),
    }
  }
}

test('只有回环 dsh 页面拿得到 dshOnboarding，停止页和外部页面没有', () => {
  assert.ok(runPreload().dshOnboarding)
  assert.equal(typeof runPreload().dshOnboarding.hasApiKey, 'function')
  assert.equal(runPreload({ protocol: 'data:', hostname: '' }).dshOnboarding, undefined)
  assert.equal(runPreload({ protocol: 'https:', hostname: 'example.com' }).dshOnboarding, undefined)
})

test('hasApiKey 走 settings/describe、llm/listConfigurableProviders、credentials/describe', async () => {
  const calls = []
  const fetchImpl = rpcFetch({
    '/api/settings/describe': {
      namespaces: [
        { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
        { ns: 'llm-custom', value: { nested: { apiKeyEnv: 'CUSTOM_KEY' } } },
      ],
    },
    '/api/llm/listConfigurableProviders': [
      { settingsNs: 'llm-custom', settingsPath: ['nested'] },
    ],
    '/api/credentials/describe': {
      DEEPSEEK_API_KEY: { configured: false },
      CUSTOM_KEY: { configured: true },
    },
  }, calls)
  const { dshOnboarding } = runPreload({ fetchImpl })
  assert.equal(await dshOnboarding.hasApiKey(), true)
  assert.deepEqual(calls.map((call) => call.url), [
    '/api/settings/describe',
    '/api/llm/listConfigurableProviders',
    '/api/credentials/describe',
  ])
  assert.deepEqual(calls[2].body.payload.args, { refs: ['DEEPSEEK_API_KEY', 'CUSTOM_KEY'] })
  assert.equal(calls[2].body.rpcId, 'rpc-test-id')
  assert.equal(calls[2].body.method, 'credentials/describe')
})

test('没有配置任何 key、或 RPC 不可用时返回 false，不让欢迎页卡死', async () => {
  const none = runPreload({
    fetchImpl: rpcFetch({
      '/api/settings/describe': { namespaces: [{ ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } }] },
      '/api/llm/listConfigurableProviders': [],
      '/api/credentials/describe': { DEEPSEEK_API_KEY: { configured: false } },
    }),
  })
  assert.equal(await none.dshOnboarding.hasApiKey(), false)

  const broken = runPreload({ fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(await broken.dshOnboarding.hasApiKey(), false)
})
