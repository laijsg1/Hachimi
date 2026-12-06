import { memo } from 'react'
import type { TurnStep } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

export const TurnSteps = memo(function TurnSteps({ steps }: { steps: readonly TurnStep[] }) {
  const { t } = useI18n()
  if (!steps.length) return null
  return <ol className="task-turn-steps" aria-label={t('chat.message.stepsAria')}>
    {steps.map(step => <li key={step.seq}><AssistantMarkdown text={step.text} /></li>)}
  </ol>
})
