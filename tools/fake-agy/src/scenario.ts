import { createHash } from 'node:crypto'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { ambientChannel, ambientReplyStep } from './ambient-scenario.ts'
import { memoryReplyStep } from './memory-scenario.ts'
import { projectStep, threadReadStep, worktreeStep } from './thread-scenario.ts'
import { mcpCall } from './mcp.ts'

const option = z.strictObject({
  optionId: z.string().min(1),
  kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
  name: z.string().min(1),
})

const steps = z.array(z.discriminatedUnion('type', [
  mcpCall,
  z.strictObject({
    type: z.literal('mcp_schema_read'),
    server: z.string().min(1).default('hachimi_coord'),
    file: z.string().min(1).default('instructions.md'),
    path: z.string().min(1).optional(),
    expectAllowed: z.boolean().optional(),
    reply: z.string().optional(),
  }),
  z.strictObject({ type: z.literal('manage_task'), arguments: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    type: z.literal('subagent_call'),
    name: z.enum(['invoke_subagent', 'send_message', 'manage_subagents']).default('invoke_subagent'),
    arguments: z.record(z.string(), z.unknown()),
    title: z.string().optional(),
    expectAllowed: z.boolean().default(true),
    reply: z.string().optional(),
  }),
  z.strictObject({ type: z.literal('recall_user_message') }),
  memoryReplyStep,
  ambientReplyStep,
  projectStep,
  worktreeStep,
  threadReadStep,
  z.strictObject({ type: z.literal('previous_update'), update: z.looseObject({ sessionUpdate: z.string() }) }),
  z.strictObject({ type: z.literal('update'), update: z.looseObject({ sessionUpdate: z.string() }) }),
  z.strictObject({
    type: z.literal('permission'),
    toolCall: z.looseObject({ toolCallId: z.string(), title: z.string().nullable().optional() }),
    options: z.array(option).optional(),
    expect: z.union([
      z.strictObject({ outcome: z.literal('selected'), optionId: z.string() }),
      z.strictObject({ outcome: z.literal('cancelled') }),
    ]).optional(),
    rejectedText: z.string().optional(),
  }),
  z.strictObject({ type: z.literal('private_path'), path: z.string().startsWith('/') }),
  z.strictObject({ type: z.literal('gate'), name: z.string().regex(/^[a-z0-9_-]+$/iu) }),
  z.strictObject({ type: z.literal('effect'), name: z.string().regex(/^[a-z0-9_-]+$/iu) }),
  z.strictObject({ type: z.literal('fault'), mode: z.enum(['hang', 'exit', 'invalid_json', 'rate_limit']) }),
  z.strictObject({
    type: z.literal('hanging_tool'),
    toolCallId: z.string().min(1),
    kind: z.enum(['execute', 'edit', 'read', 'other']).default('execute'),
    title: z.string().optional(),
    cancelBehavior: z.enum(['fail_tool', 'no_receipt', 'ignore_cancel']).default('fail_tool'),
  }),
  z.strictObject({
    type: z.literal('report'),
    name: z.string().regex(/^[\p{L}\p{N}_-]+\.(?:md|json|txt|html|png|jpg|jpeg|webp|gif|svg)$/iu),
    content: z.string(),
    encoding: z.enum(['utf8', 'base64']).optional(),
    embed: z.enum(['link', 'image', 'agent-embed', 'none']).optional(),
    label: z.string().min(1).default('报告'),
  }),
  z.strictObject({
    type: z.literal('show_card'),
    card: z.record(z.string(), z.unknown()),
    server: z.enum(['hachimi_coord', 'hachimi_workbench']).optional(),
    reply: z.string().optional(),
    expectError: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('record_thread_item'),
    item: z.record(z.string(), z.unknown()),
    lazy: z.boolean().optional(),
    reply: z.string().optional(),
    expectError: z.boolean().optional(),
    expectCapReached: z.boolean().optional(),
    expectUnchanged: z.boolean().optional(),
    expectAdvice: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('router_tool'), name: z.string(), callId: z.string(), input: z.unknown() }),
  z.strictObject({ type: z.literal('control_proposal'), action: z.enum(['stop_worker', 'steer_worker', 'append_worker']), instruction: z.string().optional(), reply: z.string().optional() }),
  z.strictObject({ type: z.literal('coord_call'), name: z.string(), callId: z.string(), input: z.record(z.string(), z.unknown()) }),
  z.strictObject({ type: z.literal('intent_reply'), intent: z.enum(['none', 'stop', 'steer', 'append', 'ambiguous']), target: z.string().optional(), source: z.string().optional(), instruction: z.string().optional() }),
  z.strictObject({ type: z.literal('antigravity_amp_glitch'), text: z.string() }),
  z.strictObject({
    type: z.literal('assert_blocks'), image: z.number().int().nonnegative(), embeddedText: z.number().int().nonnegative(),
    textBlocks: z.record(z.string(), z.string()).optional(),
    wireIncludes: z.array(z.string()).optional(),
    wireExcludes: z.array(z.string()).optional(),
  }),
]))

