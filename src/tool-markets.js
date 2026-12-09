/**
 * MCP 与技能市场检索客户端，服务实例详情弹窗的 MCP / 技能「精选与在线市场」页签。
 *
 * 保持零第三方依赖，所有外网请求经 `netFetch`（遵循系统/手动代理，见 proxy.js）：
 * - MCP 精选：内置常用服务端预设（filesystem / fetch / context7 / playwright / github 等）
 * - MCP 市场：Official MCP Registry（registry.modelcontextprotocol.io/v0.1/servers，免鉴权）
 * - 技能市场：skills.sh 排行榜与搜索接口（all-time 分页 + /api/search）
 * - OpenAI 精选：GitHub `openai/skills` 仓库 `skills/.curated` 目录
 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { curatedUrlCandidates } from './curated-plugins.js'
import { netFetch } from './proxy.js'
import { extractGitHubOwnerFromUrl, githubAvatarUrl } from './plugin-market.js'
import { DEFAULT_UPDATE_SOURCE } from './settings.js'
import { BUILTIN_SKILL_SOURCE, listBuiltinSkillMarketItems, resolveBuiltinSkillDir } from './skills.js'

const DEFAULT_TTL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 10_000
const RAW_META_TIMEOUT_MS = 2_500
const SKILL_DETAIL_TIMEOUT_MS = 6_000
const SKILL_DETAIL_MAX_BYTES = 128 * 1024
const SKILL_DETAIL_CACHE_MAX = 200
const MAX_JSON_BYTES = 8 * 1024 * 1024
const DATA_ICON_RE = /^data:image\/(?:svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u
const DEFAULT_BASE_DIR = fileURLToPath(new URL('..', import.meta.url))
const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?$/u
const GITHUB_REPO_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/u
const GITHUB_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u

export const MCP_REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers'
export const SKILLS_SH_BASE_URL = 'https://skills.sh'
export const OPENAI_CURATED_API_URL = 'https://api.github.com/repos/openai/skills/contents/skills/.curated'
export const OPENAI_CURATED_RAW_BASE = 'https://raw.githubusercontent.com/openai/skills/main/skills/.curated'

export const CURATED_MCP_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'dev-docs', zh: '开发与文档', en: 'Development & Docs', icon: 'lucide-code-xml', tone: 'blue' }),
  Object.freeze({ id: 'browser', zh: '浏览器与自动化', en: 'Browser & Automation', icon: 'lucide-globe', tone: 'cyan' }),
  Object.freeze({ id: 'search-web', zh: '搜索与网页抓取', en: 'Search & Web', icon: 'lucide-search', tone: 'emerald' }),
  Object.freeze({ id: 'reasoning-files', zh: '思维、记忆与文档', en: 'Reasoning, Memory & Files', icon: 'lucide-book-open', tone: 'purple' }),
  Object.freeze({ id: 'collab-db', zh: '协作与数据库', en: 'Collaboration & Databases', icon: 'lucide-server', tone: 'amber' }),
])

function buildCuratedMcpEntry(raw) {
  const repo = String(raw.repo || raw.homepage || '').trim()
  const homepage = String(raw.homepage || repo).trim()
  const icon = raw.icon || githubAvatarUrl(extractGitHubOwnerFromUrl(repo || homepage))
  const envList = Array.isArray(raw.env) ? raw.env : []
  const envHints = envList.map((item) => ({
    name: item.key,
    description: item.label || item.key,
    descriptionEn: item.labelEn || item.label || item.key,
    isRequired: Boolean(item.required),
    isSecret: Boolean(item.secret ?? item.required),
    placeholder: item.placeholder || '',
    hint: item.hint || '',
    hintEn: item.hintEn || item.hint || '',
  }))
  const installEnv = {}
  if (raw.transport !== 'streamable-http') {
    for (const item of envList) {
      if (item.required) installEnv[item.key] = ''
    }
  }
  const installConfig = raw.transport === 'streamable-http'
    ? {
        name: raw.name,
        transport: 'streamable-http',
        url: raw.url || '',
        headers: raw.headers ? { ...raw.headers } : {},
      }
    : {
        name: raw.name,
        transport: 'stdio',
        command: raw.command || '',
        args: Array.isArray(raw.args) ? [...raw.args] : [],
        env: installEnv,
      }
  return {
    id: raw.id,
    name: raw.name,
    displayName: raw.displayName,
    displayNameEn: raw.displayNameEn,
    title: { zh: raw.displayName, en: raw.displayNameEn },
    summary: raw.summary,
    summaryEn: raw.summaryEn,
    description: raw.description,
    descriptionEn: raw.descriptionEn,
    category: raw.category,
    badge: raw.badge,
    badgeEn: raw.badgeEn,
    stars: raw.stars,
    starsEn: raw.starsEn || raw.stars,
    repo,
    homepage,
    icon,
    packageName: raw.packageName || (raw.transport === 'streamable-http' ? raw.url : ''),
    transport: raw.transport,
    command: raw.command || '',
    args: Array.isArray(raw.args) ? [...raw.args] : [],
    url: raw.url || '',
    headers: raw.headers ? { ...raw.headers } : {},
    env: envList,
    envHints,
    toolsPreview: Array.isArray(raw.toolsPreview) ? [...raw.toolsPreview] : [],
    toolsPreviewEn: Array.isArray(raw.toolsPreviewEn) ? [...raw.toolsPreviewEn] : [],
    requires: raw.requires || '无',
    requiresEn: raw.requiresEn || (raw.requires === '无' ? 'None' : (raw.requires || 'None')),
    needsConfig: Boolean(raw.needsConfig),
    ...(raw.configHint ? { configHint: raw.configHint } : {}),
    installConfig,
  }
}

export const CURATED_MCP_SERVERS = [
  buildCuratedMcpEntry({
    id: 'curated/context7',
    name: 'context7',
    displayName: 'Context7 实时文档',
    displayNameEn: 'Context7 Docs',
    category: 'dev-docs',
    badge: '推荐',
    badgeEn: 'Recommended',
    summary: '按版本实时检索开源库官方文档与代码示例，告别模型幻觉与过时 API。',
    summaryEn: 'Fetch up-to-date, version-specific docs and code examples for open-source libraries.',
    description: 'Upstash 开源的高星实时文档 MCP。写代码前自动解析库 ID 并拉取对应版本的最新官方文档与用法片段，免 Key 即可开箱使用（可选配置 CONTEXT7_API_KEY 提升额度与访问私有文档）。',
    descriptionEn: 'Upstash open-source real-time documentation MCP. Resolves library IDs and fetches version-accurate docs and code examples out of the box, with optional CONTEXT7_API_KEY for higher rate limits and private docs.',
    repo: 'https://github.com/upstash/context7',
    stars: '64k+',
    packageName: '@upstash/context7-mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
    env: [
      {
        key: 'CONTEXT7_API_KEY',
        label: 'Context7 API Key（可选）',
        labelEn: 'Context7 API Key (Optional)',
        required: false,
        secret: true,
        placeholder: 'ctx7sk-...',
        hint: '留空可直接使用；在 context7.com/dashboard 免费申请可获更高限额',
        hintEn: 'Leave blank to use directly; get a free key at context7.com/dashboard for higher limits.',
      },
    ],
    toolsPreview: [
      'resolve-library-id：匹配开源库唯一 ID',
      'query-docs / get-library-docs：拉取指定版本官方文档与代码示例',
    ],
    toolsPreviewEn: [
      'resolve-library-id: Match the canonical library ID',
      'query-docs / get-library-docs: Fetch version-specific official docs and snippets',
    ],
    requires: 'node',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/deepwiki',
    name: 'deepwiki',
    displayName: 'DeepWiki 仓库文档',
    displayNameEn: 'DeepWiki Docs',
    category: 'dev-docs',
    badge: '免配置',
    badgeEn: 'Zero-Config',
    summary: '远程免部署查询任意公开 GitHub 仓库的架构文档与源码问答。',
    summaryEn: 'Query architecture docs and source-level Q&A for any public GitHub repo remotely.',
    description: 'Cognition（Devin 团队）托管的免费公开远程 MCP，采用 Streamable HTTP 协议，无需本机安装 Node/Python 也不用 API Key，让 AI 直接查阅热门开源仓库的架构剖析与实现细节。',
    descriptionEn: 'Free public remote MCP hosted by Cognition (the Devin team) over Streamable HTTP. Needs no local Node/Python runtime or API key to explore architecture docs and ask questions about public repositories.',
    repo: 'https://deepwiki.com',
    icon: githubAvatarUrl('CognitionAI'),
    stars: 'Cognition 官方托管',
    starsEn: 'Hosted by Cognition',
    packageName: 'https://mcp.deepwiki.com/mcp',
    transport: 'streamable-http',
    url: 'https://mcp.deepwiki.com/mcp',
    env: [],
    toolsPreview: [
      'read_wiki_structure：获取仓库文档目录',
      'read_wiki_contents：读取模块架构文档',
      'ask_question：针对任意公开仓库源码提问',
    ],
    toolsPreviewEn: [
      'read_wiki_structure: List documentation topics for a repository',
      'read_wiki_contents: Read architecture documentation pages',
      'ask_question: Ask grounded questions against public repo source code',
    ],
    requires: '无',
    requiresEn: 'None',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/repomix',
    name: 'repomix',
    displayName: 'Repomix 代码库打包',
    displayNameEn: 'Repomix Codebase Packer',
    category: 'dev-docs',
    badge: '免配置',
    badgeEn: 'Zero-Config',
    summary: '一键将本地项目或远程 GitHub 仓库打包为 AI 友好上下文并统计 Token。',
    summaryEn: 'Pack local projects or remote GitHub repos into AI-friendly context with token counts.',
    description: '自动遵守 .gitignore、剥离敏感密钥并智能压缩代码结构，支持在对话中按需打包分析本地目录或远程开源仓库，极适合接手陌生项目与全仓架构审查。',
    descriptionEn: 'Respects .gitignore, strips secrets, and compresses code structure on demand for local folders or remote GitHub repos—ideal for onboarding and whole-repo architecture reviews.',
    repo: 'https://github.com/yamadashy/repomix',
    stars: '27k+',
    packageName: 'repomix',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'repomix', '--mcp'],
    env: [],
    toolsPreview: [
      'pack_codebase：打包本地代码库并统计 Token',
      'pack_remote_repository：直接打包分析远程 GitHub 仓库',
      'grep_repomix_output：检索打包结果',
    ],
    toolsPreviewEn: [
      'pack_codebase: Pack a local codebase with token metrics',
      'pack_remote_repository: Pack and analyze a remote GitHub repo directly',
      'grep_repomix_output: Search inside packed output',
    ],
    requires: 'node',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/git',
    name: 'git',
    displayName: 'Git 仓库工具',
    displayNameEn: 'Git Repository',
    category: 'dev-docs',
    badge: '官方',
    badgeEn: 'Official',
    summary: '安全读取、检索与操作本地 Git 仓库历史、分支与差异。',
    summaryEn: 'Safely inspect, search, and operate on local Git history, branches, and diffs.',
    description: 'MCP 官方参考实现，让模型以结构化工具查看 git status/diff/log、追踪提交记录、切换分支与辅助代码审查，无需拼接复杂 Shell 命令。',
    descriptionEn: 'Official MCP reference server exposing structured tools for git status, diffs, logs, branches, and commits without brittle shell command assembly.',
    repo: 'https://github.com/modelcontextprotocol/servers/tree/main/src/git',
    stars: '92k+（官方合集）',
    starsEn: '92k+ (Official Monorepo)',
    packageName: 'mcp-server-git',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-git'],
    env: [],
    toolsPreview: [
      'git_status / git_diff：检查工作区与暂存区变更',
      'git_log / git_show：查看提交历史与详情',
      'git_branch / git_checkout / git_commit：分支与提交管理',
    ],
    toolsPreviewEn: [
      'git_status / git_diff: Inspect working tree and staged changes',
      'git_log / git_show: Browse commit history and commit details',
      'git_branch / git_checkout / git_commit: Manage branches and commits',
    ],
    requires: 'uv',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/chrome-devtools',
    name: 'chrome-devtools',
    displayName: 'Chrome DevTools 调试',
    displayNameEn: 'Chrome DevTools MCP',
    category: 'browser',
    badge: '官方',
    badgeEn: 'Official',
    summary: 'Google Chrome 团队官方出品，让 AI 直连 DevTools 调试页面、网络与性能。',
    summaryEn: 'Official Chrome team MCP connecting AI directly to DevTools for DOM, network, and performance debugging.',
    description: '基于 CDP/Puppeteer 操控真实 Chrome 浏览器，不仅能点击填表截图，还能读取 Console 报错、抓包分析 Network 请求、录制 Performance Trace 与内存快照，前端排障利器。',
    descriptionEn: 'Drives a real Chrome browser via CDP/Puppeteer to interact with pages, inspect console errors, trace network traffic, and record performance profiles for frontend debugging.',
    repo: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
    stars: '61k+',
    packageName: 'chrome-devtools-mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'chrome-devtools-mcp@latest'],
    env: [],
    toolsPreview: [
      '页面交互与脚本执行（click / fill / evaluate_script）',
      '实时诊断（console 日志、network 请求与响应分析）',
      '性能剖析与设备模拟（Performance Trace、Lighthouse、视口模拟）',
    ],
    toolsPreviewEn: [
      'Page interaction and script evaluation (click / fill / evaluate_script)',
      'Live diagnostics (console logs, network requests and responses)',
      'Performance tracing and device emulation (Performance Trace, Lighthouse, viewport)',
    ],
    requires: 'node',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/playwright',
    name: 'playwright',
    displayName: 'Playwright 浏览器自动化',
    displayNameEn: 'Playwright MCP',
    category: 'browser',
    badge: '官方',
    badgeEn: 'Official',
    summary: '微软官方浏览器自动化 MCP，基于无障碍树精准交互，免视觉模型也能稳跑。',
    summaryEn: 'Official Microsoft browser automation MCP powered by accessibility snapshots.',
    description: '支持 Chromium/Firefox/WebKit 跨浏览器自动化，通过结构化 Accessibility Snapshot 定位元素，比纯截图点击更快更稳，适合 E2E 验收、网页表单操作与界面回归检查。',
    descriptionEn: 'Cross-browser automation for Chromium, Firefox, and WebKit using structured accessibility snapshots—faster and more deterministic than pixel clicking for E2E verification and UI workflows.',
    repo: 'https://github.com/microsoft/playwright-mcp',
    stars: '40k+',
    packageName: '@playwright/mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    env: [],
    toolsPreview: [
      'browser_snapshot：获取页面无障碍结构树',
      'browser_navigate / browser_click / browser_fill_form：全流程页面交互',
      'browser_take_screenshot / browser_console_messages / browser_network_requests',
    ],
    toolsPreviewEn: [
      'browser_snapshot: Capture structured accessibility tree',
      'browser_navigate / browser_click / browser_fill_form: Full page interaction',
      'browser_take_screenshot / browser_console_messages / browser_network_requests',
    ],
    requires: 'node',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/fetch',
    name: 'fetch',
    displayName: 'Fetch 网页抓取',
    displayNameEn: 'Fetch Web Content',
    category: 'search-web',
    badge: '官方',
    badgeEn: 'Official',
    summary: '抓取指定网页正文并自动清洗为精简 Markdown，零密钥开箱即用。',
    summaryEn: 'Fetch web pages and convert HTML into clean Markdown without credentials.',
    description: 'MCP 官方参考实现，直接请求目标 URL 并将 HTML 转换为高信噪比 Markdown，支持分段读取长文档，适合快速查阅技术博客、API 文档与公告页。',
    descriptionEn: 'Official MCP reference server that fetches URLs and extracts clean Markdown with chunked pagination for long technical docs and articles.',
    repo: 'https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
    stars: '92k+（官方合集）',
    starsEn: '92k+ (Official Monorepo)',
    packageName: 'mcp-server-fetch',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    env: [],
    toolsPreview: [
      'fetch：抓取网页并转 Markdown，支持 max_length / start_index 分段读取',
    ],
    toolsPreviewEn: [
      'fetch: Fetch web pages as Markdown with max_length / start_index pagination',
    ],
    requires: 'uv',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/firecrawl',
    name: 'firecrawl',
    displayName: 'Firecrawl 网页爬取',
    displayNameEn: 'Firecrawl MCP',
    category: 'search-web',
    badge: '推荐',
    badgeEn: 'Recommended',
    summary: '动态渲染网页抓取、整站爬取、站点映射与联网搜索一站搞定。',
    summaryEn: 'Dynamic JS-rendered scraping, site crawling, URL mapping, and web search in one MCP.',
    description: 'Firecrawl 官方 MCP，能处理 SPA/JS 动态渲染与复杂反爬页面，输出干净 Markdown 或按 Schema 抽取结构化 JSON，支持云端 API Key 或自托管端点。',
    descriptionEn: 'Official Firecrawl MCP handling JS-rendered SPAs and complex pages, returning clean Markdown or schema-guided JSON with support for cloud API keys or self-hosted instances.',
    repo: 'https://github.com/firecrawl/firecrawl-mcp-server',
    stars: '8k+（主仓 100k+）',
    starsEn: '8k+ (100k+ main repo)',
    packageName: 'firecrawl-mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'firecrawl-mcp'],
    env: [
      {
        key: 'FIRECRAWL_API_KEY',
        label: 'Firecrawl API Key',
        labelEn: 'Firecrawl API Key',
        required: true,
        secret: true,
        placeholder: 'fc-...',
        hint: '在 firecrawl.dev 控制台生成免费额度 API Key',
        hintEn: 'Generate a free-tier API key from the firecrawl.dev dashboard.',
      },
    ],
    toolsPreview: [
      'firecrawl_scrape：动态渲染抓单页转 Markdown/JSON',
      'firecrawl_search：实时联网搜索并提取正文',
      'firecrawl_map / firecrawl_crawl：整站 URL 映射与深度爬取',
    ],
    toolsPreviewEn: [
      'firecrawl_scrape: Scrape JS-rendered pages into Markdown or JSON',
      'firecrawl_search: Search the live web and extract clean page content',
      'firecrawl_map / firecrawl_crawl: Map site URLs and crawl full sites',
    ],
    requires: 'node',
    needsConfig: true,
    configHint: {
      zh: '请填写 FIRECRAWL_API_KEY 环境变量（在 firecrawl.dev 控制台获取）。',
      en: 'Fill in FIRECRAWL_API_KEY from the firecrawl.dev dashboard before saving.',
    },
  }),
  buildCuratedMcpEntry({
    id: 'curated/tavily',
    name: 'tavily',
    displayName: 'Tavily AI 联网搜索',
    displayNameEn: 'Tavily AI Search',
    category: 'search-web',
    badge: '推荐',
    badgeEn: 'Recommended',
    summary: '专为 AI Agent 优化的实时联网搜索与网页正文提取引擎。',
    summaryEn: 'Real-time web search and content extraction engine built specifically for AI agents.',
    description: 'Tavily 官方 MCP，返回高信噪比、去噪后的实时搜索结果与正文摘要，每月含免费额度，适合行业调研、资讯核实与最新技术资料检索。',
    descriptionEn: 'Official Tavily MCP delivering high-signal, denoised live search results and extracted excerpts with a monthly free tier—ideal for research and fact-checking.',
    repo: 'https://github.com/tavily-ai/tavily-mcp',
    stars: '2.5k+',
    packageName: 'tavily-mcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'tavily-mcp@latest'],
    env: [
      {
        key: 'TAVILY_API_KEY',
        label: 'Tavily API Key',
        labelEn: 'Tavily API Key',
        required: true,
        secret: true,
        placeholder: 'tvly-...',
        hint: '在 app.tavily.com 注册获取每月免费搜索额度 API Key',
        hintEn: 'Sign up at app.tavily.com for a monthly free search quota API key.',
      },
    ],
    toolsPreview: [
      'tavily-search：实时 AI 语义搜索',
      'tavily-extract：批量提取网页正文',
      'tavily-map / tavily-crawl：站点探索与抓取',
    ],
    toolsPreviewEn: [
      'tavily-search: Real-time AI semantic web search',
      'tavily-extract: Batch extract clean web page contents',
      'tavily-map / tavily-crawl: Explore and crawl websites',
    ],
    requires: 'node',
    needsConfig: true,
    configHint: {
      zh: '请填写 TAVILY_API_KEY 环境变量（在 app.tavily.com 获取）。',
      en: 'Fill in TAVILY_API_KEY from app.tavily.com before saving.',
    },
  }),
  buildCuratedMcpEntry({
    id: 'curated/sequential-thinking',
    name: 'sequential-thinking',
    displayName: 'Sequential Thinking 分步推理',
    displayNameEn: 'Sequential Thinking',
    category: 'reasoning-files',
    badge: '官方',
    badgeEn: 'Official',
    summary: '结构化分步推理工具，支持动态增减思路、分支探索与假设回溯。',
    summaryEn: 'Structured step-by-step reasoning with dynamic thought revision and branching.',
    description: 'MCP 官方参考实现，引导模型在面对复杂架构设计、疑难根因排查与多约束决策时按步骤显式拆解、质疑与修订结论，减少跳步与遗漏。',
    descriptionEn: 'Official MCP reference server helping models decompose complex designs, debug tricky root causes, and revise hypotheses step by step with explicit branching.',
    repo: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking',
    stars: '92k+（官方合集）',
    starsEn: '92k+ (Official Monorepo)',
    packageName: '@modelcontextprotocol/server-sequential-thinking',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    env: [],
    toolsPreview: [
      'sequentialthinking：分步推演、动态调整思考步数、分支对比与回溯修订',
    ],
    toolsPreviewEn: [
      'sequentialthinking: Stepwise reasoning with dynamic step counts, branching, and revision',
    ],
    requires: 'node',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/memory',
    name: 'memory',
    displayName: 'Memory 知识图谱记忆',
    displayNameEn: 'Knowledge Graph Memory',
    category: 'reasoning-files',
    badge: '官方',
    badgeEn: 'Official',
    summary: '基于本地持久化知识图谱的跨会话长期记忆系统。',
    summaryEn: 'Persistent local knowledge graph for cross-session long-term memory.',
    description: 'MCP 官方参考实现，将用户偏好、项目背景与关键实体/关系持久化为本地 JSONL 知识图谱，跨会话持续检索调用；建议通过 MEMORY_FILE_PATH 固定绝对路径避免缓存清理丢失。',
    descriptionEn: 'Official MCP reference server storing user preferences, project facts, and entity relations in a local JSONL knowledge graph across sessions. Set MEMORY_FILE_PATH to pin storage outside npx cache.',
    repo: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
    stars: '92k+（官方合集）',
    starsEn: '92k+ (Official Monorepo)',
    packageName: '@modelcontextprotocol/server-memory',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    env: [
      {
        key: 'MEMORY_FILE_PATH',
        label: '记忆文件路径（可选）',
        labelEn: 'Memory File Path (Optional)',
        required: false,
        secret: false,
        placeholder: '例如 C:/Users/you/.dsh/memory.jsonl',
        hint: '可选填绝对路径固定图谱文件，避免 npx 缓存清理后丢失',
        hintEn: 'Optional absolute path to keep the graph file safe from npx cache cleanups.',
      },
    ],
    toolsPreview: [
      'create_entities / create_relations / add_observations：构建实体关系图谱',
      'search_nodes / open_nodes / read_graph：跨会话检索记忆',
    ],
    toolsPreviewEn: [
      'create_entities / create_relations / add_observations: Build an entity-relation graph',
      'search_nodes / open_nodes / read_graph: Recall memories across sessions',
    ],
    requires: 'node',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/markitdown',
    name: 'markitdown',
    displayName: 'MarkItDown 万能文档解析',
    displayNameEn: 'MarkItDown Converter',
    category: 'reasoning-files',
    badge: '官方',
    badgeEn: 'Official',
    summary: '微软官方万能文档解析 MCP，把 PDF/Word/PPT/Excel/网页一键转为 Markdown。',
    summaryEn: 'Official Microsoft document converter MCP turning PDF, Office docs, and HTML into Markdown.',
    description: '来自微软高星开源项目 microsoft/markitdown 的官方 MCP 服务器，免 API Key 在本地即可把常见办公文档、PDF、HTML 与 URI 转为结构清晰的 Markdown 供模型阅读。',
    descriptionEn: 'Official MCP server from microsoft/markitdown that converts PDF, DOCX, PPTX, XLSX, HTML, and URIs into structured Markdown locally without an API key.',
    repo: 'https://github.com/microsoft/markitdown/tree/main/packages/markitdown-mcp',
    stars: '微软官方高星',
    starsEn: 'Official Microsoft Starred',
    packageName: 'markitdown-mcp',
    transport: 'stdio',
    command: 'uvx',
    args: ['markitdown-mcp'],
    env: [],
    toolsPreview: [
      'convert_to_markdown：支持 file:// 与 http(s):// 的 PDF/DOCX/PPTX/XLSX/HTML 一键转 Markdown',
    ],
    toolsPreviewEn: [
      'convert_to_markdown: Convert PDF, DOCX, PPTX, XLSX, and HTML from file:// or http(s):// to Markdown',
    ],
    requires: 'uv',
    needsConfig: false,
  }),
  buildCuratedMcpEntry({
    id: 'curated/filesystem',
    name: 'filesystem',
    displayName: 'Filesystem 本地目录',
    displayNameEn: 'Local Filesystem',
    category: 'reasoning-files',
    badge: '官方',
    badgeEn: 'Official',
    summary: '按白名单目录授权安全读写、搜索与局部编辑本地文件。',
    summaryEn: 'Safely read, edit, and search local files restricted to allowlisted directories.',
    description: 'MCP 官方参考实现，严格限制 AI 只能在授权目录列表内读写与检索文件，避免越权访问系统目录；安装前请把启动命令末尾路径改为你的工作目录。',
    descriptionEn: 'Official MCP reference server restricting file reads, edits, and searches to explicitly allowlisted directories. Replace the trailing path argument with your workspace directory before saving.',
    repo: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
    stars: '92k+（官方合集）',
    starsEn: '92k+ (Official Monorepo)',
    packageName: '@modelcontextprotocol/server-filesystem',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:/Users/Public'],
    env: [],
    toolsPreview: [
      'read_file / write_file / edit_file：沙箱内安全读写与局部替换',
      'directory_tree / search_files：目录树与文件搜索',
      'list_allowed_directories：白名单边界校验',
    ],
    toolsPreviewEn: [
      'read_file / write_file / edit_file: Sandboxed file reads, writes, and targeted edits',
      'directory_tree / search_files: Directory trees and file search',
      'list_allowed_directories: Verify allowlisted root boundaries',
    ],
    requires: 'node',
    needsConfig: true,
    configHint: {
      zh: '请在参数列表末尾将路径替换为你允许访问的本地目录。',
      en: 'Replace the trailing argument with the local directory path to expose.',
    },
  }),
  buildCuratedMcpEntry({
    id: 'curated/github',
    name: 'github',
    displayName: 'GitHub 官方远程 MCP',
    displayNameEn: 'GitHub Official MCP',
    category: 'collab-db',
    badge: '官方',
    badgeEn: 'Official',
    summary: 'GitHub 官方远程 MCP：跨仓代码搜索、Issue/PR 协作与 Actions 日志排障。',
    summaryEn: 'Official hosted GitHub MCP for cross-repo code search, Issue/PR workflows, and Actions logs.',
    description: '采用 GitHub 官方托管的 Streamable HTTP 端点（取代已归档的 npm 旧包且免装 Docker），配置个人访问令牌（PAT）请求头即可读写 Issue、审查 PR、检索代码与排查 CI 失败日志。',
    descriptionEn: 'Uses GitHub’s officially hosted Streamable HTTP endpoint (no Docker or archived npm package required). Provide a Personal Access Token header to search code, manage Issues/PRs, and debug CI runs.',
    repo: 'https://github.com/github/github-mcp-server',
    stars: '34k+',
    packageName: 'https://api.githubcopilot.com/mcp/',
    transport: 'streamable-http',
    url: 'https://api.githubcopilot.com/mcp/',
    headers: { Authorization: 'Bearer ' },
    env: [
      {
        key: 'Authorization',
        label: 'Authorization 请求头（Bearer + GitHub PAT）',
        labelEn: 'Authorization Header (Bearer + GitHub PAT)',
        required: true,
        secret: true,
        placeholder: 'Bearer ghp_...',
        hint: '在 github.com/settings/tokens 创建 Fine-grained PAT，填在请求头 Authorization 字段',
        hintEn: 'Create a Fine-grained PAT at github.com/settings/tokens and set it in the Authorization header.',
      },
    ],
    toolsPreview: [
      'search_code / get_file_contents：跨仓库代码检索与阅读',
      'list_issues / create_issue / create_pull_request：Issue 与 PR 协作',
      'list_workflow_runs / get_job_logs：CI/CD 排障',
    ],
    toolsPreviewEn: [
      'search_code / get_file_contents: Search and read code across repositories',
      'list_issues / create_issue / create_pull_request: Issue and PR collaboration',
      'list_workflow_runs / get_job_logs: Inspect CI/CD workflow runs and logs',
    ],
    requires: '无',
    requiresEn: 'None',
    needsConfig: true,
    configHint: {
      zh: '请在请求头 Authorization 字段填写 Bearer <你的 GitHub PAT>。',
      en: 'Set the Authorization request header to Bearer <your GitHub PAT> before saving.',
    },
  }),
  buildCuratedMcpEntry({
    id: 'curated/notion',
    name: 'notion',
    displayName: 'Notion 官方知识库',
    displayNameEn: 'Notion Official MCP',
    category: 'collab-db',
    badge: '官方',
    badgeEn: 'Official',
    summary: 'Notion 官方 MCP，检索、阅读与更新知识库页面和数据库。',
    summaryEn: 'Official Notion MCP to search, read, and update workspace pages and databases.',
    description: 'Notion 官方维护的开源 MCP 服务器，使用内部集成 Token 即可让 AI 搜索笔记、读写页面块内容以及按条件查询 Notion Database，适合个人知识库与团队文档协同。',
    descriptionEn: 'Official open-source Notion MCP server. Connect with an internal integration token so AI can search notes, read/edit page blocks, and query Notion databases.',
    repo: 'https://github.com/makenotion/notion-mcp-server',
    stars: '4k+',
    packageName: '@notionhq/notion-mcp-server',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@notionhq/notion-mcp-server'],
    env: [
      {
        key: 'NOTION_TOKEN',
        label: 'Notion Integration Token',
        labelEn: 'Notion Integration Token',
        required: true,
        secret: true,
        placeholder: 'ntn_...',
        hint: '在 notion.so/profile/integrations 创建集成获取 Token，并在目标页面授权连接该集成',
        hintEn: 'Create an integration at notion.so/profile/integrations and share target pages with it.',
      },
    ],
    toolsPreview: [
      'API-post-search：全文搜索工作区页面与数据库',
      'API-retrieve-a-page / API-patch-block-children：读写文档页面',
      'API-post-database-query：筛选查询数据库',
    ],
    toolsPreviewEn: [
      'API-post-search: Full-text search across workspace pages and databases',
      'API-retrieve-a-page / API-patch-block-children: Read and update document pages',
      'API-post-database-query: Filter and query databases',
    ],
    requires: 'node',
    needsConfig: true,
    configHint: {
      zh: '请填写 NOTION_TOKEN 环境变量（在 notion.so/profile/integrations 创建）。',
      en: 'Fill in NOTION_TOKEN from notion.so/profile/integrations before saving.',
    },
  }),
  buildCuratedMcpEntry({
    id: 'curated/dbhub',
    name: 'dbhub',
    displayName: 'DBHub 多数据库网关',
    displayNameEn: 'DBHub Multi-DB MCP',
    category: 'collab-db',
    badge: '推荐',
    badgeEn: 'Recommended',
    summary: 'Bytebase 出品多数据库通用 MCP，一站直连 Postgres/MySQL/SQLite/SQL Server。',
    summaryEn: 'Universal multi-database MCP by Bytebase supporting Postgres, MySQL, SQLite, and SQL Server.',
    description: '轻量高星的通用数据库网关 MCP，一套配置同时覆盖 PostgreSQL、MySQL、MariaDB、SQLite、SQL Server、Oracle 与 ClickHouse，支持查 Schema 与执行 SQL（生产库强烈建议填写只读账号 DSN）。',
    descriptionEn: 'Lightweight universal database gateway MCP covering PostgreSQL, MySQL, MariaDB, SQLite, SQL Server, Oracle, and ClickHouse for schema inspection and SQL execution (use a read-only DSN in production).',
    repo: 'https://github.com/bytebase/dbhub',
    stars: '4k+',
    packageName: '@bytebase/dbhub',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@bytebase/dbhub@latest', '--transport', 'stdio'],
    env: [
      {
        key: 'DSN',
        label: '数据库连接串（DSN）',
        labelEn: 'Database Connection String (DSN)',
        required: true,
        secret: true,
        placeholder: 'postgres://user:pass@127.0.0.1:5432/mydb',
        hint: '支持 postgres://、mysql://、sqlite:///path/to/db.sqlite 等，建议使用只读账号（注：新版已移除 --readonly CLI 参数，只读限制请用只读账号或 dbhub.toml）',
        hintEn: 'Supports postgres://, mysql://, sqlite:///path/to/db.sqlite, etc. Use a read-only account or dbhub.toml in production.',
      },
    ],
    toolsPreview: [
      'search_objects：快速探索库/表/索引/视图结构',
      'execute_sql：执行诊断查询与数据分析',
    ],
    toolsPreviewEn: [
      'search_objects: Explore schemas, tables, indexes, and views',
      'execute_sql: Run diagnostic queries and data analysis',
    ],
    requires: 'node',
    needsConfig: true,
    configHint: {
      zh: '请填写 DSN 数据库连接串（生产库请使用只读账号）。',
      en: 'Fill in the database DSN connection string (use a read-only user for production).',
    },
  }),
]

function pickLang(value, lang = 'zh') {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  return (lang === 'en' ? value.en || value.zh : value.zh || value.en) || ''
}

function sanitizeIconUrl(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  if (DATA_ICON_RE.test(text) && text.length <= 48 * 1024) return text
  try {
    const parsed = new URL(text)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href
  } catch {
    // 非法 URL 一律丢弃，界面走名称首字母/默认图标兜底
  }
  return ''
}

/** 将官方 Registry `namespace/name` 规范化为合法的 `cordis.patch.yml` MCP 键名（1-32 位字母数字_-）。 */
export function sanitizeMcpServerName(raw) {
  const str = String(raw || '').trim()
  const tail = str.includes('/') ? str.slice(str.lastIndexOf('/') + 1) : str
  const cleaned = tail
    .toLowerCase()
    .replace(/^mcp-server-|^server-/u, '')
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/gu, '')
    .slice(0, 32)
  if (cleaned) return cleaned
  const fallback = str
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/gu, '')
    .slice(0, 32)
  return fallback || 'mcp-server'
}

