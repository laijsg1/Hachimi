import type { AmbientGrant } from '../db/ambient.ts'
import type { AmbientObject, AmbientPage } from '../db/ambient-watch.ts'
import { limitBytes } from '../db/context-text.ts'
import type { AmbientRows } from './broker-projection.ts'
import { hash } from './broker-tools.ts'
import { findPublicQuery, registeredPublicQuery } from './ambient-query.ts'
import { ambientCursor, isAmbientListTool } from './ambient-sources.ts'
import type { ReadWindow } from './ambient-sources.ts'

export type AmbientReader = (grant: AmbientGrant, tool: string, window: ReadWindow, signal: AbortSignal, fence: () => void) =>
  Promise<{ rows: AmbientRows; next?: string; timestamp: (value: string) => number }>

function originalBody(value: string) {
  return (value.split(/\r?\n(?:\s*>|On .{1,200} wrote:|[- ]*Original Message[- ]*|发件人[：:])/iu, 1)[0] ?? '').trim()
}

function questions(body: string) {
  return body.match(/[^。！？?!\n\r]{3,500}[?？]/gu)?.map((question) => question.trim())
    .filter((question) => !/\[链接已隐藏\]|\[已隐藏\]|https?:|<[^>]+>/iu.test(question))
    .filter((question) => question.length >= 8).slice(0, 8) ?? []
}

function describe(row: AmbientRows[number], timestamp: number): AmbientObject | undefined {
  const { id, subject, snippet } = row
  if (!id || !/^[A-Za-z0-9_.:-]{1,256}$/u.test(id)) return
  const body = originalBody(row.bodyText || snippet || '')
  const topic = [subject, body].filter(Boolean).join('\n')
  const query = findPublicQuery(topic)
  const anchor = questions(body)
  const title = query ? '跟进 ' + query.entityId : '已采集活动'
  const summary = limitBytes([subject, body.split(/\r?\n/u).filter(Boolean).slice(0, 2).join(' ')].filter(Boolean).join(' · '), 512)
  return { id, version: hash(JSON.stringify([timestamp, subject, body])), summary,
    question: query && anchor.length ? { ...query, kind: 'unanswered_question', title, anchor,
      approvalStatus: registeredPublicQuery(query) ? 'approved' : 'pending_approval' } : undefined }
}

export class IngestWorker {
  readonly #read: AmbientReader

  constructor(read: AmbientReader) { this.#read = read }

  async collect(grant: AmbientGrant, now: number, signal: AbortSignal, fence: () => void): Promise<AmbientPage> {
    const cursor = ambientCursor.parse(JSON.parse(grant.cursor))
    const after = cursor.after ?? grant.scopeStartedAtMs
    const until = cursor.until ?? now
    const tool = Object.keys(grant.tools).find(isAmbientListTool)
    if (!tool || after === null || after >= until) return { cursor: grant.cursor, objects: [] }
    const { rows, next, timestamp } = await this.#read(grant, tool, { after, until, token: cursor.token }, signal, fence)
    if (next && next === cursor.token) throw new Error('ambient_cursor_repeated')
    const objects = rows.flatMap((row) => {
      const updated = row.updatedAt ? timestamp(row.updatedAt) : NaN
      if (!Number.isFinite(updated) || updated < after || updated >= until) return []
      const object = describe(row, updated)
      return object ? [object] : []
    })
    return { cursor: JSON.stringify(next ? { after, until, token: next } : { after: until }), objects }
  }
}
