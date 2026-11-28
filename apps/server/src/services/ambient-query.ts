import type { WatchItem } from '@hachimi/protocol'

type Entity = Pick<WatchItem, 'entityKind' | 'entityId' | 'queryTemplate'>
export type PublicQuery = Entity & Pick<WatchItem, 'resolvedPublicQuery'>

const arxiv = /^\d{4}\.\d{4,5}(?:v[1-9]\d{0,5})?$/u
const github = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/iu
const topics = new Map([['cs-ai', 'cat:cs.AI'], ['cs-lg', 'cat:cs.LG']])
const preapproved = new Set(['github_repo:nodejs/node', 'github_repo:microsoft/typescript'])

function repository(id: string) {
  if (!github.test(id) || ['.', '..'].includes(id.split('/')[1]!)) return
  return id.toLowerCase()
}

export function resolvePublicQuery(entity: Entity): PublicQuery | undefined {
  const { entityKind, entityId, queryTemplate } = entity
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

export function registeredPublicQuery({ entityKind, entityId }: PublicQuery) {
  return preapproved.has(entityKind + ':' + entityId)
}

export function findPublicQuery(text: string) {
  const paper = /(?:\barXiv:\s*|\bhttps:\/\/arxiv\.org\/abs\/)(\d{4}\.\d{4,5}(?:v[1-9]\d{0,5})?)(?![\w.])/iu.exec(text)?.[1]
  if (paper) return resolvePublicQuery({ entityKind: 'arxiv_paper', entityId: paper, queryTemplate: 'arxiv_latest' })
  const repo = /(?:\bgithub:\s*|\bhttps:\/\/github\.com\/)([a-z\d-]+\/[a-z\d_.-]+)(?=$|[\s<>),!?])/iu.exec(text)?.[1]
  if (repo) return resolvePublicQuery({ entityKind: 'github_repo', entityId: repo, queryTemplate: 'github_latest_release' })
  const topic = /\barxiv-topic:\s*(cs-ai|cs-lg)\b/iu.exec(text)?.[1]
  if (topic) return resolvePublicQuery({ entityKind: 'approved_topic', entityId: topic.toLowerCase(), queryTemplate: 'arxiv_topic_latest' })
}
