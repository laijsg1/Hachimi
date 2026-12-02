// Observe only this gateway's real managed launcher. Its supervisor forwards ACP
// on stdio and reports the sandboxed child's PID in a worker_pid IPC message.
import { channel } from 'node:diagnostics_channel'
import type { Readable } from 'node:stream'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, sep } from 'node:path'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { bytes, protobuf, text } from '../../../apps/server/src/db/agy-metadata-protobuf.ts'
import { decodeSessionUpdate } from '../../../apps/server/src/acp/session-updates.ts'
import { sessionFile } from './session-cache-runtime.ts'
import { record, list } from './session-cache-rpc.ts'
import type { startIsolatedProcess } from './isolated-process.ts'

type Supervisor = ReturnType<typeof startIsolatedProcess>['child']
const launcher = fileURLToPath(new URL('../../../apps/server/src/acp/process-launcher.ts', import.meta.url))
const sha = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
export type Launch = { startedAt: number; initializedAt: number | null; sessionMethods: string[]; home: string; pid: number | null; exitedAt: number | null; exitCode: number | null }
export type WirePrompt = {
  process: Launch; sessionId: string; id: unknown; startedAt: number; endedAt: number | null
  firstTextAt: number | null; used: number | null; compact: boolean; text: string
  stop: string | null
}

function observeLines(stream: Readable, observe: (frame: Record<string, unknown>) => void) {
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  reader.on('line', line => {
    let frame: unknown
    try { frame = JSON.parse(line) } catch { return }
    observe(record(frame))
  })
}

export function observeLauncher(directory: string) {
  const prompts: WirePrompt[] = []
  const launches: Launch[] = []
  const spawn = channel('tracing:child_process.spawn:start')
  function starting(raw: unknown) {
    const options = record(record(raw).options)
    const args = options.args
    if (!Array.isArray(args) || args[0] !== process.execPath || args[1] !== launcher) return
    const home = Array.isArray(options.envPairs) && options.envPairs.find((entry: string) => entry.startsWith('HOME='))?.slice(5)
    if (typeof home !== 'string' || !home.startsWith(directory + sep)) return
    const supervisor = record(raw).process as Supervisor
    const proc: Launch = { startedAt: performance.now(), initializedAt: null, sessionMethods: [], home, pid: null, exitedAt: null, exitCode: null }
    launches.push(proc)
    supervisor.on('message', message => {
      const { type, pid } = record(message)
      if (type === 'worker_pid' && typeof pid === 'number') proc.pid = pid
    })
    supervisor.once('exit', code => { proc.exitedAt = performance.now(); proc.exitCode = code })
    supervisor.once('spawn', () => {
      let initializeId: unknown
      let active: WirePrompt | undefined
      supervisor.stdin?.on('pipe', (source: Readable) => observeLines(source, frame => {
        if (frame.method === 'initialize') initializeId = frame.id
        if (frame.method === 'session/new' || frame.method === 'session/resume' || frame.method === 'session/load') proc.sessionMethods.push(frame.method)
        const params = record(frame.params)
        if (frame.method !== 'session/prompt' || typeof params.sessionId !== 'string') return
        const text = list(params.prompt).map(block => block.text).join('\n')
        active = { process: proc, sessionId: params.sessionId, id: frame.id, startedAt: performance.now(),
          endedAt: null, firstTextAt: null, used: null, compact: text.startsWith('/compact '), text, stop: null }
        prompts.push(active)
      }))
      if (supervisor.stdout) observeLines(supervisor.stdout, frame => {
        if (initializeId !== undefined && frame.id === initializeId && !frame.method && frame.result) proc.initializedAt ??= performance.now()
        if (!active) return
        if (!frame.method && frame.id === active.id) {
          active.endedAt = performance.now()
          active.stop = String(record(frame.result).stopReason ?? 'error')
          active = undefined
          return
        }
        const params = record(frame.params)
        if (frame.method !== 'session/update' || params.sessionId !== active.sessionId) return
        const update = decodeSessionUpdate(params)
        if (update?.type === 'agent_message_chunk' && update.text.length > 0) active.firstTextAt ??= performance.now()
        if (update?.type === 'usage_update') {
          const { used, size } = update.usage
          if (used && size && used <= size) active.used = used
        }
      })
    })
  }
  spawn.subscribe(starting)
  return { prompts, launches, close: () => spawn.unsubscribe(starting) }
}

// Hash the actual field-8 declarations (including schema bytes) from the
// physical generation rows identified by the gateway usage sink.
export function declarations(home: string, store: string | undefined, sessionId: string, rowids: (number | null)[]) {
  const live = sessionFile(home, sessionId)
  const path = existsSync(live) ? live : store && join(store, sessionId + '.db')
  if (!path || !existsSync(path) || !rowids.length || rowids.some(id => id === null)) return null
  using db = openDatabase(':memory:')
  const url = pathToFileURL(path)
  url.searchParams.set('mode', 'ro')
  db.prepare('ATTACH DATABASE ? AS provider').run(url.href)
  const result = []
  for (const id of rowids) {
    const blob = db.prepare('SELECT data FROM provider.gen_metadata WHERE rowid=?').get(id)?.data
    if (!(blob instanceof Uint8Array)) return null
    const payload = bytes(protobuf(blob), 1)[0]
    if (!payload) return null
    const tools = bytes(protobuf(payload), 8).map(tool => ({ name: text(protobuf(tool), 1), sha256: sha(tool) }))
    result.push(tools.sort((a, b) => a.name.localeCompare(b.name)))
  }
  return result
}