function buildPackageInstallTemplate(pkg, cleanName) {
  const type = String(pkg?.registryType || '').toLowerCase()
  const identifier = String(pkg?.identifier || '').trim()
  if (!identifier) return null

  let command = ''
  const args = []
  if (type === 'npm') {
    command = 'npx'
    args.push('-y', identifier)
  } else if (type === 'pypi') {
    command = 'uvx'
    args.push(identifier)
  } else if (type === 'oci') {
    command = 'docker'
    args.push('run', '-i', '--rm', identifier)
  } else {
    return null
  }

  let needsConfig = false
  if (Array.isArray(pkg.packageArguments)) {
    for (const arg of pkg.packageArguments) {
      if (!arg || typeof arg !== 'object') continue
      const def = arg.default != null ? String(arg.default) : ''
      if (arg.type === 'named' && arg.name) {
        const flag = String(arg.name)
        if (def) args.push(flag, def)
        else if (arg.isRequired) needsConfig = true
      } else if (arg.type === 'positional') {
        if (def) args.push(def)
        else if (arg.isRequired) needsConfig = true
      }
    }
  }

  const env = {}
  const envHints = []
  if (Array.isArray(pkg.environmentVariables)) {
    for (const item of pkg.environmentVariables) {
      if (!item?.name) continue
      const key = String(item.name).trim()
      if (!key) continue
      const def = item.default != null ? String(item.default) : ''
      env[key] = def
      const isRequired = Boolean(item.isRequired)
      const isSecret = Boolean(item.isSecret)
      envHints.push({
        name: key,
        description: String(item.description || '').trim(),
        isRequired,
        isSecret,
      })
      if ((isRequired || isSecret) && !def) needsConfig = true
    }
  }

  return {
    transport: 'stdio',
    packageName: identifier,
    needsConfig,
    envHints,
    installConfig: {
      name: cleanName,
      transport: 'stdio',
      command,
      args,
      env,
    },
  }
}

