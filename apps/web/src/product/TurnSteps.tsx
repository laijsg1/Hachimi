import { memo } from 'react'
import type { MouseEvent } from 'react'
import type { AttachmentV2, TurnStep } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

export const TurnSteps = memo(function TurnSteps({ steps, attachments, download, version, onStepContextMenu }: {
  steps: readonly TurnStep[]
  attachments?: readonly AttachmentV2[]
  download?: (attachment: AttachmentV2) => Promise<void>
  version?: number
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
              <AssistantMarkdown text={step.text} attachments={attachments} download={download} version={version} />
            </div>
          </article>
        </li>
      ))}
    </ol>
  )
})
