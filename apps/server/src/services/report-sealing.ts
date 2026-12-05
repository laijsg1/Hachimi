import { readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { Attachment, TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { limitBytes } from '../db/context-text.ts'
import { attachmentFromRow } from '../db/attachments.ts'
import { attachmentLink } from '../db/message-admission.ts'
import { readReport } from '../workspace/reports.ts'
import type { AttachmentStore } from './attachments.ts'

const maxReportFiles = 8
const maxReportBytes = 32 * 1024 * 1024

function reportPath(href: string) {
  let path: string
  try { path = decodeURIComponent(href) } catch { return }
  const stripped = path.replace(/^(?:\.\/|\/)?reports\//u, '')
  return { path: stripped, explicit: stripped !== path }
}

export async function sealWorkerReports(workspace: string, store: AttachmentStore, turn: TurnV2, text: string, reportScope = turn.id, scopedOnly = false,
  options?: { db: ReturnType<typeof openDatabase>; owner: { sessionId: string; turnId: string; reportScope: string }; reportScanText?: string }) {
  const attachments: Attachment[] = []
  const extracts: string[] = []
  let sealedBytes = 0
  let probes = 0
  let omitted = 0
  let remaining = 16 * 1024
  const byName = new Map<string, Attachment>()
  const checked = new Map<string, Attachment | undefined>()
  const pattern = /(?<!!)\[([^\]\n]+)\]\(([^\s)]+)\)/gu
  for (const match of (options?.reportScanText ?? text).matchAll(pattern)) {
    const encoded = match[2]
    if (!encoded || checked.has(encoded)) continue
    const candidate = reportPath(encoded)
    if (!candidate || (!candidate.explicit && /[/\\:#?]/u.test(candidate.path))) continue
    checked.set(encoded, undefined)
    const { explicit, path } = candidate
    const parts = path.split('/')
    const name = parts.at(-1)
    if (!name || (parts.length !== 1 && (!explicit || parts.length !== 2 || parts[0] !== reportScope))) continue
    const sealed = byName.get(name)
    if (sealed) { checked.set(encoded, sealed); continue }
    if (attachments.length >= maxReportFiles || sealedBytes >= maxReportBytes) { omitted++; continue }
    if (++probes > 16) { omitted++; continue }
    const owned = await readReport(workspace, name, reportScope)
    const report = owned ?? (!scopedOnly && explicit && parts.length === 1 ? await readReport(workspace, name) : undefined)
    if (!report) continue
    if (sealedBytes + report.bytes.length > maxReportBytes) { omitted++; continue }
    sealedBytes += report.bytes.length
    const attachment = attachmentLink(await store.seal(name, report.bytes, report.mediaType, options?.owner))
    attachments.push(attachment)
    byName.set(name, attachment)
    if (owned && remaining > 0 && ['.md', '.txt', '.json'].includes(extname(name).toLowerCase())) {
      const extract = limitBytes(name + '\n' + owned.bytes.toString('utf8', 0, remaining), remaining)
      extracts.push(extract)
      remaining -= Buffer.byteLength(extract) + 1
    }
    checked.set(encoded, attachment)
  }
  return { text: text.replace(pattern, (link, label: string, path: string) => {
    const attachment = checked.get(path)
    return attachment ? '[' + label + '](' + attachment.url + ')' : reportPath(path)?.explicit ? label : link
  }), attachments, omitted, reportExtract: extracts.join('\n') }
}

const partialFlights = new WeakMap<ReturnType<typeof openDatabase>, Map<string, Promise<Attachment[]>>>()

export function sealPartialWorkerReports(db: ReturnType<typeof openDatabase>, workspace: string, store: AttachmentStore,
  turn: TurnV2, reportScope = turn.id, sharedCwd = false) {
  const flights = partialFlights.get(db) ?? new Map<string, Promise<Attachment[]>>()
  partialFlights.set(db, flights)
  const previous = flights.get(turn.id)
  const sealing = Promise.resolve(previous).catch(() => undefined)
    .then(() => sealPartial(db, workspace, store, turn, reportScope, sharedCwd))
    .finally(() => { if (flights.get(turn.id) === sealing) flights.delete(turn.id) })
  flights.set(turn.id, sealing)
  return sealing
}

async function sealPartial(
  db: ReturnType<typeof openDatabase>,
  workspace: string,
  store: AttachmentStore,
  turn: TurnV2,
  reportScope = turn.id,
  sharedCwd = false,
) {
  const entries = await readdir(join(workspace, 'reports', reportScope), { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const existing = db.prepare(`SELECT * FROM attachments WHERE origin='report' AND turn_id=? AND report_scope=?
    AND stored=1 ORDER BY rowid`).all(turn.id, reportScope).map(attachmentFromRow)
  const sealed = new Map(existing.map((file) => [file.name, file]))
  const totals = db.prepare(`SELECT count(*) AS count, coalesce(sum(byte_size),0) AS bytes FROM attachments
    WHERE origin='report' AND turn_id=? AND stored=1`).get(turn.id)!
  let count = Number(totals.count)
  let sealedBytes = Number(totals.bytes)
  const names = entries.filter((entry) => entry.isFile() && (!sharedCwd || ['.md', '.png'].includes(extname(entry.name).toLowerCase())))
    .map(({ name }) => name).sort()
  let omitted = 0
  for (const name of names) {
    if (sealed.has(name)) continue
    if (count >= maxReportFiles || sealedBytes >= maxReportBytes) { omitted++; continue }
    const report = await readReport(workspace, name, reportScope)
    if (!report) continue
    if (sealedBytes + report.bytes.length > maxReportBytes) { omitted++; continue }
    const saved = await store.seal(name, report.bytes, report.mediaType, { sessionId: turn.sessionId, turnId: turn.id, reportScope })
    sealed.set(name, saved)
    count++
    sealedBytes += saved.byteSize
  }
  if (omitted) process.stderr.write(`部分报告超限，已略过 ${omitted} 个文件\n`)
  return [...sealed.values()].map(attachmentLink)
}
