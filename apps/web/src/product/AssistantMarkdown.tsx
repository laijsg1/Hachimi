import { withoutMarkdownImages } from '@hachimi/protocol'
import type { Attachment } from '@hachimi/protocol'
import { useMemo } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import { linkedFile } from '../framework/components/message-links.ts'
import { isExternalUrl, openExternalUrl } from '../framework/native/external-url.ts'
import type { MarkdownProps } from '../framework/vendor/prompt-kit/markdown.tsx'
import { MessageContent } from '../framework/vendor/prompt-kit/message.tsx'
import { MarkdownAlertBlockquote } from './MarkdownAlert.tsx'

function ExternalLink({ href, children }: { href?: string; children?: ReactNode }) {
  const external = isExternalUrl(href)
  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (href?.startsWith('#')) return
    event.preventDefault()
    if (href && external) void openExternalUrl(href).catch(() => undefined)
  }

  return <a href={href} target={external ? '_blank' : undefined} rel={external ? 'noopener noreferrer' : undefined}
    onClick={open} onAuxClick={(event) => { if (event.button === 1) open(event) }}>{children}</a>
}

const baseComponents: NonNullable<MarkdownProps['components']> = {
  blockquote: MarkdownAlertBlockquote,
  img: ({ alt, src }) => <span>{alt || src || '图片'}</span>,
  a: ExternalLink,
}

const quoteComponents: NonNullable<MarkdownProps['components']> = {
  ...baseComponents,
  a: ({ children }) => <span>{children}</span>,
}

export function AssistantMarkdown({ text, attachments, download, quote }: {
  text: string
  attachments?: readonly Attachment[]
  download?: (attachment: Attachment) => Promise<void>
  quote?: boolean
}) {
  const components = useMemo(() => {
    if (quote) return quoteComponents
    if (!attachments?.length || !download) return baseComponents
    return { ...baseComponents, a: ({ href, children }: { href?: string; children?: ReactNode }) => {
      const attachment = linkedFile(attachments, href)
      return attachment
        ? <button type="button" className="text-primary underline" onClick={() => void download(attachment)}>{children}</button>
        : <ExternalLink href={href}>{children}</ExternalLink>
    } }
  }, [attachments, download, quote])
  return <MessageContent markdown className="dot-markdown min-w-0 rounded-none bg-transparent p-0"
    components={components}>{withoutMarkdownImages(text)}</MessageContent>
}
