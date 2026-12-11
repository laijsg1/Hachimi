import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { linuxProjectBwrapArgs, linuxWorkerSandbox } from '../src/acp/linux-project-executor.ts'
import { prepareProjectExecution } from '../src/acp/project-execution.ts'
function before(args: readonly string[], ...operation: string[]) {
  const index = args.findIndex((_, start) => operation.every((value, offset) => args[start + offset] === value))
  expect(index, operation.join(' ')).toBeGreaterThanOrEqual(0)
  return index
}

describe('linuxProjectExecutor bwrap configuration', () => {
  it('mounts /dev for isolated /dev/pts and /dev/ptmx without nesting --sandbox inside bwrap', async () => {
    const args = linuxProjectBwrapArgs({
      roots: ['/srv/project'],
      runtime: ['/usr/local/bin/agy', '/usr/bin/node'],
      reports: '/var/lib/hachimi/workspace/reports',
      report: '/var/lib/hachimi/workspace/reports/1234',
      home: '/tmp/hachimi-project-worker-abc',
      workerHome: '/tmp/worker-home',
      cwd: '/srv/project',
    })
    expect(args.slice(args.indexOf('--dev'), args.indexOf('--dev') + 2)).toEqual(['--dev', '/dev'])
    expect(args).toContain('--unshare-user')
    expect(args).toContain('--unshare-pid')
    const { args: command } = linuxWorkerSandbox(args, '/usr/local/bin/agy', '/tmp/worker-home')
    expect(command.slice(command.indexOf('--'))).toEqual(['--', '/usr/local/bin/agy', 'acp', '--include-default-customizations=false',
      '--gemini-dir', '/tmp/worker-home/.gemini'])
    for (const dir of ['/opt', '/usr/local', '/etc/fonts']) before(args, '--ro-bind-try', dir, dir)
  })

  it('masks persistent credentials and reopens only the current chain and report after mounting the workspace', async () => {
    const agentHome = await mkdtemp(join(tmpdir(), 'hachimi-agent-'))
    const cli = join(agentHome, '.gemini/antigravity-cli')
    const config = join(agentHome, '.gemini/config')
    const workspace = '/var/lib/hachimi/workspace'
    const reports = join(workspace, 'reports')
    const report = join(reports, 'turn')
    const chains = join(workspace, '.hachimi-worker')
    const cwd = join(chains, 'chain')
    const paths = { agentHome, reports, report, cwd, roots: [workspace], runtime: [], home: '/run/worker', workerHome: '/tmp/worker-home' }
    try {
      await Promise.all([mkdir(config, { recursive: true }), mkdir(join(cli, 'conversations'), { recursive: true })])
      const token = join(cli, 'antigravity-oauth-token')
      const settings = join(cli, 'settings.json')
      const missing = linuxProjectBwrapArgs(paths)
      expect(missing).not.toContain(token)
      await expect(access(token)).rejects.toMatchObject({ code: 'ENOENT' })
      await Promise.all([writeFile(token, 'fixture'), writeFile(settings, '{}')])
      const args = linuxProjectBwrapArgs({ ...paths, scoped: true })
      const bound = before(args, '--bind', agentHome, agentHome)
      for (const dir of [config, join(cli, 'conversations')]) expect(before(args, '--tmpfs', dir)).toBeGreaterThan(bound)
      for (const file of [token, settings]) expect(before(args, '--ro-bind', '/dev/null', file)).toBeGreaterThan(bound)
      expect(args).not.toContain(join(agentHome, '.gemini/settings.json'))
      before(args, '--setenv', 'HOME', agentHome)
      before(args, '--setenv', 'NPM_CONFIG_PREFIX', join(agentHome, '.local'))
      before(args, '--setenv', 'MPLCONFIGDIR', join(agentHome, '.cache', 'matplotlib'))
      before(args, '--setenv', 'PIP_CACHE_DIR', join(agentHome, '.cache', 'pip'))
      before(args, '--setenv', 'PATH', join(agentHome, '.local/bin') + ':/usr/local/bin:/usr/bin:/bin')
      const mounted = before(args, '--bind', workspace, workspace)
      expect(before(args, '--tmpfs', chains, '--bind', cwd, cwd)).toBeGreaterThan(mounted)
      expect(before(args, '--tmpfs', reports, '--bind', report, report)).toBeGreaterThan(mounted)
      const project = linuxProjectBwrapArgs({ ...paths, cwd: workspace })
      before(project, '--tmpfs', chains)
      expect(project).not.toContain(cwd)
      const restricted = linuxProjectBwrapArgs({ ...paths, roots: ['/srv/project'], cwd: '/srv/project' })
      before(restricted, '--bind', '/srv/project', '/srv/project')
      expect(restricted).not.toContain(workspace)
    } finally { await rm(agentHome, { recursive: true, force: true }) }
  })

  it('strips extra fields such as branchLabel from remote projectSocketScope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-project-scope-'))
    const socketPath = join(dir, 'project.sock')
    const server = createServer((socket) => {
      socket.write(Buffer.from([1]))
      socket.end()
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      const prepared = await prepareProjectExecution({
        base: { executable: process.execPath, args: [], cwd: dir },
        verified: true,
        protectedPaths: [],
        brokerPort: 19999,
        deniedPorts: [],
        remoteSocket: socketPath,
      })
      expect(prepared).toBeDefined()
      const dirtyTurn = { cwd: prepared!.workspace, reportScope: '00000000-0000-4000-8000-000000000001', branchLabel: 'main' }
      const launched = await prepared!.launch(dirtyTurn)
      expect(launched.options.projectSocketScope).toEqual({
        cwd: prepared!.workspace,
        reportScope: '00000000-0000-4000-8000-000000000001',
      })
      expect(Object.keys(launched.options.projectSocketScope ?? {})).toEqual(['cwd', 'reportScope'])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    }
  })
})
