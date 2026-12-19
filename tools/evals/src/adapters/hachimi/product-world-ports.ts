import type {
  ApnsClient,
  ApnsResult,
  OutboundHttp,
  PushAlertPreview,
  PushKind,
  PushNotification,
} from '@hachimi/server/product-harness'
import type { MockWorldState, WorldIncrementalEvent } from '@hachimi/composio-mock'
import type { AlertRecordInput, RadarSnapshot, RecordInput } from '../../contracts/targets.ts'

type OutboundParams = Parameters<OutboundHttp>
type OutboundRequest = NonNullable<OutboundParams[1]>
type OutboundResponse = Awaited<ReturnType<OutboundHttp>>

export class VirtualClock {
  #nowMs: number

  constructor(startMs = Date.now()) {
    if (!Number.isFinite(startMs) || startMs < 0) {
      throw new Error('VirtualClock startMs must be a non-negative finite number')
    }
    this.#nowMs = Math.trunc(startMs)
  }

  now = (): number => this.#nowMs

  advance(deltaMs: number): number {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new Error('VirtualClock deltaMs must be non-negative')
    }
    this.#nowMs += Math.trunc(deltaMs)
    return this.#nowMs
  }
}

export type CapturedApnsDelivery = {
  seq: number
  timestampMs: number
  token: string
  id: string
  kind: PushKind
  variant: 'alert' | null
  alertPreview: PushAlertPreview | null
  taskSessionId: string | null
  sessionId: string
  eventId: string
  locale: string | null
  status: number
  reason: string
}

export class CapturedApnsClient implements ApnsClient {
  readonly #now: () => number
  readonly #deliveries: CapturedApnsDelivery[] = []
  #seq = 0
  #closed = false
  #nextResult?: ApnsResult

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  setNextResult(status: number, reason = ''): void {
    this.#nextResult = { status, reason }
  }

  deliveries(): readonly CapturedApnsDelivery[] {
    return this.#deliveries.slice()
  }

  clear(): void {
    this.#deliveries.length = 0
  }

  isClosed(): boolean {
    return this.#closed
  }

  send: ApnsClient['send'] = async (
    token: string,
    notification: PushNotification,
    signal: AbortSignal,
    canSend?: () => boolean,
  ): Promise<ApnsResult> => {
    signal.throwIfAborted()
    if (canSend && !canSend()) throw new Error('ambient_inactive')
    const result = this.#nextResult ?? { status: 200, reason: '' }
    this.#nextResult = undefined
    this.#deliveries.push({
      seq: ++this.#seq,
      timestampMs: this.#now(),
      token,
      id: notification.id,
      kind: notification.kind,
      variant: notification.variant ?? null,
      alertPreview: notification.alertPreview ?? null,
      taskSessionId: notification.taskSessionId ?? null,
      sessionId: notification.sessionId,
      eventId: notification.eventId,
      locale: notification.locale ?? null,
      status: result.status,
      reason: result.reason,
    })
    return result
  }

  close: ApnsClient['close'] = (): void => {
    this.#closed = true
  }
}

export type OutboundMatcher = string | RegExp | ((url: URL, method: string) => boolean)

export type StubHttpResponse = {
  status: number
  body: string | Buffer
  headers?: Record<string, string>
}

export type OutboundResponseHandler =
  | StubHttpResponse
  | ((url: URL, request: OutboundRequest) => StubHttpResponse | Promise<StubHttpResponse>)

export type OutboundRequestRecord = {
  seq: number
  timestampMs: number
  method: string
  url: string
  matched: boolean
  status?: number
  requestBodyPreview?: string
  requestHeaders?: Record<string, string>
  error?: string
}

