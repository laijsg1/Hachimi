import { z } from 'zod'
import { intentSources } from './db/router-intent-input.ts'
import type { RouterIntentInput, RouterIntentSource } from './db/router-intent-input.ts'

type WorkerIdentity = NonNullable<RouterIntentSource['referencedWorker']>
export type RouterControlAction = 'stop_worker' | 'steer_worker' | 'append_worker'
export type AppendAddition = { sourceMessageId: string; instruction: string }
export type RouterControl = WorkerIdentity & { intent: 'stop' | 'steer' | 'append'; instruction?: string; sourceMessageId?: string; additions?: readonly AppendAddition[] }

const intentToAction = { stop: 'stop_worker', steer: 'steer_worker', append: 'append_worker' } as const
const actionToIntent = { stop_worker: 'stop', steer_worker: 'steer', append_worker: 'append' } as const

export function actionForIntent(intent: RouterControl['intent']): RouterControlAction {
  return intentToAction[intent]
}

export function intentForAction(action: RouterControlAction): RouterControl['intent'] {
  return actionToIntent[action]
}

function bound(intent: RouterControl['intent'], target: WorkerIdentity, instruction?: string): RouterControl {
  return { intent, ...target, instruction }
}

export function isRouterControlCommand(text: string) {
  return /^\s*\/(?:stop|steer)\b/iu.test(text)
}

export function normalizeSteerInstruction(text: string) {
  return text.replace(/^[\s"'“”‘’「」『』.,!?;:，。！？；：、]+|[\s"'“”‘’「」『』.,!?;:，。！？；：、]+$/gu, '')
}

function exact({ originUserText, referencedWorker: ref }: RouterIntentSource) {
  const text = originUserText.trimStart()
  const stop = /^\/stop[ \t]+(\S+)[ \t]+([1-9]\d*)[ \t]*$/u.exec(text)
  if (stop?.[1]) return bound('stop', { turnId: stop[1], generation: Number(stop[2]) })
  const steer = /^\/steer[ \t]+(\S+)[ \t]+([1-9]\d*)[ \t]([\s\S]+)$/u.exec(text)
  if (steer?.[1] && steer[3]?.trim()) return bound('steer', { turnId: steer[1], generation: Number(steer[2]) }, steer[3])
  if (ref && /^\/stop[ \t]*$/u.test(text)) return bound('stop', ref)
  const referencedSteer = ref && /^\/steer[ \t]([\s\S]+)$/u.exec(text)
  if (ref && referencedSteer?.[1]?.trim() && !z.uuid().safeParse(referencedSteer[1].trim().split(/\s+/u)[0]).success && !/^\s*\S+[ \t]+[+-]?\d+(?:\s|$)/u.test(referencedSteer[1])) {
    return bound('steer', ref, referencedSteer[1])
  }
  if (isRouterControlCommand(text)) return 'blocked' as const
}

export function matchesWorker(a: WorkerIdentity, b: WorkerIdentity) {
  return a.turnId === b.turnId && a.generation === b.generation
}

export function eligibleControlSources(input: RouterIntentInput, target: WorkerIdentity) {
  if (!input.activeWorkers.some((worker) => matchesWorker(worker, target))) return []
  const sources = intentSources(input)
  return sources.filter((source) => {
    if (source.referencedWorker) return matchesWorker(source.referencedWorker, target)
    if (input.version === 1) return true
    if (source.replyToMessageId) return false
    // An unquoted message cannot use another member's reference to disambiguate
    // among active workers. The verifier still evaluates semantic conflicts.
    return input.activeWorkers.length === 1 || !sources.some((other) => other.referencedWorker && matchesWorker(other.referencedWorker, target))
  })
}

// Resolve the entire append before exposing any queue rows to the caller.
export function resolveAppendAdditions(input: RouterIntentInput, control: RouterControl) {
  const { additions } = control
  if (input.version !== 2 || control.intent !== 'append' || control.sourceMessageId !== undefined
    || !additions || additions.length < 2 || additions.length > 4
    || control.instruction !== additions.map(({ instruction }) => instruction).join('\n\n')) return
  const ids = new Set(eligibleControlSources(input, control).map((source) => source.sourceMessageId))
  const sources = input.messages.filter((source) => ids.has(source.sourceMessageId))
  const rows: { seq: number; instruction: string }[] = []
  let previousSeq = 0
  for (const { sourceMessageId, instruction } of additions) {
    const selected = sources.find((source) => source.sourceMessageId === sourceMessageId)
    if (!selected || selected.seq <= previousSeq || !instruction.trim() || !selected.originUserText.includes(instruction)
      || sources.some((other) => other !== selected && other.originUserText.includes(instruction))) return
    rows.push({ seq: selected.seq, instruction })
    previousSeq = selected.seq
  }
  return rows
}

export function validateTarget(input: RouterIntentInput, control: RouterControl) {
  if (control.additions !== undefined) return resolveAppendAdditions(input, control) ? control : 'blocked' as const
  const sources = eligibleControlSources(input, control)
  const selected = input.version === 2 ? sources.find(({ sourceMessageId }) => sourceMessageId === control.sourceMessageId) : sources[0]
  if (!selected) return 'blocked' as const
  if ((control.intent === 'steer' || control.intent === 'append') && input.version === 2) {
    const { instruction } = control
    if (!instruction || !selected.originUserText.includes(instruction)
      || sources.some((source) => source !== selected && source.originUserText.includes(instruction))) return 'blocked' as const
  }
  return control
}

export function parseExactControl(input: RouterIntentInput) {
  if (input.version !== 1) return
  const command = exact(input)
  return command && (command === 'blocked' ? command : validateTarget(input, command))
}
