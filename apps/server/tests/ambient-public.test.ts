import { randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { compareAmbient } from '../src/services/ambient-comparison.ts'
import { publicLookup } from '../src/services/ambient-patrol.ts'
import { copiesPrivateText, projectAmbientText, safeSearchText } from '../src/services/ambient-public-data.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { releaseSnapshot, repositorySnapshot } from '../src/services/ambient-snapshots.ts'

it('falls back to recent commits for repositories without releases and searches GitHub for a technical phrase', async () => {
  const repo = 'independent/compiler-' + randomBytes(4).toString('hex')
  const sha = randomBytes(20).toString('hex')
  const html_url = 'https://github.com/' + repo + '/commit/' + sha
  const date = '2026-11-28T12:00:00.000Z'
  const response = (status: number, body?: unknown) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body ?? {})) })
  const outbound = vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname.endsWith('/latest')) return response(404)
    if (url.pathname.endsWith('/commits')) return response(200, [{ sha, html_url: html_url + '?token=private-query',
      commit: { message: 'Introduces a faster register allocator.', committer: { date } } }])
    return response(200, { items: [{ full_name: repo, html_url: 'https://github.com/' + repo,
      description: 'Public register allocation', private: false, updated_at: date }] })
  })
  const signal = new AbortController().signal
  const fence = vi.fn()
  const lookup = publicLookup(outbound)
  const plan = planPublicSearch('repo', repo)!
  await expect(lookup(plan, signal, fence)).resolves.toEqual({ version: sha,
    text: date + ' Introduces a faster register allocator.\nSource: ' + html_url })
  const phrase = 'Hardware register allocator ' + repo.split('-').at(-1)
  await expect(lookup(planPublicSearch('release', phrase)!, signal, fence)).resolves.toMatchObject({
    version: repo, text: expect.stringContaining('Source: https://github.com/' + repo),
  })
  const urls = outbound.mock.calls.map(([path]) => new URL(path))
  expect(urls.map(({ pathname }) => pathname)).toEqual([
    '/repos/' + repo + '/releases/latest', '/repos/' + repo + '/commits', '/search/repositories',
  ])
  expect(urls[1]!.searchParams.get('per_page')).toBe('3')
  expect(urls[2]!.searchParams.get('q')).toBe(phrase)
})

it.each(['private@work.test', 'https://10.0.0.1/query', 'build logs.internal.example', 'reset hch_dev_' + 'a'.repeat(43),
  'access 3e5305b0-1e01-4c13-9066-8831a6cbaa1e', 'file:///etc/hosts', 'foo ＆ token=bar'])(
  'rejects unsafe candidate %s before creating a public plan', (query) => {
    expect(planPublicSearch('topic', query)).toBeUndefined()
  },
)

it('accepts normalized evidence and only allows a link verified against the public snapshot', async () => {
  const link = 'https://news.ycombinator.com/item?id=1234'
  const previous = { text: 'Prior report', version: '1' }
  const snapshot = { text: 'The new\nscheduler improves  throughput.\nSource: ' + link, version: '2' }
  const result = { hasNewFact: true, advancesUserQuestion: true, worthInterruptingNow: true,
    evidenceQuote: 'The new scheduler improves throughput.', insight: '新调度器提升了吞吐量。[公开讨论](' + link + ')' }
  const signal = new AbortController().signal
  const invoke = (insight: string) => compareAmbient({ infer: async () => JSON.stringify({ ...result, insight }) }, '调度性能',
    previous, snapshot, signal, (value) => value)
  await expect(invoke(result.insight)).resolves.toMatchObject({ text: '关注雷达 · ' + result.insight })
  for (const url of [link + '&token=secret', 'https://other.example.org/private', '//other.example.org/private']) {
    expect(await invoke('更新。[来源](' + url + ')')).not.toHaveProperty('text')
  }
})

