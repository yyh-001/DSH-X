import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * CI 与发版配置护栏：
 * - ci.yml 同时覆盖 master 与 Staging 分支推送，并在 CI 中执行手机端离线单测（mobile/）
 * - electron-builder.config.mjs 在设置 DSH_MAC_ARCH=arm64|x64 时只打对应架构，未设时默认双架构
 * - publish.yml 的 macos 矩阵按架构各自打包、各自上传 DSH-X-*-mac-${{ matrix.arch }}.dmg，
 *   消除 arm64 单点上传故障与双 job 并发覆盖（v0.2.1-rc.6 回归护栏）
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
const BUILDER_URL = pathToFileURL(join(ROOT, 'electron-builder.config.mjs')).href

const indentOf = (line) => line.match(/^ */)[0].length
const stripComments = (text) => text.split('\n').map((line) => line.replace(/(^|\s)#.*$/, '')).join('\n')
const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/, '$2')

function jobBlock(workflow, name) {
  const lines = workflow.split('\n')
  const start = lines.findIndex((line) => new RegExp(`^  ${name}:\\s*(#.*)?$`).test(line))
  assert.ok(start >= 0, `workflow 里找不到 ${name} job`)
  let end = start + 1
  while (end < lines.length && !/^ {2}[\w-]+:\s*(#.*)?$/.test(lines[end]) && !/^\S/.test(lines[end])) end++
  return lines.slice(start, end).join('\n')
}

function stepsOf(block) {
  const lines = block.split('\n')
  const at = lines.findIndex((line) => /^\s*steps:\s*$/.test(line))
  assert.ok(at >= 0, 'job 里没有 steps')
  const base = indentOf(lines[at])
  const steps = []
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && indentOf(line) <= base && !line.trimStart().startsWith('- ')) break
    if (line.trimStart().startsWith('- ') && indentOf(line) <= base + 2) steps.push([line])
    else if (steps.length) steps.at(-1).push(line)
  }
  return steps.map((s) => s.join('\n'))
}

function matrixEntries(block) {
  const lines = block.split('\n')
  const at = lines.findIndex((line) => /^\s*include:\s*$/.test(line))
  assert.ok(at >= 0, 'job 没有 matrix.include')
  const base = indentOf(lines[at])
  const entries = []
  for (const raw of lines.slice(at + 1)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue
    if (indentOf(raw) <= base && !raw.trimStart().startsWith('- ')) break
    const line = raw.replace(/\s#.*$/, '')
    const isNew = line.trimStart().startsWith('- ')
    const pair = line.trim().replace(/^- /, '').match(/^([\w-]+):\s*(.*)$/)
    if (isNew) entries.push({})
    if (pair && entries.length) entries.at(-1)[pair[1]] = unquote(pair[2])
  }
  return entries
}

const withMatrix = (text, entry) => text.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (_, key) => entry[key] ?? `<missing matrix.${key}>`)
const stepIf = (step) => stripComments(step).match(/^\s*(?:- )?if:\s*(.+)$/m)?.[1]?.trim() ?? ''
const globToRegExp = (glob) => new RegExp(`^${glob.split('').map((ch) =>
  ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')}$`)
const matchesGlob = (glob, file) => globToRegExp(glob).test(file)

/** 提取 on.push.branches（兼容行内数组 `[master, Staging]` 与多行 YAML 列表）。 */
function pushBranches(workflow) {
  const lines = stripComments(workflow).split('\n')
  const onIdx = lines.findIndex((line) => /^on:\s*$/.test(line))
  assert.ok(onIdx >= 0, 'ci.yml 缺少 on 段')
  let pushIdx = -1
  for (let i = onIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() && indentOf(lines[i]) === 0) break
    if (/^  push:\s*$/.test(lines[i])) {
      pushIdx = i
      break
    }
  }
  assert.ok(pushIdx >= 0, 'ci.yml 缺少 on.push 段')
  let branchIdx = -1
  for (let i = pushIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() && indentOf(lines[i]) <= 2) break
    if (/^    branches:/.test(lines[i])) {
      branchIdx = i
      break
    }
  }
  assert.ok(branchIdx >= 0, 'ci.yml 缺少 on.push.branches')
  const inline = lines[branchIdx].replace(/^    branches:\s*/, '').trim()
  if (inline.startsWith('[') && inline.endsWith(']')) {
    return inline.slice(1, -1).split(',').map((s) => unquote(s)).filter(Boolean)
  }
  const list = []
  for (let i = branchIdx + 1; i < lines.length; i++) {
    if (lines[i].trim() && indentOf(lines[i]) <= 4) break
    const m = lines[i].match(/^\s*-\s+(.+)$/)
    if (m) list.push(unquote(m[1]))
  }
  return list
}

