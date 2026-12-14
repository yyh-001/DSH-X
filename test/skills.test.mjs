import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

test('按实例隔离技能：web 首次继承全局技能并跳过 .system，非 web 从空目录起步', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-skills-'))
  try {
    mkdirSync(join(home, 'skills', '.system'), { recursive: true })
    writeFileSync(join(home, 'skills', '.system', 'builtin.md'), 'builtin')
    mkdirSync(join(home, 'skills', 'alpha'), { recursive: true })
    writeFileSync(join(home, 'skills', 'alpha', 'SKILL.md'), GOOD)
    writeFileSync(join(home, 'skills', 'solo.md'), GOOD)

    const webDir = ensureProfileSkillsDir(home, 'web')
    assert.equal(webDir, profileSkillsDir(home, 'web'))
    assert.equal(existsSync(join(webDir, 'alpha', 'SKILL.md')), true)
    assert.equal(existsSync(join(webDir, 'solo.md')), true)
    assert.equal(existsSync(join(webDir, '.system')), false)

    const workDir = ensureProfileSkillsDir(home, 'work')
    assert.equal(workDir, profileSkillsDir(home, 'work'))
    assert.equal(existsSync(join(workDir, 'alpha')), false)
    assert.equal(skillRoots(home, 'work')[0].dir, workDir)
    assert.equal(skillRoots(home)[0].dir, join(home, 'skills'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('切换或启动实例同步技能：先保住未迁移的 web 技能，再同步目标实例且保留 .system', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-sync-skills-'))
  try {
    mkdirSync(join(home, 'skills', '.system'), { recursive: true })
    writeFileSync(join(home, 'skills', '.system', 'keep.txt'), 'keep')
    mkdirSync(join(home, 'skills', 'legacy-web'), { recursive: true })
    writeFileSync(join(home, 'skills', 'legacy-web', 'SKILL.md'), GOOD)

    const workDir = ensureProfileSkillsDir(home, 'work')
    createSkill(workDir, { name: 'work-only', description: '工作', content: '工作技能' })

    syncProfileSkills(home, 'work')
    assert.equal(existsSync(join(profileSkillsDir(home, 'web'), 'legacy-web', 'SKILL.md')), true, '未迁移的 web 技能不能丢失')
    assert.equal(readFileSync(join(home, 'skills', '.system', 'keep.txt'), 'utf8'), 'keep')
    assert.equal(existsSync(join(home, 'skills', 'legacy-web')), false)
    assert.equal(existsSync(join(home, 'skills', 'work-only', 'SKILL.md')), true)

    syncProfileSkills(home, 'web')
    assert.equal(existsSync(join(home, 'skills', 'legacy-web', 'SKILL.md')), true)
    assert.equal(existsSync(join(home, 'skills', 'work-only')), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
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

test('同步技能时镜像里带只读文件也照常铺好，不留残缺副本', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ro-sync-'))
  try {
    const sourceDir = ensureProfileSkillsDir(home, 'web')
    const sourceSkill = join(sourceDir, 'motion-web')
    writeReadOnlySkill(sourceSkill)

    syncProfileSkills(home, 'web')
    const mirrored = join(home, 'skills', 'motion-web')
    assert.equal(existsSync(join(mirrored, 'SKILL.md')), true)
    assert.equal(readFileSync(join(mirrored, '.git', 'objects', 'pack', 'pack-deadbeef.pack'), 'utf8'), 'pack')

    // 第二次同步需先删除上一份（含只读文件）再写入，否则每次都会中断。
    // 源目录的 SKILL.md 同为只读属性，改写前需先恢复写权限，cpSync 会把属性一并复制。
    chmodSync(join(sourceSkill, 'SKILL.md'), 0o666)
    writeFileSync(join(sourceSkill, 'SKILL.md'), GOOD.replace('干点什么', '改过的'))
    syncProfileSkills(home, 'web')
    assert.match(readFileSync(join(mirrored, 'SKILL.md'), 'utf8'), /改过的/)
  } finally {
    removePathSync(home)
  }
})
