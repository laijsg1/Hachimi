import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs'
import { Socket } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { launchAcpProcess } from './process-launcher.ts'
import { projectDirectories } from './project-directories.ts'
import { captureWaitProcess, serveWaitStream } from './wait-command.ts'
import { readWorkerScope, workerCacheMarker } from './worker-cache-preface.ts'

const workspace = '/var/lib/hachimi/workspace'
const privateRoot = join(workspace, '.hachimi-worker')
const reports = join(workspace, 'reports')
const home = '/run/hachimi-build/home'
const accountHome = '/var/lib/hachimi/agent'

// Each accepted gateway connection gets a fresh PID/mount namespace. Never execute
// directly on the host, even if systemd ignores a directive on an older release.
function assertSandbox() {
  const status = readFileSync('/proc/self/status', 'utf8')
  const mounts = ['/', '/tmp', '/run/hachimi-build', workspace, privateRoot, reports, accountHome].map(path => statSync(path).dev)
  if (process.platform !== 'linux' || process.pid !== 1 || process.getuid?.() === 0
      || process.env.HOME !== home || process.umask() !== 0o022
      || process.env.LISTEN_PID !== '1' || process.env.LISTEN_FDS !== '1'
      || statfsSync('/').type !== 0x01021994 || new Set(mounts).size !== mounts.length
      || !/^NoNewPrivs:\s+1$/mu.test(status) || !/^CapBnd:\s+0+$/mu.test(status)
      || statfsSync(accountHome).type !== 0x01021994 || readdirSync(accountHome).length
      || ['/var/lib/hachimi/gateway', '/etc/hachimi', '/run/hachimi-acp'].some(existsSync)) {
    throw new Error('development_sandbox_unavailable')
  }
  mkdirSync(home, { mode: 0o700 })
}

function developmentDirectory(cwd: string) {
  if (dirname(cwd) === privateRoot && z.uuid().safeParse(basename(cwd)).success) {
    // Preserve the scoped worker's path without exposing other conversations.
    mkdirSync(cwd, { mode: 0o700 })
    return cwd
  }
  const dirs = projectDirectories([workspace], [privateRoot, reports, join(workspace, '.agents')])
  if (dirs.directory(cwd).cwd !== cwd) throw new Error('invalid_development_directory')
  return cwd
}

async function run() {
  assertSandbox()
  const socket = new Socket({ fd: 3, readable: true, writable: true, allowHalfOpen: true })
  const disconnected = Promise.withResolvers<void>()
  socket.once('error', () => socket.destroy())
  socket.once('end', disconnected.resolve)
  socket.once('close', disconnected.resolve)
  try {
    socket.write(Buffer.from([1]))
    await once(socket, 'readable', { signal: AbortSignal.timeout(5000) })
    const marker: unknown = socket.read(1)
    if (!Buffer.isBuffer(marker) || marker[0] !== workerCacheMarker) throw new Error('invalid_preface')
    const request = await readWorkerScope(socket, true)
    if (!('type' in request) || request.type !== 'wait' || request.command.includes('\0')) throw new Error('invalid_request')
    const cwd = developmentDirectory(request.cwd)
    socket.resume()
    await serveWaitStream(socket, disconnected.promise, async output => captureWaitProcess(launchAcpProcess({
      cwd, home, executable: '/bin/sh', args: ['-c', request.command],
      environment: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
    }, true), output))
  } finally { socket.end() }
}

run().catch(() => {
  process.stderr.write('Development sandbox or request unavailable\n')
  process.exitCode = 1
})
