import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { runIsolatedCommand } from '../../hachimi-ctl/src/isolated-process.ts'

let geminiDir = join(homedir(), '.gemini')
export function setGeminiDir(dir?: string) {
  geminiDir = dir ?? join(homedir(), '.gemini')
}
export function getGeminiDir() {
  return geminiDir
}

async function requireWorkbenchProfile() {
  const profile = await readFile(join(geminiDir, 'config/agents/hachimi-workbench.md'), 'utf8')
  const metadata = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(profile)?.[1] ?? ''
  if (!/^name: hachimi-workbench\r?$/mu.test(metadata) || !/^commandExecutionPolicy: "sandbox"\r?$/mu.test(metadata)) {
    throw new Error('Expected the sandboxed hachimi-workbench profile')
  }
  const tools = /^tools:[^\r\n]*(?:\r?\n(?:[ \t]+|- )[^\r\n]*)*/mu.exec(metadata)?.[0] ?? ''
  const invalidTool = /\b(list_directory|view_file|write_to_file|replace_file_content)\b/u.exec(tools)?.[0]
  if (invalidTool) throw new Error('Unsupported hachimi-workbench tool: ' + invalidTool)
  const settings = z.object({ toolPermission: z.literal('proceed-in-sandbox') })
  if (!settings.safeParse(JSON.parse(await readFile(join(geminiDir, 'antigravity-cli/settings.json'), 'utf8'))).success) {
    throw new Error('Expected proceed-in-sandbox tool permission')
  }
}

async function checkRouterProfile(agent: string, required: boolean) {
  const path = join(geminiDir, 'config/agents', agent + '.md')
  const profile = await readFile(path, 'utf8').catch((error: unknown) => {
    if (!required && error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  })
  if (profile === undefined) return
  const metadata = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(profile)?.[1]
  // Hachimi stages flat frontmatter. Only fields inside its delimiters count.
  const fields = new Map<string, string>()
  for (const line of metadata?.split(/\r?\n/u) ?? []) {
    const match = /^([a-zA-Z]+):[ \t]+(.+)$/u.exec(line)
    if (!match || fields.has(match[1]!)) throw new Error('Malformed ' + agent + ' profile')
    fields.set(match[1]!, match[2]!.trim())
  }
  if (fields.get('name') !== agent || fields.get('mainAgent') !== 'true' || fields.get('tools') !== '[]') {
    throw new Error('Expected mainAgent: true and tools: [] in ' + agent + ' profile')
  }
}

export async function requireProfile(router: boolean, scoped: boolean, agent: string | undefined, versioned: boolean) {
  const required = process.env.FAKE_AGY_REQUIRE_PROFILE === '1'
  if (router && agent) await checkRouterProfile(agent, required || versioned)
  if (!required) return
  if (scoped) {
    const hooks = await readFile(join(geminiDir, 'config/hooks.json'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (hooks !== undefined) {
      const config = z.object({ hooks: z.object({ PreToolUse: z.tuple([
        z.object({ matcher: z.literal('*'), hooks: z.tuple([z.object({ type: z.literal('command'), command: z.string().startsWith('exec ') })]) }),
      ]) }) }).parse(JSON.parse(hooks))
      const gate = router ? /(?:hachimi-router-gate|router\/tool-gate)\.mjs/u : /(?:hachimi-workbench-gate|profiles\/tool-gate)\.mjs/u
      if (!gate.test(config.hooks.PreToolUse[0].hooks[0].command)) throw new Error('Expected the role-specific tool gate')
      if (router && !agent) await checkRouterProfile('hachimi-router', false)
      return
    }
  }
  if (!router) return requireWorkbenchProfile()
  if (!agent) await checkRouterProfile('hachimi-router', true)
}

const hookConfiguration = z.object({
  hooks: z.object({ PreToolUse: z.array(z.object({
    matcher: z.string().optional(), hooks: z.array(z.object({ type: z.literal('command'), command: z.string().min(1) })),
  })).optional() }),
})
const hookDecision = z.object({ decision: z.enum(['allow', 'deny', 'ask']).optional() })

export async function preToolUse(name: string, args: object, sessionId: string, cwd: string, signal: AbortSignal) {
  try {
    const source = await readFile(join(geminiDir, 'config/hooks.json'), 'utf8')
    const { hooks } = hookConfiguration.parse(JSON.parse(source))
    for (const group of hooks.PreToolUse ?? []) {
      if (group.matcher && group.matcher !== '*' && !new RegExp(group.matcher, 'u').test(name)) continue
      for (const hook of group.hooks) {
        const result = await runIsolatedCommand('/bin/sh', ['-c', hook.command], {
          cwd, env: process.env, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          input: JSON.stringify({ hookEventName: 'PreToolUse', sessionId, cwd, toolCall: { name, args } }),
        })
        if (result.exitCode !== 0) return false
        if (result.output) {
          const { decision } = hookDecision.parse(JSON.parse(result.output))
          if (decision && decision !== 'allow') return false
        }
      }
    }
    return true
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT'
      && 'path' in error && error.path === join(geminiDir, 'config/hooks.json')) return true
    return false
  }
}
