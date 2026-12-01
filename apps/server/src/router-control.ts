import { z } from 'zod'
import type { RouterIntentInput } from './db/router-intent-input.ts'

type WorkerIdentity = NonNullable<RouterIntentInput['referencedWorker']>
export type RouterControl = WorkerIdentity & { intent: 'stop' | 'steer'; instruction?: string }

function bound(intent: RouterControl['intent'], target: WorkerIdentity, instruction?: string): RouterControl {
  return { intent, ...target, instruction }
}

export function isRouterControlCommand(text: string) {
  return /^\s*\/(?:stop|steer)\b/iu.test(text)
}

export function normalizeSteerInstruction(text: string) {
  return text.replace(/^[\s"'“”‘’「」『』.,!?;:，。！？；：、]+|[\s"'“”‘’「」『』.,!?;:，。！？；：、]+$/gu, '')
}

function exact({ originUserText, referencedWorker: ref }: RouterIntentInput) {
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

export function validateTarget(input: RouterIntentInput, control: RouterControl) {
  if (!input.activeWorkers.some((worker) => matchesWorker(worker, control))) return 'blocked' as const
  return !input.referencedWorker || matchesWorker(input.referencedWorker, control) ? control : 'blocked'
}

export function parseExactControl(input: RouterIntentInput) {
  const command = exact(input)
  return command && (command === 'blocked' ? command : validateTarget(input, command))
}
