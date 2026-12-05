import { memo } from 'react'
import type { TurnStep } from '@hachimi/protocol'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

export const TurnSteps = memo(function TurnSteps({ steps }: { steps: readonly TurnStep[] }) {
  if (!steps.length) return null
  return <ol className="task-turn-steps" aria-label="执行步骤">
    {steps.map(step => <li key={step.seq}><AssistantMarkdown text={step.text} /></li>)}
  </ol>
})
