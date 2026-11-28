import { extname } from 'node:path'
import type { Attachment, TurnV2 } from '@hachimi/protocol'
import { limitBytes } from '../db/context-text.ts'
import { attachmentLink } from '../db/message-admission.ts'
import { readReport } from '../workspace/reports.ts'
import type { AttachmentStore } from './attachments.ts'

export async function sealWorkerReports(workspace: string, store: AttachmentStore, turn: TurnV2, text: string, reportScope = turn.id, scopedOnly = false) {
  const attachments: Attachment[] = []
  const extracts: string[] = []
  let remaining = 16 * 1024
  const checked = new Map<string, Attachment | undefined>()
  const pattern = /\[([^\]\n]+)\]\(reports\/([^\s)]+)\)/gu
  for (const match of text.matchAll(pattern)) {
    const encoded = match[2]
    if (!encoded || checked.has(encoded)) continue
    if (checked.size >= 16) break
    checked.set(encoded, undefined)
    let path: string
    try { path = decodeURIComponent(encoded) } catch { continue }
    const parts = path.split('/')
    const name = parts.at(-1)
    if (!name || (parts.length !== 1 && (parts.length !== 2 || parts[0] !== reportScope))) continue
    const owned = await readReport(workspace, name, reportScope)
    const report = owned ?? (!scopedOnly && parts.length === 1 ? await readReport(workspace, name) : undefined)
    if (!report) continue
    const attachment = attachmentLink(await store.seal(name, report.bytes, report.mediaType))
    attachments.push(attachment)
    if (owned && remaining > 0 && ['.md', '.txt', '.json'].includes(extname(name).toLowerCase())) {
      const extract = limitBytes(name + '\n' + owned.bytes.toString('utf8', 0, remaining), remaining)
      extracts.push(extract)
      remaining -= Buffer.byteLength(extract) + 1
    }
    checked.set(encoded, attachment)
    if (attachments.length >= 8) break
  }
  return { text: text.replace(pattern, (_link, label: string, path: string) => {
    const attachment = checked.get(path)
    return attachment ? '[' + label + '](' + attachment.url + ')' : label
  }), attachments, reportExtract: extracts.join('\n') }
}
