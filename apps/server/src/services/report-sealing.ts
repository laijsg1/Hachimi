import { readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { Attachment, TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { limitBytes } from '../db/context-text.ts'
import { attachmentLink } from '../db/message-admission.ts'
import { readReport } from '../workspace/reports.ts'
import type { AttachmentStore } from './attachments.ts'

function reportPath(href: string) {
  let path: string
  try { path = decodeURIComponent(href) } catch { return }
  const stripped = path.replace(/^(?:\.\/|\/)?reports\//u, '')
  return { path: stripped, explicit: stripped !== path }
}

export async function sealWorkerReports(workspace: string, store: AttachmentStore, turn: TurnV2, text: string, reportScope = turn.id, scopedOnly = false) {
  const attachments: Attachment[] = []
  const extracts: string[] = []
  let remaining = 16 * 1024
  const byName = new Map<string, Attachment>()
  const checked = new Map<string, Attachment | undefined>()
  const pattern = /(?<!!)\[([^\]\n]+)\]\(([^\s)]+)\)/gu
  for (const match of text.matchAll(pattern)) {
    const encoded = match[2]
    if (!encoded || checked.has(encoded) || checked.size >= 16) continue
    const candidate = reportPath(encoded)
    if (!candidate || (!candidate.explicit && /[/\\:#?]/u.test(candidate.path))) continue
    checked.set(encoded, undefined)
    const { explicit, path } = candidate
    const parts = path.split('/')
    const name = parts.at(-1)
    if (!name || (parts.length !== 1 && (!explicit || parts.length !== 2 || parts[0] !== reportScope))) continue
    const sealed = byName.get(name)
    if (sealed) { checked.set(encoded, sealed); continue }
    const owned = await readReport(workspace, name, reportScope)
    const report = owned ?? (!scopedOnly && explicit && parts.length === 1 ? await readReport(workspace, name) : undefined)
    if (!report) continue
    const attachment = attachmentLink(await store.seal(name, report.bytes, report.mediaType))
    attachments.push(attachment)
    byName.set(name, attachment)
    if (owned && remaining > 0 && ['.md', '.txt', '.json'].includes(extname(name).toLowerCase())) {
      const extract = limitBytes(name + '\n' + owned.bytes.toString('utf8', 0, remaining), remaining)
      extracts.push(extract)
      remaining -= Buffer.byteLength(extract) + 1
    }
    checked.set(encoded, attachment)
    if (attachments.length >= 8) break
  }
  return { text: text.replace(pattern, (link, label: string, path: string) => {
    const attachment = checked.get(path)
    return attachment ? '[' + label + '](' + attachment.url + ')' : reportPath(path)?.explicit ? label : link
  }), attachments, reportExtract: extracts.join('\n') }
}

export async function sealPartialWorkerReports(
  db: ReturnType<typeof openDatabase>,
  workspace: string,
  store: AttachmentStore,
  turn: TurnV2,
  reportScope = turn.id,
) {
  const entries = await readdir(join(workspace, 'reports', reportScope), { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const names = entries.filter((entry) => entry.isFile()).map(({ name }) => name).sort((a, b) => a.localeCompare(b))
  const sealedNames: string[] = []
  const existing = db.prepare("SELECT 1 FROM attachments WHERE turn_id = ? AND origin = 'report' AND name = ? AND stored = 1 LIMIT 1")
  const attach = db.prepare('UPDATE attachments SET session_id = ?, turn_id = ? WHERE id = ?')
  for (const name of names) {
    const report = await readReport(workspace, name, reportScope)
    if (!report) continue
    if (!existing.get(turn.id, name)) {
      const saved = await store.seal(name, report.bytes, report.mediaType)
      attach.run(turn.sessionId, turn.id, saved.id)
    }
    sealedNames.push(name)
  }
  return sealedNames
}