/** 在独立 Node 子进程中加载 electron-builder.config.mjs，隔离 DSH_MAC_ARCH 环境变量避免污染当前进程。 */
function loadMacConfigWithEnv(macArch) {
  const env = { ...process.env }
  if (macArch === undefined) delete env.DSH_MAC_ARCH
  else env.DSH_MAC_ARCH = macArch
  const script = `const cfg = (await import(${JSON.stringify(BUILDER_URL)})).default; console.log(JSON.stringify({ target: cfg.mac.target, artifactName: cfg.mac.artifactName, dmgArtifactName: cfg.dmg?.artifactName }))`
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
  assert.equal(res.status, 0, `加载 electron-builder.config.mjs 失败：${res.error?.message || res.stderr}`)
  return JSON.parse(res.stdout.trim())
}

test('ci.yml 覆盖 master 与 Staging 分支推送，且保留两者的并发验证记录', () => {
  const ci = read('.github/workflows/ci.yml')
  const branches = pushBranches(ci)
  assert.ok(branches.includes('master'), `ci.yml on.push.branches 缺少 master，实际：${branches.join(', ')}`)
  assert.ok(branches.includes('Staging'), `ci.yml on.push.branches 缺少 Staging，实际：${branches.join(', ')}`)
  assert.match(stripComments(ci), /^  pull_request:/m, 'ci.yml 仍应触发 pull_request')
  const cancelLine = stripComments(ci).match(/^\s*cancel-in-progress:\s*(.+)$/m)?.[1] ?? ''
  assert.match(cancelLine, /refs\/heads\/master/, 'master 推送不应被 cancel-in-progress 取消')
  assert.match(cancelLine, /refs\/heads\/Staging/, 'Staging 推送不应被 cancel-in-progress 取消')
})

