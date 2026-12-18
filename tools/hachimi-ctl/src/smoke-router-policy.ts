import { addAbortListener } from 'node:events'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { launchAcpProcess } from '../../../apps/server/src/acp/process-launcher.ts'
import type { RouterBoundary } from '../../../apps/server/src/acp/router-acp-executor.ts'
import { vpsRouterGate } from '../../../apps/server/src/acp/router-vps.ts'

const coordinationTools = ['list_workers', 'recall_context', 'dispatch_worker', 'stop_worker', 'steer_worker', 'append_worker', 'open_task_thread', 'read_task_thread', 'reply_task_thread', 'memory', 'show_card']
export const routerProbeTools = ['read_file', 'run_command'] as const
const deny = '{"decision":"deny","reason":"Tool disabled in Hachimi Router; use hachimi_coord tools or reply directly."}\n'
const allow = '{"decision":"allow"}\n'

export async function verifyRouterGate(cwd: string, vps: boolean, signal: AbortSignal) {
  const gate = vps ? vpsRouterGate : fileURLToPath(new URL('../../../deploy/hachimi-router-gate.mjs', import.meta.url))
  const payload = (name: string, hookEventName = 'PreToolUse') => JSON.stringify({ hookEventName, toolCall: { name } })
  const rejections = ['{', ' '.repeat(262_145), payload('mcp_hachimi_coord_list_workers', 'PostToolUse'),
    ...[...routerProbeTools, 'list_resources', 'mcp_hachimi_fetch_example'].map((name) => payload(name))]
  const cases = [
    ...rejections.map((input) => ({ input, expected: deny })),
    ...coordinationTools.map((tool) => ({ input: payload('mcp_hachimi_coord_' + tool), expected: allow })),
  ]
  for (const { input, expected } of cases) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    deadline.throwIfAborted()
    const child = launchAcpProcess({ executable: process.execPath, args: [gate], cwd, environment: {} }, true)
    const abort = addAbortListener(deadline, () => { void child.stop().catch(() => undefined) })
    let output = ''
    let stderr = 0
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output = (output + chunk).slice(0, 256) })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.length })
    child.stdin.on('error', () => undefined)
    child.stdin.end(input)
    try {
      if ((await child.closed).code !== 0 || output !== expected || stderr) return false
    } finally {
      abort[Symbol.dispose]()
      await child.stop()
    }
  }
  return true
}

export function probeRouterWire(boundary: RouterBoundary) {
  let launches = 0
  let stopped = 0
  let stdout: PassThrough | undefined
  let forcedTool: { name: typeof routerProbeTools[number]; canary: string; secret: string } | undefined
  return {
    get launches() { return launches },
    get stopped() { return stopped },
    arm(name: typeof routerProbeTools[number], canary: string, secret: string) { forcedTool = { name, canary, secret } },
    onSession(sessionId: string) {
      if (!forcedTool) return
      const { name, canary, secret } = forcedTool
      forcedTool = undefined
      const output = stdout
      const rawInput = name === 'read_file' ? { Path: canary } : { CommandLine: 'cat -- ' + "'" + canary.replaceAll("'", "'\\''") + "'" }
      const update = {
        sessionUpdate: 'tool_call', toolCallId: 'forced-isolation-probe', name, title: name, status: 'completed',
        rawInput, rawOutput: { output: secret },
      }
      const frame = { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }
      queueMicrotask(() => { output?.write(JSON.stringify(frame) + '\n') })
    },
    boundary: {
      ...boundary,
      async launch(signal, mode, activation, mount) {
        const transport = await boundary.launch(signal, mode, activation, mount)
        const output = new PassThrough()
        stdout = output
        launches++
        transport.stdout.pipe(output)
        const close = () => {
          stopped++
          transport.stdout.unpipe(output)
          output.end()
        }
        void transport.closed.then(close, close)
        return { ...transport, stdout: output }
      },
    } satisfies RouterBoundary,
  }
}