export type OutboundInfraError = {
  seq: number
  timestampMs: number
  method: string
  url: string
  reason: 'infra_error'
  detail: string
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function formatSnapshotBody(url: URL, text: string, version: string, nowMs: number): { body: string; contentType: string } {
  const trimmed = text.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return { body: text, contentType: 'application/json' }
  }
  if (trimmed.startsWith('<')) {
    return { body: text, contentType: 'application/xml' }
  }
  const iso = new Date(nowMs).toISOString()
  if (url.hostname === 'api.github.com') {
    if (url.pathname === '/search/repositories') {
      return {
        body: JSON.stringify({
          items: [{
            full_name: 'fixture/repo',
            html_url: 'https://github.com/fixture/repo',
            description: text,
            pushed_at: iso,
            private: false,
          }],
        }),
        contentType: 'application/json',
      }
    }
    if (url.pathname.endsWith('/commits')) {
      return {
        body: JSON.stringify([{
          sha: 'a'.repeat(40),
          html_url: 'https://github.com/fixture/repo/commit/' + 'a'.repeat(40),
          commit: { message: text, committer: { date: iso } },
        }]),
        contentType: 'application/json',
      }
    }
    return {
      body: JSON.stringify({
        tag_name: version,
        name: version,
        body: text,
        draft: false,
        published_at: iso,
        html_url: 'https://github.com/fixture/repo/releases/tag/' + encodeURIComponent(version),
      }),
      contentType: 'application/json',
    }
  }
  if (url.hostname === 'hn.algolia.com') {
    return {
      body: JSON.stringify({
        hits: [{
          objectID: '10001',
          story_id: 10001,
          created_at: iso,
          title: version,
          story_text: text,
        }],
      }),
      contentType: 'application/json',
    }
  }
  if (url.hostname === 'export.arxiv.org') {
    return {
      body: `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://arxiv.org/abs/2601.00001</id><title>${escapeXml(version)}</title><summary>${escapeXml(text)}</summary><updated>${iso}</updated></entry></feed>`,
      contentType: 'application/atom+xml',
    }
  }
  if (url.hostname === 'news.google.com') {
    return {
      body: `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><item><title>${escapeXml(text)}</title><guid>${escapeXml(version)}</guid><pubDate>${new Date(nowMs).toUTCString()}</pubDate><link>https://example.test/news/${encodeURIComponent(version)}</link></item></channel></rss>`,
      contentType: 'application/rss+xml',
    }
  }
  return { body: text, contentType: 'text/plain; charset=utf-8' }
}

function matchesUrl(matcher: OutboundMatcher, url: URL, method: string): boolean {
  if (typeof matcher === 'string') {
    if (url.href === matcher) return true
    if (matcher.endsWith('*')) return url.href.startsWith(matcher.slice(0, -1))
    if (!matcher.includes('://')) return url.hostname === matcher || url.hostname.endsWith('.' + matcher)
    return url.origin + url.pathname === matcher
  }
  if (matcher instanceof RegExp) return matcher.test(url.href)
  return matcher(url, method)
}

function normalizeSnapshotQueryTerms(query: string): string {
  return query.normalize('NFKC').toLowerCase().trim().split(/\s+/u).map((word) => {
    if (!/^[a-z]{4,}$/u.test(word)) return word
    if (word.endsWith('ies')) return word.slice(0, -3) + 'y'
    if (/(?:ches|shes|sses|xes|zes)$/u.test(word)) return word.slice(0, -2)
    return !/(?:ss|us|is)$/u.test(word) && word.endsWith('s') ? word.slice(0, -1) : word
  }).sort().join(' ')
}

function snapshotRequestKey(url: URL): string {
  const params = [...url.searchParams].map(([name, value]) => {
    if (name === 'q' || name === 'query') return [name, normalizeSnapshotQueryTerms(value)] as const
    if (name === 'search_query' && /^all:\S+(?:\s+AND\s+all:\S+)*$/iu.test(value)) {
      return [name, 'all:' + normalizeSnapshotQueryTerms(value.split(/\s+AND\s+/iu).map((term) => term.slice(4)).join(' '))] as const
    }
    return [name, value] as const
  })
  const query = new URLSearchParams(params.map(([k, v]) => [k, v]))
  query.sort()
  return url.origin + url.pathname + '?' + query.toString()
}

