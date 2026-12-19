import type { OutboundHttp } from '../security/outbound-http.ts'
import { OutboundError } from '../security/outbound-http.ts'
import { isNonBlankSnapshotText } from '../db/ambient-patrol-context.ts'
import { safeSearchText } from './ambient-public-data.ts'
import { arxivPublicEndpoint, discussionPublicEndpoint, githubPublicOrigin, matchesStoredPublicQuery, newsPublicEndpoint, resolvePublicQuery } from './ambient-query.ts'
import type { PublicQuery } from './ambient-query.ts'
import { atomSnapshot, commitSnapshot, discussionSnapshot, newsRssSnapshot, releaseSnapshot, repositorySnapshot } from './ambient-snapshots.ts'
import type { PublicSnapshot } from './ambient-snapshots.ts'

export type { PublicSnapshot } from './ambient-snapshots.ts'
export type PublicLookup = (request: PublicQuery, signal: AbortSignal, fence: () => void) => Promise<PublicSnapshot | undefined>

const hnStopwords = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'with', 'by', 'from', 'as', 'is', 'are', 'how', 'why', 'what',
  'vs', 'versus', 'using', 'via', 'new', 'best', 'guide', 'overview', 'discussion', 'progress', 'updates', 'update',
])

function coreHnQuery(raw: string) {
  const tokens = raw.trim().split(/\s+/u).filter(Boolean)
  const core = tokens.filter((word) => !hnStopwords.has(word.toLowerCase()))
  const source = core.length >= 2 ? core : tokens
  return source.slice(0, source.length >= 3 ? 3 : 2).join(' ')
}

export function publicLookup(outbound: OutboundHttp): PublicLookup {
  return async (request, signal, fence) => {
    const resolved = resolvePublicQuery(request)
    if (!resolved || !matchesStoredPublicQuery(request, resolved)) throw new Error('ambient_public_query_denied')
    async function fetchPublic(url: string, accept: string) {
      fence()
      const response = await outbound(url, {
        signal, method: 'GET', totalTimeoutMs: 15_000, maxResponseBytes: 256 * 1024, beforeSend: () => { fence(); return undefined },
        headers: { accept, 'user-agent': 'Hachimi-Ambient/1' },
      })
      if (response.status >= 300 && response.status < 400) throw new OutboundError('outbound_redirect')
      if (response.status === 404) return
      if (response.status !== 200) throw new Error('ambient_public_source_failed')
      fence()
      return response.body.toString('utf8')
    }
    const url = new URL(resolved.resolvedPublicQuery)
    if (url.origin === githubPublicOrigin) {
      const accept = 'application/vnd.github+json'
      const body = await fetchPublic(url.href, accept)
      if (url.pathname === '/search/repositories') return body === undefined ? undefined : repositorySnapshot(body)
      if (body !== undefined) return releaseSnapshot(body, request.queryTemplate !== 'public_search')
      if (request.queryTemplate !== 'public_search') return
      const commits = await fetchPublic(githubPublicOrigin + '/repos/' + resolved.entityId + '/commits?per_page=3', accept)
      if (commits !== undefined) return commitSnapshot(commits)
      return
    }
    if (url.origin + url.pathname === arxivPublicEndpoint) {
      const body = await fetchPublic(url.href, 'application/atom+xml')
      if (body === undefined) return
      const id = url.searchParams.get('id_list') ?? /^id:(\S+)$/u.exec(url.searchParams.get('search_query') ?? '')?.[1]
      return atomSnapshot(body, id, request.queryTemplate !== 'public_search')
    }
    if (url.origin + url.pathname === newsPublicEndpoint) {
      const body = await fetchPublic(url.href, 'application/rss+xml, application/xml;q=0.9')
      return body === undefined ? undefined : newsRssSnapshot(body)
    }
    const body = await fetchPublic(url.href, 'application/json')
    if (body === undefined) return
    const primary = discussionSnapshot(body)
    if (primary !== undefined) return primary
    if (url.origin + url.pathname !== discussionPublicEndpoint) return undefined
    const rawQuery = resolved.publicSearchQuery ?? resolved.entityId
    const reducedQuery = coreHnQuery(rawQuery)
    if (!reducedQuery || !safeSearchText(reducedQuery)) return undefined
    const cutoffSec = Math.floor((Date.now() - 180 * 86_400_000) / 1000)
    const relevanceUrl = 'https://hn.algolia.com/api/v1/search?' + new URLSearchParams({
      query: reducedQuery,
      tags: 'story',
      hitsPerPage: '5',
      numericFilters: 'created_at_i>' + cutoffSec,
    })
    const relevanceBody = await fetchPublic(relevanceUrl, 'application/json')
    if (relevanceBody !== undefined) {
      const fallback = discussionSnapshot(relevanceBody)
      if (fallback !== undefined) return fallback
    }
    if (resolved.entityKind === 'topic') {
      const locale = /\p{Script=Han}/u.test(reducedQuery)
        ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' } : { hl: 'en-US', gl: 'US', ceid: 'US:en' }
      const newsUrl = newsPublicEndpoint + '?' + new URLSearchParams({ q: reducedQuery, ...locale })
      const newsBody = await fetchPublic(newsUrl, 'application/rss+xml, application/xml;q=0.9')
      return newsBody === undefined ? undefined : newsRssSnapshot(newsBody)
    }
    return undefined
  }
}

export class PatrolWorker {
  readonly #lookup: PublicLookup

  constructor(lookup: PublicLookup) { this.#lookup = lookup }

  async check(request: PublicQuery, signal: AbortSignal, fence: () => void) {
    const { entityKind, entityId, queryTemplate, resolvedPublicQuery, publicSearchQuery } = request
    const result = await this.#lookup({ entityKind, entityId, queryTemplate, resolvedPublicQuery, publicSearchQuery }, signal, fence)
    return result && isNonBlankSnapshotText(result.text) ? result : undefined
  }
}
