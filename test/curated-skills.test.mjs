import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CURATED_SKILLS_URL,
  createCuratedSkillsClient,
  parseCuratedSkillsManifest,
} from '../src/curated-skills.js'
import { BUILTIN_SKILL_SOURCE } from '../src/skills.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const MANIFEST_FILE = join(ROOT, 'docs', 'curated-skills.json')
const ICONS_SVG = readFileSync(join(ROOT, 'src', 'public', 'icons.svg'), 'utf8')

test('docs/curated-skills.json 结构完整、中英双语齐备且图标全部存在于雪碧图', () => {
  assert.equal(existsSync(MANIFEST_FILE), true, '仓库必须存在 docs/curated-skills.json')
  const raw = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8'))
  const parsed = parseCuratedSkillsManifest(raw)

  assert.ok(parsed.categories.length >= 4, '至少应有 4 个分类')
  assert.ok(parsed.skills.length >= 10, '应收录一批精选技能')

  // 首条应为 DSH-X 官方内置 dshx-cli
  const builtin = parsed.skills.find((item) => item.skillId === 'dshx-cli')
  assert.ok(builtin, '精选清单应包含 dshx-cli')
  assert.equal(builtin.source, BUILTIN_SKILL_SOURCE)
  assert.equal(builtin.builtin, true)

  for (const cat of parsed.categories) {
    assert.ok(cat.zh && cat.en, `分类 ${cat.id} 必须同时具备中英文标题`)
    if (cat.icon) assert.ok(ICONS_SVG.includes(`id="${cat.icon}"`), `分类图标 ${cat.icon} 必须存在于 icons.svg`)
  }
  for (const skill of parsed.skills) {
    assert.ok(skill.title && skill.titleEn, `技能 ${skill.skillId} 必须具备中英文标题`)
    assert.ok(skill.description && skill.descriptionEn, `技能 ${skill.skillId} 必须具备中英文简介`)
    assert.ok(skill.pageUrl?.startsWith('https://'), `技能 ${skill.skillId} 的 pageUrl 必须是 https`)
    if (!skill.builtin) {
      assert.ok(skill.ref, `GitHub 精选技能 ${skill.skillId} 应注明 ref 以免安装时触发 GitHub API 限流`)
    }
    if (skill.icon && skill.icon.startsWith('lucide-')) {
      assert.ok(ICONS_SVG.includes(`id="${skill.icon}"`), `技能图标 ${skill.icon} 必须存在于 icons.svg`)
    }
  }
})

test('parseCuratedSkillsManifest 过滤非法来源、非 HTTPS 外链与越界 ID', () => {
  assert.throws(() => parseCuratedSkillsManifest(null), /格式无效/)
  const parsed = parseCuratedSkillsManifest({
    version: 1,
    updatedAt: '2026-12-09',
    categories: [{ id: 'eng', zh: '工程', en: 'Eng', tone: 'indigo' }],
    skills: [
      { skillId: '../evil', source: 'obra/superpowers', category: 'eng', title: 'bad' },
      { skillId: 'bad-src', source: 'http://evil.example/repo', category: 'eng', title: 'bad' },
      { skillId: 'unknown-cat', source: 'obra/superpowers', category: 'missing', title: 'bad' },
      {
        skillId: 'good-skill',
        source: 'obra/superpowers',
        ref: 'main',
        category: 'eng',
        title: '好技能',
        titleEn: 'Good Skill',
        description: '说明',
        descriptionEn: 'Desc',
        pageUrl: 'javascript:alert(1)',
        icon: 'lucide-code-xml',
      },
    ],
  })
  assert.equal(parsed.skills.length, 1)
  assert.equal(parsed.skills[0].skillId, 'good-skill')
  assert.equal(parsed.skills[0].pageUrl, 'https://github.com/obra/superpowers', '非法 pageUrl 自动回退到安全 sourceUrl')
})

test('createCuratedSkillsClient：多镜像回退、TTL 缓存、刷新、磁盘缓存与本地兜底', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-curated-skills-'))
  const cacheFile = join(dir, 'curated-skills-cache.json')
  const sample = {
    version: 1,
    updatedAt: '2026-12-09',
    categories: [{ id: 'dshx', zh: '官方', en: 'Official', tone: 'blue' }],
    skills: [{
      skillId: 'dshx-cli',
      source: 'dsh-x/builtin',
      category: 'dshx',
      title: 'dshx CLI',
      titleEn: 'dshx CLI',
      description: '控制面',
      descriptionEn: 'Control plane',
    }],
  }
  try {
    let clock = 1_700_000_000_000
    let attempts = 0
    const client = createCuratedSkillsClient({
      url: CURATED_SKILLS_URL,
      cacheFile,
      fallbackFiles: [],
      getUpdateSource: () => 'mirror',
      now: () => clock,
      fetchFn: async (candidate) => {
        attempts += 1
        // 模拟第一个镜像失败、第二个成功
        if (attempts === 1) throw new Error('mirror timeout')
        assert.ok(candidate.includes('docs/curated-skills.json'))
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(Buffer.byteLength(JSON.stringify(sample))) }),
          text: async () => JSON.stringify(sample),
        }
      },
    })

    // 1. 首次拉取：镜像回退成功并落盘缓存
    const first = await client.load()
    assert.equal(first.curated.length, 1)
    assert.equal(first.curatedError, '')
    assert.equal(existsSync(cacheFile), true)
    const afterFirstAttempts = attempts

    // 2. TTL 内再次加载直接走内存缓存，不再请求网络
    clock += 60_000
    const second = await client.load()
    assert.equal(second.curated.length, 1)
    assert.equal(attempts, afterFirstAttempts)

    // 3. 网络全挂时，新实例优先读磁盘缓存
    const offlineClient = createCuratedSkillsClient({
      url: CURATED_SKILLS_URL,
      cacheFile,
      fallbackFiles: [],
      fetchFn: async () => { throw new Error('network down') },
    })
    const fromDisk = await offlineClient.load()
    assert.equal(fromDisk.curatedSource, 'cache')
    assert.equal(fromDisk.curated.length, 1)

    // 4. 无磁盘缓存且网络全挂时，回退到本地兜底 docs/curated-skills.json
    const fallbackClient = createCuratedSkillsClient({
      url: CURATED_SKILLS_URL,
      cacheFile: join(dir, 'nonexistent.json'),
      fallbackFiles: [MANIFEST_FILE],
      fetchFn: async () => { throw new Error('network down') },
    })
    const fromLocal = await fallbackClient.load()
    assert.equal(fromLocal.curatedSource, 'local')
    assert.equal(fromLocal.curatedError, '')
    assert.ok(fromLocal.curated.length >= 10)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
