import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { runIsolatedCommand } from '../../hachimi-ctl/src/isolated-process.ts'

async function requireWorkbenchProfile(home: string) {
  const profile = await readFile(join(home, '.gemini/config/agents/hachimi-workbench.md'), 'utf8')
  const metadata = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(profile)?.[1] ?? ''
  if (!/^name: hachimi-workbench\r?$/mu.test(metadata) || !/^commandExecutionPolicy: "sandbox"\r?$/mu.test(metadata)) {
    throw new Error('Expected the sandboxed hachimi-workbench profile')
  }
  const tools = /^tools:[^\r\n]*(?:\r?\n(?:[ \t]+|- )[^\r\n]*)*/mu.exec(metadata)?.[0] ?? ''
  const invalidTool = /\b(list_directory|view_file|write_to_file|replace_file_content)\b/u.exec(tools)?.[0]
  if (invalidTool) throw new Error('Unsupported hachimi-workbench tool: ' + invalidTool)
  const settings = z.object({ toolPermission: z.literal('proceed-in-sandbox') })
  if (!settings.safeParse(JSON.parse(await readFile(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8'))).success) {
    throw new Error('Expected proceed-in-sandbox tool permission')
  }
}

export async function requireProfile(router: boolean, scoped: boolean) {
  const home = homedir()
  if (scoped) {
    const hooks = await readFile(join(home, '.gemini/config/hooks.json'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (hooks !== undefined) {
      const config = z.object({ hooks: z.object({ PreToolUse: z.tuple([
        z.object({ matcher: z.literal('*'), hooks: z.tuple([z.object({ type: z.literal('command'), command: z.string().startsWith('exec ') })]) }),
      ]) }) }).parse(JSON.parse(hooks))
      const gate = router ? /(?:hachimi-router-gate|router\/tool-gate)\.mjs/u : /(?:hachimi-workbench-gate|profiles\/tool-gate)\.mjs/u
      if (!gate.test(config.hooks.PreToolUse[0].hooks[0].command)) throw new Error('Expected the role-specific tool gate')
      return
    }
  }
  if (!router) return requireWorkbenchProfile(home)
  const profile = await readFile(join(home, '.gemini/config/agents/hachimi-router.md'), 'utf8')
  if (!/^tools: \[\]$/mu.test(profile)) throw new Error('Expected hachimi-router profile')
}

const hookConfiguration = z.object({
  hooks: z.object({ PreToolUse: z.array(z.object({
    matcher: z.string().optional(), hooks: z.array(z.object({ type: z.literal('command'), command: z.string().min(1) })),
  })).optional() }),
})
const hookDecision = z.object({ decision: z.enum(['allow', 'deny', 'ask']).optional() })

export async function preToolUse(name: string, args: object, sessionId: string, cwd: string, signal: AbortSignal) {
  try {
    const source = await readFile(join(homedir(), '.gemini/config/hooks.json'), 'utf8')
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
      && 'path' in error && error.path === join(homedir(), '.gemini/config/hooks.json')) return true
    return false
  }
}
