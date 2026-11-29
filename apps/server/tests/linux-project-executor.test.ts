import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { linuxProjectBwrapArgs } from '../src/acp/linux-project-executor.ts'
import { prepareProjectExecution } from '../src/acp/project-execution.ts'
import { seatbeltWorkerArgs } from '../src/acp/scoped-executor.ts'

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
    expect(seatbeltWorkerArgs).toEqual(['acp', '--include-default-customizations=false'])
    expect(seatbeltWorkerArgs).not.toContain('--sandbox')

    const executorSource = await readFile(fileURLToPath(new URL('../src/acp/linux-project-executor.ts', import.meta.url)), 'utf8')
    expect(executorSource).toContain('...seatbeltWorkerArgs')
    expect(executorSource).not.toContain('scopedWorkerArgs')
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