function buildRemoteInstallTemplate(remote, cleanName) {
  const transport = 'streamable-http'
  const url = String(remote?.url || '').trim()
  if (!url) return null

  let needsConfig = /\{[^}]+\}/u.test(url)
  const headers = {}
  const headerHints = []
  if (Array.isArray(remote.headers)) {
    for (const item of remote.headers) {
      if (!item?.name) continue
      const key = String(item.name).trim()
      if (!key) continue
      const def = item.default != null ? String(item.default) : (item.value != null ? String(item.value) : '')
      headers[key] = def
      const isRequired = Boolean(item.isRequired)
      const isSecret = Boolean(item.isSecret)
      headerHints.push({
        name: key,
        description: String(item.description || '').trim(),
        isRequired,
        isSecret,
      })
      if ((isRequired || isSecret) && !def) needsConfig = true
    }
  }

  return {
    transport,
    packageName: url,
    needsConfig,
    envHints: headerHints,
    installConfig: {
      name: cleanName,
      transport,
      url,
      headers,
    },
  }
}

/** 将 Official MCP Registry 单条响应规整为前端可直接渲染和安装的条目。 */
export function normalizeRegistryMcpServer(entry) {
  const server = entry && typeof entry === 'object' && entry.server && typeof entry.server === 'object'
    ? entry.server
    : entry
  if (!server || typeof server !== 'object' || !server.name) return null

  const id = String(server.name).trim()
  const cleanName = sanitizeMcpServerName(id)
  const title = String(server.title || '').trim() || cleanName
  const description = String(server.description || '').trim()
  const version = String(server.version || '').trim()
  const icons = Array.isArray(server.icons) ? server.icons : []
  let icon = ''
  for (const item of icons) {
    const candidate = sanitizeIconUrl(typeof item === 'string' ? item : item?.src)
    if (candidate) {
      icon = candidate
      break
    }
  }
  const repoUrl = typeof server.repository === 'string' ? server.repository : server.repository?.url
  const homepage = String(server.websiteUrl || repoUrl || '').trim()
  if (!icon) {
    icon = githubAvatarUrl(extractGitHubOwnerFromUrl(repoUrl || server.websiteUrl))
  }

  const packages = Array.isArray(server.packages) ? server.packages : []
  const priority = ['npm', 'pypi', 'oci']
  const orderedPackages = [...packages].sort((a, b) => {
    const ai = priority.indexOf(String(a?.registryType || '').toLowerCase())
    const bi = priority.indexOf(String(b?.registryType || '').toLowerCase())
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
  })

  let chosen = null
  for (const pkg of orderedPackages) {
    chosen = buildPackageInstallTemplate(pkg, cleanName)
    if (chosen) break
  }
  if (!chosen && Array.isArray(server.remotes)) {
    for (const remote of server.remotes) {
      chosen = buildRemoteInstallTemplate(remote, cleanName)
      if (chosen) break
    }
  }
  if (!chosen) {
    chosen = {
      transport: 'stdio',
      packageName: id,
      needsConfig: true,
      envHints: [],
      installConfig: { name: cleanName, transport: 'stdio', command: '', args: [], env: {} },
    }
  }

  return {
    id,
    name: cleanName,
    title,
    description,
    version,
    icon,
    homepage,
    transport: chosen.transport,
    packageName: chosen.packageName,
    needsConfig: chosen.needsConfig,
    envHints: chosen.envHints,
    installConfig: chosen.installConfig,
  }
}

