import { memo } from 'react'
import type { TurnStep } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

export const TurnSteps = memo(function TurnSteps({ steps }: { steps: readonly TurnStep[] }) {
  const { t } = useI18n()
  const visible = steps.filter((step) => step.text.trim().length > 0)
  if (!visible.length) return null
  return (
    <ol className="task-turn-steps" aria-label={t('chat.message.stepsAria')}>
      {visible.map((step) => (
        <li key={step.seq} className="task-step-item">
          <article className="thread-message" data-variant="assistant" data-step="true">
            <div className="thread-bubble" dir="auto">
              <AssistantMarkdown text={step.text} />
            </div>
          </article>
        </li>
      ))}
    </ol>
  )
})
