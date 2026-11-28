import type { WatchItem } from '@hachimi/protocol'
import { z } from 'zod'
import { canonicalPublicTopic } from './ambient-public-topics.ts'

type Entity = Pick<WatchItem, 'entityKind' | 'entityId' | 'queryTemplate' | 'publicSearchQuery'>
export const publicEntityKind = z.enum(['topic', 'paper', 'repo', 'release', 'discussion'])
export const publicSearchEndpoint = 'https://en.wikipedia.org/w/rest.php/v1/search/page'
export const publicReadEndpoint = 'https://en.wikipedia.org/w/api.php'
export type PublicQuery = Entity & Pick<WatchItem, 'resolvedPublicQuery'>

const arxiv = /^\d{4}\.\d{4,5}(?:v[1-9]\d{0,5})?$/u
const github = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/iu
const topics = new Map([['cs-ai', 'cat:cs.AI'], ['cs-lg', 'cat:cs.LG']])

function repository(id: string) {
  if (!github.test(id) || ['.', '..'].includes(id.split('/')[1]!)) return
  return id.toLowerCase()
}

export function resolvePublicQuery(entity: Entity): PublicQuery | undefined {
  const { entityKind, entityId, queryTemplate, publicSearchQuery } = entity
  if (queryTemplate === 'public_search') {
    const kind = publicEntityKind.safeParse(entityKind)
    if (kind.success && publicSearchQuery === entityId) return planPublicSearch(kind.data, publicSearchQuery)
  }
  if (publicSearchQuery !== undefined) return
  if (entityKind === 'arxiv_paper' && queryTemplate === 'arxiv_latest' && arxiv.test(entityId)) {
    const id = entityId.replace(/v\d+$/u, '')
    return { ...entity, entityId: id, resolvedPublicQuery: 'https://export.arxiv.org/api/query?' + new URLSearchParams({ id_list: id }) }
  }
  if ((entityKind === 'github_repo' || entityKind === 'public_release') && queryTemplate === 'github_latest_release') {
    const id = repository(entityId)
    if (id) return { ...entity, entityId: id, resolvedPublicQuery: 'https://api.github.com/repos/' + id + '/releases/latest' }
  }
  if (entityKind === 'approved_topic' && queryTemplate === 'arxiv_topic_latest') {
    const search = topics.get(entityId)
    if (search) return { ...entity, resolvedPublicQuery: 'https://export.arxiv.org/api/query?' + new URLSearchParams({
      search_query: search, sortBy: 'lastUpdatedDate', sortOrder: 'descending', max_results: '1',
    }) }
  }
}

export function planPublicSearch(entityKind: z.infer<typeof publicEntityKind>, candidate: string): PublicQuery | undefined {
  const topic = canonicalPublicTopic(candidate)
  if (topic) return { entityKind, entityId: topic, publicSearchQuery: topic, queryTemplate: 'public_search',
    resolvedPublicQuery: publicSearchEndpoint + '?' + new URLSearchParams({ q: topic, limit: '1' }) }
}
