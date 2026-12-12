import {
  extractEmbedTitle,
  isAgentEmbedLink,
  isHtmlMediaType,
  replaceStreamingAgentEmbeds,
  withoutMarkdownImages,
} from '@hachimi/protocol'
import type { AttachmentV2 } from '@hachimi/protocol'
import { ArrowUpRight, Maximize2 } from 'lucide-react'
import { Children, createContext, isValidElement, memo, useContext, useMemo, useState } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import { isPreviewableImageType } from '../framework/components/attachment-files.ts'
import { linkedFile } from '../framework/components/message-links.ts'
import { ScrollableTable } from '../framework/components/ScrollableTable.tsx'
import { useI18n } from '../framework/i18n/index.ts'
import { isExternalUrl, openExternalUrl } from '../framework/native/external-url.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { defaultUrlTransform, Markdown } from '../framework/vendor/prompt-kit/markdown.tsx'
import type { MarkdownProps, UrlTransform } from '../framework/vendor/prompt-kit/markdown.tsx'
import '../rich-reply.css'
import { InlineAttachmentImage } from './InlineAttachmentImage.tsx'
import { MarkdownAlertBlockquote } from './MarkdownAlert.tsx'
import { WidgetFrame, WidgetFullscreenModal } from './WidgetFrame.tsx'

