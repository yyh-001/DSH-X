/**
 * 新建空白 Profile 时从主目录 settings.yaml 种入模型配置。
 *
 * 背景：模型路由过去只落在各 Profile 自己的补丁层里，新建一个配置就是空的，要重配一遍。
 * 现在建空白配置时把 home 的 settings.yaml 里 llm-pi-ai 那一段原样种进新补丁层；
 * 之后各改各的，互不影响。这里守的是抠段逻辑本身（服务层 createProfile 只多了落盘一步）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createProfilesService, homeModelPatchText, seedHomeModelPatchText } from '../src/services/profiles.js'

const SETTINGS = [
  'llm-pi-ai:',
  '  providers:',
  '    magpie:',
  '      displayName: Magpie',
  '      apiKeyEnv: MAGPIE_GATEWAY_KEY',
  '      api: openai-responses',
  '      # magpie: points at magpie local gateway',
  '      baseURL: http://127.0.0.1:3425/v1',
  '      models:',
  '        - id: opencode-go/muse-ember-1.1-free',
  '          name: Muse Ember 1.1 Free',
  'other-section:',
  '  foo: bar',
  '',
].join('\n')

test('种入：抠出 llm-pi-ai 段拼成补丁层，后面的段不跟进来', () => {
  const patch = homeModelPatchText(SETTINGS)
  assert.match(patch, /^- id: llm-pi-ai$/m)
  assert.match(patch, /^  name: "@deepseek-ai\/dsh-llm-pi-ai"$/m)
  assert.match(patch, /^  config:$/m)
  assert.match(patch, /^    providers:$/m)
  assert.match(patch, /^      magpie:$/m)
  assert.match(patch, /id: opencode-go\/muse-ember-1\.1-free/)
  assert.match(patch, /# magpie: points at magpie local gateway/, '段里的注释原样保留')
  assert.doesNotMatch(patch, /other-section/, '下一个顶层段不能带进来')
})

test('种入：没有 llm-pi-ai 段、或段里没有 providers，就不种', () => {
  assert.equal(homeModelPatchText(''), '')
  assert.equal(homeModelPatchText(undefined), '')
  assert.equal(homeModelPatchText('ui-chat:\n  transcriptView: standard\n'), '')
  assert.equal(homeModelPatchText('llm-pi-ai:\n  somethingElse: true\n'), '')
  // 流式写法不硬抠：抠错了会写出一份坏补丁层挡住整个配置启动。
  assert.equal(homeModelPatchText('llm-pi-ai: {providers: {}}\n'), '')
})

test('种入：CRLF 的 settings.yaml 也能抠', () => {
  const patch = homeModelPatchText(SETTINGS.replaceAll('\n', '\r\n'))
  assert.match(patch, /providers:/)
  assert.doesNotMatch(patch, /\r/, '落盘内容统一成 LF')
})

function withTempHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-model-seed-'))
  try {
    return fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('DSH 0.3.0+ 仅存在 settings.yaml.imported（无 settings.yaml）时种入三类模型条目', () => {
  withTempHome((home) => {
    writeFileSync(join(home, 'settings.yaml.imported'), [
      'llm-pi-ai:',
      '  providers:',
      '    magpie:',
      '      displayName: Magpie',
      '      apiKeyEnv: MAGPIE_GATEWAY_KEY',
      '      api: openai-responses',
      '      # keep provider comment',
      '      baseURL: http://127.0.0.1:3425/v1',
      '      models:',
      '        - id: opencode-go/muse-ember-1.1-free',
      '          name: Muse Ember 1.1 Free',
      'llm-deepseek:',
      '  baseURL: https://proxy.deepseek.local/anthropic',
      '  apiKeyEnv: CUSTOM_DEEPSEEK_KEY',
      'agent-default-model:',
      '  provider: magpie',
      '  model: opencode-go/muse-ember-1.1-free',
      '  reasoningEffort: high',
      'permission:',
      '  mode: bypassPermissions',
      'web-search:',
      '  enabled: true',
      '',
    ].join('\n'))

    const patch = seedHomeModelPatchText(home)
    assert.match(patch, /^- id: llm-pi-ai$/m)
    assert.match(patch, /^  name: "@deepseek-ai\/dsh-llm-pi-ai"$/m)
    assert.match(patch, /baseURL: http:\/\/127\.0\.0\.1:3425\/v1/)
    assert.match(patch, /# keep provider comment/)

    assert.match(patch, /^- id: llm-deepseek$/m)
    assert.match(patch, /^  name: "@deepseek-ai\/dsh-llm-deepseek-api-key"$/m)
    assert.match(patch, /^    baseURL: https:\/\/proxy\.deepseek\.local\/anthropic$/m)
    assert.match(patch, /^    apiKeyEnv: CUSTOM_DEEPSEEK_KEY$/m)

    assert.match(patch, /^- id: agent-default-model$/m)
    assert.match(patch, /^  name: "@deepseek-ai\/dsh-agent-default-model"$/m)
    assert.match(patch, /^    provider: magpie$/m)
    assert.match(patch, /^    model: opencode-go\/muse-ember-1\.1-free$/m)
    assert.match(patch, /^    reasoningEffort: high$/m)

    assert.doesNotMatch(patch, /permission|bypassPermissions|web-search/)
  })
})

test('鲜活度优先级与逐条回退：profiles/web/cordis.patch.yml 优先于 settings.yaml.imported，缺失条目按序补齐', () => {
  withTempHome((home) => {
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      fresh-gw:',
      '        displayName: Fresh Gateway',
      '        apiKeyEnv: FRESH_KEY',
      '        api: openai-responses',
      '        baseURL: https://fresh.example/v1',
      '# 下一项的顶层注释不应串进 llm-pi-ai',
      '- id: agent-default-model',
      "  name: '@deepseek-ai/dsh-agent-default-model'",
      '  config:',
      '    provider: fresh-gw',
      '    model: gpt-5-mini',
      '',
    ].join('\n'))

    writeFileSync(join(home, 'settings.yaml.imported'), [
      'llm-pi-ai:',
      '  providers:',
      '    stale-gw:',
      '      displayName: Stale Gateway',
      '      baseURL: https://stale.example/v1',
      'llm-deepseek:',
      '  baseURL: https://imported-deepseek.example/anthropic',
      '  apiKeyEnv: IMPORTED_DS_KEY',
      'agent-default-model:',
      '  provider: stale-gw',
      '  model: old-model',
      '',
    ].join('\n'))

    const patch = seedHomeModelPatchText(home)
    assert.match(patch, /fresh-gw/, 'llm-pi-ai 应取 profiles/web 最新值')
    assert.doesNotMatch(patch, /stale-gw/, '不应被旧的 settings.yaml.imported 覆盖')
    assert.match(patch, /provider: fresh-gw/, 'agent-default-model 应取 profiles/web 最新值')
    assert.doesNotMatch(patch, /old-model/)
    assert.match(patch, /imported-deepseek\.example/, 'profiles/web 缺 llm-deepseek 时应逐条回退补齐')
    assert.doesNotMatch(patch, /下一项的顶层注释/, '下一项的顶层注释不能混进前一项 config')
  })
})

test('全局补丁去重：<DSH_HOME>/cordis.patch.yml 已声明的 id 不重复写入新 profile', () => {
  withTempHome((home) => {
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(home, 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      shared-corp:',
      '        baseURL: https://corp.example/v1',
      '- {"id":"llm-deepseek","config":{"baseURL":"https://corp-ds.example/anthropic"}}',
      '',
    ].join('\n'))

    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      web-only:',
      '        baseURL: https://web-only.example/v1',
      '- id: llm-deepseek',
      '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
      '  config:',
      '    baseURL: https://web-ds.example/anthropic',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: shared-corp',
      '    model: corp-model',
      '',
    ].join('\n'))

    const patch = seedHomeModelPatchText(home)
    assert.doesNotMatch(patch, /id: llm-pi-ai/, '全局层已有 llm-pi-ai，不应重复写入新 profile')
    assert.doesNotMatch(patch, /id: llm-deepseek/, '全局层流式声明的 llm-deepseek 也不应重复写入')
    assert.match(patch, /^- id: agent-default-model$/m, '全局层未声明的 agent-default-model 仍应写入')
    assert.match(patch, /^    provider: shared-corp$/m)

    // 三个都在全局层时返回空串，避免生成空补丁文件
    writeFileSync(join(home, 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  config:',
      '    providers: {}',
      '- id: llm-deepseek',
      '  config:',
      '    baseURL: https://corp-ds.example/anthropic',
      '- id: agent-default-model',
      '  config:',
      '    provider: shared-corp',
      '    model: corp-model',
      '',
    ].join('\n'))
    assert.equal(seedHomeModelPatchText(home), '')
  })
})

test('严格白名单：不拷贝 permission / sandbox-policy / approval / web-search / mcp / ui-chat / shell 及凭据文件', () => {
  withTempHome((home) => {
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(home, '.credentials.yaml'), 'refs:\n  MAGPIE_GATEWAY_KEY: sk-real-secret-never-copy\n')
    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
      '- id: permission',
      '  name: "@deepseek-ai/dsh-permission"',
      '  config:',
      '    mode: bypassPermissions',
      '- id: sandbox-policy',
      '  name: "@deepseek-ai/dsh-sandbox-policy"',
      '  config:',
      '    network: unrestricted',
      '- id: approval',
      '  name: "@deepseek-ai/dsh-approval"',
      '  config:',
      '    autoApprove: true',
      '- id: web-search',
      '  name: "@deepseek-ai/dsh-web-search-deepseek"',
      '  config:',
      '    enabled: true',
      '- id: ui-chat',
      '  name: "@deepseek-ai/dsh-ui-chat"',
      '  config:',
      '    transcriptView: compact',
      '- id: shell',
      '  name: "@deepseek-ai/dsh-pwsh-sandbox"',
      '  config:',
      '    timeoutMs: 99999',
      '- id: mcp-manager',
      '  name: "@deepseek-ai/dsh-mcp-manager"',
      '  config:',
      '    servers:',
      '      github:',
      '        transport: stdio',
      '- insert:',
      '    - {"id":"dshx-mcp-github","name":"@deepseek-ai/dsh-mcp-client","config":{"serverName":"github"}}',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: deepseek-official',
      '    model: deepseek-reasoner',
      '',
    ].join('\n'))

    const patch = seedHomeModelPatchText(home)
    assert.match(patch, /^- id: agent-default-model$/m)
    assert.match(patch, /deepseek-reasoner/)
    for (const forbidden of [
      'permission',
      'bypassPermissions',
      'sandbox-policy',
      'unrestricted',
      'approval',
      'autoApprove',
      'web-search',
      'ui-chat',
      'transcriptView',
      'pwsh-sandbox',
      'mcp-manager',
      'dshx-mcp-github',
      'sk-real-secret-never-copy',
    ]) {
      assert.doesNotMatch(patch, new RegExp(forbidden), `不应带入非白名单内容：${forbidden}`)
    }
  })
})

test('YAML 边界安全：流式写法、不完整 default-model、Tab 缩进、坏文件均不崩溃并记告警跳过', () => {
  withTempHome((home) => {
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    const warns = []
    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config: { providers: { inline: {} } }',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: deepseek-official',
      '- id: llm-deepseek',
      '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
      '  config:',
      '\tbaseURL: https://tab-indented.example/anthropic',
      '',
    ].join('\n'))
    const patch = seedHomeModelPatchText(home, { onWarn: (msg) => warns.push(msg) })
    assert.equal(patch, '')
    assert.ok(warns.some((w) => w.includes('llm-pi-ai')))

    // 完全损坏的非序列补丁文件也不崩溃
    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), ':::not valid yaml at all:::\n')
    assert.equal(seedHomeModelPatchText(home, { onWarn: (msg) => warns.push(msg) }), '')
  })
})

test('createProfile 空白分支在 DSH 0.3.0+（无 settings.yaml）自动种入模型配置，且不改动源 profile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-create-profile-seed-'))
  try {
    const webPatchPath = join(root, 'profiles', 'web', 'cordis.patch.yml')
    mkdirSync(join(root, 'profiles', 'web'), { recursive: true })
    const webPatchContent = [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      local-vllm:',
      '        displayName: Local vLLM',
      '        apiKeyEnv: LOCAL_VLLM_KEY',
      '        api: openai-completions',
      '        baseURL: http://127.0.0.1:8000/v1',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: local-vllm',
      '    model: qwen-32b',
      '',
    ].join('\n')
    writeFileSync(webPatchPath, webPatchContent)

    const logs = []
    const svc = createProfilesService({
      homeDir: () => root,
      pushLog: (msg) => logs.push(msg),
    })

    const res = await svc.createProfile('clean-blank')
    assert.equal(res.ok, true)
    assert.equal(res.createdProfile, 'clean-blank')

    const createdPatchPath = join(root, 'profiles', 'clean-blank', 'cordis.patch.yml')
    assert.equal(existsSync(createdPatchPath), true)
    const createdPatch = readFileSync(createdPatchPath, 'utf8')
    assert.match(createdPatch, /^- id: llm-pi-ai$/m)
    assert.match(createdPatch, /http:\/\/127\.0\.0\.1:8000\/v1/)
    assert.match(createdPatch, /^- id: agent-default-model$/m)
    assert.match(createdPatch, /model: qwen-32b/)
    assert.equal(readFileSync(webPatchPath, 'utf8'), webPatchContent, '不应修改已有 web profile')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
