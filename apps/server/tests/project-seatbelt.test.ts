import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { prepareProjectExecution } from '../src/acp/project-execution.ts'
import { nodeRuntimeLibraryPaths, projectSeatbeltProfile } from '../src/acp/project-seatbelt.ts'
import { routerSeatbeltProfile } from '../src/acp/router-profile.ts'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

describe('nodeRuntimeLibraryPaths', () => {
  it('includes the sibling lib directory for a resolved executable', () => {
    const root = mkdtempSync(join(tmpdir(), 'hachimi-node-lib-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const binDir = join(root, 'v24', 'bin')
    const libDir = join(root, 'v24', 'lib')
    const currentBin = join(root, 'current', 'bin')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(libDir, { recursive: true })
    mkdirSync(currentBin, { recursive: true })
    const realNode = join(binDir, 'node')
    writeFileSync(realNode, '')
    const symlinkNode = join(currentBin, 'node')
    symlinkSync(realNode, symlinkNode)

    expect(nodeRuntimeLibraryPaths(realpathSync(symlinkNode))).toEqual([realpathSync(libDir)])
  })

  it('collects existing shared library and OpenSSL paths for the current node binary', () => {
    const realExec = realpathSync(process.execPath)
    const paths = nodeRuntimeLibraryPaths(realExec)

    const siblingLib = join(dirname(dirname(realExec)), 'lib')
    expect(paths).toContain(siblingLib)

    if (realExec.startsWith('/opt/homebrew/')) {
      for (const expected of ['/opt/homebrew/Cellar', '/opt/homebrew/opt', '/opt/homebrew/lib', '/opt/homebrew/etc/ca-certificates']) {
        if (existsSync(expected)) expect(paths).toContain(expected)
      }
      expect(paths.some((entry) => entry.startsWith('/opt/homebrew/etc/openssl'))).toBe(true)
    }
  })
})

describe('projectSeatbeltProfile readOnlyRuntime', () => {
  it('grants file-read* without granting process-exec or file-write* for shared libraries', () => {
    const sharedPaths = [
      '/opt/homebrew/Cellar/node@24/24.23.0/lib',
      '/opt/homebrew/Cellar',
      '/opt/homebrew/opt',
      '/opt/homebrew/lib',
      '/opt/homebrew/etc/openssl@4',
      '/opt/homebrew/etc/ca-certificates',
    ]
    const profile = projectSeatbeltProfile({
      home: '/tmp/worker-home',
      executable: '/opt/homebrew/Cellar/node@24/24.23.0/bin/node',
      roots: ['/tmp/workspace'],
      runtime: ['/opt/homebrew/Cellar/node@24/24.23.0/bin/node'],
      readOnlyRuntime: sharedPaths,
      protectedPaths: ['/tmp/workspace/reports'],
      reports: '/tmp/workspace/reports',
      report: '/tmp/workspace/reports/00000000-0000-0000-0000-000000000000',
      deniedPorts: [],
    })
    const lines = profile.split('\n')
    const execLine = lines.find((line) => line.startsWith('(allow process-exec '))
    const readLines = lines.filter((line) => line.startsWith('(allow file-read* '))
    const writeLines = lines.filter((line) => line.startsWith('(allow file-write* '))

    expect(execLine).toBeDefined()
    for (const path of sharedPaths) {
      const token = '(subpath ' + JSON.stringify(path) + ')'
      expect(execLine).not.toContain(token)
      expect(readLines.some((line) => line.includes(token))).toBe(true)
      expect(writeLines.some((line) => line.includes(token))).toBe(false)
    }
  })

  it.skipIf(process.platform !== 'darwin')('launches process.execPath under sandbox-exec with ordinary scoped projectSeatbeltProfile', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-seatbelt-exec-')))
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }))

    const prepared = await prepareProjectExecution({
      base: { executable: process.execPath, args: [], cwd: workspace },
      verified: true,
      protectedPaths: [],
      brokerPort: 0,
      deniedPorts: [],
      ordinary: true,
    })
    expect(prepared).toBeDefined()
    cleanups.push(() => prepared!.close())

    const launched = await prepared!.launch({ cwd: workspace, reportScope: randomUUID() })
    cleanups.push(() => launched.cleanup())

    const policy = await readFile(launched.options.seatbeltProfile!, 'utf8')
    const execLine = policy.split('\n').find((line) => line.startsWith('(allow process-exec '))
    for (const sharedPath of nodeRuntimeLibraryPaths(realpathSync(process.execPath))) {
      expect(execLine).not.toContain('(subpath ' + JSON.stringify(sharedPath) + ')')
    }

    const child = launchAcpProcess({
      ...launched.options,
      executable: process.execPath,
      args: ['-e', "console.log('ok')"],
    }, true)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const closed = await child.closed

    expect({ code: closed.code, signal: closed.signal, stdout: stdout.trim(), stderr }).toEqual({
      code: 0,
      signal: null,
      stdout: 'ok',
      stderr: '',
    })
  })

  it.skipIf(process.platform !== 'darwin')('executes /usr/bin/git --version under ordinary scoped projectSeatbeltProfile', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-seatbelt-git-')))
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }))

    const prepared = await prepareProjectExecution({
      base: { executable: process.execPath, args: [], cwd: workspace },
      verified: true,
      protectedPaths: [],
      brokerPort: 0,
      deniedPorts: [],
      ordinary: true,
    })
    expect(prepared).toBeDefined()
    cleanups.push(() => prepared!.close())

    const launched = await prepared!.launch({ cwd: workspace, reportScope: randomUUID() })
    cleanups.push(() => launched.cleanup())

    const child = launchAcpProcess({
      ...launched.options,
      executable: '/usr/bin/git',
      args: ['--version'],
    }, true)
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    const closed = await child.closed

    expect({ code: closed.code, signal: closed.signal }).toEqual({ code: 0, signal: null })
    expect(stdout.trim()).toContain('git version')
  })
})