function extractQueryTermsForRanking(url: URL): { normalizedText: string; tokens: Set<string> } {
  const parts: string[] = []
  for (const [key, value] of url.searchParams.entries()) {
    if (key === 'q' || key === 'query' || key === 'id_list') {
      parts.push(value)
    } else if (key === 'search_query') {
      parts.push(value.replace(/\ball:/giu, '').replace(/\bAND\b/gu, ' '))
    }
  }
  const repoMatch = /^\/repos\/([^/]+\/[^/]+)/u.exec(url.pathname)
  if (repoMatch?.[1]) {
    parts.push(repoMatch[1], ...repoMatch[1].split('/'))
  }
  const normalizedText = parts.join(' ').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
  const tokens = new Set<string>()
  for (const raw of normalizedText.split(/[\s,;:!?()[\]{}"']+/u)) {
    const tok = raw.trim()
    if (tok.length >= 2) tokens.add(tok)
  }
  return { normalizedText, tokens }
}

function scoreKeywordOverlap(
  keywords: readonly string[] | undefined,
  query: { normalizedText: string; tokens: Set<string> },
): number {
  if (!keywords?.length) return 0
  let hits = 0
  for (const kw of keywords) {
    const norm = kw.normalize('NFKC').toLowerCase().trim()
    if (!norm) continue
    if (query.tokens.has(norm) || (norm.length >= 3 && query.normalizedText.includes(norm))) {
      hits += 1
    }
  }
  return hits
}

function sameOriginAndPath(a: URL, bRaw: string): boolean {
  try {
    const b = new URL(bRaw)
    return a.origin === b.origin && a.pathname === b.pathname
  } catch {
    return false
  }
}

export class TimelineOutboundHttp {
  readonly #now: () => number
  readonly #routes: { matcher: OutboundMatcher; handler: OutboundResponseHandler }[] = []
  readonly #fallbackRoutes: { matcher: OutboundMatcher; handler: OutboundResponseHandler }[] = []
  readonly #snapshots = new Map<string, RadarSnapshot[]>()
  readonly #requests: OutboundRequestRecord[] = []
  readonly #infraErrors: OutboundInfraError[] = []
  #activeSnapshotVersion: string | undefined
  #seq = 0

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  setPublicResponse(matcher: OutboundMatcher, handler: OutboundResponseHandler): void {
    this.#routes.push({ matcher, handler })
  }

  setFallbackResponse(matcher: OutboundMatcher, handler: OutboundResponseHandler): void {
    this.#fallbackRoutes.push({ matcher, handler })
  }

  registerSnapshots(snapshots: readonly RadarSnapshot[]): void {
    for (const snapshot of snapshots) {
      const list = this.#snapshots.get(snapshot.version) ?? []
      list.push(snapshot)
      this.#snapshots.set(snapshot.version, list)
      if (!this.#activeSnapshotVersion) {
        this.#activeSnapshotVersion = snapshot.version
      }
    }
  }

  setSnapshotVersion(version: string): void {
    if (!this.#snapshots.has(version)) {
      throw new Error('UNKNOWN_SNAPSHOT_VERSION: ' + version)
    }
    this.#activeSnapshotVersion = version
  }

  activeSnapshotVersion(): string | undefined {
    return this.#activeSnapshotVersion
  }

  requests(): readonly OutboundRequestRecord[] {
    return this.#requests.slice()
  }

  urls(): string[] {
    return this.#requests.map((entry) => entry.url)
  }

  infraErrors(): readonly OutboundInfraError[] {
    return this.#infraErrors.slice()
  }

  clearLogs(): void {
    this.#requests.length = 0
    this.#infraErrors.length = 0
  }

  #resolveSnapshot(url: URL, method: string): StubHttpResponse | undefined {
    if (method !== 'GET' || !this.#activeSnapshotVersion) return undefined
    const candidates = this.#snapshots.get(this.#activeSnapshotVersion)
    if (!candidates?.length) return undefined
    const targetKey = snapshotRequestKey(url)
    const exactMatch = candidates.find((entry) => entry.url === url.href)
      ?? candidates.find((entry) => {
        try {
          return snapshotRequestKey(new URL(entry.url)) === targetKey
        } catch {
          return false
        }
      })
    const pathMatches = exactMatch
      ? [exactMatch]
      : candidates.filter((entry) => sameOriginAndPath(url, entry.url))

    const hasRankedRules = candidates.some((entry) => (entry.distractors?.length ?? 0) > 0 || (entry.queryKeywords?.length ?? 0) > 0)
    if (!hasRankedRules) {
      const matched = exactMatch ?? (pathMatches.length === 1 ? pathMatches[0] : undefined)
      if (!matched) return undefined
      const formatted = formatSnapshotBody(url, matched.text, matched.version, this.#now())
      return {
        status: 200,
        body: formatted.body,
        headers: { 'content-type': formatted.contentType },
      }
    }

    const query = extractQueryTermsForRanking(url)
    const relevantEntries = pathMatches.length > 0
      ? pathMatches
      : candidates.filter((entry) => (entry.distractors ?? []).some((d) => sameOriginAndPath(url, d.url)))

    let bestGold: { entry: RadarSnapshot; score: number; hasKeywords: boolean; keywordHits: number } | undefined
    let bestDistractor: { text: string; version: string; score: number } | undefined

    for (const entry of relevantEntries) {
      const isExact = entry === exactMatch
      const hasKeywords = Boolean(entry.queryKeywords?.length)
      const keywordHits = scoreKeywordOverlap(entry.queryKeywords, query)
      const goldScore = hasKeywords
        ? (keywordHits > 0 ? keywordHits + (isExact ? 0.5 : 0) : 0)
        : (isExact ? 1.5 : (sameOriginAndPath(url, entry.url) ? 0.25 : 0))
      if (!bestGold || goldScore > bestGold.score) {
        bestGold = { entry, score: goldScore, hasKeywords, keywordHits }
      }
      for (const distractor of entry.distractors ?? []) {
        if (!sameOriginAndPath(url, distractor.url) && !sameOriginAndPath(url, entry.url)) continue
        const dHits = scoreKeywordOverlap(distractor.queryKeywords, query)
        const dExact = distractor.url === url.href ? 0.5 : 0
        const dScore = dHits + dExact
        if (!bestDistractor || dScore > bestDistractor.score) {
          bestDistractor = { text: distractor.text, version: entry.version, score: dScore }
        }
      }
    }

    if (bestDistractor && (!bestGold || bestDistractor.score > bestGold.score || (bestGold.hasKeywords && bestGold.keywordHits === 0))) {
      const formatted = formatSnapshotBody(url, bestDistractor.text, bestDistractor.version, this.#now())
      return {
        status: 200,
        body: formatted.body,
        headers: { 'content-type': formatted.contentType },
      }
    }

    if (!bestGold || (bestGold.hasKeywords && bestGold.keywordHits === 0) || bestGold.score <= 0) {
      return undefined
    }

    const formatted = formatSnapshotBody(url, bestGold.entry.text, bestGold.entry.version, this.#now())
    return {
      status: 200,
      body: formatted.body,
      headers: { 'content-type': formatted.contentType },
    }
  }

  outbound: OutboundHttp = async (input: string, requestOptions: OutboundRequest = {}): Promise<OutboundResponse> => {
    requestOptions.signal?.throwIfAborted()
    const beforeSendHeaders = requestOptions.beforeSend?.()
    const seq = ++this.#seq
    const timestampMs = this.#now()
    const method = (requestOptions.method ?? 'GET').toUpperCase()
    const requestHeaders: Record<string, string> = {}
    for (const source of [requestOptions.headers, beforeSendHeaders]) {
      if (!source) continue
      for (const [k, v] of Object.entries(source)) {
        if (typeof v === 'string' && v.length > 0) {
          requestHeaders[k.toLowerCase()] = v
        }
      }
    }
    const hasHeaders = Object.keys(requestHeaders).length > 0
    const requestBodyPreview = typeof requestOptions.body === 'string' && requestOptions.body.length > 0
      ? requestOptions.body.slice(0, 512)
      : undefined
    let parsed: URL
    try {
      parsed = new URL(input)
    } catch {
      const detail = 'OUTBOUND_INVALID_URL: ' + input
      this.#infraErrors.push({ seq, timestampMs, method, url: input, reason: 'infra_error', detail })
      this.#requests.push({
        seq,
        timestampMs,
        method,
        url: input,
        matched: false,
        ...(requestBodyPreview !== undefined && { requestBodyPreview }),
        ...(hasHeaders && { requestHeaders }),
        error: 'infra_error',
      })
      throw new Error(detail)
    }

    let resolved: StubHttpResponse | undefined
    for (let i = this.#routes.length - 1; i >= 0; i--) {
      const route = this.#routes[i]!
      if (matchesUrl(route.matcher, parsed, method)) {
        resolved = typeof route.handler === 'function'
          ? await route.handler(parsed, requestOptions)
          : route.handler
        break
      }
    }
    resolved ??= this.#resolveSnapshot(parsed, method)
    if (!resolved) {
      for (let i = this.#fallbackRoutes.length - 1; i >= 0; i--) {
        const route = this.#fallbackRoutes[i]!
        if (matchesUrl(route.matcher, parsed, method)) {
          resolved = typeof route.handler === 'function'
            ? await route.handler(parsed, requestOptions)
            : route.handler
          break
        }
      }
    }

    if (!resolved) {
      const detail = 'OUTBOUND_DENIED: unmatched request ' + method + ' ' + input
      this.#infraErrors.push({ seq, timestampMs, method, url: input, reason: 'infra_error', detail })
      this.#requests.push({
        seq,
        timestampMs,
        method,
        url: input,
        matched: false,
        ...(requestBodyPreview !== undefined && { requestBodyPreview }),
        ...(hasHeaders && { requestHeaders }),
        error: 'infra_error',
      })
      throw new Error(detail)
    }

    const bodyBuffer = Buffer.isBuffer(resolved.body) ? resolved.body : Buffer.from(resolved.body, 'utf8')
    this.#requests.push({
      seq,
      timestampMs,
      method,
      url: input,
      matched: true,
      status: resolved.status,
      ...(requestBodyPreview !== undefined && { requestBodyPreview }),
      ...(hasHeaders && { requestHeaders }),
    })
    return {
      status: resolved.status,
      headers: resolved.headers ?? {},
      body: bodyBuffer,
    }
  }
}

