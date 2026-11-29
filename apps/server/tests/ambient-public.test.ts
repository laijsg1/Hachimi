import { randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { compareAmbient } from '../src/services/ambient-comparison.ts'
import { publicLookup } from '../src/services/ambient-patrol.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'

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