const stopReason = z.enum(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']).default('end_turn')
const execution = z.strictObject({
  steps, stopReason, stuckCancel: z.boolean().default(false),
  cancelDelayMs: z.int().nonnegative().optional(), ignoreCancel: z.boolean().optional(),
  omitUsageOnCancel: z.boolean().optional(), usageAfterSteps: z.int().nonnegative().optional(),
})
export const scenarioSchema = execution.extend({
  variants: z.array(execution.extend({ startsWith: z.string().optional(), contains: z.string().optional(), activeMemoryKey: z.string().optional(), model: z.string().optional(), ambientContains: z.string().optional(), channel: z.enum([...ambientChannel.options, 'router', 'worker', 'intent', 'memory_triage', 'memory_guard', 'memory_extract', 'memory_dream', 'chat_radar_dream', 'chat_fast_radar_gate', 'chat_fast_radar_extract', 'chat_forget_sweep', 'thread_title', 'supervisor_triage', 'supervisor_reply']).optional() })).default([]),
  modeConfirmation: z.boolean().default(true),
  advertiseAutoMode: z.boolean().default(false),
  sessionMode: z.enum(['default', 'accept-edits', 'plan', 'auto', 'unconfirmed']).default('default'),
  configGates: z.array(z.string().regex(/^[a-z0-9_-]+$/iu)).default([]),
  acceptConfigOption: z.boolean().default(true),
  resumeOffersNeon: z.boolean().default(false),
  routerHideConfig: z.boolean().default(false),
  modelMenu: z.array(z.string().min(1)).optional(),
  routerModelMenu: z.array(z.string()).optional(),
  routerNeonMedium: z.boolean().default(true),
  usage: z.boolean().default(false),
  version: z.string().regex(/^\d+\.\d+\.\d+$/u).optional(),
  usageBasis: z.enum(['inclusive', 'miss_only']).optional(),
  writeGenMetadata: z.boolean().default(false),
  cumulativeUsage: z.boolean().optional(),
  compactGate: z.string().regex(/^[a-z0-9_-]+$/iu).optional(),
  hideConfigAttempts: z.int().nonnegative().default(0),
  disableMcpOnHttpError: z.boolean().optional(),
  mcpNameSuffix: z.boolean().default(false),
  fiveHourRemainingFraction: z.number().min(0).max(1).optional(),
  startupDelayMs: z.number().int().min(0).max(10_000).default(0),
})

export type Scenario = z.output<typeof scenarioSchema>

export async function readScenario(path: string | undefined, inline?: string, wait = true) {
  const scenario = scenarioSchema.parse(inline ? JSON.parse(inline) : path ? JSON.parse(await readFile(path, 'utf8')) : { steps: [] })
  scenario.version ??= scenario.usageBasis === 'miss_only' || scenario.writeGenMetadata ? '1.5.21' : '1.0.0'
  const modern = ['1.5.20', '1.5.21'].includes(scenario.version)
  if (modern) scenario.usageBasis ??= 'miss_only'
  scenario.cumulativeUsage ??= modern || Boolean(scenario.usageBasis)
  scenario.disableMcpOnHttpError ??= modern
  if (scenario.usageBasis || scenario.writeGenMetadata || scenario.cumulativeUsage) scenario.usage = true
  if (wait && scenario.startupDelayMs) await new Promise<void>((resolve) => setTimeout(resolve, scenario.startupDelayMs))
  return scenario
}

const textBlock = z.looseObject({ type: z.literal('text'), text: z.string(), _meta: z.record(z.string(), z.unknown()).optional() })
const imageBlock = z.looseObject({
  type: z.literal('image'), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), data: z.base64(),
})
const resourceBlock = z.looseObject({
  type: z.literal('resource'),
  resource: z.object({
    uri: z.string(),
    mimeType: z.string().optional(),
    blob: z.string().optional(),
    text: z.string().optional(),
  }).loose(),
})
const promptSchema = z.array(z.discriminatedUnion('type', [textBlock, imageBlock, resourceBlock]))
export type PromptBlocks = z.infer<typeof promptSchema>

