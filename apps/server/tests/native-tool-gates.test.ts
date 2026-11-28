import { addAbortListener } from 'node:events'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'

const routerTools = ['list_workers', 'recall_context', 'dispatch_worker', 'stop_worker', 'steer_worker', 'open_task_thread', 'read_task_thread']
  .map((name) => 'mcp_hachimi_coord_' + name)
const workerTools = [
  'read_file', 'list_dir', 'grep_search', 'find_by_name', 'write_file', 'edit_file', 'run_command', 'search_web', 'read_url_content',
  'mcp_hachimi_fetch_example', 'mcp_hachimi_2_read_data', 'mcp_hachimi_12_browser_tool',
]
const denied = ['list_resources', 'read_resource', 'list_directory', 'view_file', 'manage_task', 'swarm', 'define_subagent',
  'invoke_subagent', 'manage_subagents', 'send_message', 'run_workflow', 'schedule', 'ask_question']
const payload = (name: string, hookEventName = 'PreToolUse') => JSON.stringify({
  hookEventName, toolCall: { name, args: { path: 'fixture-private-path' } }, lastUserInput: 'fixture-private-input',
})

async function runGate(role: string, input?: string | Buffer) {
  const path = fileURLToPath(new URL('../../../deploy/hachimi-' + role.toLowerCase() + '-gate.mjs', import.meta.url))
  const child = launchAcpProcess({ executable: process.execPath, args: [path], cwd: process.cwd(), environment: {} }, true)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  child.stdin.on('error', () => undefined)
  if (input !== undefined) child.stdin.end(input)
  const timeout = addAbortListener(AbortSignal.timeout(4500), () => { void child.stop() })
  try {
    return { code: (await child.closed).code, stdout, stderr }
  } finally {
    timeout[Symbol.dispose]()
    await child.stop()
  }
}

const result = (role: string, allowed = false) => ({
  code: 0, stderr: '',
  stdout: allowed ? '{"decision":"allow"}\n' : '{"decision":"deny","reason":"Tool disabled in Hachimi ' + role + '"}\n',
})

it('allows exactly the seven canonical Router coordination tools', async () => {
  for (const name of [...routerTools, 'mcp_hachimi_coord_1a2b3c4d_list_workers', 'mcp_hachimi_coord_0bcf4a16_stop_worker']) {
    expect(await runGate('Router', payload(name))).toEqual(result('Router', true))
  }
  for (const name of [...workerTools, ...denied, 'list_workers', 'hachimi_coord_list_workers',
    'mcp_hachimi_coord.list_workers', 'mcp_hachimi_coord_1a2b3c4d5_list_workers', 'mcp_hachimi_coord_mount_desktop',
    'mcp_hachimi_coord_list_workers\n']) {
    expect(await runGate('Router', payload(name))).toEqual(result('Router'))
  }
})

it('allows the nine native Workbench tools and broker namespace only', async () => {
  for (const name of workerTools) expect(await runGate('Workbench', payload(name))).toEqual(result('Workbench', true))
  for (const name of [...routerTools, ...denied, 'mcp_hachimi_coord_future_tool', 'mcp_hachimi_coord_0bcf4a16_stop_worker', 'mcp_hachimi_Fetch', 'hachimi_fetch_example',
    'mcp_hachimi.fetch_example', 'mcp_hachimi_fetch_example\n']) {
    expect(await runGate('Workbench', payload(name))).toEqual(result('Workbench'))
  }
})

it.each([['Router', routerTools[0]!], ['Workbench', workerTools[0]!]])(
  '%s rejects invalid, ambiguous and oversized input without leaking it', async (role, name) => {
    const valid = payload(name)
    const badUtf8 = Buffer.concat([Buffer.from(valid.slice(0, -1) + ',"invalid":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')])
    const duplicate = valid.replace('"name":', '"na\\u006de":"wrong","name":')
    const inputs = ['', '{', 'null', '1', '[{}]', valid + '\n{}', duplicate, badUtf8, payload(name, 'PostToolUse'),
      JSON.stringify({ toolCall: { name } }), JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 1 } })]
    for (const input of inputs) expect(await runGate(role, input)).toEqual(result(role))
    expect(await runGate(role, valid.padEnd(262_144))).toEqual(result(role, true))
    expect(await runGate(role, valid.padEnd(262_145))).toEqual(result(role))
  },
)

it('returns explicit denial when either gate is left waiting for stdin', async () => {
  const roles = ['Router', 'Workbench']
  const outcomes = await Promise.all(roles.map((role) => runGate(role)))
  expect(outcomes).toEqual(roles.map((role) => result(role)))
}, 6500)