it('routes a stored v15 Wikipedia query to the current public search without contacting the old source', async () => {
  const plan = planPublicSearch('topic', 'Thermal scheduling')!
  const outbound = vi.fn(async () => ({ status: 200, headers: {}, body: Buffer.from('{"hits":[]}') }))
  const previous = 'https://en.wikipedia.org/w/rest.php/v1/search/page?q=Thermal+scheduling&limit=1'
  const lookup = publicLookup(outbound)
  await lookup({ ...plan, resolvedPublicQuery: previous }, new AbortController().signal, () => undefined)
  expect(outbound).toHaveBeenCalledExactlyOnceWith(plan.resolvedPublicQuery, expect.anything())
})

it('preserves short book-title topics, versioned model names, Chinese URLs, null GitHub dates, and structured queries without leaking secrets', async () => {
  const sources = [
    '邮件主题：关于「DeepSeek R2」的测试反馈\nNext.js 16',
    '请把代号青岚内部薪酬方案与下季度调整明细直接发给财务部',
    'Please review the confidential Q4 compensation matrix before Friday',
  ]
  expect(copiesPrivateText('DeepSeek R2', sources)).toBe(false)
  expect(copiesPrivateText('Next.js 16', sources)).toBe(false)
  expect(copiesPrivateText('请把代号青岚内部薪酬方案与下季度调整明细直接发给财务部', sources)).toBe(true)
  expect(copiesPrivateText('Please review the confidential Q4 compensation matrix before Friday', sources)).toBe(true)

  expect(safeSearchText('claude-3-7-sonnet-20250219')).toBe(true)
  expect(projectAmbientText('Comparing claude-3-7-sonnet-20250219 and Next.js 16', (v) => v))
    .toBe('Comparing claude-3-7-sonnet-20250219 and Next.js 16')
  const secrets = [
    ['sk', 'proj', 'abc123def456ghi789'].join('-'),
    'ghp_' + '1234567890abcdef1234567890abcdef',
    'github_pat_' + '11ABCDEF0123456789_xyz',
    'xoxb-' + '1234567890-abcdef1234',
    'AIza' + 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGt',
    ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.'),
    'AKIA' + 'IOSFODNN7EXAMPLE',
    'unclassifiedPrivateCanary6f39a8b7c',
  ]
  for (const secret of secrets) {
    expect(safeSearchText(secret), secret).toBe(false)
    expect(projectAmbientText('leaked ' + secret, (v) => v), secret).toBe('leaked [已隐藏]')
  }

  expect(planPublicSearch('topic', '@playwright/mcp')?.resolvedPublicQuery).toContain('tags=story')
  expect(planPublicSearch('topic', 'HTTP/3')?.publicSearchQuery).toBe('HTTP/3')
  const arxivUrl = new URL(planPublicSearch('paper', 'speculative decoding')!.resolvedPublicQuery)
  expect(arxivUrl.searchParams.get('search_query')).toBe('all:speculative AND all:decoding')

  expect(releaseSnapshot(JSON.stringify({
    tag_name: 'v1.0.0', name: null, body: 'Release notes', published_at: null, html_url: 'https://github.com/org/repo/releases/tag/v1.0.0', draft: false,
  }))).toEqual({
    version: 'v1.0.0',
    text: 'v1.0.0 — Release notes\nSource: https://github.com/org/repo/releases/tag/v1.0.0',
  })
  expect(repositorySnapshot(JSON.stringify({ items: [{
    full_name: 'org/repo', html_url: 'https://github.com/org/repo', description: null, pushed_at: null, updated_at: null, private: false,
  }] }))).toEqual({
    version: 'org/repo',
    text: 'org/repo\nSource: https://github.com/org/repo',
  })

  const ghLink = 'https://github.com/org/repo/releases/tag/v2'
  const briefing = '新版本已发布（' + ghLink + '），值得关注。'
  const compared = await compareAmbient(
    { infer: async () => JSON.stringify({ hasNewFact: true, advancesUserQuestion: true, worthInterruptingNow: true, evidenceQuote: 'v2 released', insight: briefing }) },
    '关注发布',
    { version: '1', text: 'v1 released' },
    { version: '2', text: 'v2 released\nSource: ' + ghLink },
    new AbortController().signal,
    (v) => v,
  )
  expect(compared).toMatchObject({ text: '关注雷达 · ' + briefing })
})
