import type { WatchItem } from '@hachimi/protocol'
import { z } from 'zod'
import { safeSearchText } from './ambient-public-data.ts'

type Entity = Pick<WatchItem, 'entityKind' | 'entityId' | 'queryTemplate' | 'publicSearchQuery'>
export const publicEntityKind = z.enum(['topic', 'paper', 'repo', 'release', 'discussion', 'news'])
export const githubPublicOrigin = 'https://api.github.com'
export const arxivPublicEndpoint = 'https://export.arxiv.org/api/query'
export const newsPublicEndpoint = 'https://news.google.com/rss/search'
export const discussionPublicEndpoint = 'https://hn.algolia.com/api/v1/search_by_date'
export type PublicQuery = Entity & Pick<WatchItem, 'resolvedPublicQuery'>

const arxiv = /^\d{4}\.\d{4,5}(?:v[1-9]\d{0,5})?$/u
const github = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/iu
const internetDraft = /^draft-(?:ietf|irtf|iab)-[a-z0-9]{2,16}-[a-z0-9-]{2,80}$/iu
const standardId = /^(?:cve-\d{4}-\d{4,7}|ghsa-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|cwe-\d{1,5}|rfc[- ]?\d{3,5}|pep[- ]?\d{3,4}|jep[- ]?\d{3,4}|eip[- ]?\d{1,5}|bip[- ]?\d{1,4})$/iu
const phrase = /^[@\p{L}\p{N}][\p{L}\p{N}\p{M} ._+#/@-]*$/u

function repository(id: string) {
  if (!github.test(id) || ['.', '..'].includes(id.split('/')[1]!)) return
  return id.toLowerCase()
}

function extractGithubRepo(raw: string): string | undefined {
  const exact = repository(raw)
  if (exact) return exact
  const matches = new Set<string>()
  const pattern = /(?:^|\s)([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100})(?=\s|$)/giu
  for (const m of raw.matchAll(pattern)) {
    const repo = repository(m[1]!)
    if (repo) matches.add(repo)
  }
  return matches.size === 1 ? [...matches][0] : undefined
}

function extractArxivId(raw: string): string | undefined {
  const stripped = raw.replace(/^arxiv:\s*/iu, '')
  if (arxiv.test(stripped)) return stripped.replace(/v[1-9]\d{0,5}$/iu, '')
  const match = /(?:^|\s)(?:arxiv:\s*)?(\d{4}\.\d{4,5})(?:v[1-9]\d{0,5})?(?=$|\s|[,;.)\]])/iu.exec(raw)
  return match?.[1]
}

export function isStructuredPublicIdentifier(kind: z.infer<typeof publicEntityKind>, query: string) {
  if (internetDraft.test(query) || standardId.test(query)) return true
  return kind === 'paper' ? arxiv.test(query) : (kind === 'repo' || kind === 'release') && Boolean(repository(query))
}

function searchUrl(endpoint: string, parameters: Record<string, string>) {
  return endpoint + '?' + new URLSearchParams(parameters)
}

export function resolvePublicQuery(entity: Entity | PublicQuery): PublicQuery | undefined {
  const { entityKind, entityId, queryTemplate, publicSearchQuery } = entity
  if (queryTemplate === 'public_search') {
    const kind = publicEntityKind.safeParse(entityKind)
    if (kind.success && publicSearchQuery === entityId) {
      const canonical = planPublicSearch(kind.data, publicSearchQuery)
      if ('resolvedPublicQuery' in entity && typeof entity.resolvedPublicQuery === 'string') {
        if (canonical && matchesStoredPublicQuery(entity, canonical)) return canonical
        const legacy = buildPublicSearchPlan(kind.data, publicSearchQuery, false)
        if (legacy && legacy.resolvedPublicQuery === entity.resolvedPublicQuery) return legacy
      }
      return canonical
    }
  }
  if (publicSearchQuery !== undefined) return
  if (entityKind === 'arxiv_paper' && queryTemplate === 'arxiv_latest' && arxiv.test(entityId)) {
    const id = entityId.replace(/v\d+$/u, '')
    return { ...entity, entityId: id, resolvedPublicQuery: searchUrl(arxivPublicEndpoint, { id_list: id }) }
  }
  if ((entityKind === 'github_repo' || entityKind === 'public_release') && queryTemplate === 'github_latest_release') {
    const id = repository(entityId)
    if (id) return { ...entity, entityId: id, resolvedPublicQuery: githubPublicOrigin + '/repos/' + id + '/releases/latest' }
  }
  if (entityKind === 'approved_topic' && queryTemplate === 'arxiv_topic_latest' && /^[a-z]{2,8}-[a-z]{2}$/u.test(entityId)) {
    const [group, category] = entityId.split('-')
    return { ...entity, resolvedPublicQuery: searchUrl(arxivPublicEndpoint, {
      search_query: 'cat:' + group + '.' + category!.toUpperCase(), sortBy: 'lastUpdatedDate', sortOrder: 'descending', max_results: '1',
    }) }
  }
}

