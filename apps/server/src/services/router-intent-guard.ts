import { z } from 'zod'
import { untilRouterAbort } from './router-lifetime.ts'
import type { RouterIntentInput } from '../db/router-intent-input.ts'

const controlWords = /(?:^\s*\/(?:stop|steer)\b|\b(?:stop|cancel|abort|halt|pause|steer|redirect)(?:_worker)?\b|\b(?:change|switch|adjust|retask)\b[^.!?\n]{0,40}\b(?:task|worker|job|it)\b|(?:停[止掉下了]|(?:别|请|先|不要)停|暂停|叫停|取消|中止|终止|改[向为做成派]|换成))/iu
const workerQuery = /\b(?:list|show|status|progress|which|how many|what)\b[^.!?\n]{0,60}\b(?:workers?|running jobs|tasks?)\b|(?:任务|工人|后台).{0,10}(?:进度|状态|列表)|(?:列出|查看).{0,10}(?:任务|worker)/iu

export function blocksRouterDispatch(text: string) {
  return controlWords.test(text) || workerQuery.test(text) || Boolean(naturalDirective(text))
}

const outcome = z.strictObject({
  intent: z.enum(['stop', 'steer', 'other', 'ambiguous']),
  targetTurnId: z.string().min(1).nullable(),
  expectedGeneration: z.int().positive().nullable(),
  instruction: z.string().max(32768).nullable().optional(),
})

type Intent = z.infer<typeof outcome>
type WorkerIdentity = NonNullable<RouterIntentInput['referencedWorker']>
export type RouterIntentVerifier = (input: RouterIntentInput) => Promise<unknown> | unknown

const unresolved = (intent: 'other' | 'ambiguous'): Intent =>
  ({ intent, targetTurnId: null, expectedGeneration: null, instruction: null })

function bound(intent: 'stop' | 'steer', target: WorkerIdentity, instruction: string | null): Intent {
  return { intent, targetTurnId: target.turnId, expectedGeneration: target.generation, instruction }
}

function exact({ originUserText: text, referencedWorker: ref }: RouterIntentInput) {
  const stop = /^\/stop[ \t]+(\S+)[ \t]+([1-9]\d*)[ \t]*$/u.exec(text)
  if (stop?.[1]) return bound('stop', { turnId: stop[1], generation: Number(stop[2]) }, null)
  const steer = /^\/steer[ \t]+(\S+)[ \t]+([1-9]\d*)[ \t]([\s\S]+)$/u.exec(text)
  if (steer?.[1] && steer[3]?.trim()) return bound('steer', { turnId: steer[1], generation: Number(steer[2]) }, steer[3])
  if (ref && /^\/stop[ \t]*$/u.test(text)) return bound('stop', ref, null)
  const referencedSteer = ref && /^\/steer[ \t]([\s\S]+)$/u.exec(text)
  if (ref && referencedSteer?.[1]?.trim() && !/^\s*\S+[ \t]+[+-]?\d+(?:\s|$)/u.test(referencedSteer[1])) {
    return bound('steer', ref, referencedSteer[1])
  }
  if (/^\s*\/(?:stop|steer)\b/u.test(text)) return unresolved('other')
}