async function fetchJson(fetch, url, headers = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json', ...headers },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const contentLength = Number(res.headers?.get?.('content-length') || 0)
    if (contentLength > MAX_JSON_BYTES) throw new Error('市场响应体积超出上限')
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) throw new Error('市场响应体积超出上限')
    return JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }
}

function localizeCuratedMcp(entry, lang = 'zh') {
  const isEn = lang === 'en'
  const displayName = isEn
    ? (entry.displayNameEn || entry.displayName || pickLang(entry.title, lang) || entry.name)
    : (entry.displayName || pickLang(entry.title, lang) || entry.name)
  const summary = isEn
    ? (entry.summaryEn || entry.summary || '')
    : (entry.summary || entry.summaryEn || '')
  const description = isEn
    ? (entry.descriptionEn || pickLang(entry.description, lang) || summary)
    : (pickLang(entry.description, lang) || entry.description || summary)
  const badge = isEn
    ? (entry.badgeEn || pickLang(entry.badge, lang) || '')
    : (pickLang(entry.badge, lang) || entry.badge || '')
  const env = (Array.isArray(entry.env) ? entry.env : []).map((item) => ({
    key: item.key,
    label: isEn ? (item.labelEn || item.label || item.key) : (item.label || item.key),
    required: Boolean(item.required),
    placeholder: item.placeholder || '',
    hint: isEn ? (item.hintEn || item.hint || '') : (item.hint || ''),
  }))
  const envHints = (Array.isArray(entry.envHints) ? entry.envHints : []).map((item) => ({
    name: item.name,
    description: isEn ? (item.descriptionEn || item.description || item.name) : (item.description || item.name),
    isRequired: Boolean(item.isRequired),
    isSecret: Boolean(item.isSecret),
    placeholder: item.placeholder || '',
    hint: isEn ? (item.hintEn || item.hint || '') : (item.hint || ''),
  }))
  const toolsPreview = isEn
    ? (Array.isArray(entry.toolsPreviewEn) && entry.toolsPreviewEn.length ? [...entry.toolsPreviewEn] : [...(entry.toolsPreview || [])])
    : [...(entry.toolsPreview || [])]
  return {
    id: entry.id,
    name: entry.name,
    displayName,
    displayNameEn: entry.displayNameEn || '',
    title: displayName,
    summary,
    summaryEn: entry.summaryEn || '',
    description,
    descriptionEn: entry.descriptionEn || '',
    category: entry.category || '',
    configHint: entry.configHint ? pickLang(entry.configHint, lang) : '',
    badge,
    badgeEn: entry.badgeEn || '',
    stars: isEn ? (entry.starsEn || entry.stars || '') : (entry.stars || ''),
    repo: entry.repo || entry.homepage || '',
    homepage: entry.homepage || entry.repo || '',
    packageName: entry.packageName || '',
    transport: entry.transport,
    command: entry.command || '',
    args: Array.isArray(entry.args) ? [...entry.args] : [],
    url: entry.url || '',
    headers: entry.headers ? { ...entry.headers } : {},
    env,
    envHints,
    toolsPreview,
    toolsPreviewEn: Array.isArray(entry.toolsPreviewEn) ? [...entry.toolsPreviewEn] : [],
    requires: isEn ? (entry.requiresEn || entry.requires || '') : (entry.requires || ''),
    icon: entry.icon || githubAvatarUrl(extractGitHubOwnerFromUrl(entry.repo || entry.homepage)),
    needsConfig: Boolean(entry.needsConfig),
    installConfig: entry.installConfig,
  }
}

