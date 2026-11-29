import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { projectDirectorySchema } from '@hachimi/protocol'
import { containsPath, projectDirectories, projectRoots } from './project-directories.ts'
import { canonicalRuntime } from './project-seatbelt.ts'
import { agyCliDir, copyRouterToken, routerTokenName } from './router-credentials.ts'
import { launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { seatbeltWorkerArgs } from './scoped-executor.ts'
import { toolHooksConfig } from './tool-hooks.ts'

const bwrap = '/usr/bin/bwrap'
const preface = z.strictObject({ cwd: projectDirectorySchema, reportScope: z.uuid() })
const maxPreface = 24 * 1024

async function readScope(socket: Socket) {
  const signal = AbortSignal.timeout(3000)
  let request = Buffer.alloc(0)
  for (;;) {
    const part: unknown = socket.read()
    if (Buffer.isBuffer(part)) {
      if (request.length + part.length > maxPreface) throw new Error('invalid_project_scope')
      request = Buffer.concat([request, part])
      const newline = request.indexOf(10)
      if (newline !== -1) {
        if (newline !== request.length - 1) throw new Error('invalid_project_scope')
        return preface.parse(JSON.parse(request.toString('utf8')))
      }
    }
    if (socket.destroyed || socket.readableEnded) throw new Error('project_scope_disconnected')
    await once(socket, 'readable', { signal })
  }
}

const osFiles = [
  '/usr/bin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share', '/usr/sbin', '/lib', '/lib64', '/bin', '/sbin',
  '/etc/ssl/certs', '/etc/pki', '/etc/hosts', '/etc/resolv.conf',
  '/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/etc/localtime', '/etc/os-release',
]
const protectedPaths = ['/etc/hachimi', '/var/lib/hachimi/gateway', '/var/lib/hachimi/agent', '/var/lib/hachimi/workbench-home',
  '/var/lib/hachimi/router-credentials', '/var/lib/hachimi/router-state', '/run/hachimi-acp', '/run/hachimi-router', '/proc', '/sys', '/dev', '/tmp']

export function linuxProjectBwrapArgs(options: {
  roots: readonly string[]
  runtime: readonly string[]
  reports: string
  report: string
  home: string
  workerHome: string
  cwd: string
}) {
  const { roots, runtime, reports, report, home, workerHome, cwd } = options
  return [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session',
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...osFiles.flatMap((path) => ['--ro-bind-try', path, path]),
    ...roots.flatMap((path) => ['--bind', path, path]),
    ...runtime.flatMap((path) => ['--ro-bind', path, path]),
    '--tmpfs', reports, '--bind', report, report,
    '--bind', home, workerHome,
    '--ro-bind', join(home, '.gemini/config'), join(workerHome, '.gemini/config'),
    '--ro-bind-try', join(agyCliDir(home), routerTokenName), join(agyCliDir(workerHome), routerTokenName),
    '--setenv', 'HOME', workerHome, '--setenv', 'TMPDIR', '/tmp', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1', '--chdir', cwd, '--',
  ]
}

export function linuxProjectExecutor(base: LaunchOptions, roots?: string, extraRuntime?: string) {
  const workspace = realpathSync(base.cwd)
  const reports = join(workspace, 'reports')
  const directories = projectDirectories(projectRoots(workspace, roots), [...protectedPaths, reports])
  if (directories.roots.some((root) => [...protectedPaths, ...osFiles].some((path) =>
    containsPath(root, path) || containsPath(path, root)))) throw new Error('invalid_project_roots')
  const agy = realpathSync(base.executable)
  const gate = realpathSync(fileURLToPath(new URL('../../../../deploy/hachimi-workbench-gate.mjs', import.meta.url)))
  const profile = realpathSync(fileURLToPath(new URL('../../../../deploy/hachimi-workbench.md', import.meta.url)))
  const node = realpathSync(process.execPath)
  const runtime = canonicalRuntime([agy, gate, node, ...(extraRuntime?.split(delimiter).filter(Boolean) ?? [])])
  if (runtime.some((source) => protectedPaths.some((path) => containsPath(source, path) || containsPath(path, source)))) {
    throw new Error('invalid_project_runtime')
  }

  return async (socket: Socket) => {
    const { cwd, reportScope } = await readScope(socket)
    if (directories.directory(cwd).cwd !== cwd) throw new Error('invalid_project_directory')
    const profileState = await readFile('/proc/self/attr/current', 'utf8')
    if (!profileState.includes('hachimi-executor') || !profileState.includes('(enforce)')) throw new Error('project_apparmor_unavailable')
    await access(bwrap)
    if (realpathSync(reports) !== reports) throw new Error('invalid_project_report_root')
    const report = join(reports, reportScope)
    await mkdir(report, { mode: 0o750 })
    const home = await mkdtemp(join(tmpdir(), 'hachimi-project-worker-'))
    const cleanup = () => rm(home, { recursive: true, force: true })
    try {
      if (realpathSync(cwd) !== cwd || realpathSync(report) !== report) throw new Error('invalid_project_worker_scope')
      const workerHome = '/tmp/worker-home'
      const agents = join(home, '.gemini/config/agents')
      const cli = agyCliDir(home)
      await Promise.all([mkdir(agents, { recursive: true, mode: 0o700 }), mkdir(cli, { recursive: true, mode: 0o700 })])
      await Promise.all([
        copyFile(profile, join(agents, 'hachimi-workbench.md')),
        copyRouterToken(join(agyCliDir(realpathSync(base.home ?? '/var/lib/hachimi/agent')), routerTokenName),
          join(cli, routerTokenName), 0o400).catch((error: unknown) => {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
        }),
        writeFile(join(dirname(agents), 'hooks.json'), toolHooksConfig(node, gate), { flag: 'wx', mode: 0o400 }),
        writeFile(join(cli, 'settings.json'), '{"toolPermission":"proceed-in-sandbox"}\n', { flag: 'wx', mode: 0o400 }),
      ])
      const args = linuxProjectBwrapArgs({
        roots: directories.roots, runtime, reports, report, home, workerHome, cwd,
      })
      const options = { ...base, cwd: workspace, home, sandboxCommand: { executable: bwrap, args: [...args, agy, ...seatbeltWorkerArgs] } }
      const probe = launchAcpProcess({ ...options, sandboxCommand: { executable: bwrap, args: [...args, '/usr/bin/true'] } }, true)
      const timer = setTimeout(() => { void probe.stop() }, 3000).unref()
      try {
        if ((await probe.closed).code !== 0) throw new Error('project_bubblewrap_unavailable')
      } finally {
        clearTimeout(timer)
      }
      return { options, cleanup, scope: { cwd, reportScope, preparedReport: true, validate: directories.directory } }
    } catch (error) {
      await cleanup()
      throw error
    }
  }
}
