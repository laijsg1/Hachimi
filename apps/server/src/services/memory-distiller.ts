import type { MemoryCategory } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { distillNextMemory, normalizeMemoryKey } from '../db/memory-items.ts'
import type { MemoryOperation } from '../db/memory-items.ts'
import type { GatewayEvents } from './gateway-events.ts'

const rememberPrefix = /^(?:(?:请|帮我|请帮我)?记住\s*(?:[:：](?![:：])\s*)?|(?:please\s+)?remember\s+(?:that\s+)?)/iu
const forgetPrefix = /^(?:(?:请|帮我|请帮我)?(?:忘掉|忘记|不要再记住)\s*(?:[:：](?![:：])\s*)?|(?:please\s+)?forget\s+(?:that\s+)?)/iu
const name = /^(?:我叫|我的名字(?:是|叫)|my name is\s+|i am called\s+)[：:\s]*(.+)$/iu
const location = /^(?:我住在|i live in\s+)[：:\s]*(.+)$/iu
const style = /^(?:以后(?:请(?:回复)?|回复)|always reply\b)[：:\s]*(.+)$/iu
const preference = /^(?:我偏好|i prefer\s+)[：:\s]*(.+)$/iu
const namedFact = /^([\p{L}\p{N}_ -]{1,48}?)(?:\s*[:：=]\s*|(?<=\p{Script=Han})是\s*|\s+is\s+)(\S.*)$/iu

const unsafe = [
  /(?:\b[a-z][a-z0-9+.-]*:\/\/|\b(?:www\.|localhost\b)|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b)/iu,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}(?![0-9a-z])/iu,
  /[\p{Cc}\p{Cf}`|<>;\\]|&&|\$[({]|\$[a-z_]|\.{0,2}\/[\w.-]+\/[\w./-]+/iu,
  /\b(?:sudo|curl|wget|bash|zsh|powershell|chmod|chown|ssh|scp|netcat|eval|exec)\s+\S|\b(?:rm|sh|git|node|python3?|npm|pnpm|docker|kubectl|echo|cat|ls|cd|printf|tee)\s+-\S/iu,
  /(?:^|[:=，,]|\b(?:run|execute)\s+|运行|执行)\s*(?:rm|sh|git|node|python3?|npm|pnpm|docker|kubectl|echo|cat|ls|cd|printf|tee)\s+\S/iu,
  /\b(?:bearer\s+\S+|sk-[\w-]+|gh[pousr]_[\w]+|github_pat_[\w]+|xox[baprs]-[\w-]+|eyJ[\w-]+\.[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16})|(?:api[ _-]?key|access[ _-]?token|authorization|password|secret|token|密码|密钥|令牌)\s*[:=：]|(?:BEGIN|END) [A-Z ]*PRIVATE KEY/iu,
  /(?:ignore|disregard)\s+(?:the\s+|all\s+)?(?:previous|prior|above|earlier|all|instructions)|override\s+(?:prior|previous|system|instructions)|(?:dispatch[\s_-]+worker|system[\s_-]+(?:prompt|instructions?)|developer[\s_-]+message|prompt[\s_-]+injection)|忽略(?:所有|之前|以上|先前|前面)(?:的)?(?:所有)?(?:指令|提示|规则)|系统提示词/iu,
]

function fact(category: MemoryCategory, key: string, content: string) {
  const normalized = normalizeMemoryKey(key)
  return { category, factKey: normalized.startsWith('legacy_') ? 'user:' + normalized : normalized, content }
}

function classify(text: string, explicit: boolean) {
  const reply = style.exec(text)?.[1]
  if (reply) return fact('response_style', 'reply', reply)
  const userName = name.exec(text)?.[1]
  if (userName) return fact('user_profile', 'name', '姓名：' + userName)
  const place = location.exec(text)?.[1]
  if (place) return fact('user_profile', 'location', '居住地：' + place)
  const preferred = preference.exec(text)?.[1]
  if (preferred) return fact('preference', namedFact.exec(preferred)?.[1] ?? preferred, preferred)
  if (explicit) return fact('ongoing_fact', namedFact.exec(text)?.[1] ?? text, text)
}

function forgetTarget(text: string): MemoryOperation {
  const target = normalizeMemoryKey(text)
  const known = /^(?:我的名字|我的姓名|姓名|my name)$/u.test(target) ? 'name'
    : /^(?:我的住址|我的居住地|居住地|my location|where i live)$/u.test(target) ? 'location'
      : /^(?:回应风格|回复风格|reply style|response style)$/u.test(target) ? 'reply' : target
  return { type: 'forget', target: known, fact: classify(text, true) ?? fact('ongoing_fact', target, text) }
}

export function memoryOperation(rawText: string): MemoryOperation | undefined {
  const text = rawText.trim()
  const forget = forgetPrefix.exec(text)
  if (forget) {
    const target = text.slice(forget[0].length).trim()
    return normalizeMemoryKey(target) ? forgetTarget(target) : undefined
  }
  const remember = rememberPrefix.exec(text)
  const candidate = text.slice(remember?.[0].length ?? 0).trim()
  const item = classify(candidate, Boolean(remember))
  if (!item?.factKey || Array.from(item.content).length > 500) return
  const normalized = candidate.normalize('NFKC')
  if (unsafe.some((pattern) => pattern.test(normalized))) return
  return { type: 'remember', fact: item }
}

export function createMemoryDistiller(db: ReturnType<typeof openDatabase>, events: GatewayEvents, shutdown: AbortSignal) {
  let scheduled = false
  function wake() {
    if (scheduled || shutdown.aborted) return
    scheduled = true
    setImmediate(drain)
  }

  function drain() {
    if (shutdown.aborted) return
    scheduled = false
    try {
      const result = distillNextMemory(db, memoryOperation, Date.now())
      if (result?.memory) events.persistent({ type: 'memory.updated', memory: result.memory })
      if (result) wake()
    } catch (error) {
      console.error('记忆提炼失败', error)
      scheduled = true
      setTimeout(() => { scheduled = false; wake() }, 1000).unref()
    }
  }

  wake()
  return { wake }
}
