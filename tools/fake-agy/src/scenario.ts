import { createHash } from 'node:crypto'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { z } from 'zod'

const option = z.strictObject({
  optionId: z.string().min(1),
  kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
  name: z.string().min(1),
})

export const scenarioSchema = z.strictObject({
  steps: z.array(z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('update'), update: z.looseObject({ sessionUpdate: z.string() }) }),
    z.strictObject({
      type: z.literal('permission'),
      toolCall: z.looseObject({ toolCallId: z.string(), title: z.string().nullable().optional() }),
      options: z.array(option),
      expect: z.union([
        z.strictObject({ outcome: z.literal('selected'), optionId: z.string() }),
        z.strictObject({ outcome: z.literal('cancelled') }),
      ]),
    }),
    z.strictObject({ type: z.literal('gate'), name: z.string().regex(/^[a-z0-9_-]+$/iu) }),
    z.strictObject({ type: z.literal('effect'), name: z.string().regex(/^[a-z0-9_-]+$/iu) }),
    z.strictObject({ type: z.literal('fault'), mode: z.enum(['hang', 'exit', 'invalid_json', 'rate_limit']) }),
  ])),
  stopReason: z.enum(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']).default('end_turn'),
})

export type Scenario = z.output<typeof scenarioSchema>

export async function readScenario(path: string | undefined) {
  if (!path) return scenarioSchema.parse({ steps: [] })
  return scenarioSchema.parse(JSON.parse(await readFile(path, 'utf8')))
}

export async function dumpPrompt(path: string | undefined, prompt: unknown[]) {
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
  const dump = { envKeys: Object.keys(process.env).sort(), promptSummary: { textBlocks, textCharacters }, context }
  await appendFile(path + '.prompts', JSON.stringify({ pid: process.pid, ...dump.promptSummary, context }) + '\n', { mode: 0o600 })
  await writeFile(path, JSON.stringify(dump) + '\n', { mode: 0o600 })
}

export async function recordEffect(path: string | undefined, name: string) {
  if (!path) throw new Error('未配置副作用记录路径')
  await appendFile(path + '.effects', name + '\n', { mode: 0o600 })
}
