import { Copy, Download, Volume2, VolumeX } from 'lucide-react'
import { memo, useState } from 'react'
import { withoutMarkdownImages } from '@hachimi/protocol'
import type { Attachment, MessageV2 } from '@hachimi/protocol'
import { copyText } from '../framework/components/clipboard.ts'
import { useAttachmentPreview } from '../framework/sync/use-attachments.ts'
import { useDownload } from '../framework/sync/use-download.ts'
import { MessageContent } from '../framework/vendor/prompt-kit/message.tsx'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

function AttachmentTile({ attachment, version, onDownload }: {
  attachment: Attachment
  version: number
  onDownload: (attachment: Attachment) => Promise<void>
}) {
  const { host, url } = useAttachmentPreview(version, attachment)
  return (
    <div ref={host} className="thread-file">
      {url && <img src={url} alt={attachment.name} className="thread-thumbnail" />}
      <Button type="button" variant="ghost" className="max-w-full justify-start" onClick={() => void onDownload(attachment)}
        aria-label={'下载 ' + attachment.name}>
        <Download aria-hidden="true" /><span className="truncate">{attachment.name}</span>
      </Button>
    </div>
  )
}

export const ThreadMessage = memo(function ThreadMessage({ message, version, speaking, speak, stopSpeaking }: {
  message: MessageV2
  version: number
  speaking: boolean
  speak?: (id: string, text: string) => void
  stopSpeaking?: () => void
}) {
  const download = useDownload(version)
  const [copy, setCopy] = useState('')
  const { text, attachments, role, kind } = message
  const notice = role === 'system' || kind === 'receipt' || kind === 'system_notice'
  const user = !notice && role === 'user'
  const variant = kind === 'scheduled_reminder' ? 'reminder' : notice ? 'notice' : user ? 'user' : 'assistant'

  function linkedFile(href?: string) {
    return attachments.find(({ url, name }) => href === url || href === 'reports/' + name || href === 'reports/' + encodeURIComponent(name))
  }

  return (
    <article className="thread-message" data-variant={variant}>
      <div className="thread-bubble" dir="auto" tabIndex={text && !notice ? 0 : undefined}>
        {kind === 'scheduled_reminder' ? (
          <section aria-label="定时提醒">
            <div className="flex items-center gap-2 text-sm font-medium"><PixelArt name="reminder" />定时提醒</div>
            <p className="mt-1 whitespace-pre-wrap">{text}</p>
          </section>
        ) : notice ? (
          <p className="whitespace-pre-wrap">{text}</p>
        ) : user ? (
          text && <p className="whitespace-pre-wrap">{text}</p>
        ) : (
          <MessageContent markdown className="dot-markdown min-w-0 rounded-none bg-transparent p-0"
            components={{
              img: ({ alt, src }) => <span>{alt || src || '图片'}</span>,
              a: ({ href, children }) => {
                const attachment = linkedFile(href)
                return attachment
                  ? <button type="button" className="text-primary underline" onClick={() => void download.download(attachment)}>{children}</button>
                  : <a href={href}>{children}</a>
              },
            }}>
            {withoutMarkdownImages(text)}
          </MessageContent>
        )}
        {attachments.length > 0 && (
          <div className="thread-files">
            {attachments.map((attachment) => (
              <AttachmentTile key={attachment.id} attachment={attachment} version={version} onDownload={download.download} />
            ))}
          </div>
        )}
        {download.error && <p role="alert" className="thread-download-error">{download.error}</p>}
      </div>
      {text && !notice && (
        <div className="message-actions">
          <Button type="button" variant="ghost" size="icon" title="复制" aria-label="复制" onClick={async () => {
            try { await copyText(text); setCopy('已复制') }
            catch { setCopy('复制失败') }
          }}><Copy strokeWidth={1.65} aria-hidden="true" /></Button>
          {role === 'assistant' && speak && (
            <Button type="button" variant="ghost" size="icon" title={speaking ? '停止朗读' : '朗读'}
              aria-label={speaking ? '停止朗读' : '朗读'} onClick={speaking ? stopSpeaking : () => speak(message.id, text)}>
              {speaking ? <VolumeX strokeWidth={1.65} aria-hidden="true" /> : <Volume2 strokeWidth={1.65} aria-hidden="true" />}
            </Button>
          )}
          <span role="status" className="message-action-status">{copy}</span>
        </div>
      )}
    </article>
  )
})