export function matchesStoredPublicQuery(request: PublicQuery, resolved: PublicQuery) {
  if (resolved.entityId !== request.entityId || resolved.publicSearchQuery !== request.publicSearchQuery) return false
  if (resolved.resolvedPublicQuery === request.resolvedPublicQuery) return true
  return request.queryTemplate === 'public_search' && request.publicSearchQuery !== undefined && (
    request.resolvedPublicQuery === searchUrl('https://en.wikipedia.org/w/rest.php/v1/search/page',
      { q: request.publicSearchQuery, limit: '1' })
    || request.resolvedPublicQuery === searchUrl(discussionPublicEndpoint,
      { query: request.publicSearchQuery, tags: 'story', hitsPerPage: '5' })
  )
}

function buildPublicSearchPlan(
  entityKind: z.infer<typeof publicEntityKind>,
  candidate: string,
  extractEmbeddedId: boolean,
): PublicQuery | undefined {
  const raw = candidate.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  if (raw.length < 2 || raw.length > 200 || !safeSearchText(raw)) return
  const repoKind = entityKind === 'repo' || entityKind === 'release'
  const repo = repoKind ? (extractEmbeddedId ? extractGithubRepo(raw) : repository(raw)) : undefined
  const strippedArxiv = raw.replace(/^arxiv:\s*/iu, '')
  const paperId = entityKind === 'paper'
    ? (extractEmbeddedId
        ? extractArxivId(raw)
        : (arxiv.test(strippedArxiv) ? strippedArxiv.replace(/v[1-9]\d{0,5}$/iu, '') : undefined))
    : undefined
  if (!repo && !paperId && !phrase.test(raw)) return
  const query = repo ?? paperId ?? raw
  let resolvedPublicQuery: string
  if (repoKind) {
    resolvedPublicQuery = repo
      ? githubPublicOrigin + '/repos/' + repo + '/releases/latest'
      : searchUrl(githubPublicOrigin + '/search/repositories', { q: query, sort: 'updated', order: 'desc', per_page: '3' })
  } else if (entityKind === 'paper') {
    const arxivQuery = paperId
      ? 'id:' + paperId
      : query.split(/\s+/u).map((term) => 'all:' + term).join(' AND ')
    resolvedPublicQuery = searchUrl(arxivPublicEndpoint, {
      search_query: arxivQuery, sortBy: 'lastUpdatedDate', sortOrder: 'descending', max_results: '3',
    })
  } else if (entityKind === 'news' || /\p{Script=Han}/u.test(query)) {
    const locale = /\p{Script=Han}/u.test(query)
      ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' } : { hl: 'en-US', gl: 'US', ceid: 'US:en' }
    resolvedPublicQuery = searchUrl(newsPublicEndpoint, { q: query, ...locale })
  } else {
    resolvedPublicQuery = searchUrl(discussionPublicEndpoint, { query, tags: 'story', hitsPerPage: '5' })
  }
  return { entityKind, entityId: query, publicSearchQuery: query, queryTemplate: 'public_search', resolvedPublicQuery }
}

export function planPublicSearch(entityKind: z.infer<typeof publicEntityKind>, candidate: string): PublicQuery | undefined {
  return buildPublicSearchPlan(entityKind, candidate, true)
}
