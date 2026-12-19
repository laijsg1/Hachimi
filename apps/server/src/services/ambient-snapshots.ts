import { z } from 'zod'
import { hash } from './broker-tools.ts'
import { cleanHttpsPublicUrl, cleanPublicUrl, projectAmbientText } from './ambient-public-data.ts'

const string = z.string()
const release = z.object({ tag_name: string.min(1).max(256), body: string.nullish(), name: string.nullish(),
  published_at: string.nullish(), html_url: string.optional(), draft: z.literal(false) })
const commits = z.array(z.object({
  sha: string.regex(/^[a-f0-9]{40}$/iu), html_url: string, commit: z.object({
    message: string, committer: z.object({ date: string }).nullish(), author: z.object({ date: string }).nullish(),
  }),
}))
const repositories = z.object({ items: z.array(z.object({
  full_name: string, html_url: string, description: string.nullish(), pushed_at: string.nullish(), updated_at: string.nullish(),
  private: z.literal(false),
})) })
const discussions = z.object({ hits: z.array(z.object({
  objectID: string, story_id: z.int().positive().nullish(), created_at: string,
  title: string.nullish(), story_title: string.nullish(), url: string.nullish(), story_url: string.nullish(),
  story_text: string.nullish(), comment_text: string.nullish(),
})) })

type Item = { id: string; headlineId?: string; title?: string; summary?: string | null; date?: string; url?: string }
export type SeenNewsItem = { key: string; seenAtMs: number }
export type PublicSnapshot = { version: string; text: string; fingerprint?: string; seenItems?: SeenNewsItem[] }

function clean(text: string) {
  return text.replace(/<[^<>]*>/gu, ' ')
    .replace(/&(?:amp|lt|gt|quot|apos);/gu, (entity) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity] ?? '')
    .replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 2400)
}

function nonEmptySnapshot(result: PublicSnapshot | undefined): PublicSnapshot | undefined {
  if (!result) return undefined
  return result.text.replace(/[\s\u3000]+/gu, ' ').trim().length > 0 ? result : undefined
}

function snapshot(items: Item[]): PublicSnapshot | undefined {
  if (!items.length) return
  return nonEmptySnapshot({
    version: items.map(({ id }) => id).join(','),
    text: items.map(({ title, summary, date, url }) => {
      const main = [title, summary].filter((value): value is string => Boolean(value))
        .map((value) => projectAmbientText(clean(value), (text) => text)).join(' — ')
      const timestamp = date && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() + ' ' : ''
      return timestamp + main + (url ? '\nSource: ' + url : '')
    }).join('\n\n'),
  })
}

function githubLink(value: string | undefined) {
  const url = value && cleanPublicUrl(value)
  return url && new URL(url).origin === 'https://github.com' ? url : undefined
}

export function releaseSnapshot(body: string, legacy = false) {
  const item = release.parse(JSON.parse(body))
  if (legacy && !item.html_url && !item.published_at) return nonEmptySnapshot({ version: item.tag_name, text: clean(item.body ?? '') })
  return snapshot([{ id: item.tag_name, title: item.name ?? item.tag_name, summary: item.body, date: item.published_at ?? undefined,
    url: githubLink(item.html_url) }])
}

export function commitSnapshot(body: string) {
  return snapshot(commits.parse(JSON.parse(body)).slice(0, 3).map(({ sha, html_url, commit }) => ({
    id: sha, summary: commit.message, date: commit.committer?.date ?? commit.author?.date, url: githubLink(html_url),
  })))
}

export function repositorySnapshot(body: string) {
  return snapshot(repositories.parse(JSON.parse(body)).items.slice(0, 3).map((item) => ({
    id: item.full_name, title: item.full_name, summary: item.description, date: item.pushed_at ?? item.updated_at ?? undefined,
    url: githubLink(item.html_url),
  })))
}

function atomValue(entry: string, name: string) {
  return new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'u').exec(entry)?.[1]?.trim()
}

export function atomSnapshot(body: string, paperId?: string, legacy = false) {
  const items: Item[] = []
  for (const [, entry] of body.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gu)) {
    const id = /^https?:\/\/(?:www\.)?arxiv\.org\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?)$/u.exec(atomValue(entry!, 'id') ?? '')?.[1]
    const summary = atomValue(entry!, 'summary')
    if (!id || !summary || (paperId && id.replace(/v\d+$/u, '') !== paperId)) continue
    if (legacy && !atomValue(entry!, 'updated')) return nonEmptySnapshot({ version: id, text: clean(summary) })
    items.push({ id, title: atomValue(entry!, 'title'), summary, date: atomValue(entry!, 'updated') ?? atomValue(entry!, 'published'),
      url: 'https://arxiv.org/abs/' + id })
    if (items.length === 3) break
  }
  return snapshot(items)
}

export function discussionSnapshot(body: string) {
  return snapshot(discussions.parse(JSON.parse(body)).hits.slice(0, 5).flatMap((item) => {
    const id = String(item.story_id ?? item.objectID)
    if (!/^\d{1,12}$/u.test(id)) return []
    const article = cleanPublicUrl(item.url ?? item.story_url ?? '', true)
    return [{
      id: item.objectID, title: item.title ?? item.story_title ?? undefined, summary: item.story_text ?? item.comment_text,
      date: item.created_at, url: article ?? 'https://news.ycombinator.com/item?id=' + id,
    }]
  }))
}