test('ci.yml 在 mobile/ 目录执行 npm ci 与 npm test 离线测试，且不把测试输出接管道', () => {
  const ci = read('.github/workflows/ci.yml')
  const testJob = jobBlock(ci, 'test')
  const steps = stepsOf(testJob)

  // 确认 mobile/ 目录存在 lockfile 与 test 脚本，避免 CI 上的 npm ci / npm test 落空
  assert.equal(existsSync(join(ROOT, 'mobile', 'package-lock.json')), true, 'mobile/package-lock.json 必须存在以支持 npm ci')
  const mobilePkg = JSON.parse(read('mobile/package.json'))
  assert.ok(mobilePkg.scripts?.test, 'mobile/package.json 必须定义 test 脚本')

  const isMobileStep = (step) => /^\s*working-directory:\s*['"]?\.?\/?mobile\/?['"]?\s*$/m.test(stripComments(step))
  const mobileSteps = steps.filter(isMobileStep)
  assert.ok(mobileSteps.length > 0, 'ci.yml 缺少 working-directory: mobile 的测试步骤')

  const ciIdx = steps.findIndex((s) => isMobileStep(s) && /\bnpm\s+ci\b/.test(stripComments(s)))
  const testIdx = steps.findIndex((s) => isMobileStep(s) && /\bnpm\s+test\b/.test(stripComments(s)))
  assert.ok(ciIdx >= 0, 'ci.yml 缺少在 mobile/ 中执行 npm ci 的步骤')
  assert.ok(testIdx >= 0, 'ci.yml 缺少在 mobile/ 中执行 npm test 的步骤')
  assert.ok(ciIdx <= testIdx, 'mobile/ 的 npm ci 必须在 npm test 之前或同一 step 内先执行')

  for (const step of steps) {
    const clean = stripComments(step)
    if (/\bnpm\s+test\b/.test(clean)) {
      assert.doesNotMatch(clean, /\bnpm\s+test[^\n]*\|/, `CI 中的 npm test 不得接管道：${clean}`)
    }
  }
})

test('electron-builder.config.mjs 根据 DSH_MAC_ARCH 切换单/双架构，且文件名含架构标签', () => {
  // 决策表：DSH_MAC_ARCH 缺省/空串/非法值 → 双架构；arm64/x64 → 仅对应单架构
  const cases = [
    [undefined, ['arm64', 'x64']],
    ['', ['arm64', 'x64']],
    ['arm64', ['arm64']],
    ['x64', ['x64']],
    ['universal', ['arm64', 'x64']],
  ]
  for (const [envVal, expectedArch] of cases) {
    const mac = loadMacConfigWithEnv(envVal)
    assert.equal(mac.target.length, 1, `DSH_MAC_ARCH=${String(envVal)} 应保留单个 dmg target`)
    assert.equal(mac.target[0].target, 'dmg')
    assert.deepEqual(mac.target[0].arch, expectedArch, `DSH_MAC_ARCH=${String(envVal)} 架构列表不符合预期`)
    assert.equal(mac.artifactName, 'DSH-X-${version}-mac-${arch}.${ext}')
    assert.equal(mac.dmgArtifactName, 'DSH-X-${version}-mac-${arch}.${ext}')
  }
})

test('publish.yml 的 macos 矩阵两架构独立构建并各自上传自己的 dmg，无单点故障与并发覆盖', () => {
  const workflow = read('.github/workflows/publish.yml')
  const macos = jobBlock(workflow, 'macos')
  const cleanMacos = stripComments(macos)
  const entries = matrixEntries(macos)

  assert.equal(entries.length, 2, `macos 矩阵应恰好包含 arm64 与 x64 两项，实际：${JSON.stringify(entries)}`)
  assert.deepEqual(entries.map((e) => e.arch).sort(), ['arm64', 'x64'])
  // 单台 runner 被取消或失败时不能连带取消另一台，确保至少另一架构 dmg 仍能产出上传
  assert.match(cleanMacos, /^\s*fail-fast:\s*false\s*$/m, 'macos 矩阵必须设置 fail-fast: false')
  assert.match(cleanMacos, /^\s*DSH_MAC_ARCH:\s*\$\{\{\s*matrix\.arch\s*\}\}\s*$/m, 'macos job 必须将 matrix.arch 注入 DSH_MAC_ARCH')

  const steps = stepsOf(macos)
  const testStep = steps.find((s) => /\bnpm\s+test\b/.test(stripComments(s)))
  const artifactStep = steps.find((s) => /uses:\s*actions\/upload-artifact/.test(stripComments(s)))
  const releaseStep = steps.find((s) => /gh\s+release\s+upload/.test(stripComments(s)))
  assert.ok(artifactStep && releaseStep, 'macos job 必须包含 upload-artifact 与 gh release upload 步骤')
  assert.equal(testStep, undefined, 'macOS 发布包任务不再重复整套测试，由 Windows / Linux 发布任务和常规 CI 覆盖，避免串行重试拖住发版')

  // workflow artifact 名称与路径必须按 matrix.arch 隔离
  const artifactName = stripComments(artifactStep).match(/^\s*name:\s*(.+)$/m)?.[1]?.trim() ?? ''
  const artifactPath = stripComments(artifactStep).match(/^\s*path:\s*(.+)$/m)?.[1]?.trim() ?? ''
  assert.match(artifactName, /\$\{\{\s*matrix\.arch\s*\}\}/, `artifact name 应带 matrix.arch，实际：${artifactName}`)
  assert.match(artifactPath, /DSH-X-\*-mac-\$\{\{\s*matrix\.arch\s*\}\}\.dmg/, `artifact path 应只匹配当前架构 dmg，实际：${artifactPath}`)

  // Release 上传不得再写死 matrix.arch == 'arm64'（否则 arm64 被取消会导致 x64 dmg 也丢）
  const releaseGuard = stepIf(releaseStep)
  assert.match(releaseGuard, /startsWith\(github\.ref,\s*'refs\/tags\/v'\)/, `Release 上传应门控 tag 构建，实际：${releaseGuard}`)
  assert.doesNotMatch(releaseGuard, /matrix\.arch/, `Release 上传不应限定单个 matrix.arch，实际：${releaseGuard}`)

  const uploadLine = stripComments(releaseStep).split('\n').find((line) => /gh\s+release\s+upload/.test(line)) ?? ''
  assert.match(uploadLine, /release\/eb\/DSH-X-\*-mac-\$\{\{\s*matrix\.arch\s*\}\}\.dmg/, `gh release upload 必须精确上传当前架构 dmg，实际：${uploadLine}`)

  // 逐架构展开 glob，验证 arm64 与 x64 只命中自己的 dmg、绝不误传另一架构造成 clobber
  const sampleFiles = {
    arm64: 'release/eb/DSH-X-0.2.1-rc.7-mac-arm64.dmg',
    x64: 'release/eb/DSH-X-0.2.1-rc.7-mac-x64.dmg',
  }
  for (const entry of entries) {
    const otherArch = entry.arch === 'arm64' ? 'x64' : 'arm64'
    const expandedArtifactGlob = withMatrix(unquote(artifactPath), entry)
    const expandedUploadLine = withMatrix(uploadLine, entry)
    const expandedUploadGlob = expandedUploadLine.match(/release\/eb\/DSH-X-\S+\.dmg/)?.[0] ?? ''
    assert.ok(expandedUploadGlob, `${entry.arch} 展开后找不到 gh release upload 里的 dmg 路径参数：${expandedUploadLine}`)
    for (const expanded of [expandedArtifactGlob, expandedUploadGlob]) {
      assert.equal(matchesGlob(expanded, sampleFiles[entry.arch]), true, `${entry.arch} job 的 ${expanded} 应命中 ${sampleFiles[entry.arch]}`)
      assert.equal(matchesGlob(expanded, sampleFiles[otherArch]), false, `${entry.arch} job 的 ${expanded} 不应命中 ${sampleFiles[otherArch]}`)
    }
  }
})

test('publish.yml 保持纯核心发版跳过桌面安装包，有外壳改动或手动触发时三平台走内置核心的 npm run dist', () => {
  const workflow = read('.github/workflows/publish.yml')
  const prepare = stripComments(jobBlock(workflow, 'prepare'))
  const win = jobBlock(workflow, 'windows')
  const mac = jobBlock(workflow, 'macos')
  const linux = jobBlock(workflow, 'linux')
  const core = jobBlock(workflow, 'core-package')

  assert.match(prepare, /GITHUB_EVENT_NAME.*workflow_dispatch/, '手动触发 workflow_dispatch 应始终出含内置核心的安装包')
  assert.match(stripComments(mac), /^\s{4}if:\s*needs\.prepare\.outputs\.shell_changed\s*==\s*'1'\s*$/m, '纯核心发版应跳过 macOS 安装包构建')
  for (const [name, block] of [['windows', win], ['linux', linux]]) {
    const dist = stepsOf(block).find((s) => /\bnpm run dist\b/.test(stripComments(s)))
    assert.ok(dist, `${name} job 缺少 npm run dist 步骤`)
    assert.match(stepIf(dist), /needs\.prepare\.outputs\.shell_changed\s*==\s*'1'/, `${name} 打包必须受 shell_changed == '1' 门控`)
  }
  const coreSteps = stepsOf(core).map(stripComments)
  assert.ok(coreSteps.some((s) => /node scripts\/pack\.mjs --stage-only/.test(s)), 'core-package 仍应通过 --stage-only 单独组装核心层')
  assert.ok(coreSteps.some((s) => /node scripts\/pack-core\.mjs/.test(s)), 'core-package 仍应独立打包 dsh-x-core')
  assert.ok(!coreSteps.some((s) => /\bnpm publish\b/.test(s)), 'core-package 不应在 GitHub Release 公开前提前 npm publish')

  const publishCore = jobBlock(workflow, 'publish-core')
  const cleanPublishCore = stripComments(publishCore)
  assert.match(cleanPublishCore, /needs:\s*\[core-package,\s*publish-release\]/, 'publish-core 必须等待 publish-release 正式公开后再发 npm')
  assert.match(cleanPublishCore, /\balways\(\)/, 'publish-core 必须声明 always()，避免间接上游 shell-feed/macos 被 skipped 时连带跳过 npm 发布')
  assert.match(cleanPublishCore, /needs\.core-package\.result\s*==\s*'success'/, 'publish-core 必须显式校验 core-package 成功')
  assert.match(cleanPublishCore, /needs\.publish-release\.result\s*==\s*'success'/, 'publish-core 必须校验 tag 发版时 publish-release 已成功')
  assert.match(cleanPublishCore, /id-token:\s*write/, 'publish-core 需保留 OIDC trusted publishing 权限')
  const publishCoreSteps = stepsOf(publishCore).map(stripComments)
  assert.ok(publishCoreSteps.some((s) => /uses:\s*actions\/download-artifact/.test(s)), 'publish-core 应复用 core-package 产物')
  assert.ok(publishCoreSteps.some((s) => /\bnpm publish\b/.test(s)), 'publish-core 负责在 Release 公开后执行 npm publish')
})

test('publish.yml 与 ci.yml 启用 npm/Electron/vendor 缓存并跳过无用原生编译，缩短发版耗时', () => {
  const workflow = read('.github/workflows/publish.yml')
  const ci = read('.github/workflows/ci.yml')
  const pack = read('scripts/pack.mjs')

  assert.match(stripComments(ci), /cache:\s*['"]?npm['"]?/, 'ci.yml 应启用 setup-node 的 npm 缓存')
  for (const jobName of ['windows', 'macos', 'linux', 'core-package']) {
    const block = stripComments(jobBlock(workflow, jobName))
    assert.match(block, /cache:\s*['"]?npm['"]?/, `${jobName} job 应启用 setup-node 的 npm 缓存`)
    assert.match(block, /npm ci --ignore-scripts/, `${jobName} job 应跳过无用原生编译脚本`)
    assert.doesNotMatch(block, /\bnpm ci\s*$/m, `${jobName} job 不应回退到不带 --ignore-scripts 的 npm ci`)
    if (jobName !== 'core-package') {
      assert.match(block, /uses:\s*actions\/cache@v4/, `${jobName} job 应缓存构建下载产物`)
    }
    assert.match(block, /compression-level:\s*0/, `${jobName} job 上传已压缩安装包/tarball 应关闭重复压缩`)
  }
  assert.match(pack, /process\.env\.DSH_MAC_ARCH/, 'scripts/pack.mjs 应遵守 DSH_MAC_ARCH 以支持在 Apple Silicon runner 上交叉打 x64 dmg')
})
