import { Copy, Download, GitBranch, Reply, Volume2, VolumeX } from 'lucide-react'
import { memo, useState } from 'react'
import { canReplyToMessage, replyPreview } from '@hachimi/protocol'
import type { Attachment, MessageV2, ReplyToSummary } from '@hachimi/protocol'
import { copyText } from '../framework/components/clipboard.ts'
import { useAttachmentPreview } from '../framework/sync/use-attachments.ts'
import { useDownload } from '../framework/sync/use-download.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'
import { AttachmentLightbox } from './AttachmentLightbox.tsx'
import { TurnSteps } from './TurnSteps.tsx'
import { TaskThreadAnchorCard } from './TaskThreadAnchorCard.tsx'
import { TaskThreadCheckinCard } from './TaskThreadCheckinCard.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

function AttachmentTile({ attachment, version, onDownload }: {
  attachment: Attachment
  version: number
  onDownload: (attachment: Attachment) => Promise<void>
}) {
  const [zoom, setZoom] = useState(false)
  const { host, url, loading } = useAttachmentPreview(version, attachment, zoom)
  return (
    <div ref={host} className="thread-file">
      {url ? (
        <button type="button" className="thread-thumbnail-trigger" aria-label={'放大 ' + attachment.name}
          onClick={() => setZoom(true)}><img src={url} alt={attachment.name} className="thread-thumbnail" /></button>
      ) : loading && (
        <div role="status" aria-label={'正在加载 ' + attachment.name} className="thread-thumbnail-placeholder">
          正在加载图片…
        </div>
      )}
      {zoom && url && <AttachmentLightbox url={url} name={attachment.name} onClose={() => setZoom(false)} />}
      <Button type="button" variant="ghost" size={url ? 'sm' : 'default'}
        className={url ? 'h-7 max-w-full justify-start gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground' : 'max-w-full justify-start'}
        onClick={() => void onDownload(attachment)}
        aria-label={'下载 ' + attachment.name}>
        <Download aria-hidden="true" className={url ? 'size-3.5 shrink-0' : undefined} /><span className="truncate">{attachment.name}</span>
      </Button>
    </div>
  )
}

export const ThreadMessage = memo(function ThreadMessage({ message, showSteps, version, speaking, speak, stopSpeaking, onReply, onFork }: {
  showSteps?: boolean
  message: MessageV2
  version: number
  speaking: boolean
  speak?: (id: string, text: string) => void
  stopSpeaking?: () => void
  onReply: (reply: ReplyToSummary) => void
  onFork?: (id: string) => void
}) {
  const download = useDownload(version)
  const [copy, setCopy] = useState('')
  const { text, attachments, role, kind } = message
  const isAutoReply = role === 'system' && !kind && Boolean(message.autoReply)
  const notice = !isAutoReply && (role === 'system' || kind === 'system_notice')
  const user = !notice && !isAutoReply && role === 'user'
  const canReply = canReplyToMessage(message) && (role === 'user' || role === 'assistant')
  const steps = showSteps && (role === 'assistant' || kind === 'system_notice') ? message.steps : undefined
  const variant = isAutoReply ? 'auto-reply' : kind === 'scheduled_reminder' ? 'reminder' : notice ? 'notice' : user ? 'user' : 'assistant'

  if (kind === 'task_thread_anchor' && message.taskThread) return <TaskThreadAnchorCard thread={message.taskThread} />
  if (kind === 'system_notice' && message.threadCheckin) return <TaskThreadCheckinCard checkin={message.threadCheckin} />

  const bubble = (
    <article className="thread-message" data-variant={variant} data-kind={kind}>
      <div className="thread-bubble" dir="auto" tabIndex={canReply || onFork ? 0 : undefined}
        onMouseDown={(event) => {
          if ((canReply || onFork) && !(event.target instanceof Element && event.target.closest('a, button, input, textarea, select, summary'))) {
            event.currentTarget.focus({ preventScroll: true })
          }
        }}>
        {message.replyTo && <div className="thread-quote" aria-label="引用的消息">
          <Reply aria-hidden="true" size={13} strokeWidth={1.75} className="shrink-0 opacity-75" />
          <span className="min-w-0 truncate">{message.replyTo.previewText || '原消息'}</span>
        </div>}
        {isAutoReply && message.autoReply ? (
          <section className="thread-auto-reply" aria-label="主助理代回">
            <div className="thread-auto-reply-header">
              <span className="thread-auto-reply-badge">主助理已代回</span>
              <span className="thread-auto-reply-reason">{message.autoReply.reason}</span>
            </div>
            <p className="whitespace-pre-wrap">{text}</p>
          </section>
        ) : kind === 'scheduled_reminder' ? (
          <section aria-label="定时提醒">
            <div className="flex items-center gap-2 text-sm font-medium"><PixelArt name="reminder" />定时提醒</div>
            <p className="mt-1 whitespace-pre-wrap">{text}</p>
          </section>
        ) : notice ? (
          <p className="whitespace-pre-wrap">{text}</p>
        ) : user ? (
          text && <p className="whitespace-pre-wrap">{text}</p>
        ) : (
          <AssistantMarkdown text={text} attachments={attachments} download={download.download} />
        )}
        {attachments.length > 0 && (
          <div className="thread-files">
            {attachments.map((attachment) => (
              <AttachmentTile key={attachment.id} attachment={attachment} version={version} onDownload={download.download} />
            ))}
          </div>
        )}
        {download.error && <p role="alert" className="thread-download-error">{download.error}</p>}
        {download.savedMessage && <p role="status" className="thread-download-status">{download.savedMessage}</p>}
      </div>
      {(onFork || canReply || (text && !notice && kind !== 'receipt')) && (
        <div className="message-actions" onMouseDown={(event) => event.preventDefault()}>
          {canReply && <Button type="button" variant="ghost" size="icon" title="引用" aria-label="引用"
            onClick={() => onReply({ id: message.id, role, turnId: message.turnId,
              previewText: replyPreview(text) || replyPreview(attachments.map(({ name }) => name).join('、')) })}>
            <Reply strokeWidth={1.65} aria-hidden="true" />
          </Button>}
          {text && <Button type="button" variant="ghost" size="icon" title="复制" aria-label="复制" onClick={async () => {
            try { await copyText(text); setCopy('已复制') }
            catch { setCopy('复制失败') }
          }}><Copy strokeWidth={1.65} aria-hidden="true" /></Button>}
          {text && role === 'assistant' && speak && (
            <Button type="button" variant="ghost" size="icon" title={speaking ? '停止朗读' : '朗读'}
              aria-label={speaking ? '停止朗读' : '朗读'} onClick={speaking ? stopSpeaking : () => speak(message.id, text)}>
              {speaking ? <VolumeX strokeWidth={1.65} aria-hidden="true" /> : <Volume2 strokeWidth={1.65} aria-hidden="true" />}
            </Button>
          )}
          {onFork && <Button type="button" variant="ghost" size="icon" title="转入子会话" aria-label="转入子会话"
            onClick={() => onFork(message.id)}><GitBranch strokeWidth={1.65} aria-hidden="true" /></Button>}
          <span role="status" className="message-action-status">{copy}</span>
        </div>
      )}
    </article>
  )
  if (!steps?.length) return bubble
  return <>
    <details className="task-step-details">
      <summary>已完成 {steps.length} 个步骤</summary>
      <TurnSteps steps={steps} />
    </details>
    {bubble}
  </>
})
