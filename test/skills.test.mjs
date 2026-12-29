import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { removePathSync } from '../src/fs-utils.js'

import {
  BUILTIN_SKILL_SOURCE,
  createSkill,
  ensureProfileSkillsDir,
  exportSkillsEntries,
  importSkillsFromPack,
  installSkillPackages,
  listBuiltinSkillMarketItems,
  listSkills,
  prepareBuiltinSkillImport,
  profileSkillsDir,
  readSkill,
  removeSkill,
  resolveBuiltinSkillDir,
  setSkillEnabled,
  skillRoots,
  syncProfileSkills,
} from '../src/skills.js'

// 技能开关只动 frontmatter 里那一行，其余字节一个字不碰（用户手写的 YAML 不该被重排）。
// 技能根有两层（~/.dsh/skills 与 ~/.agents/skills），测试里用临时目录充当其中一层。

const GOOD = [
  '---',
  'name: my-skill',
  'description: 干点什么',
  'whenToUse: 需要的时候',
  '---',
  '',
  '# 正文',
  '',
].join('\n')

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
  return { dir, roots: [{ key: 'dsh', dir }], done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('详情保留完整原文，不改变开关，且拒绝越界读取', () => {
  const box = sandbox()
  try {
    mkdirSync(join(box.dir, 'my-skill'))
    const file = join(box.dir, 'my-skill', 'SKILL.md')
    const text = `${GOOD}<script>alert('local')</script>\n完整的技能正文\n`
    writeFileSync(file, text)
    const detail = readSkill(box.dir, 'my-skill/SKILL.md')
    assert.equal(detail.content, text)
    assert.equal(detail.description, '干点什么')
    assert.equal(detail.disableModelInvocation, false)
    assert.equal(readFileSync(file, 'utf8'), text)
    mkdirSync(join(box.dir, 'my-skill-1.0.1'))
    writeFileSync(join(box.dir, 'my-skill-1.0.1', 'SKILL.md'), text)
    assert.equal(readSkill(box.dir, 'my-skill-1.0.1/SKILL.md').content, text)
    setSkillEnabled(box.dir, 'my-skill-1.0.1/SKILL.md', false)
    assert.equal(readSkill(box.dir, 'my-skill-1.0.1/SKILL.md').disableModelInvocation, true)
    assert.throws(() => readSkill(box.dir, '../outside.md'), /不支持的技能路径/)
  } finally { box.done() }
})

test('列表：目录包与平文件都认，frontmatter 按 dsh 的规则校验', () => {
  const box = sandbox()
  try {
    mkdirSync(join(box.dir, 'my-skill'))
    writeFileSync(join(box.dir, 'my-skill', 'SKILL.md'), GOOD)
    writeFileSync(join(box.dir, 'flat.md'), GOOD.replace('my-skill', 'flat-one'))
    // 缺 description：dsh 会丢弃整个技能，这里要如实标出来
    writeFileSync(join(box.dir, 'broken.md'), '---\nname: broken\n---\n\n正文\n')
    // 目录里没有 SKILL.md 的不算技能
    mkdirSync(join(box.dir, 'not-a-skill'))

    const skills = listSkills(box.roots)
    assert.deepEqual(skills.map((item) => item.dirName).sort(), ['broken', 'flat', 'my-skill'])
    const broken = skills.find((item) => item.dirName === 'broken')
    assert.equal(broken.frontmatterOk, false)
    assert.match(broken.frontmatterIssue, /description/)
    const ok = skills.find((item) => item.dirName === 'flat' && item.kind === 'flat')
    assert.equal(ok.frontmatterOk, true)
    assert.equal(ok.kind, 'flat')
  } finally {
    box.done()
  }
})

test('链进来的技能也认（目录软链 / junction），断链只跳过不出错', () => {
  const box = sandbox()
  const real = mkdtempSync(join(tmpdir(), 'dsh-skills-real-'))
  // Windows 上 junction 不需要管理员权限；POSIX 上就是普通目录软链
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    mkdirSync(join(real, 'linked'))
    const realFile = join(real, 'linked', 'SKILL.md')
    writeFileSync(realFile, GOOD.replace('my-skill', 'linked-one'))
    try {
      symlinkSync(join(real, 'linked'), join(box.dir, 'linked'), linkType)
      // 目标不存在的链：不能让它把整张列表带崩（Windows 上读悬空 junction 会报 UNKNOWN -4094）
      symlinkSync(join(real, 'gone'), join(box.dir, 'dangling'), linkType)
    } catch {
      console.log('  这台机器建不了链接，跳过')
      return
    }

    const skills = listSkills(box.roots)
    assert.deepEqual(skills.map((item) => item.dirName), ['linked'], '真链要认出来，断链不该冒出来')
    assert.equal(skills[0].kind, 'dir')
    assert.equal(skills[0].frontmatterOk, true)

    // 开关要写到链那一头的真文件
    setSkillEnabled(box.dir, 'linked/SKILL.md', false)
    assert.match(readFileSync(realFile, 'utf8'), /^disable-model-invocation: true$/m)
  } finally {
    try { box.done() } catch { /* 悬空 junction 在 Windows 上可能删不掉，测试用临时目录，留着无妨 */ }
    try { rmSync(real, { recursive: true, force: true }) } catch { /* 同上 */ }
  }
})

