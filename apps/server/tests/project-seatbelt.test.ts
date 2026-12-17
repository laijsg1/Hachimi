import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWaitLauncher } from '../src/acp/wait-command.ts'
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

  it.skipIf(process.platform !== 'darwin')('allows reading mcp/<server>/*token*.json in worker home while denying top-level and nested antigravity-cli *token* files', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-seatbelt-mcp-token-')))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const workspace = join(root, 'workspace')
    const home = join(root, 'worker-home')
    const otherHome = join(root, 'other-home')
    const reports = join(workspace, 'reports')
    const report = join(reports, randomUUID())
    mkdirSync(workspace, { recursive: true })
    mkdirSync(reports, { recursive: true })
    mkdirSync(report, { recursive: true })
    const mcpSchemaDir = join(home, '.gemini', 'antigravity-cli', 'mcp', 'hachimi_c_1234567890ab')
    mkdirSync(mcpSchemaDir, { recursive: true })
    const mcpSchemaFile = join(mcpSchemaDir, 'count_tokens.json')
    writeFileSync(mcpSchemaFile, JSON.stringify({ name: 'count_tokens' }))
    const workerOauthToken = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    writeFileSync(workerOauthToken, 'worker-oauth-ok')
    const workerNestedDir = join(home, '.gemini', 'antigravity-cli', 'backup')
    mkdirSync(workerNestedDir, { recursive: true })
    const workerNestedToken = join(workerNestedDir, 'oauth_token.json')
    writeFileSync(workerNestedToken, 'worker-nested-secret')
    const foreignTokenDir = join(otherHome, '.gemini', 'antigravity-cli')
    const foreignNestedDir = join(foreignTokenDir, 'backup')
    mkdirSync(foreignNestedDir, { recursive: true })
    const foreignOauthToken = join(foreignTokenDir, 'antigravity-oauth-token')
    const foreignExtraToken = join(foreignTokenDir, 'oauth_token.json')
    const foreignNestedToken = join(foreignNestedDir, 'oauth_token.json')
    const foreignMcpSchemaDir = join(foreignTokenDir, 'mcp', 'hachimi_c_1234567890ab')
    mkdirSync(foreignMcpSchemaDir, { recursive: true })
    const foreignMcpTokenSchema = join(foreignMcpSchemaDir, 'count_tokens.json')
    writeFileSync(foreignOauthToken, 'foreign-secret')
    writeFileSync(foreignExtraToken, 'foreign-secret-json')
    writeFileSync(foreignNestedToken, 'foreign-nested-secret')
    writeFileSync(foreignMcpTokenSchema, 'foreign-mcp-token-file')

    const node = realpathSync(process.execPath)
    const profilePath = join(root, 'worker.sb')
    await writeFile(profilePath, projectSeatbeltProfile({
      home,
      allowedCwd: workspace,
      executable: node,
      roots: [workspace],
      runtime: [node],
      readOnlyRuntime: nodeRuntimeLibraryPaths(node),
      readOnlyPaths: [otherHome],
      protectedPaths: [],
      reports,
      report,
      deniedPorts: [],
    }), { mode: 0o400 })

    const script = [
      "const fs = require('node:fs');",
      `const schema = fs.readFileSync(${JSON.stringify(mcpSchemaFile)}, 'utf8');`,
      `const own = fs.readFileSync(${JSON.stringify(workerOauthToken)}, 'utf8');`,
      'function denied(p) { try { fs.readFileSync(p, "utf8"); return false; } catch (e) { return e.code === "EPERM" || e.code === "EACCES"; } }',
      `console.log(JSON.stringify({ schema: JSON.parse(schema).name, own, workerNestedDenied: denied(${JSON.stringify(workerNestedToken)}), foreignOauthDenied: denied(${JSON.stringify(foreignOauthToken)}), foreignJsonDenied: denied(${JSON.stringify(foreignExtraToken)}), foreignNestedDenied: denied(${JSON.stringify(foreignNestedToken)}), foreignMcpDenied: denied(${JSON.stringify(foreignMcpTokenSchema)}) }));`,
    ].join('\n')

    const child = launchAcpProcess({
      executable: node,
      args: ['-e', script],
      cwd: workspace,
      home,
      seatbeltProfile: profilePath,
    }, true)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const closed = await child.closed

    expect({ code: closed.code, signal: closed.signal, stderr }).toEqual({ code: 0, signal: null, stderr: '' })
    expect(JSON.parse(stdout)).toEqual({
      schema: 'count_tokens',
      own: 'worker-oauth-ok',
      workerNestedDenied: true,
      foreignOauthDenied: true,
      foreignJsonDenied: true,
      foreignNestedDenied: true,
      foreignMcpDenied: true,
    })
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

  it.skipIf(process.platform !== 'darwin')('keeps HOME inside writable runHome when localMode credentialHome is outside narrowed project roots and pre-creates .gemini/sandbox/profiles', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-seatbelt-narrow-home-')))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const agyHome = join(root, 'agy-home')
    const workspace = join(root, 'workspace')
    mkdirSync(join(agyHome, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })
    mkdirSync(workspace, { recursive: true, mode: 0o700 })

    const narrowed = await prepareProjectExecution({
      base: { executable: process.execPath, args: [], cwd: workspace },
      roots: workspace,
      verified: true,
      protectedPaths: [],
      credentialHome: agyHome,
      brokerPort: 0,
      deniedPorts: [],
      localMode: true,
    })
    expect(narrowed).toBeDefined()
    cleanups.push(() => narrowed!.close())

    const launchedNarrow = await narrowed!.launch({ cwd: workspace, reportScope: randomUUID() })
    cleanups.push(() => launchedNarrow.cleanup())
    expect(launchedNarrow.options.envHome).toBeUndefined()

    const script = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const dir = path.join(process.env.HOME, '.gemini', 'sandbox', 'profiles');",
      'fs.mkdirSync(dir, { recursive: true, mode: 0o700 });',
      "const sb = path.join(dir, 'probe.sb');",
      "fs.writeFileSync(sb, '(version 1)\\n');",
      'let agyDenied = false;',
      `try { fs.mkdirSync(${JSON.stringify(join(agyHome, '.gemini', 'sandbox', 'profiles'))}, { recursive: true }); } catch (e) { agyDenied = e.code === 'EPERM' || e.code === 'EACCES'; }`,
      'console.log(JSON.stringify({ home: process.env.HOME, wroteProfile: fs.existsSync(sb), agyDenied }));',
    ].join('\n')

    const child = launchAcpProcess({
      ...launchedNarrow.options,
      executable: process.execPath,
      args: ['-e', script],
    }, true)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const closed = await child.closed
    expect({ code: closed.code, signal: closed.signal, stderr }).toEqual({ code: 0, signal: null, stderr: '' })
    expect(JSON.parse(stdout)).toEqual({
      home: launchedNarrow.options.home,
      wroteProfile: true,
      agyDenied: true,
    })

    const broad = await prepareProjectExecution({
      base: { executable: process.execPath, args: [], cwd: workspace },
      roots: root,
      verified: true,
      protectedPaths: [],
      credentialHome: agyHome,
      brokerPort: 0,
      deniedPorts: [],
      localMode: true,
    })
    expect(broad).toBeDefined()
    cleanups.push(() => broad!.close())
    const launchedBroad = await broad!.launch({ cwd: workspace, reportScope: randomUUID() })
    cleanups.push(() => launchedBroad.cleanup())
    expect(launchedBroad.options.envHome).toBe(agyHome)
  })
})

