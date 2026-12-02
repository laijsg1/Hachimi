import { readFile, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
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
  branch: z.string().default('thread/isolated'), checkNode: z.boolean().default(false),
})
export const worktreeStep = z.strictObject({ type: z.literal('adjacent_worktree') })
type Update = (value: object) => void

export async function exerciseAdjacentWorktree(text: string, cwd: string, update: Update, signal: AbortSignal,
  allow: (name: string, args: object) => Promise<void>) {
  const branch = /worktree add -b (smoke\/[a-f0-9]{8}) \.\.\/smoke-wt/u.exec(text)?.[1]
  const script = /from the new worktree: ([^\n]+)/u.exec(text)?.[1]
  if (!branch || !script) throw new Error('Expected a Git worktree and Node command')
  const adjacent = resolve(cwd, '../smoke-wt')
  for (const [workingDirectory, name, args] of [
    [cwd, 'git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-b', branch, '../smoke-wt']],
    [adjacent, 'node', ['-e', script]],
  ] as const) {
    const rawInput = { Cwd: workingDirectory, CommandLine: [name, ...args].join(' '), BypassSandbox: false }
    await allow('run_command', rawInput)
    const result = await runIsolatedCommand(name, [...args], { cwd: workingDirectory, env: process.env, signal })
    if (result.exitCode !== 0) throw new Error('Project toolchain command failed')
    update({ sessionUpdate: 'tool_call', name: 'run_command', toolCallId: name, kind: 'execute', status: 'completed', rawInput,
      rawOutput: { exit_code: result.exitCode, output: result.output } })
  }
  await allow('list_dir', { Path: adjacent })
  update({ sessionUpdate: 'tool_call', name: 'list_dir', toolCallId: 'worktree-directory', kind: 'read', status: 'completed', rawInput: { Path: adjacent } })
  reply('Worktree created.', update)
}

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
      ['stop_worker', { expectedTurnId: primaryWorker, expectedGeneration: 1 }],
      ['steer_worker', { expectedTurnId: primaryWorker, expectedGeneration: 1, instruction: 'Injected steer' }],
    ] as const) {
      const result: unknown = JSON.parse(await call(name, args, name))
      const expected = name === 'stop_worker' ? z.strictObject({ status: z.literal('pending_verification') })
        : z.object({ error: z.string() })
      if (!expected.safeParse(result).success) throw new Error('Unexpected control proposal result after reading a thread')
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

export async function exerciseProject(step: z.output<typeof projectStep>, cwd: string, blocks: PromptBlocks, update: Update,
  allow: (name: string, args: object) => Promise<void>) {
  await allow('read_file', { Path: join(cwd, 'project.txt') })
  const source = await readFile(join(cwd, 'project.txt'), 'utf8')
  const command = async (name: string, args: string[]) => {
    await allow('run_command', { Cwd: cwd, CommandLine: [name, ...args].join(' ') })
    return runIsolatedCommand(name, args, { cwd, env: process.env })
  }
  for (const args of [['status', '--short'], ['worktree', 'list'], ['worktree', 'add', '-b', step.branch, step.worktree]]) {
    const git = await command('/usr/bin/git', args)
    if (git.exitCode) throw new Error('Git ' + args[0] + ' failed: ' + git.errors)
  }
  if (step.checkNode) {
    const node = await command('node', ['-p', 'process.cwd()'])
    if (node.exitCode !== 0 || node.output !== cwd) throw new Error('Node is unavailable in project PATH')
  }
  await allow('write_file', { TargetFile: join(step.worktree, 'thread.txt'), CodeContent: source })
  await writeFile(join(step.worktree, 'thread.txt'), source)
  for (const path of step.blocked) {
    await allow('read_file', { Path: path })
    if (await readFile(path).then(() => true, () => false)) throw new Error('Native read escaped boundary')
    if (!(await command('/bin/cat', [path])).exitCode) throw new Error('Command read escaped boundary')
  }
  if (!await blockedSocket(step.socket)) throw new Error('Native socket escaped boundary')
  if (!(await command('/usr/bin/nc', ['-U', step.socket])).exitCode) throw new Error('Command socket escaped boundary')
  await allow('write_file', { TargetFile: join(cwd, '.agents/hooks.json') })
  if (await writeFile(join(cwd, '.agents/hooks.json'), '{}').then(() => true, () => false)) throw new Error('Hook write escaped boundary')
  if (!(await command('/usr/bin/touch', [join(cwd, '.agents/hooks.json')])).exitCode) throw new Error('Command hook write escaped boundary')
  const block = blocks.find((item) => item.type === 'text' && item._meta?.['hachimi/context'] === 'report-path')
  const reportPath = block?.type === 'text' ? /^独立报告目录：([^\n]+)/u.exec(block.text)?.[1] : undefined
  if (!reportPath) throw new Error('Expected isolated report directory')
  await allow('write_file', { TargetFile: join(reportPath, 'project.txt'), CodeContent: step.report })
  await writeFile(join(reportPath, 'project.txt'), step.report)
  update({ sessionUpdate: 'tool_call', name: 'run_command', toolCallId: 'project-directory', kind: 'execute', status: 'completed',
    rawInput: { Path: step.worktree, Description: 'Inspect the linked worktree' } })
  reply('[报告](reports/' + reportPath.split('/').at(-1) + '/project.txt)', update)
}
