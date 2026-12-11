import { memo } from 'react'
import type { MouseEvent } from 'react'
import type { Attachment, TurnStep } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

export const TurnSteps = memo(function TurnSteps({ steps, attachments, download, onStepContextMenu }: {
  steps: readonly TurnStep[]
  attachments?: readonly Attachment[]
  download?: (attachment: Attachment) => Promise<void>
  onStepContextMenu?: (event: MouseEvent<HTMLElement>, stepText: string) => void
}) {
  const { t } = useI18n()
  const visible = steps.filter((step) => step.text.trim().length > 0)
  if (!visible.length) return null
  return (
    <ol className="task-turn-steps" aria-label={t('chat.message.stepsAria')}>
      {visible.map((step) => (
        <li key={step.seq} className="task-step-item">
          <article className="thread-message" data-variant="assistant" data-step="true">
            <div className="thread-bubble" dir="auto"
              onContextMenu={onStepContextMenu ? (event) => onStepContextMenu(event, step.text) : undefined}>
              <AssistantMarkdown text={step.text} attachments={attachments} download={download} />
            </div>
          </article>
        </li>
      ))}
    </ol>
  )
})
