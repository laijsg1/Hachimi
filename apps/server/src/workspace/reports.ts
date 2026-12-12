import { extname } from 'node:path'
import type { Attachment } from '@hachimi/protocol'
import { isSafeFileName, readWorkspaceFile } from './safe-files.ts'

const mediaTypes = new Map([
  ['.md', 'text/markdown; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.json', 'application/json'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
  ['.html', 'text/html; charset=utf-8'],
])

export function reportType(name: string) {
  if (isSafeFileName(name)) return mediaTypes.get(extname(name).toLowerCase())
}

export async function readReport(workspace: string, name: string, turnId?: string) {
  const mediaType = reportType(name)
  if (!mediaType) return
  const bytes = await readWorkspaceFile(workspace, 'reports', name, 8 * 1024 * 1024, turnId)
  if (bytes) return { bytes, mediaType }
}

export async function reportAttachments(workspace: string, text: string): Promise<Attachment[]> {
  const attachments: Attachment[] = []
  const checked = new Set<string>()
  for (const match of text.matchAll(/\[[^\]\n]+\]\(reports\/([^\s)]+)\)/gu)) {
    const encoded = match[1]
    if (!encoded) continue
    let name: string
    try { name = decodeURIComponent(encoded) } catch { continue }
    const mediaType = reportType(name)
    if (!mediaType || checked.has(name)) continue
    if (checked.size === 16) break
    checked.add(name)
    if (await readReport(workspace, name)) {
      attachments.push({ id: name, name, mediaType, url: '/api/workspace/files/' + encodeURIComponent(name) })
      if (attachments.length >= 8) break
    }
  }
  return attachments
}
