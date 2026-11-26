import type { Attachment, TurnV2 } from '@hachimi/protocol'
import { attachmentLink } from '../db/primary-admission.ts'
import { readReport } from '../workspace/reports.ts'
import type { AttachmentStore } from './attachments.ts'

export async function sealWorkerReports(workspace: string, store: AttachmentStore, turn: TurnV2, text: string) {
  const attachments: Attachment[] = []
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
    if (!name || (parts.length !== 1 && (parts.length !== 2 || parts[0] !== turn.id))) continue
    const report = parts.length === 2 ? await readReport(workspace, name, turn.id)
      : await readReport(workspace, name, turn.id) ?? await readReport(workspace, name)
    if (!report) continue
    const attachment = attachmentLink(await store.seal(name, report.bytes, report.mediaType))
    attachments.push(attachment)
    checked.set(encoded, attachment)
    if (attachments.length >= 8) break
  }
  return { text: text.replace(pattern, (_link, label: string, path: string) => {
    const attachment = checked.get(path)
    return attachment ? '[' + label + '](' + attachment.url + ')' : label
  }), attachments }
}
