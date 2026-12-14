/**
 * 新建空白 Profile 时从主目录 settings.yaml 种入模型配置。
 *
 * 背景：模型路由过去只落在各 Profile 自己的补丁层里，新建一个配置就是空的，要重配一遍。
 * 现在建空白配置时把 home 的 settings.yaml 里 llm-pi-ai 那一段原样种进新补丁层；
 * 之后各改各的，互不影响。这里守的是抠段逻辑本身（服务层 createProfile 只多了落盘一步）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { homeModelPatchText } from '../src/services/profiles.js'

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