/** 按服务器名、包参数或远程地址匹配精选 MCP 清单中的元数据（供详情弹窗展示亮点/文档外链）。 */
export function findCuratedMcpMeta({ serverName = '', command = '', args = [], url = '' } = {}, lang = 'zh') {
  const cleanName = String(serverName || '').trim().toLowerCase()
  const cleanUrl = String(url || '').trim().toLowerCase().replace(/\/+$/, '')
  const argTokens = [String(command || ''), ...(Array.isArray(args) ? args.map(String) : [])]
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)

  let hit = null
  if (cleanName) {
    hit = CURATED_MCP_SERVERS.find((entry) => entry.name.toLowerCase() === cleanName) || null
  }
  if (!hit && cleanUrl) {
    hit = CURATED_MCP_SERVERS.find((entry) => entry.url && entry.url.toLowerCase().replace(/\/+$/, '') === cleanUrl) || null
  }
  if (!hit && argTokens.length) {
    hit = CURATED_MCP_SERVERS.find((entry) => {
      const pkg = String(entry.packageName || '').trim().toLowerCase()
      if (!pkg || pkg.startsWith('http')) return false
      return argTokens.some((tok) => tok === pkg || tok.startsWith(`${pkg}@`))
    }) || null
  }
  return hit ? localizeCuratedMcp(hit, lang) : null
}