function rssValue(entry: string, name: string) {
  const value = atomValue(entry, name)?.slice(0, 4096) ?? ''
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/u.exec(value)?.[1] ?? value
  return cdata.replace(/&(?:#(\d{1,7})|#x([a-f0-9]{1,6})|amp|lt|gt|quot|apos);/giu, (entity, decimal: string | undefined, hex: string | undefined) => {
    const codepoint = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : 0
    if (codepoint > 0 && codepoint <= 0x10ffff && !(codepoint >= 0xd800 && codepoint <= 0xdfff)) return String.fromCodePoint(codepoint)
    return ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity] ?? ''
  })
}

function rssSourceTag(entry: string) {
  const match = /<source(?:\s+([^>]*))?>([\s\S]*?)<\/source>/iu.exec(entry)
  if (!match) return { name: '', homepage: undefined as string | undefined }
  const attrs = match[1] ?? ''
  const urlAttr = /\burl\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(attrs)
  const rawName = (match[2] ?? '').slice(0, 1024)
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/u.exec(rawName.trim())?.[1] ?? rawName
  const decodedName = clean(cdata.replace(/&(?:amp|lt|gt|quot|apos);/giu, (entity) =>
    ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity] ?? ''))
  const rawUrl = (urlAttr?.[1] ?? urlAttr?.[2] ?? '').trim()
  const homepage = rawUrl ? cleanHttpsPublicUrl(rawUrl) : undefined
  return { name: decodedName, homepage }
}

function stripPublisherSuffix(title: string, sourceName: string) {
  if (!sourceName) return title
  for (const sep of [' - ', ' | ', ' — ', ' – ']) {
    if (title.endsWith(sep + sourceName)) {
      const stripped = title.slice(0, -(sep.length + sourceName.length)).trim()
      if (stripped) return stripped
    }
  }
  return title
}

function normalizeHeadlineKey(title: string) {
  return title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

export function decodeGoogleNewsArticleUrl(rawLink: string): string | undefined {
  const match = /^https:\/\/news\.google\.com\/rss\/articles\/((?:CBMi|CAIi)[A-Za-z0-9_-]{8,512})(?:[?#]|$)/u.exec(rawLink.trim())
  if (!match) return undefined
  const token = match[1]!
  if (token.startsWith('CAIi')) return undefined // encrypted new-format token; never redirect
  try {
    const bytes = Buffer.from(token, 'base64url')
    if (bytes.length > 2048) return undefined
    const ascii = bytes.toString('latin1')
    for (const urlMatch of ascii.matchAll(/https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{6,512}/gu)) {
      const candidate = urlMatch[0].replace(/[\x00-\x1f\x7f"'<>]+.*$/u, '')
      const cleaned = cleanHttpsPublicUrl(candidate)
      if (!cleaned) continue
      const hostname = new URL(cleaned).hostname.toLowerCase()
      if (hostname !== 'news.google.com' && !hostname.endsWith('.news.google.com')) return cleaned
    }
  } catch {
    return undefined
  }
  return undefined
}

export function newsRssSnapshot(body: string, nowMs = Date.now()): PublicSnapshot | undefined {
  if (Buffer.byteLength(body) > 256 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(body)) throw new Error('ambient_rss_denied')
  const items = new Map<string, Item>()
  const seenHeadlines = new Set<string>()
  let count = 0
  for (const [, entry] of body.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gu)) {
    if (++count > 30) break
    const { name: sourceName, homepage } = rssSourceTag(entry!)
    const rawTitle = clean(rssValue(entry!, 'title'))
    const title = stripPublisherSuffix(rawTitle, sourceName)
    if (!title) continue
    const headlineKey = normalizeHeadlineKey(title)
    if (seenHeadlines.has(headlineKey)) continue
    seenHeadlines.add(headlineKey)
    const guid = rssValue(entry!, 'guid')
    const headlineId = hash(headlineKey)
    const id = hash(guid || headlineKey)
    const rawLink = rssValue(entry!, 'link')
    const decodedGoogleLink = decodeGoogleNewsArticleUrl(rawLink)
    const isGoogleWrapper = /^https?:\/\/news\.google\.com\//iu.test(rawLink)
    const articleUrl = decodedGoogleLink ?? (isGoogleWrapper ? undefined : cleanHttpsPublicUrl(rawLink))
    const summaryParts = [sourceName, !articleUrl && homepage ? `媒体主页: ${homepage}` : ''].filter(Boolean)
    if (!items.has(id)) {
      items.set(id, {
        id,
        headlineId,
        title,
        summary: summaryParts.join(' · ') || null,
        date: rssValue(entry!, 'pubDate'),
        url: articleUrl,
      })
    }
  }
  const top = [...items.values()].slice(0, 5)
  const result = snapshot(top)
  if (!result) return undefined
  const seenItems = top.map((item) => ({ key: item.headlineId ?? item.id, seenAtMs: nowMs }))
  return { ...result, fingerprint: hash(top.map(({ id }) => id).sort().join(',')), seenItems }
}