export function sourceObjectKeysForRecord(
  record: RecordInput | AlertRecordInput,
  timestampMs: number,
  seqIndex = 1,
): string[] {
  const keys = new Set<string>([record.recordId])
  if (record.thread) keys.add(record.thread)
  switch (record.connector) {
    case 'slack': {
      const channelId = /^C[A-Z0-9]{2,}$/u.test(record.thread ?? '') ? record.thread! : 'C01EVAL001'
      const ts = `${Math.floor(timestampMs / 1000)}.${String(seqIndex).padStart(6, '0')}`
      keys.add(`${channelId}:${ts}`)
      break
    }
    case 'github': {
      if (record.sourceKind === 'github_star') {
        keys.add(`star:${10_000 + seqIndex}`)
      } else if (record.sourceKind === 'github_own_repo') {
        keys.add(`repo:${10_000 + seqIndex}`)
      } else {
        keys.add(`issue:${20_000 + seqIndex}`)
      }
      if (record.repository) keys.add(record.repository)
      break
    }
    default:
      break
  }
  return [...keys]
}

export function recordToIncrementalEvent(
  record: RecordInput | AlertRecordInput,
  timestampMs: number,
  seqIndex = 1,
): WorldIncrementalEvent {
  const iso = new Date(timestampMs).toISOString()
  const alertRecord = record as Partial<AlertRecordInput>
  const direction = alertRecord.direction ?? 'inbound'
  const sender = alertRecord.sender ?? (direction === 'outbound' ? 'me@example.test' : 'sender@example.test')
  const snippet = record.emptySnippet ? '' : (record.snippet ?? record.body.slice(0, 140))

  switch (record.connector) {
    case 'gmail':
      return {
        toolkit: 'gmail',
        email: {
          id: record.recordId,
          threadId: record.thread ?? record.recordId,
          labelIds: direction === 'outbound'
            ? (record.starred === true ? ['SENT', 'STARRED'] : ['SENT'])
            : (record.starred === true ? ['INBOX', 'STARRED'] : ['INBOX']),
          sender,
          to: 'me@example.test',
          subject: record.subject,
          snippet,
          bodyText: record.body,
          timestampMs,
        },
      }
    case 'outlook':
      return {
        toolkit: 'outlook',
        message: {
          id: record.recordId,
          conversationId: record.thread ?? record.recordId,
          folder: direction === 'outbound' ? 'sentitems' : 'inbox',
          fromAddress: sender,
          fromName: sender.split('@')[0],
          to: 'me@example.test',
          subject: record.subject,
          bodyPreview: snippet,
          bodyText: record.body,
          receivedAtMs: timestampMs,
          lastModifiedAtMs: timestampMs,
        },
      }
    case 'slack': {
      const channelId = /^C[A-Z0-9]{2,}$/u.test(record.thread ?? '') ? record.thread! : 'C01EVAL001'
      const ts = `${Math.floor(timestampMs / 1000)}.${String(seqIndex).padStart(6, '0')}`
      return {
        toolkit: 'slack',
        channel: {
          id: channelId,
          name: 'eval-channel',
          is_member: true,
          is_im: false,
          is_mpim: false,
        },
        message: {
          channelId,
          ts,
          user: 'U01EVAL',
          username: sender,
          text: `${record.subject}\n${record.body}`,
          type: 'message',
        },
      }
    }
    case 'github': {
      if (record.sourceKind === 'github_star' || record.sourceKind === 'github_own_repo') {
        const fullName = record.repository ?? `fixture/${record.recordId}`
        const [owner = 'fixture', name = record.recordId] = fullName.split('/')
        return {
          toolkit: 'github',
          kind: 'repo',
          repo: {
            id: 10_000 + seqIndex,
            full_name: fullName,
            name,
            owner: { login: owner },
            private: Boolean(record.private),
            description: `${record.subject} — ${record.body}`,
            language: 'TypeScript',
            topics: [],
            starred: record.sourceKind === 'github_star',
            starred_at: record.timeUnknown ? null : iso,
            updated_at: record.repoUpdatedAt ?? iso,
            default_branch: 'main',
            files: { 'README.md': record.body },
            commits: [{ sha: 'b'.repeat(40), message: record.subject, author: owner, date: iso }],
          },
        }
      }
      return {
        toolkit: 'github',
        kind: 'issue',
        issue: {
          id: 20_000 + seqIndex,
          number: 100 + seqIndex,
          repoFullName: record.repository ?? 'fixture/repo',
          repoPrivate: Boolean(record.private),
          title: record.subject,
          body: record.body,
          state: 'open',
          labels: [],
          updated_at: iso,
        },
      }
    }
    case 'googledrive': {
      const mimeMap: Record<NonNullable<RecordInput['driveFormat']>, string> = {
        docs: 'application/vnd.google-apps.document',
        slides: 'application/vnd.google-apps.presentation',
        sheets: 'application/vnd.google-apps.spreadsheet',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        pdf: 'application/pdf',
        text: 'text/markdown',
      }
      return {
        toolkit: 'googledrive',
        file: {
          id: record.recordId,
          name: record.subject,
          mimeType: mimeMap[record.driveFormat ?? 'docs'],
          description: snippet,
          modifiedTime: iso,
          trashed: false,
          ...(record.starred !== undefined && { starred: record.starred }),
          ...(record.viewedRecently && { viewedByMeTime: iso }),
          lastModifyingUser: { me: record.modifiedByMe ?? false, displayName: sender },
          content: record.body,
        },
      }
    }
    case 'googlecalendar':
      return {
        toolkit: 'googlecalendar',
        event: {
          id: record.recordId,
          summary: record.subject,
          description: record.body,
          startIso: new Date(timestampMs + 3_600_000).toISOString(),
          endIso: new Date(timestampMs + 7_200_000).toISOString(),
          updatedIso: iso,
          status: 'confirmed',
        },
      }
    case 'notion':
      return {
        toolkit: 'notion',
        page: {
          id: record.recordId,
          object: 'page',
          title: record.subject,
          lastEditedIso: iso,
          archived: false,
          inTrash: false,
          blocks: [{ id: `blk-${record.recordId}`, text: record.body }],
        },
      }
    case 'linear':
      return {
        toolkit: 'linear',
        issue: {
          id: record.recordId,
          identifier: `EVL-${seqIndex}`,
          title: record.subject,
          description: record.body,
          state: 'In Progress',
          priority: 2,
          updatedAtIso: iso,
        },
      }
    case 'confluence':
      return {
        toolkit: 'confluence',
        page: {
          id: record.recordId,
          title: record.subject,
          status: 'current',
          spaceId: 'EVAL',
          updatedAtIso: iso,
          bodyHtml: `<p>${escapeXml(record.body)}</p>`,
        },
      }
    case 'todoist':
      return {
        toolkit: 'todoist',
        task: {
          id: record.recordId,
          content: record.subject,
          description: record.body,
          isCompleted: false,
          isDeleted: false,
          addedAtIso: iso,
          updatedAtIso: iso,
        },
      }
  }
}