describe('routerSeatbeltProfile nodeRuntimeLibraryPaths', () => {
  it('grants file-read* without process-exec or file-write* for shared libraries', () => {
    const node = realpathSync(process.execPath)
    const sharedPaths = nodeRuntimeLibraryPaths(node)
    const profile = routerSeatbeltProfile(node, '/tmp/router-empty', '/tmp/router-home', 18080)
    const lines = profile.split('\n')
    const execLine = lines.find((line) => line.startsWith('(allow process-exec '))
    const readLine = lines.find((line) => line.startsWith('(allow file-read* '))
    const writeLine = lines.find((line) => line.startsWith('(allow file-write* '))

    expect(execLine).toBeDefined()
    expect(readLine).toBeDefined()
    expect(writeLine).toBeDefined()
    for (const path of sharedPaths) {
      const token = '(subpath ' + JSON.stringify(path) + ')'
      expect(readLine).toContain(token)
      expect(execLine).not.toContain(token)
      expect(writeLine).not.toContain(token)
    }
  })

  it.skipIf(process.platform !== 'darwin')('launches process.execPath under sandbox-exec with routerSeatbeltProfile', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-router-seatbelt-')))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const cwd = join(root, 'router-empty')
    const home = join(root, 'router-home')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(home, { recursive: true })
    const node = realpathSync(process.execPath)
    const profilePath = join(root, 'router.sb')
    await writeFile(profilePath, routerSeatbeltProfile(node, cwd, home, 18080), { mode: 0o400 })

    const child = launchAcpProcess({
      executable: node,
      args: ['-e', "console.log('ok')"],
      cwd,
      home,
      seatbeltProfile: profilePath,
    }, true)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const closed = await child.closed

    expect({ code: closed.code, signal: closed.signal, stdout: stdout.trim(), stderr }).toEqual({
      code: 0,
      signal: null,
      stdout: 'ok',
      stderr: '',
    })
  })
})
