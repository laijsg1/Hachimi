import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  linuxProjectBwrapArgs, linuxWorkerSandbox, linuxWorkspaceBwrapArgs, linuxWorkspaceSandbox,
} from '../src/acp/linux-project-executor.ts'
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
    for (const dir of ['/opt', '/usr/local', '/etc/alternatives', '/usr/include', '/etc/ld.so.cache', '/etc/fonts', '/etc/crypto-policies']) before(args, '--ro-bind-try', dir, dir)
    expect(args).not.toContain('--disable-userns')
  })

  it('masks workspace and root .agents read-only and isolates worker.sock credentials', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hachimi-agents-mask-'))
    const workspace = join(root, 'workspace')
    const workspaceAgents = join(workspace, '.agents')
    const workspaceHooks = join(workspaceAgents, 'hooks.json')
    const reports = join(workspace, 'reports')
    const report = join(reports, 'turn')
    const emptyDir = join(root, 'empty-dir')
    const agentHome = join(root, 'agent-home')
    const agentCli = join(agentHome, '.gemini/antigravity-cli')
    const agentConfig = join(agentHome, '.gemini/config')
    const workerHomeSource = join(root, 'worker-source')
    await Promise.all([
      mkdir(workspaceAgents, { recursive: true }),
      mkdir(report, { recursive: true }),
      mkdir(emptyDir, { recursive: true }),
      mkdir(agentConfig, { recursive: true }),
      mkdir(join(agentCli, 'conversations'), { recursive: true }),
      mkdir(join(workerHomeSource, '.gemini/config'), { recursive: true }),
      mkdir(join(workerHomeSource, '.gemini/antigravity-cli'), { recursive: true }),
    ])
    const agentToken = join(agentCli, 'antigravity-oauth-token')
    const agentSettings = join(agentCli, 'settings.json')
    const workerToken = join(workerHomeSource, '.gemini/antigravity-cli/antigravity-oauth-token')
    await Promise.all([
      writeFile(workspaceHooks, '{}'),
      writeFile(agentToken, 'agent-secret'),
      writeFile(agentSettings, '{}'),
      writeFile(workerToken, 'worker-ro-secret'),
    ])
    try {
      const args = linuxProjectBwrapArgs({
        roots: [workspace],
        runtime: ['/usr/local/bin/agy'],
        reports,
        report,
        home: workerHomeSource,
        workerHome: '/tmp/worker-home',
        cwd: workspace,
        agentHome,
        emptyDir,
      })
      expect(args).not.toContain('--disable-userns')
      const boundIdx = before(args, '--bind', workspace, workspace)
      const hooksMaskIdx = before(args, '--ro-bind', '/dev/null', workspaceHooks)
      const dirMaskIdx = before(args, '--ro-bind', emptyDir, workspaceAgents)
      expect(hooksMaskIdx).toBeGreaterThan(boundIdx)
      expect(dirMaskIdx).toBeGreaterThan(hooksMaskIdx)
      expect(args.slice(boundIdx, dirMaskIdx + 3)).not.toContain('--tmpfs')

      const wsArgs = linuxWorkspaceBwrapArgs({
        workspace,
        runtime: ['/usr/local/bin/agy'],
        home: workerHomeSource,
        workerHome: '/tmp/worker-home',
        agentHome,
        emptyDir,
      })
      expect(wsArgs).not.toContain('--disable-userns')
      expect(before(wsArgs, '--ro-bind', emptyDir, workspaceAgents)).toBeGreaterThan(before(wsArgs, '--bind', workspace, workspace))
      const agentBound = before(wsArgs, '--bind', agentHome, agentHome)
      for (const dir of [agentConfig, join(agentCli, 'conversations')]) {
        expect(before(wsArgs, '--tmpfs', dir)).toBeGreaterThan(agentBound)
      }
      for (const file of [agentToken, agentSettings]) {
        expect(before(wsArgs, '--ro-bind', '/dev/null', file)).toBeGreaterThan(agentBound)
      }
      const workerBound = before(wsArgs, '--bind', workerHomeSource, '/tmp/worker-home')
      expect(before(wsArgs, '--ro-bind', join(workerHomeSource, '.gemini/config'), '/tmp/worker-home/.gemini/config')).toBeGreaterThan(workerBound)
      expect(before(wsArgs, '--ro-bind-try', workerToken, '/tmp/worker-home/.gemini/antigravity-cli/antigravity-oauth-token')).toBeGreaterThan(workerBound)
      const wsSandbox = linuxWorkspaceSandbox(wsArgs, '/usr/local/bin/agy', '/tmp/worker-home')
      expect(wsSandbox.args.slice(wsSandbox.args.indexOf('--'))).toEqual([
        '--', '/usr/local/bin/agy', 'acp', '--gemini-dir', '/tmp/worker-home/.gemini',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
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
      before(args, '--setenv', 'PNPM_HOME', join(agentHome, '.local/share/pnpm'))
      const path = args[args.indexOf('PATH') + 1]!
      expect(path.split(':').slice(0, 3)).toEqual(['.local/bin', 'bin', '.local/share/pnpm'].map(name => join(agentHome, name)))
      const tools = linuxProjectBwrapArgs({ ...paths, environment: 'tools', emptyDir: '/run/empty' })
      expect(before(tools, '--ro-bind', '/run/empty', join(agentHome, '.gemini')))
        .toBeGreaterThan(before(tools, '--bind', agentHome, agentHome))
      before(tools, '--setenv', 'HOME', agentHome)
      const clean = linuxProjectBwrapArgs({ ...paths, environment: 'clean', roots: ['/srv/repo'], cwd: '/srv/repo' })
      before(clean, '--bind', '/srv/repo', '/srv/repo')
      before(clean, '--setenv', 'HOME', paths.workerHome)
      before(clean, '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin')
      expect(clean.some(arg => arg.includes(agentHome))).toBe(false)
      expect(clean).not.toContain('NPM_CONFIG_PREFIX')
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
