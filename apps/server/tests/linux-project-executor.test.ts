import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { linuxProjectBwrapArgs } from '../src/acp/linux-project-executor.ts'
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
})
