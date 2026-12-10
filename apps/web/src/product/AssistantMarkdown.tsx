import { withoutMarkdownImages } from '@hachimi/protocol'
import type { Attachment } from '@hachimi/protocol'
import { memo, useMemo } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import { linkedFile } from '../framework/components/message-links.ts'
import { useI18n } from '../framework/i18n/index.ts'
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
  const content = useMemo(() => withoutMarkdownImages(text, imagePlaceholder), [text, imagePlaceholder])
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
        a: ExternalLink,
      }
    }
    return {
      blockquote: MarkdownAlertBlockquote,
      img,
      a: ({ href, children }: { href?: string; children?: ReactNode }) => {
        const attachment = linkedFile(effectiveAttachments, href)
        return attachment
          ? <button type="button" className="text-primary underline" onClick={() => void effectiveDownload(attachment)}>{children}</button>
          : <ExternalLink href={href}>{children}</ExternalLink>
      },
    }
  }, [effectiveAttachments, effectiveDownload, imagePlaceholder, quote])
  return <MessageContent markdown className="dot-markdown min-w-0 rounded-none bg-transparent p-0"
    components={components}>{content}</MessageContent>
})
