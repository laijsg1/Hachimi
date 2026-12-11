import { withoutMarkdownImages } from '@hachimi/protocol'
import type { Attachment } from '@hachimi/protocol'
import { memo, useMemo } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import { linkedFile } from '../framework/components/message-links.ts'
import { useI18n } from '../framework/i18n/index.ts'
import { isExternalUrl, openExternalUrl } from '../framework/native/external-url.ts'
import { Markdown } from '../framework/vendor/prompt-kit/markdown.tsx'
import type { MarkdownProps } from '../framework/vendor/prompt-kit/markdown.tsx'
import { MarkdownAlertBlockquote } from './MarkdownAlert.tsx'

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

export function resolveMessageAttachment(attachments: readonly Attachment[], href?: string): Attachment | undefined {
  if (!href) return undefined
  const direct = linkedFile(attachments, href)
  if (direct) return direct
  if (isExternalUrl(href) || /^[a-z][a-z0-9+.-]*:/iu.test(href)) return undefined
  const decoded = safeDecode(href)
  if (!decoded) return undefined
  const clean = (decoded.split(/[?#]/u, 1)[0] ?? '').replace(/^(?:\.\/|\/)+/u, '')
  if (!clean || clean.includes('\\') || clean.split('/').some((seg) => seg === '..' || seg === '.')) return undefined
  const scoped = /^reports\/[^/]+\/([^/]+)$/u.exec(clean)
  if (!scoped) return undefined
  const fileName = scoped[1]!
  const matches = attachments.filter((file) => file.name === fileName)
  return matches.length === 1 ? matches[0] : undefined
}

function resolveLocalReportTarget(target: string, attachments: readonly Attachment[]): string | null {
  if (!/^(?:file:\/\/|sandbox:)/iu.test(target)) return null
  const stripped = target.replace(/^(?:file:\/\/|sandbox:)/iu, '')
  const clean = safeDecode(stripped.split(/[?#]/u, 1)[0] ?? '')
  if (!clean || clean.includes('\\') || clean.split('/').some((seg) => seg === '..' || seg === '.')) return null
  const match = /(?:^|\/)reports\/(?:[^/]+\/)?([^/]+)$/u.exec(clean)
  if (!match) return null
  const fileName = match[1]!
  const matches = attachments.filter((file) => file.name === fileName)
  return matches.length === 1 ? matches[0]!.url : null
}

function rewriteInlineAndRefTargets(segment: string, attachments: readonly Attachment[]): string {
  const withRefs = segment.replace(
    /^([ \t]{0,3}\[[^\]\n]+\]:[ \t]*)(<([^>\n]+)>|([^\s\n]+))/gmu,
    (full, prefix: string, _raw: string, angled?: string, bare?: string) => {
      const target = angled ?? bare ?? ''
      const resolved = resolveLocalReportTarget(target, attachments)
      return resolved ? `${prefix}${angled ? `<${resolved}>` : resolved}` : full
    },
  )
  return withRefs.replace(
    /(\]\()(<([^>\n]+)>|([^)\s\n]+))([ \t]*(?:"[^"\n]*"|'[^'\n]*')?[ \t]*\))/gu,
    (full, open: string, _raw: string, angled?: string, bare?: string, close?: string) => {
      const target = angled ?? bare ?? ''
      const resolved = resolveLocalReportTarget(target, attachments)
      return resolved ? `${open}${angled ? `<${resolved}>` : resolved}${close ?? ')'}` : full
    },
  )
}

export function rewriteLocalReportLinks(text: string, attachments?: readonly Attachment[]): string {
  if (!attachments?.length || !/(?:file:|sandbox:)/iu.test(text)) return text
  const lines = text.split('\n')
  const out: string[] = []
  let activeFence: { char: string; len: number } | null = null
  let plainChunk: string[] = []

  const flushPlain = () => {
    if (!plainChunk.length) return
    const block = plainChunk.join('\n')
    plainChunk = []
    // Preserve inline code spans `...` verbatim while rewriting outside them
    let result = ''
    let idx = 0
    while (idx < block.length) {
      const tick = block.indexOf('`', idx)
      if (tick === -1) {
        result += rewriteInlineAndRefTargets(block.slice(idx), attachments)
        break
      }
      result += rewriteInlineAndRefTargets(block.slice(idx, tick), attachments)
      let len = 1
      while (block[tick + len] === '`') len += 1
      const close = block.indexOf('`'.repeat(len), tick + len)
      if (close === -1) {
        result += block.slice(tick)
        break
      }
      result += block.slice(tick, close + len)
      idx = close + len
    }
    out.push(result)
  }

  for (const line of lines) {
    if (activeFence) {
      out.push(line)
      const closeMatch = /^[ \t]{0,3}(`+|~+)[ \t]*$/u.exec(line)
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null
      }
      continue
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line)
    if (openMatch && !(openMatch[1]![0] === '`' && line.slice(openMatch[0].length).includes('`'))) {
      flushPlain()
      activeFence = { char: openMatch[1]![0]!, len: openMatch[1]!.length }
      out.push(line)
      continue
    }
    plainChunk.push(line)
  }
  flushPlain()
  return out.join('\n')
}

function ExternalLink({ href, children }: { href?: string; children?: ReactNode }) {
  const external = isExternalUrl(href)
  if (!href || (!external && !href.startsWith('#'))) {
    return <span>{children}</span>
  }
  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (href?.startsWith('#')) return
    event.preventDefault()
    if (href && external) void openExternalUrl(href).catch(() => undefined)
  }

  return <a href={href} target={external ? '_blank' : undefined} rel={external ? 'noopener noreferrer' : undefined}
    onClick={open} onAuxClick={(event) => { if (event.button === 1) open(event) }}>{children}</a>
}

function MarkdownTable({ children }: { children?: ReactNode }) {
  const { t } = useI18n()
  return (
    <div className="dot-markdown-table-wrap" tabIndex={0} role="region" aria-label={t('chat.message.tableScrollAria')}>
      <table>{children}</table>
    </div>
  )
}

export const AssistantMarkdown = memo(function AssistantMarkdown({ text, attachments, download, quote }: {
  text: string
  attachments?: readonly Attachment[]
  download?: (attachment: Attachment) => Promise<void>
  quote?: boolean
}) {
  const { t } = useI18n()
  const imagePlaceholder = t('chat.imagePlaceholder')
  const effectiveAttachments = attachments?.length && download ? attachments : undefined
  const effectiveDownload = effectiveAttachments ? download : undefined
  const content = useMemo(() => {
    const stripped = withoutMarkdownImages(text, imagePlaceholder)
    return quote ? stripped : rewriteLocalReportLinks(stripped, effectiveAttachments)
  }, [text, imagePlaceholder, quote, effectiveAttachments])
  const components = useMemo((): NonNullable<MarkdownProps['components']> => {
    const img: NonNullable<MarkdownProps['components']>['img'] = ({ alt, src }) => <span>{alt || src || imagePlaceholder}</span>
    if (quote) {
      return {
        blockquote: MarkdownAlertBlockquote,
        img,
        a: ({ children }) => <span>{children}</span>,
      }
    }
    if (!effectiveAttachments || !effectiveDownload) {
      return {
        blockquote: MarkdownAlertBlockquote,
        img,
        table: MarkdownTable,
        a: ExternalLink,
      }
    }
    return {
      blockquote: MarkdownAlertBlockquote,
      img,
      table: MarkdownTable,
      a: ({ href, children }: { href?: string; children?: ReactNode }) => {
        const attachment = resolveMessageAttachment(effectiveAttachments, href)
        return attachment
          ? <button type="button" className="text-primary underline" onClick={() => void effectiveDownload(attachment)}>{children}</button>
          : <ExternalLink href={href}>{children}</ExternalLink>
      },
    }
  }, [effectiveAttachments, effectiveDownload, imagePlaceholder, quote])
  return <Markdown className="dot-markdown min-w-0 rounded-none bg-transparent p-0 text-foreground prose break-words whitespace-normal"
    components={components}>{content}</Markdown>
})
