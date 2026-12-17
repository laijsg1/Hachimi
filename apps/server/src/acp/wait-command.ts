import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { containsPath } from './project-directories.ts'
import { connectExecutor } from './executor-socket.ts'
import type { Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { launchAcpProcess, launchManagedAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import type { ProjectLaunch } from './project-execution.ts'
import { workerCacheMarker } from './worker-cache-preface.ts'

export type WaitExit = { code: number | null; reason: 'exit' | 'interrupted' | 'overflow' }
export type WaitProcess = { closed: Promise<WaitExit>; stop: () => Promise<void> }
export type WaitLaunch = (args: {
  cwd: string; project: boolean; command: string; development?: boolean; output(data: Buffer): void
}) => Promise<WaitProcess>

const maxBytes = 256 * 1024
const exitSchema = z.strictObject({ code: z.number().int().nullable(), reason: z.enum(['exit', 'interrupted', 'overflow']) })
const frame = z.union([exitSchema, z.strictObject({ data: z.string().max(maxBytes * 2) })])

// Use the exact outer sandbox from the worker launcher, replacing only its payload.
async function launchSandbox(options: LaunchOptions, command: string, output: (data: Buffer) => void): Promise<WaitProcess> {
  const outer = options.sandboxCommand
  const args = ['-c', command]
  if (outer) {
    const split = outer.args.indexOf('--')
    if (outer.executable !== '/usr/bin/bwrap' || split === -1) throw new Error('wait_sandbox_unavailable')
    options = { ...options, sandboxCommand: { executable: outer.executable, args: [...outer.args.slice(0, split + 1), '/bin/sh', ...args] } }
  } else {
    if (options.executorSocket || !options.seatbeltProfile || process.platform !== 'darwin') throw new Error('wait_sandbox_unavailable')
    options = { ...options, executable: '/bin/sh', args }
  }
  // On macOS the IPC supervisor also terminates the process group if the gateway crashes.
  // Linux has bwrap --die-with-parent and the executor connection as its lifetime boundary.
  const child = outer ? launchAcpProcess(options, true)
    : await launchManagedAcpProcess({ ...options, localScope: undefined }, () => {}, () => {})
  if (!('stderr' in child)) {
    await child.stop()
    throw new Error('wait_sandbox_unavailable')
  }
  return captureWaitProcess(child, output)
}

export function captureWaitProcess(child: Pick<ReturnType<typeof launchAcpProcess>, 'stdin' | 'stdout' | 'stderr' | 'closed' | 'stop'>,
  output: (data: Buffer) => void): WaitProcess {
  child.stdin.end()
  let bytes = 0
  let overflow = false
  const receive = (data: Buffer) => {
    if (overflow) return
    bytes += data.length
    if (bytes <= maxBytes) output(data)
    else {
      overflow = true
      void child.stop().catch(() => undefined)
    }
  }
  child.stdout.on('data', receive)
  child.stderr.on('data', receive)
  const closed = child.closed.then(({ code, error }): WaitExit => ({
    code, reason: overflow ? 'overflow' : error || code === null ? 'interrupted' : 'exit',
  }))
  return { closed, stop: () => child.stop() }
}

export async function serveWaitCommand(socket: Socket, options: LaunchOptions, command: string, disconnected: Promise<void>) {
  return serveWaitStream(socket, disconnected, output => launchSandbox(options, command, output))
}

export async function serveWaitStream(socket: Socket, disconnected: Promise<void>,
  launch: (output: (data: Buffer) => void) => Promise<WaitProcess>) {
  if (socket.destroyed || socket.readableEnded) return
  const proc = await launch(data => {
    if (!socket.destroyed) socket.write(JSON.stringify({ data: data.toString('base64') }) + '\n')
  })
  try {
    const event = await Promise.race([proc.closed, disconnected])
    if (event && !socket.destroyed) socket.write(JSON.stringify(event) + '\n')
  } finally { await proc.stop() }
}

async function remote(path: string, cwd: string, command: string, output: (data: Buffer) => void): Promise<WaitProcess> {
  const socket = await connectExecutor(path)
  try {
    const lines = createInterface({ input: socket })
    const closed = (async (): Promise<WaitExit> => {
      try {
        for await (const line of lines) {
          const item = frame.parse(JSON.parse(line))
          if ('data' in item) output(Buffer.from(item.data, 'base64'))
          else return item
        }
      } catch { /* disconnected before the final frame */ }
      finally { socket.destroy() }
      return { code: null, reason: 'interrupted' }
    })()
    socket.write(Buffer.from([workerCacheMarker]))
    socket.write(JSON.stringify({ type: 'wait', cwd, reportScope: randomUUID(), command }) + '\n')
    return { closed, async stop() { socket.end(); await closed } }
  } catch (error) { socket.destroy(); throw error }
}

export function createWaitLauncher(opts: {
  workspace?: string; projectRoots?: readonly string[]
  projectSocket?: string; workerSocket?: string; projectLaunch?: ProjectLaunch; scopedLaunch?: ProjectLaunch
}): WaitLaunch {
  return async ({ cwd, project, command, output, development }) => {
    const path = project ? opts.projectSocket : opts.workerSocket
    if (path && development) {
      // A workspace-wide mount must never expand a narrower project's configured roots.
      if (!opts.workspace || !containsPath(opts.workspace, cwd) || (project && !opts.projectRoots?.includes(opts.workspace))) {
        throw new Error('development_root_unavailable')
      }
      return remote(join(dirname(path), 'development.sock'), cwd, command, output)
    }
    if (path) return remote(path, cwd, command, output)
    const prepare = project ? opts.projectLaunch : opts.scopedLaunch
    if (!prepare) throw new Error('wait_sandbox_unavailable')
    const prepared = await prepare({ cwd, reportScope: randomUUID(), observation: true })
    try {
      let options = prepared.options
      if (development) {
        if (!options.home || !options.seatbeltProfile) throw new Error('development_home_unavailable')
        // Keep the Seatbelt profile and toolchain PATH. A separate TMPDIR lets tools
        // install helpers in the disposable HOME without inheriting user configs.
        const TMPDIR = join(options.home, 'tmp')
        await mkdir(TMPDIR, { mode: 0o700 })
        const PATH = options.projectEnvironment?.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'
        options = { ...options, envHome: undefined, projectEnvironment: { PATH, TMPDIR } }
      }
      const job = await launchSandbox(options, development ? 'umask 022\n' + command : command, output)
      const closed = job.closed.finally(prepared.cleanup)
      return { closed, async stop() { await job.stop(); await closed } }
    } catch (error) { await prepared.cleanup(); throw error }
  }
}