describe('shared user tools and clean commands', () => {
  it.skipIf(process.platform !== 'darwin')('shares an arbitrary install in both directions and hides its absolute paths from clean jobs', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-tool-home-')))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const home = join(root, 'account')
    const workspace = join(home, 'projects')
    mkdirSync(workspace, { recursive: true })
    const cli = 'cli-' + randomUUID()
    const marker = randomUUID()
    const config = join(home, '.' + cli)
    const create = async (roots: string) => {
      const execution = await prepareProjectExecution({
        base: { executable: process.execPath, args: [], cwd: workspace },
        verified: true, roots, localMode: true, credentialHome: home, protectedPaths: [], brokerPort: 0, deniedPorts: [],
      })
      cleanups.push(() => execution!.close())
      return createWaitLauncher({ scopedLaunch: execution!.launch, projectLaunch: execution!.launch })
    }
    const run = async (environment: 'tools' | 'clean' | 'worker', project: boolean, command: string, roots = '/') => {
      const launch = await create(roots)
      let stdout = ''
      const job = await launch({ cwd: workspace, project, environment, command, output: data => { stdout += data.toString() } })
      expect(await job.closed, stdout).toMatchObject({ code: 0, reason: 'exit' })
      return stdout.trim()
    }
    const install = [
      'set -e', 'test "$NPM_CONFIG_PREFIX" = "$HOME/.local"', 'mkdir -p "$HOME/.local/bin"',
      'printf \'#!/bin/sh\\ncat "$HOME/.' + cli + '"\\n\' > "$HOME/.local/bin/' + cli + '"',
      'chmod 700 "$HOME/.local/bin/' + cli + '"', 'echo ' + marker + ' > "$HOME/.' + cli + '"',
    ].join('; ')
    await run('tools', false, install)
    expect(await run('worker', true, cli)).toBe(marker)
    const clean = [
      'set -e', 'test "$HOME" != "' + home + '"', 'test -z "$NPM_CONFIG_PREFIX"',
      'if command -v ' + cli + '; then exit 2; fi', 'if cat "' + config + '" 2>/dev/null; then exit 3; fi',
      'if (echo changed > "' + config + '") 2>/dev/null; then exit 4; fi',
      'echo scratch > "$HOME/.' + cli + '"', 'echo project > build.txt',
    ].join('; ')
    await run('clean', true, clean)
    expect(await readFile(config, 'utf8')).toBe(marker + '\n')
    expect(await readFile(join(workspace, 'build.txt'), 'utf8')).toBe('project\n')
    await run('tools', true, 'echo refreshed > "$HOME/.' + cli + '"')
    expect(await run('tools', false, cli)).toBe('refreshed')
    await expect(run('tools', true, cli, workspace)).rejects.toThrow('tool_home_unavailable')
  })
})