const threadHrefPattern = /^hachimi:\/\/thread\/([A-Za-z0-9._:-]{1,128})$/u
const markdownImagePattern = /(?<!!)!\[([^\]\n]*)\]\((<([^>\n]+)>|([^)\s\n]+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/gu

interface HastNodeLike {
  type?: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNodeLike[]
}

const markdownUrlTransform: UrlTransform = (url, key) => {
  if (key === 'href' && threadHrefPattern.test(url)) return url
  return defaultUrlTransform(url)
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

export function resolveMessageAttachment(attachments: readonly AttachmentV2[], href?: string): AttachmentV2 | undefined {
  if (!href) return undefined
  const direct = linkedFile(attachments, href)
  if (direct) return direct
  if (isExternalUrl(href) || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(href)) return undefined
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

export function resolveSealedImageAttachment(
  attachments: readonly AttachmentV2[] | undefined,
  src?: string,
): AttachmentV2 | undefined {
  if (!attachments?.length || !src) return undefined
  const trimmed = src.trim()
  if (!trimmed || isExternalUrl(trimmed) || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(trimmed)) return undefined
  const attachment = resolveMessageAttachment(attachments, trimmed)
  if (!attachment || !isPreviewableImageType(attachment.mediaType)) return undefined
  return attachment
}

function resolveLocalReportTarget(target: string, attachments: readonly AttachmentV2[]): string | null {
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

function transformPlainMarkdown(text: string, transformSegment: (segment: string) => string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let activeFence: { char: string; len: number } | null = null
  let plainChunk: string[] = []

  const flushPlain = () => {
    if (!plainChunk.length) return
    const block = plainChunk.join('\n')
    plainChunk = []
    let result = ''
    let idx = 0
    while (idx < block.length) {
      const tick = block.indexOf('`', idx)
      if (tick === -1) {
        result += transformSegment(block.slice(idx))
        break
      }
      result += transformSegment(block.slice(idx, tick))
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

function rewriteInlineAndRefTargets(segment: string, attachments: readonly AttachmentV2[]): string {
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

export function rewriteLocalReportLinks(text: string, attachments?: readonly AttachmentV2[]): string {
  if (!attachments?.length || !/(?:file:|sandbox:)/iu.test(text)) return text
  return transformPlainMarkdown(text, (segment) => rewriteInlineAndRefTargets(segment, attachments))
}

function makeSentinelPrefix(text: string): string {
  let attempt = 0
  let prefix = '\uE000HACHIMI_IMG_'
  while (text.includes(prefix)) {
    attempt += 1
    prefix = `\uE000HACHIMI_IMG_${attempt}_`
  }
  return prefix
}

function sanitizeMarkdownWithSealedImages(
  text: string,
  attachments: readonly AttachmentV2[] | undefined,
  imagePlaceholder: string,
): string {
  if (!attachments?.length) return withoutMarkdownImages(text, imagePlaceholder)
  const rewritten = rewriteLocalReportLinks(text, attachments)
  if (!rewritten.includes('![')) return withoutMarkdownImages(rewritten, imagePlaceholder)

  const prefix = makeSentinelPrefix(rewritten)
  const preserved: Array<{ token: string; markdown: string }> = []

  const masked = transformPlainMarkdown(rewritten, (segment) =>
    segment.replace(
      markdownImagePattern,
      (full, alt: string, _raw: string, angled?: string, bare?: string) => {
        const target = angled ?? bare ?? ''
        const attachment = resolveSealedImageAttachment(attachments, target)
        if (!attachment) return full
        const token = `${prefix}${preserved.length}\uE001`
        const safeAlt = withoutMarkdownImages(alt, imagePlaceholder)
        preserved.push({ token, markdown: `![${safeAlt}](${attachment.url})` })
        return token
      },
    ),
  )

  let sanitized = withoutMarkdownImages(masked, imagePlaceholder)
  for (const entry of preserved) {
    sanitized = sanitized.replace(entry.token, () => entry.markdown)
  }
  return sanitized
}

const markdownEmbedLinkPattern = /(?<!!)\[[^\]\n]*\]\((<([^>\n]+)>|([^)\s\n]+))[ \t]+(?:"([^"\n]*)"|'([^'\n]*)')[ \t]*\)/gu

export function extractInlineImageAttachmentIds(
  text: string,
  attachments?: readonly AttachmentV2[],
): Set<string> {
  const ids = new Set<string>()
  if (!text || !attachments?.length) return ids
  const rewritten = rewriteLocalReportLinks(text, attachments)
  if (!rewritten.includes('![') && !rewritten.includes('agent-embed')) return ids
  transformPlainMarkdown(rewritten, (segment) => {
    markdownImagePattern.lastIndex = 0
    for (const match of segment.matchAll(markdownImagePattern)) {
      const target = match[3] ?? match[4] ?? ''
      const attachment = resolveSealedImageAttachment(attachments, target)
      if (attachment) ids.add(attachment.id)
    }
    markdownEmbedLinkPattern.lastIndex = 0
    for (const match of segment.matchAll(markdownEmbedLinkPattern)) {
      const target = match[2] ?? match[3] ?? ''
      const title = match[4] ?? match[5] ?? ''
      if (!isAgentEmbedLink(title)) continue
      const attachment = resolveMessageAttachment(attachments, target)
      if (attachment && isHtmlMediaType(attachment.mediaType)) ids.add(attachment.id)
    }
    return segment
  })
  return ids
}

function extractNodeText(children: ReactNode): string {
  const parts: string[] = []
  Children.forEach(children, (child) => {
    if (typeof child === 'string' || typeof child === 'number') {
      parts.push(String(child))
    } else if (isValidElement<{ children?: ReactNode }>(child)) {
      parts.push(extractNodeText(child.props.children))
    }
  })
  return parts.join('').trim()
}

function isBlockAttachmentElement(
  child: HastNodeLike,
  attachments: readonly AttachmentV2[],
): boolean {
  if (child.type !== 'element') return false
  if (child.tagName === 'img') {
    const src = typeof child.properties?.src === 'string' ? child.properties.src : undefined
    return Boolean(resolveSealedImageAttachment(attachments, src))
  }
  if (child.tagName === 'a') {
    const href = typeof child.properties?.href === 'string' ? child.properties.href : undefined
    const title = typeof child.properties?.title === 'string' ? child.properties.title : undefined
    if (!isAgentEmbedLink(title)) return false
    const attachment = resolveMessageAttachment(attachments, href)
    return Boolean(attachment && isHtmlMediaType(attachment.mediaType))
  }
  return false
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
  return <ScrollableTable ariaLabel={t('chat.message.tableScrollAria')}>{children}</ScrollableTable>
}

interface MarkdownRenderContextValue {
  effectiveAttachments?: readonly AttachmentV2[]
  effectiveDownload?: (attachment: AttachmentV2) => Promise<void>
  imagePlaceholder: string
  version: number
  openFullscreen: (target: { attachment: AttachmentV2; title: string }) => void
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  imagePlaceholder: '',
  version: 0,
  openFullscreen: () => {},
})

function StableMarkdownImg({ alt, src }: { alt?: string; src?: string }) {
  const { effectiveAttachments, effectiveDownload, imagePlaceholder, version } = useContext(MarkdownRenderContext)
  const matched = effectiveAttachments ? resolveSealedImageAttachment(effectiveAttachments, src) : undefined
  if (!matched) return <span>{alt || src || imagePlaceholder}</span>
  return (
    <InlineAttachmentImage
      attachment={matched}
      alt={alt}
      version={version}
      onDownload={effectiveDownload}
    />
  )
}

function StableQuoteLink({ children }: { children?: ReactNode }) {
  return <span>{children}</span>
}

function StableMarkdownLink({ href, title, children }: { href?: string; title?: string; children?: ReactNode }) {
  const { t } = useI18n()
  const { effectiveAttachments, effectiveDownload, version, openFullscreen } = useContext(MarkdownRenderContext)
  const threadMatch = href ? threadHrefPattern.exec(href) : null
  if (threadMatch) {
    const threadId = threadMatch[1]!
    return (
      <button
        type="button"
        className="rich-thread-link"
        onClick={() => conversationActions.openThread(threadId)}
      >
        <span>{children}</span>
        <ArrowUpRight size={13} aria-hidden="true" />
      </button>
    )
  }
  const attachment = effectiveAttachments ? resolveMessageAttachment(effectiveAttachments, href) : undefined
  if (attachment && isHtmlMediaType(attachment.mediaType)) {
    const resolvedTitle = extractEmbedTitle(extractNodeText(children), attachment.name)
    const handleDownload = effectiveDownload ? () => effectiveDownload(attachment) : undefined
    if (isAgentEmbedLink(title)) {
      return (
        <WidgetFrame
          attachment={attachment}
          version={version}
          title={resolvedTitle}
          mode="inline"
          onDownload={handleDownload}
        />
      )
    }
    return (
      <button
        type="button"
        className="rich-html-link"
        aria-label={t('chat.widget.openFullscreen', { title: resolvedTitle })}
        onClick={() => openFullscreen({ attachment, title: resolvedTitle })}
      >
        <Maximize2 size={13} aria-hidden="true" />
        <span>{children}</span>
      </button>
    )
  }
  if (attachment && effectiveDownload) {
    return (
      <button type="button" className="text-primary underline" onClick={() => void effectiveDownload(attachment)}>
        {children}
      </button>
    )
  }
  return <ExternalLink href={href}>{children}</ExternalLink>
}

function StableMarkdownParagraph({ node, children }: { node?: unknown; children?: ReactNode }) {
  const { effectiveAttachments } = useContext(MarkdownRenderContext)
  const hastChildren = (node as HastNodeLike | undefined)?.children
  if (effectiveAttachments && hastChildren?.length) {
    const hasBlock = hastChildren.some((child) => isBlockAttachmentElement(child, effectiveAttachments))
    if (hasBlock) {
      const onlyBlocks = hastChildren.every(
        (child) => isBlockAttachmentElement(child, effectiveAttachments)
          || (child.type === 'text' && !child.value?.trim()),
      )
      if (onlyBlocks) return <>{children}</>
      return <div className="rich-reply-paragraph">{children}</div>
    }
  }
  return <p>{children}</p>
}

const quoteMarkdownComponents: NonNullable<MarkdownProps['components']> = {
  blockquote: MarkdownAlertBlockquote,
  img: StableMarkdownImg,
  a: StableQuoteLink,
}

const defaultMarkdownComponents: NonNullable<MarkdownProps['components']> = {
  blockquote: MarkdownAlertBlockquote,
  img: StableMarkdownImg,
  p: StableMarkdownParagraph,
  table: MarkdownTable,
  a: StableMarkdownLink,
}

export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  attachments,
  download,
  quote,
  version = 0,
  streaming = false,
}: {
  text: string
  attachments?: readonly AttachmentV2[]
  download?: (attachment: AttachmentV2) => Promise<void>
  quote?: boolean
  version?: number
  streaming?: boolean
}) {
  const { t } = useI18n()
  const imagePlaceholder = t('chat.imagePlaceholder')
  const widgetPreparing = t('chat.widget.preparing')
  const [fullscreenWidget, setFullscreenWidget] = useState<{ attachment: AttachmentV2; title: string } | null>(null)
  const effectiveAttachments = !quote && !streaming && attachments?.length ? attachments : undefined
  const effectiveDownload = effectiveAttachments ? download : undefined

  const content = useMemo(() => {
    if (quote) return withoutMarkdownImages(replaceStreamingAgentEmbeds(text, widgetPreparing), imagePlaceholder)
    if (streaming) {
      return withoutMarkdownImages(replaceStreamingAgentEmbeds(text, widgetPreparing), imagePlaceholder)
    }
    const cleaned = replaceStreamingAgentEmbeds(text, widgetPreparing)
    return sanitizeMarkdownWithSealedImages(cleaned, effectiveAttachments, imagePlaceholder)
  }, [text, imagePlaceholder, widgetPreparing, quote, streaming, effectiveAttachments])

  const renderContextValue = useMemo<MarkdownRenderContextValue>(() => ({
    effectiveAttachments,
    effectiveDownload,
    imagePlaceholder,
    version,
    openFullscreen: setFullscreenWidget,
  }), [effectiveAttachments, effectiveDownload, imagePlaceholder, version])

  return (
    <MarkdownRenderContext.Provider value={renderContextValue}>
      <Markdown
        className="dot-markdown min-w-0 rounded-none bg-transparent p-0 text-foreground prose break-words whitespace-normal"
        components={quote ? quoteMarkdownComponents : defaultMarkdownComponents}
        urlTransform={markdownUrlTransform}
      >
        {content}
      </Markdown>
      {fullscreenWidget && (
        <WidgetFullscreenModal
          attachment={fullscreenWidget.attachment}
          version={version}
          title={fullscreenWidget.title}
          onClose={() => setFullscreenWidget(null)}
          onDownload={effectiveDownload ? () => effectiveDownload(fullscreenWidget.attachment) : undefined}
        />
      )}
    </MarkdownRenderContext.Provider>
  )
})
