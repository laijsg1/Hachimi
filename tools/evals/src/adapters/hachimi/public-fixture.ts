import { join } from 'node:path'
import { z } from 'zod'
import type { OutboundHttp } from '@hachimi/server/evals'
import { PatrolWorker, planPublicSearch, publicLookup } from '@hachimi/server/evals'
import { datasetDir } from '../../core/dataset.ts'
import { assertDatasetPathAllowedForSplit } from '../../core/holdout-isolation.ts'
import { assertPrivateSafe } from '../../core/privacy.ts'
import { readJSON } from '../../core/storage.ts'

const response = z.strictObject({
  kind: z.enum(['repo', 'paper', 'news', 'discussion']), query: z.string().min(1), url: z.url({ protocol: /^https$/u }),
  method: z.literal('GET'), frozenAt: z.iso.datetime(), status: z.union([z.literal(200), z.literal(404)]),
  body: z.string(), provenance: z.string().min(1),
})

function queryTerms(query: string) {
  return query.normalize('NFKC').toLowerCase().trim().split(/\s+/u).map((word) => {
    if (!/^[a-z]{4,}$/u.test(word)) return word
    if (word.endsWith('ies')) return word.slice(0, -3) + 'y'
    if (/(?:ches|shes|sses|xes|zes)$/u.test(word)) return word.slice(0, -2)
    return !/(?:ss|us|is)$/u.test(word) && word.endsWith('s') ? word.slice(0, -1) : word
  }).sort().join(' ')
}

function requestKey(value: string) {
  const url = new URL(value)
  const params = [...url.searchParams].map(([name, value]) => {
    if (name === 'q' || name === 'query') return [name, queryTerms(value)]
    if (name === 'search_query' && /^all:\S+(?:\s+AND\s+all:\S+)*$/iu.test(value)) {
      return [name, 'all:' + queryTerms(value.split(/\s+AND\s+/iu).map((term) => term.slice(4)).join(' '))]
    }
    return [name, value]
  })
  const query = new URLSearchParams(params)
  query.sort()
  return url.origin + url.pathname + '?' + query.toString()
}

export async function publicCorpus() {
  const fixturePath = join(datasetDir, 'fixtures', 'public-corpus.json')
  const safePath = await assertDatasetPathAllowedForSplit('dev', fixturePath)
  const corpus = z.strictObject({ revision: z.string().min(1), responses: z.array(response).min(1) })
    .parse(await readJSON(safePath))
  assertPrivateSafe(JSON.stringify(corpus))
  if (new Set(corpus.responses.map(({ url }) => requestKey(url))).size !== corpus.responses.length) throw new Error('Duplicate public fixture request')
  return corpus
}

export async function fixtureOutbound() {
  const requests: string[] = []
  const hits: number[] = []
  const { responses } = await publicCorpus()
  const index = new Map(responses.map((entry) => [requestKey(entry.url), entry]))
  const outbound: OutboundHttp = async (url, options = {}) => {
    options.signal?.throwIfAborted()
    if (options.method !== 'GET' || options.body) throw new Error('Frozen corpus requires a bodyless GET')
    options.beforeSend?.()
    requests.push(url)
    const fixture = index.get(requestKey(url))
    if (fixture?.status === 200) hits.push(requests.length - 1)
    return { status: fixture?.status ?? 404, headers: {}, body: Buffer.from(fixture?.body ?? '') }
  }
  return { requests, hits, patrol: new PatrolWorker(publicLookup(outbound)) }
}

export async function checkPublicCorpus() {
  const { patrol, requests } = await fixtureOutbound()
  const check = async (kind: Parameters<typeof planPublicSearch>[0], query: string) => {
    const plan = planPublicSearch(kind, query)
    if (!plan) throw new Error('Unreachable public fixture')
    return (await patrol.check(plan, new AbortController().signal, () => {}))?.text
  }
  const [release, commit, arxiv, synonym, hn, rss, broad, none] = await Promise.all([
    check('repo', 'fixture-labs/moss-index'), check('repo', 'fixture-labs/cedar-stream'),
    check('paper', 'spectral drift correction'), check('paper', 'sensor calibration drift'),
    check('discussion', 'offline synchronization'), check('news', 'battery recycling rules'),
    check('discussion', 'technology news'), check('discussion', 'no matching synthetic topic'),
  ])
  if (!release?.includes('Crash-safe index checkpoints') || !commit?.includes('Bound backpressure') ||
    !arxiv?.includes('Reference-free calibration') || arxiv !== synonym || !hn?.includes('reconcile by operation ID') ||
    !rss?.includes('labeling rules') || !broad?.includes('fountain pens') || none !== undefined ||
    !requests.some((request) => request.includes('/commits?per_page=3'))) throw new Error('Frozen corpus coverage failed')
  return { requests: requests.length, release: true, fallback: true, synonym: true, unrelated: true, noMatch: true }
}