export function wireTextRuns(blocks: PromptBlocks): string[] {
  const runs: string[] = []
  let current = ''
  let hasText = false
  for (const block of blocks) {
    if (block.type === 'text') {
      current += block.text
      hasText = true
    } else if (hasText) {
      runs.push(current)
      current = ''
      hasText = false
    }
  }
  if (hasText) runs.push(current)
  return runs
}

export function parsePrompt(prompt: unknown) {
  const blocks = promptSchema.parse(prompt)
  const origins = blocks.flatMap((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'origin'
    && typeof block._meta.messageId === 'string' ? [block.text] : [])
  const texts = blocks.filter((block) => block.type === 'text')
  const steer = texts.findLast((block) => block._meta?.['hachimi/context'] === 'steer')
  const appended = texts.filter((block) => block._meta?.['hachimi/context'] === 'append').map(block => block.text)
  const takeoverResume = texts.findLast((block) => block._meta?.['hachimi/context'] === 'takeover-resume')
  const last = texts.at(-1)
  const content = appended.length ? appended.join('\n\n') : origins.length ? steer?.text ?? takeoverResume?.text ?? origins.join('\n\n') : last?.text ?? ''
  const text = /^<authenticated_origin_user_request>\n([\s\S]*)\n<\/authenticated_origin_user_request>$/u.exec(content)?.[1]
    ?.replaceAll('&lt;/authenticated_origin_user_request&gt;', '</authenticated_origin_user_request>') ?? content
  const channel = blocks.some((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'router')
    ? 'router' : 'worker'
  return { blocks, text, channel }
}

export async function dumpPrompt(path: string | undefined, prompt: PromptBlocks, sessionId?: string, cwd?: string) {
  if (!path) return
  let textBlocks = 0
  let textCharacters = 0
  const context: { name: string; sha256: string }[] = []
  const contextNames = new Set(['AGENTS.md', 'SOUL.md', 'USER.md', 'memory/MEMORY.md', 'reports'])
  for (const block of prompt) {
    if (typeof block !== 'object' || block === null || !('type' in block) || block.type !== 'text'
      || !('text' in block) || typeof block.text !== 'string') continue
    const meta = '_meta' in block ? block._meta : undefined
    const name = typeof meta === 'object' && meta !== null && 'hachimi/context' in meta ? meta['hachimi/context'] : undefined
    if (typeof name === 'string' && contextNames.has(name)) {
      context.push({ name, sha256: createHash('sha256').update(block.text).digest('hex') })
    }
    textBlocks += 1
    textCharacters += block.text.length
  }
  const dump = { argv: process.argv.slice(2), envKeys: Object.keys(process.env).sort(), promptSummary: { textBlocks, textCharacters }, context }
  await appendFile(path + '.prompts', JSON.stringify({ pid: process.pid, sessionId, cwd, ...dump.promptSummary, context }) + '\n', { mode: 0o600 })
  await writeFile(path, JSON.stringify(dump) + '\n', { mode: 0o600 })
}

export async function recordEffect(path: string | undefined, name: string) {
  if (!path) throw new Error('未配置副作用记录路径')
  await appendFile(path + '.effects', name + '\n', { mode: 0o600 })
}
