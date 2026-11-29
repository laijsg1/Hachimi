import type { Attachment } from '@hachimi/protocol'

function decode(path: string) {
  try { return decodeURIComponent(path) } catch { return path }
}

export function linkedFile(attachments: readonly Attachment[], href?: string) {
  if (!href) return
  const path = decode(href)
  const name = path.replace(/^(?:\.\/|\/)?reports\//u, '')
  return attachments.find((file) => file.url === href || decode(file.url) === path
    || (!name.includes('/') && file.name === name))
}