const unsafeDirective = /[?？]|(?:不要|别|不用|暂不|不能|不必|如何|怎么|是否|能否|是不是|要不要|可不可以|什么意思)|\b(?:don't|do not|never|not|how|why|what|which|should|could|would|can you|or)\b/iu
const stopEnglish = /^(?:please[ \t]+)?(?:stop|cancel|abort|halt|pause)(?:[ \t]+(.+?))?[.!。！]?$/iu
const stopChinese = /^(?:请\s*|麻烦\s*)?(?:先\s*)?(?:(?:把|将)\s*(.+?)\s*)?(?:暂停|停(?:止|掉|下|了|一下)?|叫停|取消|中止|终止)\s*(.*?)\s*[。！!]?(?:[ \t]*)$/u
const steerEnglish = /^(?:please[ \t]+)?(?:steer|redirect|change|switch|adjust|retask)[ \t]+(.+?)[ \t]+(?:to|so that)[ \t]+([\s\S]+)$/iu
const steerChinese = /^(?:请\s*|麻烦\s*)?(?:先\s*)?(?:(?:把|将)\s*(.+?)\s*)?(?:改向(?:为)?|改派(?:为)?|改为|改做|改成|换成)\s*[:：]?\s*([\s\S]+)$/u
const genericTarget = /^(?:(?:the |my |current |active |this |that |running )*(?:worker|task|job)|it|please|(?:(?:当前|正在运行的|这个|那个|这项|那项|刚才的|后台|我的)\s*)*(?:任务|worker)|这个|那个|它|吧|一下)$/iu

function naturalDirective(text: string) {
  const source = text.trim()
  const steer = steerEnglish.exec(source) ?? steerChinese.exec(source)
  if (steer?.[2]?.trim() && !unsafeDirective.test(source.slice(0, -steer[2].length)) && !/[?？]$/u.test(source)) {
    return { intent: 'steer', selector: steer[1]?.trim() ?? '', instruction: steer[2].trim() } as const
  }
  if (unsafeDirective.test(source)) return
  const english = stopEnglish.exec(source)
  const chinese = stopChinese.exec(source)
  if (english || chinese) return { intent: 'stop', selector: (english?.[1] ?? chinese?.[1] ?? chinese?.[2] ?? '').trim(), instruction: null } as const
}

function identify(input: RouterIntentInput, selector: string) {
  const { referencedWorker, activeWorkers } = input
  const scope = selector.replace(/(?:\s+please|[吧。！!.])+$/iu, '').trim()
  const named = scope && !genericTarget.test(scope)
  const matches = named ? activeWorkers.filter(({ originUserText }) => {
    const original = originUserText.trim().toLowerCase()
    return original && scope.toLowerCase().includes(original)
  }) : activeWorkers
  if (referencedWorker) {
    return matches.find(({ turnId, generation }) => turnId === referencedWorker.turnId && generation === referencedWorker.generation)
  }
  return matches.length === 1 ? matches[0] : undefined
}

export function deterministicRouterIntent(input: RouterIntentInput): Intent {
  const command = exact(input)
  if (command) return command
  const directive = naturalDirective(input.originUserText)
  if (!directive) return unresolved('other')
  const target = identify(input, directive.selector)
  return target ? bound(directive.intent, target, directive.instruction) : unresolved('ambiguous')
}

async function callVerifier(verifier: RouterIntentVerifier, input: RouterIntentInput, signal: AbortSignal) {
  try {
    if (signal.aborted) return
    const result = await untilRouterAbort(Promise.resolve().then(() => verifier(structuredClone(input))), signal)
    const parsed = outcome.safeParse(result)
    if (!signal.aborted && parsed.success) return parsed.data
  } catch {
    return
  }
}

export async function verifyRouterIntent(input: RouterIntentInput, requested: {
  intent: 'stop' | 'steer'; targetTurnId: string; expectedGeneration: number; instruction?: string
}, signal: AbortSignal, verifier?: RouterIntentVerifier) {
  const command = exact(input)
  const directive = naturalDirective(input.originUserText)
  const target = directive && identify(input, directive.selector)
  const verified = command ?? (verifier
    ? await callVerifier(verifier, input, AbortSignal.any([signal, AbortSignal.timeout(1500)]))
    : deterministicRouterIntent(input))
  if (signal.aborted || !verified || verified.intent !== requested.intent
    || verified.targetTurnId !== requested.targetTurnId || verified.expectedGeneration !== requested.expectedGeneration
    || (verified.instruction ?? undefined) !== requested.instruction) return false
  if (!input.activeWorkers.some(({ turnId, generation }) => turnId === requested.targetTurnId && generation === requested.expectedGeneration)) return false
  return Boolean(command || (directive?.intent === verified.intent && target?.turnId === verified.targetTurnId
    && target.generation === verified.expectedGeneration && directive.instruction === (verified.instruction ?? null)))
}
