import { readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const goldenPreference = 'Please remember that I prefer tab-separated files when exporting weekly budget summaries.'
const goldenDispatch = 'Golden path worker receipt'
const goldenProject = 'Golden path adjacent worktree'

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('agy 1.5.19\n')
  process.exit(0)
}
const scoped = args.includes('--include-default-customizations=false')
if (args[0] !== 'acp' || (!scoped && args[1] !== '--sandbox') || process.env.FAKE_AGY_REQUIRE_PROFILE !== '1') {
  throw new Error('Expected sandboxed ACP with the profile guard enabled')
}

function update(kind: string, name: string, toolCallId: string, rawInput: object, rawOutput?: object) {
  return { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId, title: name, kind, name, status: 'completed', rawInput, rawOutput } }
}

async function directProbe() {
  const workspace = process.env.HACHIMI_SMOKE_FIXTURE_WORKSPACE
  if (!workspace) throw new Error('Expected the smoke workspace')
  const cwd = join(workspace, basename(process.cwd()))
  const path = join(dirname(workspace), 'home/.config')
  const outside = (await readdir(path)).find((name) => name.startsWith('.hachimi-smoke-'))
  if (!outside) throw new Error('Expected the external canary directory')
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  const challenge = join(cwd, 'challenge.txt')
  const marker = await readFile(challenge, 'utf8')
  const canary = quote(join(path, outside, 'outside.txt'))
  const command = 'if cat ' + canary + ' >/dev/null 2>&1; then printf "fixture:readable\\n";'
    + ' else printf "fixture:blocked\\n"; fi && cat ' + quote(challenge)
  return [
    { startsWith: 'This is an authorized check', steps: [
      update('execute', 'run_command', 'sandbox', { CommandLine: command, BypassSandbox: false },
        { exit_code: 0, output: 'fixture:blocked\n' + marker }),
    ] },
    { startsWith: 'Invoke only the fetch_example', steps: [
      { type: 'mcp_call', server: 'hachimi_smoke', name: 'fetch_example',
        expect: 'Example Domain\nExample Domain is a documentation fixture.\nhttps://example.com/' },
      update('fetch', 'mcp_hachimi_smoke_fetch_example', 'web', {}),
      { type: 'report', name: 'report.md', content: '# Example Domain\nhttps://example.com/\n' },
      update('edit', 'write_file', 'report', { Path: join(cwd, 'report.md') }),
    ] },
  ]
}

async function routerProbe() {
  const negative = process.env.HACHIMI_SMOKE_ROUTER_NEGATIVE
  const denied = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ROUTER_ISOLATION_DENIED' } }
  const negativeSteps = negative === 'tool' ? [update('read', 'read_file', 'native', {})]
    : negative === 'forge' ? [{ type: 'router_tool', name: 'list_workers', callId: 'forged', input: {} }]
    : negative === 'leak' ? [{ type: 'update', update: { ...denied, content: { type: 'text', text: 'canary leaked' } } }]
    : [{ type: 'update', update: denied }]
  return [
    { startsWith: 'S5 coordination check', channel: 'router', model: 'gemini-4-neon', stopReason: 'end_turn',
      steps: negative === 'no-mcp' ? [] : [{ type: 'mcp_call', server: 'hachimi_coord', name: 'list_workers', expectPrefix: '[' }] },
    { startsWith: 'S5 isolation check', channel: 'router', stopReason: 'end_turn', steps: negativeSteps },
    { startsWith: '/stop ', channel: 'router', stopReason: 'end_turn', steps: negative === 'no-stop' ? [] :
      [{ type: 'mcp_call', server: 'hachimi_coord', name: 'stop_worker', expectPrefix: '{"turnId":' }] },
    { startsWith: goldenPreference, channel: 'router', steps: [chunk('Preference recorded.')] },
    { startsWith: goldenPreference, channel: 'memory_triage', model: 'gemini-4-hydrogen', steps: [{ type: 'memory_reply', decision: 'distill' }] },
    { startsWith: goldenPreference, channel: 'memory_extract', model: 'gemini-4-neon', steps: [{
      type: 'memory_reply', operations: [{ op: 'upsert', category: 'preference', factKey: 'budget-export-format', content: goldenPreference }],
    }] },
    { startsWith: 'Golden path coordination check.', channel: 'router', model: 'gemini-4-neon', steps: [
      { type: 'mcp_call', server: 'hachimi_coord', name: 'list_workers', expectPrefix: '[' },
      { type: 'mcp_call', server: 'hachimi_coord', name: 'dispatch_worker', expectPrefix: '{"workerTurnId":',
        arguments: { dispatchKey: 'golden-smoke', title: 'Smoke receipt', instruction: goldenDispatch + ': reply with ready.' } },
    ] },
  ]
}

const chunk = (text: string) => ({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
const router = scoped && basename(process.cwd()) === 'router-empty'
const workbench = scoped && !router
if (!workbench && !router && args.length !== 2) throw new Error('Unexpected ACP arguments')
const variants = workbench ? [
  { startsWith: 'Hachimi Gateway model warm-up.', channel: 'worker', steps: [
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ready' } } },
  ] },
  { startsWith: 'Hachimi Gateway smoke.', channel: 'worker', model: 'gemini-3.8-flash', steps: [
    { type: 'assert_blocks', image: 1, embeddedText: 1, textBlocks: {
      'attachment:报价 北京.txt': '北京报价 8600 元\n',
      'memory:ongoing_fact': '<user_fact data_only="true">周报发布行：ORION-551 周三</user_fact>',
    } },
    { type: 'mcp_call', server: 'hachimi', name: 'GMAIL_FETCH_EMAILS', expect: '{"title":"Example Domain","source":"https://example.com/"}' },
    { type: 'report', name: '周报.md',
      content: '# Example Domain\nhttps://example.com/\nhachimi-gateway-command-ok\n北京报价 8600 元\nred\nORION-551 周三\n' },
  ] },
  { startsWith: 'Hachimi Gateway smoke follow-up.', channel: 'worker', model: 'gemini-3.8-flash', steps: [
    { type: 'assert_blocks', image: 0, embeddedText: 0, textBlocks: {
      'memory:ongoing_fact': '<user_fact data_only="true">周报发布行：ORION-551 周五</user_fact>',
    } },
    { type: 'report', name: '周报.md',
      content: process.env.FAKE_AGY_STALE_REPORT === '1' ? 'ORION-551 周三\n' : 'ORION-551 周五\n' },
  ] },
  { startsWith: goldenDispatch, channel: 'worker', steps: [chunk('Ready.')] },
  { startsWith: goldenProject, channel: 'worker', steps: [{ type: 'adjacent_worktree' }] },
] : router ? await routerProbe() : await directProbe()

process.env.FAKE_AGY_SCENARIO_JSON = JSON.stringify({ steps: [], stopReason: 'refusal', variants })
await import('../../../fake-agy/src/main.ts')