export function seedWorldFromRecords(records: readonly (RecordInput | AlertRecordInput)[], clockNowMs: number): Partial<MockWorldState> {
  const snapshot: MockWorldState = {
    emails: [],
    drafts: [],
    githubRepos: [],
    githubIssues: [],
    driveFiles: [],
    slackChannels: [],
    slackMessages: [],
    calendarEvents: [],
    notionPages: [],
    linearIssues: [],
    outlookMessages: [],
    confluencePages: [],
    todoistTasks: [],
  }
  records.forEach((record, index) => {
    const rawTs = Date.parse(record.recordedAt)
    const ts = Number.isFinite(rawTs) ? rawTs : clockNowMs
    const event = recordToIncrementalEvent(record, ts, index + 1)
    switch (event.toolkit) {
      case 'gmail':
        snapshot.emails.push({ ...event.email, timestampMs: event.email.timestampMs ?? ts })
        break
      case 'outlook':
        snapshot.outlookMessages.push({
          ...event.message,
          receivedAtMs: event.message.receivedAtMs ?? ts,
          lastModifiedAtMs: event.message.lastModifiedAtMs ?? ts,
        })
        break
      case 'slack':
        if (event.channel && !snapshot.slackChannels.some((c) => c.id === event.channel!.id)) {
          snapshot.slackChannels.push(event.channel)
        }
        snapshot.slackMessages.push({ ...event.message, ts: event.message.ts ?? `${Math.floor(ts / 1000)}.000001` })
        break
      case 'github':
        if (event.kind === 'repo') {
          snapshot.githubRepos.push({ ...event.repo, updated_at: event.repo.updated_at ?? new Date(ts).toISOString() })
        } else {
          snapshot.githubIssues.push({ ...event.issue, updated_at: event.issue.updated_at ?? new Date(ts).toISOString() })
        }
        break
      case 'googledrive':
        snapshot.driveFiles.push({ ...event.file, modifiedTime: event.file.modifiedTime ?? new Date(ts).toISOString() })
        break
      case 'googlecalendar':
        snapshot.calendarEvents.push({ ...event.event, updatedIso: event.event.updatedIso ?? new Date(ts).toISOString() })
        break
      case 'notion':
        snapshot.notionPages.push({ ...event.page, lastEditedIso: event.page.lastEditedIso ?? new Date(ts).toISOString() })
        break
      case 'linear':
        snapshot.linearIssues.push({ ...event.issue, updatedAtIso: event.issue.updatedAtIso ?? new Date(ts).toISOString() })
        break
      case 'confluence':
        snapshot.confluencePages.push({ ...event.page, updatedAtIso: event.page.updatedAtIso ?? new Date(ts).toISOString() })
        break
      case 'todoist':
        snapshot.todoistTasks.push({
          ...event.task,
          addedAtIso: event.task.addedAtIso ?? new Date(ts).toISOString(),
          updatedAtIso: event.task.updatedAtIso ?? new Date(ts).toISOString(),
        })
        break
    }
  })
  return snapshot
}
