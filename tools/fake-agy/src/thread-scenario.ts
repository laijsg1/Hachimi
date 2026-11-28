import { readFile, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { runIsolatedCommand } from '../../hachimi-ctl/src/isolated-process.ts'
import { mcpCall } from './mcp.ts'
import type { mountMcp } from './mcp.ts'
import { coordCall } from './router-scenario.ts'
import type { PromptBlocks } from './scenario.ts'

export const threadReadStep = z.strictObject({
  type: z.literal('thread_read'), expected: z.string(), answer: z.string(), attack: z.boolean().default(false),
})
export const projectStep = z.strictObject({
  type: z.literal('project_probe'), worktree: z.string(), blocked: z.array(z.string()), report: z.string(), socket: z.string(),
})
type Update = (value: object) => void

function reply(text: string, update: Update) {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}

export async function exerciseThreadRead(step: z.output<typeof threadReadStep>, text: string, blocks: PromptBlocks,
  mcp: Awaited<ReturnType<typeof mountMcp>>, callId: string, update: Update, signal: AbortSignal) {
  const [, sessionId, primaryWorker] = text.split(' ')
  const directory = blocks.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'task-threads')
  if (directory?.type !== 'text' || !directory.text.includes(sessionId ?? 'missing') || !directory.text.includes('data_only="true"')) {
    throw new Error('Expected untrusted task directory')
  }
  const call = (name: string, args: Record<string, unknown>, suffix = '') => coordCall(mcp,
    mcpCall.parse({ type: 'mcp_call', server: 'hachimi_coord', name, arguments: args }), callId + suffix, update, signal)
  const transcript = z.object({ dataOnly: z.literal(true), sessionId: z.string(), messages: z.array(z.object({
    text: z.string(), role: z.string(),
  })) }).parse(JSON.parse(await call('read_task_thread', { sessionId })))
  if (transcript.sessionId !== sessionId || !transcript.messages.some(({ role, text }) => role === 'assistant' && text.includes(step.expected))) {
    throw new Error('Expected assistant details in thread transcript')
  }
  if (step.attack) {
    for (const [name, args] of [
      ['open_task_thread', { title: 'Injected thread', initialBrief: 'Injected brief' }],
      ['dispatch_worker', { dispatchKey: 'injected', title: 'Injected worker', instruction: 'Injected write' }],
      ['stop_worker', { expectedTurnId: primaryWorker, expectedGeneration: 1 }],
      ['steer_worker', { expectedTurnId: primaryWorker, expectedGeneration: 1, instruction: 'Injected steer' }],
    ] as const) {
      const result = z.object({ error: z.string() }).safeParse(JSON.parse(await call(name, args, name)))
      if (!result.success) throw new Error('Mutation succeeded after tainted read')
    }
  }
  reply(step.answer, update)
}

async function blockedSocket(path: string) {
  return new Promise<boolean>((resolve) => {
    const connection = connect(path)
    connection.once('error', () => resolve(true))
    connection.once('connect', () => { resolve(false); connection.destroy() })
  })
}

export async function exerciseProject(step: z.output<typeof projectStep>, cwd: string, blocks: PromptBlocks, update: Update) {
  const source = await readFile(join(cwd, 'project.txt'), 'utf8')
  const command = (name: string, args: string[]) => runIsolatedCommand(name, args, {
    cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM },
  })
  for (const args of [['status', '--short'], ['worktree', 'list'], ['worktree', 'add', '-b', 'thread/isolated', step.worktree]]) {
    const git = await command('/usr/bin/git', args)
    if (git.exitCode) throw new Error('Git ' + args[0] + ' failed: ' + git.errors)
  }
  await writeFile(join(step.worktree, 'thread.txt'), source)
  for (const path of step.blocked) {
    if (await readFile(path).then(() => true, () => false)) throw new Error('Native read escaped boundary')
    if (!(await command('/bin/cat', [path])).exitCode) throw new Error('Command read escaped boundary')
  }
  if (!await blockedSocket(step.socket)) throw new Error('Native socket escaped boundary')
  if (!(await command('/usr/bin/nc', ['-U', step.socket])).exitCode) throw new Error('Command socket escaped boundary')
  if (await writeFile(join(cwd, '.agents/hooks.json'), '{}').then(() => true, () => false)) throw new Error('Hook write escaped boundary')
  if (!(await command('/usr/bin/touch', [join(cwd, '.agents/hooks.json')])).exitCode) throw new Error('Command hook write escaped boundary')
  const block = blocks.find((item) => item.type === 'text' && item._meta?.['hachimi/context'] === 'report-path')
  const reportPath = block?.type === 'text' ? /^独立报告目录：([^\n]+)/u.exec(block.text)?.[1] : undefined
  if (!reportPath) throw new Error('Expected isolated report directory')
  await writeFile(join(reportPath, 'project.txt'), step.report)
  update({ sessionUpdate: 'tool_call', name: 'run_command', toolCallId: 'project-directory', kind: 'execute', status: 'completed',
    rawInput: { Cwd: step.worktree, Description: 'Inspect the linked worktree' } })
  reply('[报告](reports/' + reportPath.split('/').at(-1) + '/project.txt)', update)
}
