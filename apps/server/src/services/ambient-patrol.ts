import { z } from 'zod'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { OutboundError } from '../security/outbound-http.ts'
import { resolvePublicQuery } from './ambient-query.ts'
import type { PublicQuery } from './ambient-query.ts'

export type PublicSnapshot = { version: string; text: string }
export type PublicLookup = (request: PublicQuery, signal: AbortSignal, fence: () => void) => Promise<PublicSnapshot | undefined>
const release = z.object({ tag_name: z.string().min(1).max(256), body: z.string().nullish(), draft: z.literal(false) })

function clean(text: string) {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, ' ')
    .replace(/&(?:amp|lt|gt|quot|apos);/gu, (entity) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity] ?? '')
    .slice(0, 16_384).trim()
}

function atomSnapshot(body: string, request: PublicQuery) {
  const entry = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/u.exec(body)?.[1]
  if (!entry) return
  const id = /<id>https?:\/\/(?:www\.)?arxiv\.org\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?)<\/id>/u.exec(entry)?.[1]
  const text = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/u.exec(entry)?.[1]
  if (!id || !text || (request.entityKind === 'arxiv_paper' && id.replace(/v\d+$/u, '') !== request.entityId)) return
  return { version: id, text: clean(text) }
}

export function publicLookup(outbound: OutboundHttp): PublicLookup {
  return async (request, signal, fence) => {
    const resolved = resolvePublicQuery(request)
    if (!resolved || resolved.resolvedPublicQuery !== request.resolvedPublicQuery) throw new Error('ambient_public_query_denied')
    const github = request.queryTemplate === 'github_latest_release'
    fence()
    const response = await outbound(resolved.resolvedPublicQuery, {
      signal, method: 'GET', totalTimeoutMs: 15_000, maxResponseBytes: 128 * 1024, beforeSend: () => { fence(); return undefined },
      headers: { accept: github ? 'application/vnd.github+json' : 'application/atom+xml', 'user-agent': 'Hachimi-Ambient/1' },
    })
    if (response.status >= 300 && response.status < 400) throw new OutboundError('outbound_redirect')
    if (response.status === 404) return
    if (response.status !== 200) throw new Error('ambient_public_source_failed')
    const body = response.body.toString('utf8')
    if (!github) return atomSnapshot(body, resolved)
    const parsed = release.safeParse(JSON.parse(body))
    if (parsed.success) return { version: clean(parsed.data.tag_name), text: clean(parsed.data.body ?? '') }
  }
}

export class PatrolWorker {
  readonly #lookup: PublicLookup

  constructor(lookup: PublicLookup) { this.#lookup = lookup }

  check(request: PublicQuery, signal: AbortSignal, fence: () => void) {
    const { entityKind, entityId, queryTemplate, resolvedPublicQuery } = request
    return this.#lookup({ entityKind, entityId, queryTemplate, resolvedPublicQuery }, signal, fence)
  }
}
