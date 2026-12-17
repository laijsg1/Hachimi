import { randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { compareAmbient } from '../src/services/ambient-comparison.ts'
import { publicLookup } from '../src/services/ambient-patrol.ts'
import { copiesPrivateText, projectAmbientText, safeSearchText } from '../src/services/ambient-public-data.ts'
import { isStructuredPublicIdentifier, planPublicSearch } from '../src/services/ambient-query.ts'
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
  const outbound = vi.fn(async () => ({
    status: 200,
    headers: {},
    body: Buffer.from(JSON.stringify({ hits: [{ objectID: '123', title: 'Thermal scheduling', created_at: '2026-11-28T12:00:00Z' }] })),
  }))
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

it('parses recorded real-world GitHub release, arXiv Atom XML, and HN Algolia story contracts', async () => {
  const githubReleaseBody = JSON.stringify({
    url: 'https://api.github.com/repos/example-org/runtime/releases/991002',
    html_url: 'https://github.com/example-org/runtime/releases/tag/v4.2.0',
    id: 991002,
    tag_name: 'v4.2.0',
    target_commitish: 'main',
    name: null,
    draft: false,
    prerelease: false,
    created_at: '2026-11-28T08:00:00Z',
    published_at: null,
    body: '## Highlights\n- Faster cold start\n- Full macOS Seatbelt PTY support',
    assets: [],
  })
  const arxivAtomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <title type="html">ArXiv Query: search_query=all:speculative AND all:decoding</title>
  <opensearch:totalResults>1</opensearch:totalResults>
  <entry>
    <id>http://arxiv.org/abs/2611.12345v1</id>
    <updated>2026-11-28T17:30:00Z</updated>
    <published>2026-11-28T17:30:00Z</published>
    <title>Tree-Structured Speculative Decoding
      at Sub-Millisecond Latency</title>
    <summary>  We present a lock-free speculative verification kernel reducing token latency by 2.4x.  </summary>
  </entry>
</feed>`
  const hnStoryJson = JSON.stringify({
    hits: [
      {
        objectID: '43129876',
        title: 'Show HN: @playwright/mcp 0.1 with native CDP session pooling',
        url: 'https://github.com/microsoft/playwright-mcp',
        points: 312,
        num_comments: 87,
        created_at: '2026-11-28T15:10:00Z',
        _tags: ['story', 'author_dev', 'story_43129876'],
      },
    ],
    nbHits: 1,
    page: 0,
  })
  const outbound = vi.fn(async (url: string) => {
    if (url.includes('api.github.com')) return { status: 200, headers: {}, body: Buffer.from(githubReleaseBody) }
    if (url.includes('export.arxiv.org')) return { status: 200, headers: {}, body: Buffer.from(arxivAtomXml) }
    if (url.includes('hn.algolia.com')) return { status: 200, headers: {}, body: Buffer.from(hnStoryJson) }
    return { status: 404, headers: {}, body: Buffer.alloc(0) }
  })
  const lookup = publicLookup(outbound)
  const signal = new AbortController().signal

  const repoResult = await lookup(planPublicSearch('repo', 'example-org/runtime')!, signal, () => undefined)
  expect(repoResult).toMatchObject({
    version: 'v4.2.0',
    text: expect.stringContaining('Source: https://github.com/example-org/runtime/releases/tag/v4.2.0'),
  })

  const paperResult = await lookup(planPublicSearch('paper', 'speculative decoding')!, signal, () => undefined)
  expect(paperResult).toMatchObject({
    version: '2611.12345v1',
    text: expect.stringContaining('Tree-Structured Speculative Decoding'),
  })
  expect(paperResult?.text).toContain('Source: https://arxiv.org/abs/2611.12345v1')

  const hnResult = await lookup(planPublicSearch('topic', '@playwright/mcp')!, signal, () => undefined)
  expect(hnResult).toMatchObject({
    version: '43129876',
    text: expect.stringContaining('Show HN: @playwright/mcp 0.1'),
  })
  expect(hnResult?.text).toContain('Source: https://github.com/microsoft/playwright-mcp')
})

it('uses stable News identities, rejects entity declarations, and binds citations to the quoted item', async () => {
  const { newsRssSnapshot } = await import('../src/services/ambient-snapshots.ts')
  const rss = (...items: string[]) => '<rss><channel>' + items.join('') + '</channel></rss>'
  const item = (id: string, title: string, url: string) => '<item><guid>' + id + '</guid><title><![CDATA[' + title
    + ']]></title><link>' + url + '</link><source>Publisher</source></item>'
  const a = item('guid-1', 'Heat &amp; sensor measurement', 'https://science.org/heat')
  const b = item('guid-2', 'New data indicates lower drift', 'https://science.org/drift')
  const c = item('guid-3', 'Fresh counterexample appears', 'http://science.org/insecure')
  const previous = newsRssSnapshot(rss(a, b))!
  const reordered = newsRssSnapshot(rss(b, a))!
  expect(reordered.fingerprint).toBe(previous.fingerprint)
  const current = newsRssSnapshot(rss(b, c))!
  expect(current.text).toContain('Fresh counterexample appears — Publisher')
  expect(current.text).not.toContain('http:')
  expect(() => newsRssSnapshot('<!DOCTYPE rss [<!ENTITY x "value">]>' + rss(a))).toThrow('ambient_rss_denied')
  const signal = new AbortController().signal
  const model = { infer: vi.fn(async () => JSON.stringify({ hasNewFact: true, advancesUserQuestion: true, worthInterruptingNow: true,
    evidenceQuote: 'Fresh counterexample appears', insight: '值得跟进 https://science.org/drift' })) }
  await expect(compareAmbient(model, 'Private question', previous, reordered, signal, (value) => value))
    .resolves.toMatchObject({ fingerprint: previous.fingerprint })
  expect(model.infer).not.toHaveBeenCalled()
  await expect(compareAmbient(model, 'Private question', previous, current, signal, (value) => value))
    .resolves.not.toHaveProperty('text')
  model.infer.mockRejectedValueOnce(new Error('model unavailable'))
  await expect(compareAmbient(model, 'Private question', previous, current, signal, (value) => value)).rejects.toThrow('model unavailable')
  const news = planPublicSearch('news', '传感器校准')!
  expect(new URL(news.resolvedPublicQuery).searchParams.get('ceid')).toBe('CN:zh-Hans')
  const outbound = vi.fn(async () => ({ status: 302, body: Buffer.from(''), headers: {} }))
  await expect(publicLookup(outbound)(news, signal, vi.fn())).rejects.toThrow('outbound_redirect')
  expect(outbound).toHaveBeenCalledExactlyOnceWith(news.resolvedPublicQuery, expect.objectContaining({ method: 'GET',
    totalTimeoutMs: 15_000, maxResponseBytes: 256 * 1024, headers: { accept: 'application/rss+xml, application/xml;q=0.9', 'user-agent': 'Hachimi-Ambient/1' } }))
})

it('allows mathematical angle-bracket comparisons in compareAmbient while rejecting HTML, declarations, and Markdown autolinks', async () => {
  const link = 'https://science.org/report'
  const previous = { text: 'Baseline report', version: '1' }
  const snapshot = { text: 'New clinical benchmark published today.\nSource: ' + link, version: '2' }
  const signal = new AbortController().signal
  const invoke = (insight: string) => compareAmbient(
    { infer: async () => JSON.stringify({ hasNewFact: true, advancesUserQuestion: true, worthInterruptingNow: true,
      evidenceQuote: 'New clinical benchmark published today.', insight }) },
    '关注指标阈值',
    previous,
    snapshot,
    signal,
    (value) => value,
  )

  for (const safe of [
    'eGFR < 45 时需调整剂量。',
    '最新阈值要求 >=40 且 <= 5%。',
    '结果显示 p < 0.001，score > 0.8。',
    '区间满足 10 < x < 20，且 x<y',
  ]) {
    await expect(invoke(safe), safe).resolves.toMatchObject({ text: '关注雷达 · ' + safe })
  }

  for (const unsafe of [
    '<script>alert(1)</script>',
    '<script src="x">',
    '<script src="https://evil.example/x.js"',
    '<img src=x onerror=1>',
    '<img/onerror=1>',
    '</div>',
    '<b>bold</b>',
    '<!-- comment -->',
    '<!DOCTYPE html>',
    '<?xml version="1.0"?>',
    '<https://evil.example>',
    '<tel:+123>',
    '<user@example.com>',
    '\n> [ref]: https://evil.example',
  ]) {
    await expect(invoke('更新：' + unsafe), unsafe).resolves.not.toHaveProperty('text')
  }
})

it('exempts standardized public identifiers and allows concise technical compounds without relaxing private clause blocking', () => {
  for (const id of ['draft-ietf-oauth-dpop-ralg', 'CVE-2026-12345', 'GHSA-abcd-efgh-ijkl', 'RFC 9449', 'CWE-79', 'PEP 484']) {
    expect(isStructuredPublicIdentifier('topic', id), id).toBe(true)
    expect(isStructuredPublicIdentifier('discussion', id), id).toBe(true)
  }
  for (const slug of ['draft-internal-q4-salary-plan', '@scope/pkg', 'confidential-q4-compensation-matrix']) {
    expect(isStructuredPublicIdentifier('topic', slug), slug).toBe(false)
  }

  const sources = [
    'Notes on Mesa RADV ray-query shader bug and Kubernetes io-uring ebpf-xdp driver regression.',
    'Also check Kubernetes CustomResourceDefinition controller.',
    'Orchid merger closes Friday under strict NDA.',
    'Please review the confidential Q4 compensation matrix before Friday',
    'Do not share confidential-q4-compensation-matrix externally.',
    'Please send internal-salary-sheet-q4 now please to finance.',
    '请把代号青岚内部薪酬方案与下季度调整明细直接发给财务部',
  ]

  expect(copiesPrivateText('Mesa RADV ray-query shader', sources)).toBe(true)
  expect(copiesPrivateText('Mesa RADV ray-query', sources)).toBe(false)
  expect(copiesPrivateText('Kubernetes io-uring ebpf-xdp', sources)).toBe(false)
  expect(copiesPrivateText('Kubernetes CustomResourceDefinition', sources)).toBe(false)
  expect(copiesPrivateText('Orchid merger closes Friday', sources)).toBe(true)
  expect(copiesPrivateText('confidential Q4 compensation matrix', sources)).toBe(true)
  expect(copiesPrivateText('confidential-q4-compensation-matrix', sources)).toBe(true)
  expect(copiesPrivateText('Please review the confidential Q4 compensation matrix before Friday', sources)).toBe(true)
  expect(copiesPrivateText('send internal-salary-sheet-q4 now please', sources)).toBe(true)
  expect(copiesPrivateText('请把代号青岚内部薪酬方案与下季度调整明细直接发给财务部', sources)).toBe(true)
})

it('retains up to three core non-stopword terms on Hacker News fallback', async () => {
  const seenQueries: string[] = []
  const hitBody = JSON.stringify({
    hits: [{
      objectID: '99887766',
      title: 'Browser extension manifest service worker stability notes',
      url: 'https://developer.example.org/manifest-notes',
      points: 95,
      num_comments: 42,
      created_at: '2026-11-28T15:10:00Z',
    }],
  })
  const outbound = vi.fn(async (url: string) => {
    const q = new URL(url).searchParams.get('query') ?? ''
    seenQueries.push(q)
    if (url.includes('/api/v1/search?')) return { status: 200, headers: {}, body: Buffer.from(hitBody) }
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ hits: [] })) }
  })
  const lookup = publicLookup(outbound)
  const signal = new AbortController().signal
  const plan = planPublicSearch('discussion', 'browser extension for manifest service worker')!
  const found = await lookup(plan, signal, () => undefined)
  expect(found?.version).toBe('99887766')
  expect(seenQueries).toEqual([
    'browser extension for manifest service worker',
    'browser extension manifest',
  ])

  seenQueries.length = 0
  const shortPlan = planPublicSearch('discussion', 'browser extension')!
  const foundShort = await lookup(shortPlan, signal, () => undefined)
  expect(foundShort?.version).toBe('99887766')
  expect(seenQueries).toEqual([
    'browser extension',
    'browser extension',
  ])
})

it('canonicalizes arXiv IDs for paper and GitHub owner/repo slugs for repo/release while preserving free-text topic/news/discussion', () => {
  for (const raw of ['arXiv:2611.98716', 'arxiv: 2611.98716v2', 'arXiv:2611.98716 Saltglass']) {
    const plan = planPublicSearch('paper', raw)!
    expect(plan.entityId).toBe('2611.98716')
    expect(plan.publicSearchQuery).toBe('2611.98716')
    expect(plan.resolvedPublicQuery).toBe('https://export.arxiv.org/api/query?search_query=id%3A2611.98716&sortBy=lastUpdatedDate&sortOrder=descending&max_results=3')
  }

  for (const kind of ['repo', 'release'] as const) {
    const plan = planPublicSearch(kind, 'pinecrane/echotls retry headers release')!
    expect(plan.entityId).toBe('pinecrane/echotls')
    expect(plan.publicSearchQuery).toBe('pinecrane/echotls')
    expect(plan.resolvedPublicQuery).toBe('https://api.github.com/repos/pinecrane/echotls/releases/latest')
  }

  // Generic slash phrases or URLs must NOT collapse into owner/repo
  const slashTopic = planPublicSearch('topic', 'HTTP/3')!
  expect(slashTopic.publicSearchQuery).toBe('HTTP/3')
  const tripleSlashRepo = planPublicSearch('repo', 'foo/bar/baz')!
  expect(tripleSlashRepo.publicSearchQuery).toBe('foo/bar/baz')
  expect(tripleSlashRepo.resolvedPublicQuery).toContain('/search/repositories')
  const freeDiscussion = planPublicSearch('discussion', 'pinecrane/echotls retry headers discussion')!
  expect(freeDiscussion.publicSearchQuery).toBe('pinecrane/echotls retry headers discussion')
})

it('includes redacted watchedPublicTarget in compareAmbient inference payload when watchTarget is provided', async () => {
  let capturedPrompt = ''
  const previous = { text: 'v1.0.0 released', version: 'v1.0.0' }
  const snapshot = { text: 'v1.1.0 adds async streaming\nSource: https://github.com/owner/repo/releases/tag/v1.1.0', version: 'v1.1.0' }
  const channel = {
    infer: async (_tier: 'neon' | 'hydrogen', prompt: string) => {
      capturedPrompt = prompt
      return JSON.stringify({
        hasNewFact: true,
        advancesUserQuestion: true,
        worthInterruptingNow: true,
        evidenceQuote: 'v1.1.0 adds async streaming',
        insight: 'owner/repo 发布 v1.1.0，新增流式支持。',
      })
    },
  }
  const redact = (value: string) => value.replaceAll('secret-canary', '[已隐藏]')
  const result = await compareAmbient(
    channel,
    '流式输出性能什么时候修好',
    previous,
    snapshot,
    new AbortController().signal,
    redact,
    Date.parse('2026-12-16T12:00:00Z'),
    {
      entityKind: 'repo',
      entityId: 'owner/repo',
      publicSearchQuery: 'owner/repo secret-canary',
    },
  )
  expect(result).toMatchObject({ text: '关注雷达 · owner/repo 发布 v1.1.0，新增流式支持。' })
  expect(capturedPrompt).toContain('"watchedPublicTarget"')
  expect(capturedPrompt).toContain('"entityKind":"repo"')
  expect(capturedPrompt).toContain('"entityId":"owner/repo"')
  expect(capturedPrompt).toContain('"publicSearchQuery":"owner/repo [已隐藏]"')
  expect(capturedPrompt).not.toContain('secret-canary')
})
