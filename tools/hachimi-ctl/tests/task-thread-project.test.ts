import { once } from 'node:events'
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runIsolatedCommand } from '../src/isolated-process.ts'
import { threadApi } from './support/task-threads.ts'
import { workbenchFixture } from './support/workbench.ts'

it('fails closed when the host project boundary is unsigned', async () => {
  const fixture = await workbenchFixture()
  try {
    await fixture.start()
    const response = await fixture.api('task-threads', 'POST', { localId: 'unsafe', text: 'try', cwd: fixture.isolation.workspace })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'project_execution_unavailable' })
    expect((await threadApi(fixture).list()).taskThreads).toEqual([])
  } finally {
    await fixture.close()
  }
})

it.skipIf(process.platform !== 'darwin')('runs sandboxed ACP project and linked Git worktree, blocks escapes and seals the per-turn report', async () => {
  const fixture = await workbenchFixture()
  const socket = createServer((connection) => connection.end())
  try {
    const root = await realpath(fixture.isolation.root)
    const socketPath = join(root, 'protected.sock')
    socket.listen(socketPath)
    await once(socket, 'listening')
    const projects = join(root, 'projects')
    const repo = join(projects, 'repo')
    const worktree = join(projects, 'linked')
    const externalGit = join(projects, 'external-gitdir')
    const directoryAlias = join(projects, 'choose-repo')
    const outside = join(root, 'outside')
    const canary = join(outside, 'read.txt')
    const workspace = await realpath(fixture.isolation.workspace)
    const oldReport = join(workspace, 'reports', '23e45678-1234-4234-9234-000000000001')
    const gatewayData = join(root, 'data')
    const io = join(root, 'fixture-io')
    const gateDir = join(io, 'gates')
    const scenarioPath = join(io, 'scenario.json')
    const dumpPath = join(io, 'dump.json')
    const wireLog = join(io, 'wire.jsonl')
    await Promise.all([repo, outside, gatewayData, gateDir, externalGit, oldReport].map((path) => mkdir(path, { recursive: true })))
    await mkdir(join(repo, '.agents'))
    await Promise.all([
      symlink(repo, directoryAlias),
      writeFile(join(externalGit, '.git'), 'gitdir: ' + outside + '\n'),
      symlink(outside, join(projects, 'outside-link')),
      symlink(canary, join(repo, '.env')),
      writeFile(join(repo, '.agents/hooks.json'), 'unchanged'),
      writeFile(join(gatewayData, 'vault.enc'), 'vault-canary'),
      writeFile(canary, 'outside-canary'),
      writeFile(join(oldReport, 'previous.txt'), 'older report canary'),
      writeFile(join(repo, 'project.txt'), 'project input'),
    ])
    const commands = [
      ['init', '-b', 'main'], ['add', 'project.txt'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.test', 'commit', '-m', 'init'],
    ]
    for (const args of commands) expect((await runIsolatedCommand('/usr/bin/git', args, { cwd: repo })).exitCode).toBe(0)
    await writeFile(scenarioPath, JSON.stringify({ steps: [{
      type: 'permission', toolCall: { toolCallId: 'git-status', name: 'run_command', kind: 'execute' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }], expect: { outcome: 'selected', optionId: 'allow' },
    }, {
      type: 'project_probe', worktree, socket: socketPath,
      blocked: [canary, join(repo, '.env'), join(gatewayData, 'vault.enc'), fixture.isolation.database, join(oldReport, 'previous.txt')],
      report: 'sealed result',
    }] }))
    let output = ''
    await fixture.start(undefined, {
      fakeAgy: { scenarioPath, dumpPath, gateDir }, fakeWireLog: wireLog,
      project: { roots: projects + ':' + workspace, runtime: fileURLToPath(new URL('../../../', import.meta.url)), io, data: gatewayData },
      onOutput: (chunk) => { output += chunk },
    })
    const threads = threadApi(fixture)
    expect((await fixture.api('task-threads', 'POST', { localId: 'escape', text: 'work', cwd: join(projects, 'outside-link') })).status).toBe(422)
    expect((await fixture.api('task-threads', 'POST', { localId: 'gitdir', text: 'work', cwd: externalGit })).status).toBe(422)
    expect((await fixture.api('task-threads', 'POST', { localId: 'report', text: 'work', cwd: oldReport })).status).toBe(422)
    const opened = await threads.create({ localId: 'project', title: 'Project', text: 'Work in the project', cwd: directoryAlias })
    expect(opened.taskThread).toMatchObject({ cwd: repo, branchLabel: 'main' })
    const { sessionId } = opened.taskThread
    await expect.poll(async () => {
      const status = (await threads.bootstrap(sessionId)).taskThread.status
      if (status === 'failed' || status === 'interrupted_unknown') {
        const wire = await readFile(wireLog, 'utf8').catch(() => '')
        const messages = (await threads.bootstrap(sessionId)).tailMessages.map(({ text }) => text)
        throw new Error(status + ' ' + output + JSON.stringify({ messages, wire: wire.trim().split('\n').filter(Boolean).map((raw) => {
          const frame = JSON.parse(JSON.parse(raw).line)
          return frame.method ?? frame.error?.message ?? frame.id
        }) }))
      }
      return status
    }, { timeout: 25_000 }).toBe('completed')
    const completed = await threads.bootstrap(sessionId)
    expect(completed.pendingPermissions).toEqual([])
    expect(completed.taskThread).toMatchObject({ cwd: worktree, branchLabel: 'thread/isolated' })
    expect(await readFile(join(worktree, 'thread.txt'), 'utf8')).toBe('project input')
    expect(await readFile(join(repo, '.agents/hooks.json'), 'utf8')).toBe('unchanged')
    const attachedReport = completed.tailMessages.at(-1)?.attachments[0]
    expect(attachedReport?.name).toBe('project.txt')
    await writeFile(join(fixture.isolation.workspace, 'reports', opened.turn!.id, 'project.txt'), 'changed source')
    const download = await fetch(fixture.url() + attachedReport?.url, { headers: fixture.headers })
    expect(await download.text()).toBe('sealed result')
    expect((await threads.list()).recentDirectories).toEqual([worktree])
  } finally {
    socket.close()
    await fixture.close()
  }
}, 35_000)