export function createMcpMarketClient({ fetch = netFetch, ttl = DEFAULT_TTL_MS, now = Date.now } = {}) {
  const registryCache = new Map()

  async function query({ mode = 'curated', q = '', lang = 'zh', limit = 30, cursor = '', refresh = false } = {}) {
    const search = String(q || '').trim()
    const cleanMode = mode === 'registry' ? 'registry' : 'curated'

    if (cleanMode === 'curated') {
      const needle = search.toLowerCase()
      const items = CURATED_MCP_SERVERS
        .map((entry) => localizeCuratedMcp(entry, lang))
        .filter((item) => {
          if (!needle) return true
          return [
            item.name,
            item.displayName,
            item.displayNameEn,
            item.title,
            item.summary,
            item.summaryEn,
            item.description,
            item.descriptionEn,
            item.packageName,
            item.category,
            item.repo,
            ...(item.toolsPreview || []),
          ].some((part) => String(part || '').toLowerCase().includes(needle))
        })
      return {
        mode: 'curated',
        categories: CURATED_MCP_CATEGORIES,
        items,
        total: items.length,
        nextCursor: null,
        error: '',
      }
    }

    const safeLimit = Math.min(Math.max(1, Number(limit) || 30), 100)
    const params = new URLSearchParams({ version: 'latest', limit: String(safeLimit) })
    if (search) params.set('search', search)
    if (cursor) params.set('cursor', String(cursor))
    const url = `${MCP_REGISTRY_URL}?${params.toString()}`
    const hit = registryCache.get(url)
    if (!refresh && hit && now() - hit.fetchedAt < ttl) return hit.data

    try {
      const json = await fetchJson(fetch, url)
      const rawList = Array.isArray(json?.servers) ? json.servers : []
      const seen = new Set()
      const items = []
      for (const raw of rawList) {
        const normalized = normalizeRegistryMcpServer(raw)
        if (!normalized || seen.has(normalized.id)) continue
        seen.add(normalized.id)
        items.push(normalized)
      }
      const data = {
        mode: 'registry',
        items,
        total: items.length,
        nextCursor: json?.metadata?.nextCursor || null,
        fetchedAt: now(),
        error: '',
      }
      registryCache.set(url, { fetchedAt: data.fetchedAt, data })
      return data
    } catch (error) {
      return {
        mode: 'registry',
        items: [],
        total: 0,
        nextCursor: null,
        fetchedAt: 0,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return { query, clear: () => registryCache.clear() }
}

/** 从 OpenAI 精选 `SKILL.md` frontmatter 提取简短描述，失败或超时静默返回空串。 */
function parseSkillMarkdownSummary(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '')
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/u)
  if (!match) return { name: '', description: '' }
  let name = ''
  let description = ''
  const lines = match[1].split(/\r?\n/u)
  for (const line of lines) {
    if (!name) {
      const mName = line.match(/^name:\s*(.+)$/u)
      if (mName) name = mName[1].trim().replace(/^['"]|['"]$/gu, '')
    }
    if (!description) {
      const mDesc = line.match(/^description:\s*(.+)$/u)
      if (mDesc) description = mDesc[1].trim().replace(/^['"]|['"]$/gu, '')
    }
  }
  return { name, description }
}

async function fetchSkillSummary(fetch, skillId) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), RAW_META_TIMEOUT_MS)
  try {
    const res = await fetch(`${OPENAI_CURATED_RAW_BASE}/${encodeURIComponent(skillId)}/SKILL.md`, {
      signal: controller.signal,
    })
    if (!res.ok) return { name: '', description: '' }
    const text = await res.text()
    return parseSkillMarkdownSummary(text)
  } catch {
    return { name: '', description: '' }
  } finally {
    clearTimeout(timer)
  }
}

async function enrichOpenAiSkills(fetch, items) {
  const CONCURRENCY = 6
  const out = [...items]
  for (let i = 0; i < out.length; i += CONCURRENCY) {
    const slice = out.slice(i, i + CONCURRENCY)
    await Promise.all(slice.map(async (item) => {
      const meta = await fetchSkillSummary(fetch, item.skillId)
      if (meta.description) item.description = meta.description
      if (meta.name) item.title = meta.name
    }))
  }
  return out
}

function normalizeSkillsShItem(raw) {
  const source = String(raw?.source || '').trim()
  const skillId = String(raw?.skillId || '').trim()
  if (!source || !skillId) return null
  const name = String(raw?.name || skillId).trim() || skillId
  const owner = source.split('/')[0] || ''
  return {
    id: `${source}/${skillId}`,
    source,
    skillId,
    name,
    title: name,
    description: '',
    icon: githubAvatarUrl(owner),
    installs: Number(raw?.installs) || 0,
    isOfficial: Boolean(raw?.isOfficial),
    sourceUrl: `https://github.com/${source}`,
    pageUrl: `${SKILLS_SH_BASE_URL}/${source}/${skillId}`,
  }
}

export function createSkillMarketClient({ fetch = netFetch, ttl = DEFAULT_TTL_MS, now = Date.now } = {}) {
  const marketCache = new Map()
  let openaiCache = null

  async function query({ mode = 'market', q = '', page = 0, limit = 30, refresh = false } = {}) {
    const search = String(q || '').trim()
    const cleanMode = mode === 'openai' ? 'openai' : 'market'

    if (cleanMode === 'openai') {
      try {
        if (refresh || !openaiCache || now() - openaiCache.fetchedAt >= ttl) {
          const json = await fetchJson(fetch, OPENAI_CURATED_API_URL, {
            accept: 'application/vnd.github+json',
            'user-agent': 'DSH-X-Launcher',
          })
          const dirs = Array.isArray(json)
            ? json.filter((item) => item && item.type === 'dir' && item.name && !String(item.name).startsWith('.'))
            : []
          const openaiIcon = githubAvatarUrl('openai')
          const baseItems = dirs.map((entry) => ({
            id: `openai/skills/${entry.name}`,
            source: 'openai/skills',
            skillId: String(entry.name),
            name: String(entry.name),
            title: String(entry.name),
            description: '',
            icon: openaiIcon,
            installs: 0,
            isOfficial: true,
            sourceUrl: String(entry.html_url || 'https://github.com/openai/skills'),
            pageUrl: String(entry.html_url || 'https://github.com/openai/skills/tree/main/skills/.curated'),
          }))
          await enrichOpenAiSkills(fetch, baseItems)
          openaiCache = { fetchedAt: now(), items: baseItems }
        }

        const needle = search.toLowerCase()
        const filtered = needle
          ? openaiCache.items.filter((item) =>
              [item.skillId, item.name, item.description].some((part) => String(part || '').toLowerCase().includes(needle))
            )
          : openaiCache.items

        return {
          mode: 'openai',
          items: filtered,
          total: filtered.length,
          page: 0,
          hasMore: false,
          fetchedAt: openaiCache.fetchedAt,
          error: '',
        }
      } catch (error) {
        return {
          mode: 'openai',
          items: [],
          total: 0,
          page: 0,
          hasMore: false,
          fetchedAt: 0,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    const safePage = Math.max(0, Number(page) || 0)
    const safeLimit = Math.min(Math.max(1, Number(limit) || 30), 60)
    // skills.sh /api/search 要求关键词至少 2 个字符；单字符输入时走排行榜第 0 页并在内存过滤
    const useSearchApi = search.length >= 2
    const url = useSearchApi
      ? `${SKILLS_SH_BASE_URL}/api/search?q=${encodeURIComponent(search)}&limit=${safeLimit}`
      : `${SKILLS_SH_BASE_URL}/api/skills/all-time/${safePage}`

    const cacheKey = useSearchApi ? url : `${url}#q=${search}`
    const hit = marketCache.get(cacheKey)
    if (!refresh && hit && now() - hit.fetchedAt < ttl) return hit.data

    try {
      const json = await fetchJson(fetch, url)
      const rawSkills = Array.isArray(json?.skills) ? json.skills : []
      let items = rawSkills.map(normalizeSkillsShItem).filter(Boolean)
      if (!useSearchApi && search) {
        const needle = search.toLowerCase()
        items = items.filter((item) =>
          [item.name, item.skillId, item.source].some((part) => part.toLowerCase().includes(needle))
        )
      }
      const data = {
        mode: 'market',
        items,
        total: useSearchApi ? (Number(json?.count) || items.length) : (Number(json?.total) || items.length),
        page: safePage,
        hasMore: useSearchApi ? false : Boolean(json?.hasMore),
        fetchedAt: now(),
        error: '',
      }
      marketCache.set(cacheKey, { fetchedAt: data.fetchedAt, data })
      return data
    } catch (error) {
      return {
        mode: 'market',
        items: [],
        total: 0,
        page: safePage,
        hasMore: false,
        fetchedAt: 0,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return {
    query,
    clear: () => {
      marketCache.clear()
      openaiCache = null
    },
  }
}

const marketSkillDetailCache = new Map()

export function clearMarketSkillDetailCache() {
  marketSkillDetailCache.clear()
}

function setMarketSkillDetailCache(key, entry) {
  if (marketSkillDetailCache.has(key)) marketSkillDetailCache.delete(key)
  marketSkillDetailCache.set(key, entry)
  while (marketSkillDetailCache.size > SKILL_DETAIL_CACHE_MAX) {
    const oldest = marketSkillDetailCache.keys().next().value
    marketSkillDetailCache.delete(oldest)
  }
}

function parseSkillFrontmatterDetail(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '')
  const open = /^---[ \t]*\r?\n/u.exec(clean)
  if (!open) return { name: '', description: '', whenToUse: '' }
  const rest = clean.slice(open[0].length)
  const close = /^---[ \t]*(?:\r?\n|$)/mu.exec(rest)
  if (!close) return { name: '', description: '', whenToUse: '' }
  const front = rest.slice(0, close.index)
  const fields = {}
  let currentKey = ''
  const folded = []
  const flush = () => {
    if (currentKey && folded.length) fields[currentKey] = folded.join(' ').trim()
    currentKey = ''
    folded.length = 0
  }
  for (const line of front.split(/\r?\n/u)) {
    const match = /^([A-Za-z][\w-]*):[ \t]*(.*)$/u.exec(line)
    if (match) {
      flush()
      currentKey = match[1]
      const raw = match[2].trim()
      if (raw === '' || /^[|>][+\d-]*$/u.test(raw)) continue
      fields[match[1]] = raw.replace(/^['"]|['"]$/gu, '')
      currentKey = ''
    } else if (currentKey && /^\s+\S/u.test(line)) {
      folded.push(line.trim())
    }
  }
  flush()
  return {
    name: String(fields.name || '').trim(),
    description: String(fields.description || '').trim(),
    whenToUse: String(fields.whenToUse || '').trim(),
  }
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text || ''), 'utf8')
  if (buf.length <= maxBytes) return { text: String(text || ''), truncated: false }
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

async function readResponseTextBounded(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    let truncated = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        if (total + chunk.length > maxBytes) {
          const remain = maxBytes - total
          if (remain > 0) chunks.push(chunk.subarray(0, remain))
          truncated = true
          try { await reader.cancel() } catch { /* ignore */ }
          break
        }
        chunks.push(chunk)
        total += chunk.length
      }
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated }
  }
  const raw = await res.text()
  return truncateUtf8(raw, maxBytes)
}

function parseMarketSkillSource(rawSource) {
  const raw = String(rawSource || '').trim()
  if (!raw || /[\s\x00-\x1f\x7f]/u.test(raw)) {
    throw new Error('技能来源格式无效')
  }
  if (raw === BUILTIN_SKILL_SOURCE) {
    return { builtin: true, source: BUILTIN_SKILL_SOURCE, owner: '', repo: '' }
  }
  let owner = ''
  let repo = ''
  if (/^https?:\/\//iu.test(raw)) {
    const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
    const slashAt = withoutScheme.indexOf('/')
    const rawPath = slashAt >= 0 ? withoutScheme.slice(slashAt) : ''
    if (/(?:^|\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|\?|#|$)/iu.test(rawPath)) {
      throw new Error('技能来源包含非法路径段')
    }
    let parsed
    try {
      parsed = new URL(raw)
    } catch {
      throw new Error('技能来源地址无效')
    }
    const host = parsed.hostname.toLowerCase()
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || (host !== 'github.com' && host !== 'www.github.com')) {
      throw new Error('仅支持内置技能或 GitHub 仓库来源')
    }
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (parts.length < 2) throw new Error('GitHub 技能来源缺少 owner/repo')
    owner = parts[0]
    repo = parts[1].replace(/\.git$/iu, '')
  } else {
    const parts = raw.split('/')
    if (parts.length !== 2) throw new Error('技能来源格式无效，请使用 owner/repo')
    owner = parts[0]
    repo = parts[1].replace(/\.git$/iu, '')
  }
  if (!GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_RE.test(repo) || repo === '.' || repo === '..' || repo.includes('..') || repo.endsWith('.')) {
    throw new Error('GitHub 技能来源格式不合法')
  }
  return { builtin: false, source: `${owner}/${repo}`, owner, repo }
}

function validateMarketSkillId(rawSkillId) {
  const id = String(rawSkillId || '').trim()
  if (!id || id === '.' || id === '..' || id.includes('..') || !SKILL_ID_RE.test(id)) {
    throw new Error('技能 ID 不合法')
  }
  return id
}

function validateMarketSkillRef(rawRef) {
  const ref = String(rawRef || '').trim()
  if (!ref) return ''
  if (!GITHUB_REF_RE.test(ref) || ref.includes('..') || ref.includes('//') || ref.endsWith('/') || ref.endsWith('.')) {
    throw new Error('技能分支或版本 ref 不合法')
  }
  return ref
}

function mirrorOriginOf(url) {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/**
 * 读取精选/市场技能的 SKILL.md 详情：
 * - `dsh-x/builtin`：直接用 `resolveBuiltinSkillDir()` 从本地读 `SKILL.md`；
 * - GitHub 仓库：按常见目录约定走镜像链拉取（6s 超时、128 KiB 上限、内存 TTL 缓存），
 *   失败时优雅降级返回基础元信息与 `content: ''`。
 */
export async function fetchMarketSkillDetail(
  { source = '', skillId = '', ref = '' } = {},
  {
    fetch = netFetch,
    baseDir = DEFAULT_BASE_DIR,
    updateSource = DEFAULT_UPDATE_SOURCE,
    timeoutMs = SKILL_DETAIL_TIMEOUT_MS,
    ttlMs = DEFAULT_TTL_MS,
    maxBytes = SKILL_DETAIL_MAX_BYTES,
    now = Date.now,
    bypassCache = false,
  } = {},
) {
  const parsedSource = parseMarketSkillSource(source)
  const cleanSkillId = validateMarketSkillId(skillId)
  const cleanRef = validateMarketSkillRef(ref)

  if (parsedSource.builtin) {
    const builtinCatalog = listBuiltinSkillMarketItems(baseDir, '')
    const catalogItem = builtinCatalog.find((item) => item.skillId === cleanSkillId) || null
    const dir = resolveBuiltinSkillDir(cleanSkillId, baseDir)
    if (!dir) {
      return {
        ok: true,
        builtin: true,
        source: BUILTIN_SKILL_SOURCE,
        skillId: cleanSkillId,
        ref: '',
        name: catalogItem?.name || cleanSkillId,
        title: catalogItem?.title || cleanSkillId,
        titleEn: catalogItem?.titleEn || '',
        description: catalogItem?.description || '',
        descriptionEn: catalogItem?.descriptionEn || '',
        whenToUse: '',
        icon: '',
        sourceUrl: catalogItem?.sourceUrl || 'https://github.com/yyh-001/DSH-X',
        pageUrl: catalogItem?.pageUrl || 'https://github.com/yyh-001/DSH-X',
        rawUrl: '',
        matchedPath: '',
        content: '',
        truncated: false,
        cached: false,
        error: '未找到内置技能文档',
      }
    }
    const file = join(dir, 'SKILL.md')
    const stat = statSync(file, { throwIfNoEntry: false })
    const rawText = stat?.isFile() ? readFileSync(file, 'utf8') : ''
    const { text: content, truncated } = truncateUtf8(rawText, maxBytes)
    const fm = parseSkillFrontmatterDetail(content)
    return {
      ok: true,
      builtin: true,
      source: BUILTIN_SKILL_SOURCE,
      skillId: cleanSkillId,
      ref: '',
      name: fm.name || catalogItem?.name || cleanSkillId,
      title: catalogItem?.title || fm.name || cleanSkillId,
      titleEn: catalogItem?.titleEn || '',
      description: catalogItem?.description || fm.description || '',
      descriptionEn: catalogItem?.descriptionEn || '',
      whenToUse: fm.whenToUse || '',
      icon: '',
      sourceUrl: catalogItem?.sourceUrl || 'https://github.com/yyh-001/DSH-X',
      pageUrl: catalogItem?.pageUrl || `https://github.com/yyh-001/DSH-X/tree/Staging/skills/${cleanSkillId}`,
      rawUrl: '',
      matchedPath: 'SKILL.md',
      content,
      truncated,
      cached: false,
      error: '',
    }
  }

  const { owner, repo, source: normSource } = parsedSource
  const cacheKey = `${normSource}@${cleanRef || 'HEAD'}#${cleanSkillId}`
  if (!bypassCache) {
    const hit = marketSkillDetailCache.get(cacheKey)
    if (hit && now() - hit.fetchedAt < ttlMs) {
      return { ...hit.data, cached: true }
    }
  }

  const paths = owner.toLowerCase() === 'openai' && repo.toLowerCase() === 'skills'
    ? [
        `skills/.curated/${cleanSkillId}/SKILL.md`,
        `skills/${cleanSkillId}/SKILL.md`,
        `${cleanSkillId}/SKILL.md`,
        'SKILL.md',
      ]
    : [
        `skills/${cleanSkillId}/SKILL.md`,
        `skills/.curated/${cleanSkillId}/SKILL.md`,
        `${cleanSkillId}/SKILL.md`,
        'SKILL.md',
      ]
  const refs = cleanRef ? [cleanRef] : ['main', 'master']
  const deadOrigins = new Set()
  const deadline = now() + Math.max(timeoutMs * 2, 12_000)
  let lastError = ''

  for (const branch of refs) {
    const encodedBranch = branch.split('/').map(encodeURIComponent).join('/')
    let anyNetworkAliveForBranch = false
    for (const relPath of paths) {
      if (now() >= deadline) {
        lastError = lastError || '拉取 SKILL.md 超时'
        break
      }
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodedBranch}/${relPath}`
      const candidates = curatedUrlCandidates(rawUrl, updateSource)
      for (const candidate of candidates) {
        if (now() >= deadline) break
        const origin = mirrorOriginOf(candidate)
        if (origin && deadOrigins.has(origin)) continue
        const remainMs = Math.max(500, Math.min(timeoutMs, deadline - now()))
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(new Error('拉取 SKILL.md 超时')), remainMs)
        try {
          const res = await fetch(candidate, {
            headers: { accept: 'text/plain, text/markdown, */*' },
            signal: controller.signal,
          })
          if (res.status === 404) {
            anyNetworkAliveForBranch = true
            // 目标路径在该分支不存在，不再对同一路径重复试其它镜像
            break
          }
          if (!res.ok) {
            lastError = `HTTP ${res.status}`
            if (origin) deadOrigins.add(origin)
            continue
          }
          const { text, truncated } = await readResponseTextBounded(res, maxBytes)
          if (/^\s*(?:<!doctype\s+html|<html\b)/iu.test(text)) {
            lastError = '镜像返回了网页而非 Markdown 文档'
            if (origin) deadOrigins.add(origin)
            continue
          }
          const fm = parseSkillFrontmatterDetail(text)
          const data = {
            ok: true,
            builtin: false,
            source: normSource,
            skillId: cleanSkillId,
            ref: branch,
            name: fm.name || cleanSkillId,
            title: fm.name || cleanSkillId,
            description: fm.description || '',
            whenToUse: fm.whenToUse || '',
            icon: githubAvatarUrl(owner),
            sourceUrl: `https://github.com/${normSource}`,
            pageUrl: `https://github.com/${normSource}/blob/${encodedBranch}/${relPath}`,
            rawUrl: candidate,
            matchedPath: relPath,
            content: text,
            truncated,
            cached: false,
            error: '',
          }
          setMarketSkillDetailCache(cacheKey, { fetchedAt: now(), data })
          return data
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error)
          if (origin) deadOrigins.add(origin)
        } finally {
          clearTimeout(timer)
        }
      }
    }
    if (!anyNetworkAliveForBranch && !cleanRef) {
      // 网络全部不可达时无需继续尝试 master 分支，快速降级返回元信息
      break
    }
  }

  return {
    ok: true,
    builtin: false,
    source: normSource,
    skillId: cleanSkillId,
    ref: cleanRef || 'main',
    name: cleanSkillId,
    title: cleanSkillId,
    description: '',
    whenToUse: '',
    icon: githubAvatarUrl(owner),
    sourceUrl: `https://github.com/${normSource}`,
    pageUrl: `${SKILLS_SH_BASE_URL}/${normSource}/${cleanSkillId}`,
    rawUrl: '',
    matchedPath: '',
    content: '',
    truncated: false,
    cached: false,
    error: lastError || '未能拉取 SKILL.md 文档，已返回基础元信息',
  }
}