test('停用/启用：只改 disable-model-invocation 一行，正文与其它字段原样', () => {
  const box = sandbox()
  try {
    mkdirSync(join(box.dir, 'my-skill'))
    const file = join(box.dir, 'my-skill', 'SKILL.md')
    writeFileSync(file, GOOD)

    const off = setSkillEnabled(box.dir, 'my-skill/SKILL.md', false)
    assert.equal(off.changed, true)
    const disabled = readFileSync(file, 'utf8')
    assert.match(disabled, /^disable-model-invocation: true$/m)
    assert.ok(disabled.includes('description: 干点什么'), '其它字段原样')
    assert.ok(disabled.endsWith('# 正文\n'), '正文原样')

    // 再停一次：幂等（值一样）
    assert.equal(setSkillEnabled(box.dir, 'my-skill/SKILL.md', false).changed, false)

    const on = setSkillEnabled(box.dir, 'my-skill/SKILL.md', true)
    assert.equal(on.changed, true)
    const enabled = readFileSync(file, 'utf8')
    assert.match(enabled, /^disable-model-invocation: false$/m)
  } finally {
    box.done()
  }
})

test('开关按 dsh 的读法回显：true/yes/on/1 都算停用', () => {
  const box = sandbox()
  try {
    mkdirSync(join(box.dir, 's1'))
    writeFileSync(join(box.dir, 's1', 'SKILL.md'), GOOD.replace('---\n\n# 正文', 'disable-model-invocation: yes\n---\n\n# 正文'))
    const skill = listSkills(box.roots)[0]
    assert.equal(skill.disableModelInvocation, true)
  } finally {
    box.done()
  }
})

test('CRLF 文件写回去还是 CRLF（不制造混合换行）', () => {
  const box = sandbox()
  try {
    mkdirSync(join(box.dir, 'crlf'))
    const file = join(box.dir, 'crlf', 'SKILL.md')
    writeFileSync(file, GOOD.replace(/\n/g, '\r\n'))
    setSkillEnabled(box.dir, 'crlf/SKILL.md', false)
    const text = readFileSync(file, 'utf8')
    assert.ok(text.includes('disable-model-invocation: true\r\n'), '插入的行也用 CRLF')
    assert.ok(!/[^\r]\n/.test(text.replace(/\r\n/g, '')), '不该混进裸 LF')
  } finally {
    box.done()
  }
})

test('路径白名单：越界、不存在的文件、奇怪的路径都拒绝', () => {
  const box = sandbox()
  try {
    mkdirSync(join(box.dir, 'my-skill'))
    writeFileSync(join(box.dir, 'my-skill', 'SKILL.md'), GOOD)
    const cases = [
      '../outside.md',
      'my-skill/../../etc/passwd',
      'nope/SKILL.md',
      'my-skill/other.md',
      '',
      'my-skill/SKILL.md/extra',
    ]
    for (const bad of cases) {
      assert.throws(() => setSkillEnabled(box.dir, bad, false), /不支持|越界|不存在/, `应当拒绝：${bad}`)
    }
  } finally {
    box.done()
  }
})

test('没有 frontmatter 的文件不能开关，但要给出人能看懂的原因', () => {
  const box = sandbox()
  try {
    writeFileSync(join(box.dir, 'plain.md'), '# 就是一篇普通 markdown\n')
    const skill = listSkills(box.roots)[0]
    assert.equal(skill.frontmatterOk, false)
    assert.match(skill.frontmatterIssue, /frontmatter/)
    assert.throws(() => setSkillEnabled(box.dir, 'plain.md', false), /frontmatter/)
  } finally {
    box.done()
  }
})


test('新增技能生成有效 frontmatter，拒绝同名、保留名、越界和缺正文', () => {
  const box = sandbox()
  try {
    const spec = { name: 'new-skill', description: '说明："引用" #标签\n第二行', content: '# 完整正文\n带资源说明' }
    const created = createSkill(box.dir, spec)
    const skill = listSkills(box.roots)[0]
    assert.equal(skill.frontmatterOk, true)
    assert.equal(skill.description, '说明："引用" #标签 第二行')
    assert.match(readSkill(box.dir, created.relPath).content, /# 完整正文/)
    const before = readFileSync(join(box.dir, created.relPath), 'utf8')
    assert.throws(() => createSkill(box.dir, spec), /已存在/)
    writeFileSync(join(box.dir, 'flat-skill.MD'), GOOD)
    assert.throws(() => createSkill(box.dir, { ...spec, name: 'flat-skill' }), /已存在/)
    for (const name of ['../outside', 'UPPER', 'nul', 'con', 'x'.repeat(65)]) assert.throws(() => createSkill(box.dir, { ...spec, name }), /技能名称/)
    assert.throws(() => createSkill(box.dir, { ...spec, name: 'bad', description: '' }), /技能说明/)
    assert.throws(() => createSkill(box.dir, { ...spec, name: 'bad', content: '' }), /技能正文/)
    assert.equal(existsSync(join(box.dir, 'bad')), false)
    assert.equal(readFileSync(join(box.dir, created.relPath), 'utf8'), before)
  } finally { box.done() }
})

test('删除清理整个技能包和单文件，链接技能保留外部原件及资源', () => {
  const box = sandbox()
  const external = mkdtempSync(join(tmpdir(), 'dsh-external-skill-'))
  try {
    createSkill(box.dir, { name: 'regular', description: '说明', content: '正文' })
    writeFileSync(join(box.dir, 'regular', 'resource.txt'), '资源')
    assert.throws(() => removeSkill(box.dir, '../outside/SKILL.md'), /不支持/)
    assert.throws(() => removeSkill(box.dir, './SKILL.md'), /不支持/)
    removeSkill(box.dir, 'regular/SKILL.md')
    assert.equal(existsSync(join(box.dir, 'regular')), false)
    writeFileSync(join(box.dir, 'flat.md'), GOOD)
    removeSkill(box.dir, 'flat.md')
    assert.equal(existsSync(join(box.dir, 'flat.md')), false)
    writeFileSync(join(external, 'SKILL.md'), GOOD)
    writeFileSync(join(external, 'resource.txt'), '外部资源')
    symlinkSync(external, join(box.dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(listSkills(box.roots)[0].linked, true)
    assert.equal(removeSkill(box.dir, 'linked/SKILL.md').linked, true)
    assert.equal(existsSync(join(box.dir, 'linked')), false)
    assert.equal(readFileSync(join(external, 'resource.txt'), 'utf8'), '外部资源')
    assert.equal(readFileSync(join(external, 'SKILL.md'), 'utf8'), GOOD)
  } finally { box.done(); rmSync(external, { recursive: true, force: true }) }
})

test('按实例隔离技能：实例技能目录只是 mkdir，不再从 ~/.dsh/skills 继承', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-skills-'))
  try {
    mkdirSync(join(home, 'skills', '.system'), { recursive: true })
    writeFileSync(join(home, 'skills', '.system', 'builtin.md'), 'builtin')
    mkdirSync(join(home, 'skills', 'alpha'), { recursive: true })
    writeFileSync(join(home, 'skills', 'alpha', 'SKILL.md'), GOOD)
    writeFileSync(join(home, 'skills', 'solo.md'), GOOD)

    // #172：这里只建目录。默认实例 web 早先"首次从全局 skills/ 继承"的做法是镜像模型的遗留，
    // 会把用户在 ~/.dsh/skills 里的软链接摊平成副本，已经不做了。
    const webDir = ensureProfileSkillsDir(home, 'web')
    assert.equal(webDir, profileSkillsDir(home, 'web'))
    assert.equal(existsSync(webDir), true)
    assert.equal(existsSync(join(webDir, 'alpha', 'SKILL.md')), false, '实例目录不再从全局技能目录派生')
    assert.equal(existsSync(join(webDir, 'solo.md')), false)

    const workDir = ensureProfileSkillsDir(home, 'work')
    assert.equal(workDir, profileSkillsDir(home, 'work'))
    assert.equal(existsSync(join(workDir, 'alpha')), false)
    assert.equal(skillRoots(home, 'work')[0].dir, workDir)
    // 全局 ~/.dsh/skills 仍是受管根之一（用户根 rank 400），只是不再被改写
    assert.equal(skillRoots(home)[0].dir, join(home, 'skills'))
    assert.equal(readFileSync(join(home, 'skills', 'alpha', 'SKILL.md'), 'utf8'), GOOD)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

/** 建一个带 profile 补丁层的临时 DSH_HOME，跑一次 syncProfileSkills 并回读补丁文件。 */
function syncCase(patchText, profile = 'web') {
  const home = mkdtempSync(join(tmpdir(), 'dsh-sync-roots-'))
  const patchPath = join(home, 'profiles', profile, 'cordis.patch.yml')
  mkdirSync(join(home, 'profiles', profile), { recursive: true })
  if (patchText !== null) writeFileSync(patchPath, patchText)
  const result = syncProfileSkills(home, profile)
  const text = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  return { home, patchPath, result, text, skillsDir: resolve(profileSkillsDir(home, profile)) }
}

const rowCount = (text, id) => text.split(`- id: ${id}`).length - 1

test('syncProfileSkills 登记 customSkillDirs：~/.dsh/skills 里的软链接与条目原样保留', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-sync-roots-'))
  const linked = mkdtempSync(join(tmpdir(), 'dsh-sync-linked-'))
  try {
    // 用户的统一技能入口：~/.dsh/skills 里挂着外部技能目录的软链接，还有自己的技能
    mkdirSync(join(home, 'skills', '.system'), { recursive: true })
    writeFileSync(join(home, 'skills', '.system', 'keep.txt'), 'keep')
    mkdirSync(join(home, 'skills', 'user-skill'), { recursive: true })
    writeFileSync(join(home, 'skills', 'user-skill', 'SKILL.md'), GOOD)
    writeFileSync(join(linked, 'SKILL.md'), GOOD.replace('my-skill', 'linked-one'))
    symlinkSync(linked, join(home, 'skills', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

    const workDir = ensureProfileSkillsDir(home, 'work')
    createSkill(workDir, { name: 'work-only', description: '工作', content: '工作技能' })

    const result = syncProfileSkills(home, 'work')
    const patchPath = join(home, 'profiles', 'work', 'cordis.patch.yml')
    const text = readFileSync(patchPath, 'utf8')
    assert.equal(lstatSync(join(home, 'skills', 'linked')).isSymbolicLink(), true, '软链接必须原样保留，绝不能删掉或摊平')
    assert.equal(readFileSync(join(home, 'skills', 'user-skill', 'SKILL.md'), 'utf8'), GOOD, '不属于该实例的条目不能被删')
    assert.equal(readFileSync(join(home, 'skills', '.system', 'keep.txt'), 'utf8'), 'keep')
    assert.equal(existsSync(join(home, 'skills', 'work-only')), false, '实例技能不再被镜像进 ~/.dsh/skills')

    // 补丁层：host 的 skill-filesystem 行启用，并把实例技能目录挂成自定义技能根
    assert.equal(result.changed, true)
    assert.equal(rowCount(text, 'skill-filesystem'), 1, '只能有一条 skill-filesystem 补丁')
    assert.match(text, /^- id: skill-filesystem$/m)
    assert.match(text, /^ {2}disabled: false$/m)
    assert.match(text, /^ {2}config:$/m)
    assert.match(text, /^ {4}customSkillDirs:$/m)
    assert.ok(text.includes(`      - '${resolve(workDir)}'`), `customSkillDirs 要带实例技能目录：${text}`)

    // 幂等：第二次一个字节都不改，也不再写备份
    assert.deepEqual(syncProfileSkills(home, 'work'), { ok: true, changed: false })
    assert.equal(readFileSync(patchPath, 'utf8'), text)
    assert.equal(existsSync(`${patchPath}.bak`), false, '没变化就不该生成备份')

    // 切换实例：各写各的补丁，互不影响
    const webResult = syncProfileSkills(home, 'web')
    assert.equal(webResult.changed, true)
    assert.ok(readFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
      .includes(`      - '${resolve(profileSkillsDir(home, 'web'))}'`))
    assert.equal(existsSync(join(home, 'skills', 'work-only')), false)
  } finally {
    removePathSync(home)
    try { rmSync(linked, { recursive: true, force: true }) } catch { /* 临时目录，留着无妨 */ }
  }
})

test('补丁层里的 skill-filesystem 块：新建 / 补 config / 并入已有 customSkillDirs / 尊重用户关闭', () => {
  // 1) 补丁文件不存在：新建
  let one = syncCase(null)
  try {
    assert.equal(one.result.changed, true)
    assert.equal(rowCount(one.text, 'skill-filesystem'), 1)
    assert.ok(one.text.includes(`      - '${one.skillsDir}'`))
    assert.equal(one.text.endsWith('\n'), true)
  } finally { rmSync(one.home, { recursive: true, force: true }) }

  // 2) 已有 `- id: skill-filesystem` + disabled: false（用户开过本地技能总开关），没有 config
  one = syncCase([
    '# 我自己写的注释',
    '- id: ui-theme',
    '  config:',
    '    preference: dark',
    '',
    '- id: skill-filesystem',
    '  disabled: false',
    '',
    '- id: bot',
    '  disabled: true',
    '',
  ].join('\n'))
  try {
    assert.equal(one.result.changed, true)
    assert.equal(rowCount(one.text, 'skill-filesystem'), 1, '不能追加第二块同 id 的补丁')
    assert.equal(rowCount(one.text, 'bot'), 1)
    assert.ok(one.text.includes('# 我自己写的注释'), '用户注释不能被删')
    assert.ok(one.text.includes('    preference: dark'), '用户其它补丁行不能被改')
    assert.match(one.text, /- id: skill-filesystem\n {2}disabled: false\n {2}config:\n {4}customSkillDirs:\n {6}- '/)
    // 其它内容保持原位：ui-theme 仍在 skill-filesystem 之前，bot 仍在之后
    assert.ok(one.text.indexOf('ui-theme') < one.text.indexOf('skill-filesystem'))
    assert.ok(one.text.indexOf('skill-filesystem') < one.text.indexOf('bot'))
  } finally { rmSync(one.home, { recursive: true, force: true }) }

  // 3) 那块里已经有 config.customSkillDirs：并入我们的目录，原有条目一条不丢
  one = syncCase([
    '- id: skill-filesystem',
    '  disabled: false',
    '  config:',
    '    customSkillDirs:',
    '      - /opt/my-skills',
    "      - '/opt/it''s-skills'",
    '    watch: true',
    '',
  ].join('\n'))
  try {
    assert.equal(one.result.changed, true)
    assert.equal(rowCount(one.text, 'skill-filesystem'), 1)
    assert.ok(one.text.includes('      - /opt/my-skills'), '用户原有条目要保留')
    assert.ok(one.text.includes("      - '/opt/it''s-skills'"), '用户原有条目要保留（连同它自己的引号写法）')
    assert.ok(one.text.includes(`      - '${one.skillsDir}'`), '并入实例技能目录')
    assert.ok(one.text.includes('    watch: true'))
    assert.equal(one.text.indexOf('/opt/my-skills') < one.text.indexOf(one.skillsDir), true, '追加在原有条目之后')
    // 再跑一次不再变（目录已在列表里）
    const again = syncProfileSkills(one.home, 'web')
    assert.deepEqual(again, { ok: true, changed: false })
  } finally { rmSync(one.home, { recursive: true, force: true }) }

  // 4) 用户把这一行 disabled: true 关掉了：尊重用户，一个字节都不动
  const disabledText = ['- id: skill-filesystem', '  disabled: true', ''].join('\n')
  one = syncCase(disabledText)
  try {
    assert.deepEqual(one.result, { ok: true, changed: false, skipped: 'disabled' })
    assert.equal(one.text, disabledText)
  } finally { rmSync(one.home, { recursive: true, force: true }) }

  // 5) 模板里的 `[]` 占位：跟着 dsh 的约定注释掉占位再追加（否则 dsh 拒绝启动这个 profile）
  one = syncCase('[]\n')
  try {
    assert.equal(one.result.changed, true)
    assert.match(one.text, /^# \[\]$/m)
    assert.equal(rowCount(one.text, 'skill-filesystem'), 1)
    assert.ok(one.text.includes(`      - '${one.skillsDir}'`))
  } finally { rmSync(one.home, { recursive: true, force: true }) }

  // 6) 补丁层已经坏掉（不是条目数组）：抛错拒绝写入，原文件一个字节不动
  const brokenHome = mkdtempSync(join(tmpdir(), 'dsh-sync-broken-'))
  try {
    mkdirSync(join(brokenHome, 'profiles', 'web'), { recursive: true })
    const brokenPath = join(brokenHome, 'profiles', 'web', 'cordis.patch.yml')
    writeFileSync(brokenPath, 'foo: bar\n')
    assert.throws(() => syncProfileSkills(brokenHome, 'web'), /cordis\.patch\.yml/)
    assert.equal(readFileSync(brokenPath, 'utf8'), 'foo: bar\n', '拒绝写入时原文件不能被改坏')
  } finally { rmSync(brokenHome, { recursive: true, force: true }) }
})

test('镜像导出与导入技能：打包 home/skills/* 并安全写入目标实例', () => {
  const srcHome = mkdtempSync(join(tmpdir(), 'dsh-pack-skills-src-'))
  const dstHome = mkdtempSync(join(tmpdir(), 'dsh-pack-skills-dst-'))
  try {
    const srcDir = ensureProfileSkillsDir(srcHome, 'work')
    createSkill(srcDir, { name: 'packed-skill', description: '打包测试', content: '正文' })
    writeFileSync(join(srcDir, 'packed-skill', 'note.txt'), 'attached')
    writeFileSync(join(srcDir, 'single.md'), GOOD)
    mkdirSync(join(srcDir, '.system'), { recursive: true })
    writeFileSync(join(srcDir, '.system', 'skip.md'), 'skip')
    mkdirSync(join(srcDir, 'not-a-skill'), { recursive: true })
    writeFileSync(join(srcDir, 'not-a-skill', 'ignored.txt'), 'ignored')

    const exported = exportSkillsEntries(srcDir)
    const names = exported.map((entry) => entry.name).sort()
    assert.deepEqual(names, [
      'home/skills/packed-skill/SKILL.md',
      'home/skills/packed-skill/note.txt',
      'home/skills/single.md',
    ])

    const pack = {
      home: exported.map((entry) => ({ path: entry.name.slice('home/'.length) })),
      files: new Map(exported.map((entry) => [entry.name, entry.data])),
    }
    const dstDir = ensureProfileSkillsDir(dstHome, 'imported')
    const count = importSkillsFromPack(dstDir, pack)
    assert.equal(count, 3)
    assert.equal(readFileSync(join(dstDir, 'packed-skill', 'note.txt'), 'utf8'), 'attached')
    assert.equal(readFileSync(join(dstDir, 'single.md'), 'utf8'), GOOD)

    assert.throws(() => importSkillsFromPack(dstDir, {
      home: [{ path: 'skills/../escape.txt' }],
      files: new Map([['home/skills/../escape.txt', Buffer.from('bad')]]),
    }))
  } finally {
    rmSync(srcHome, { recursive: true, force: true })
    rmSync(dstHome, { recursive: true, force: true })
  }
})

test('内置官方技能（dshx-cli）：可按关键词发现、离线装进指定实例且不污染其他实例', () => {
  const srcRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const skillDir = resolveBuiltinSkillDir('dshx-cli', srcRoot)
  assert.ok(skillDir && existsSync(join(skillDir, 'SKILL.md')), '源码目录回退应能定位 skills/dshx-cli/SKILL.md')
  assert.equal(resolveBuiltinSkillDir('unknown-skill', srcRoot), '')

  const allItems = listBuiltinSkillMarketItems(srcRoot, '')
  assert.equal(allItems.length, 1)
  assert.equal(allItems[0].skillId, 'dshx-cli')
  assert.equal(allItems[0].source, BUILTIN_SKILL_SOURCE)
  assert.equal(allItems[0].builtin, true)
  assert.equal(listBuiltinSkillMarketItems(srcRoot, 'dshx doctor').length, 1)
  assert.equal(listBuiltinSkillMarketItems(srcRoot, '完全不相关的词xyz').length, 0)

  const home = mkdtempSync(join(tmpdir(), 'dsh-builtin-skill-'))
  try {
    const packages = prepareBuiltinSkillImport('dshx-cli', srcRoot)
    assert.equal(packages.length, 1)
    assert.equal(packages[0].name, 'dshx-cli')
    assert.equal(packages[0].issue, '')

    const workDir = ensureProfileSkillsDir(home, 'work')
    const webDir = ensureProfileSkillsDir(home, 'web')
    const res = installSkillPackages(workDir, packages, [packages[0].id])
    assert.deepEqual(res.installed, ['dshx-cli'])

    const workSkills = listSkills([{ key: 'dsh', dir: workDir }])
    const webSkills = listSkills([{ key: 'dsh', dir: webDir }])
    assert.equal(workSkills.length, 1)
    assert.equal(workSkills[0].name, 'dshx-cli')
    assert.equal(workSkills[0].frontmatterOk, true)
    assert.equal(webSkills.length, 0, '只安装到目标实例 work，不污染其他实例 web')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// 回归测试：git 的 objects/pack/*.{idx,pack,rev} 为只读属性。Electron 内置 Node 的
// fs.rmSync 不会在 EPERM 后清除只读位重试，删除镜像再重建的步骤整体失败，异常抛到
// startWithRepair，导致实例无法启动。
const READ_ONLY_SKILL = {
  '.git/objects/pack/pack-deadbeef.idx': 'idx',
  '.git/objects/pack/pack-deadbeef.pack': 'pack',
  '.git/objects/pack/pack-deadbeef.rev': 'rev',
  'SKILL.md': GOOD,
}

function writeReadOnlySkill(dir) {
  for (const [rel, body] of Object.entries(READ_ONLY_SKILL)) {
    const file = join(dir, ...rel.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
    chmodSync(file, 0o444)
  }
}

test('只读文件不挡删除：removePathSync 清掉只读位后整棵删干净', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ro-remove-'))
  try {
    const dir = join(home, 'motion-web')
    writeReadOnlySkill(dir)
    const pack = join(dir, '.git', 'objects', 'pack', 'pack-deadbeef.pack')
    assert.equal(!!(statSync(pack).mode & 0o200), false, '前提：这个文件确实没有写权限')

    removePathSync(dir)
    assert.equal(existsSync(dir), false, '只读文件必须被一起删掉，不能留下半棵目录')
  } finally {
    // 目录中仍有只读文件，清理同样使用 removePathSync；Electron 内置 Node 的 rmSync 会抛 EPERM
    removePathSync(home)
  }
})

test('实例技能目录里有只读文件时，syncProfileSkills 只写补丁、不碰技能文件', () => {
  // 回归：#172 之前这条路径要"清空镜像目录再 cpSync"，只读的 git objects/pack/* 会
  // 让 rmSync 抛 EPERM，整次启动/切换都失败。现在完全不复制，只登记 customSkillDirs。
  const home = mkdtempSync(join(tmpdir(), 'dsh-ro-sync-'))
  try {
    const sourceDir = ensureProfileSkillsDir(home, 'web')
    const sourceSkill = join(sourceDir, 'motion-web')
    writeReadOnlySkill(sourceSkill)
    const skillFile = join(sourceSkill, 'SKILL.md')
    const before = readFileSync(skillFile, 'utf8')

    assert.equal(syncProfileSkills(home, 'web').changed, true)
    assert.equal(readFileSync(skillFile, 'utf8'), before, '只读的 SKILL.md 不该被复制或改写')
    assert.equal(!!(statSync(skillFile).mode & 0o200), false)
    assert.equal(existsSync(join(home, 'skills', 'motion-web')), false, '不再往 ~/.dsh/skills 复制任何东西')
    assert.ok(readFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
      .includes(`      - '${resolve(sourceDir)}'`))
    // 再同步一次也不报错、不再改文件
    assert.deepEqual(syncProfileSkills(home, 'web'), { ok: true, changed: false })
  } finally {
    // 实例目录里仍有只读文件，清理同样使用 removePathSync；Electron 内置 Node 的 rmSync 会抛 EPERM
    removePathSync(home)
  }
})
