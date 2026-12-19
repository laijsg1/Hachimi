import { once } from 'node:events'
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { projectTurnV1 } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  COMMIT_READY_TTL_MS, computeTreeSha256, consumeStageStream, createUpdaterServer,
  encodeFrame, isAllowedAppPath, isDepsManifestPath, isHostDeployPath, isPreservedOptPath, isProtectedIgnoredPath,
  MAX_SINGLE_FILE_BYTES, MAX_STAGE_FILES, MAX_TOTAL_STAGE_BYTES, readGitInfo, ROOT_TRUSTED_PATHS,
  scanOptAllowedTree, UpdaterError, validateSourceDir,
// @ts-expect-error -- deploy/*.mjs are pure ESM runtime modules without .d.ts declarations
} from '../../../deploy/hachimi-updater-lib.mjs'
// @ts-expect-error -- deploy/*.mjs are pure ESM runtime modules without .d.ts declarations
import { inspectSystemdUnits } from '../../../deploy/hachimi-updater.mjs'
// @ts-expect-error -- deploy/*.mjs are pure ESM runtime modules without .d.ts declarations
import { walkSourceToStream } from '../../../deploy/hachimi-stage-reader.mjs'
import { openDatabase } from '../src/db/database.ts'
import { hasGatewayBusyActivity } from '../src/db/vps-updater.ts'
import { claimTask, completeTask, findTask } from '../src/db/primary-tasks.ts'
import type { readTurnInput } from '../src/db/primary-tasks.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { createCommandWaits } from '../src/services/command-wait.ts'
import { formatJobOutcomeMessage } from '../src/services/vps-updater.ts'
import { createSession, listMessagesV2 } from '../src/db/sessions.ts'
import { beginTurnWithUserMessage, completeTurnTransaction } from '../src/db/turns.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { createAuth } from '../src/services/auth.ts'
import { dispatchWorkbench } from '../src/services/broker-workbench.ts'
import type { WorkbenchBinding } from '../src/services/broker-grants.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createPairingService } from '../src/services/pairing.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { createVpsUpdater } from '../src/services/vps-updater.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'
import { workerPrompt } from '../src/services/worker-prompt.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return realpathSync(dir)
}

function writeRel(root: string, rel: string, content: string | Buffer, mode = 0o644) {
  const target = join(root, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, { mode })
}

function unixJson<T>(socketPath: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = httpRequest({
      socketPath, path, method,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : undefined,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolveReq({ status: res.statusCode ?? 0, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) as T }))
    })
    req.on('error', rejectReq)
    if (payload) req.end(payload)
    else req.end()
  })
}

function createHarness(overrides: {
  buildWeb?: (ctx: { stageFilesDir: string; optDir: string; outDistDir: string; jobId: string }) => Promise<void>
  typecheckServer?: (ctx: { stageFilesDir: string; optDir: string; jobId: string }) => Promise<void>
  checkGateway?: () => Promise<boolean>
  checkCaddyRoot?: () => Promise<boolean>
  showService?: (unit: string) => Promise<{ activeState: string; nRestarts: number; activeEnterTimestampMonotonic: string }>
  startUnit?: (units: string[]) => Promise<void>
  sqliteBackup?: {
    backup: (dbPath: string, backupPath: string) => Promise<void>
    restore: (backupPath: string, dbPath: string) => Promise<void>
  }
  diskSpaceCheck?: (dir: string) => { availableBytes: number }
  readLogs?: () => Promise<string>
  clock?: { now: () => number; sleep: (ms: number) => Promise<void> }
  stageTtlMs?: number
  commitReadyTtlMs?: number
  canCommit?: () => Promise<boolean>
} = {}) {
  const root = tempDir('hch-updater-')
  const workspaceRoot = join(root, 'workspace')
  const sourceDir = join(workspaceRoot, 'feature-wt')
  const optDir = join(root, 'opt')
  const stateDir = join(root, 'state')
  const dbPath = join(root, 'gateway.sqlite')
  const socketPath = join(root, 'updater.sock')
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(optDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  // Seed baseline /opt/hachimi & sourceDir
  const baseFiles: Record<string, string> = {
    'package.json': '{"name":"hachimi"}\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
    'apps/server/package.json': '{"name":"@hachimi/server"}\n',
    'apps/web/package.json': '{"name":"@hachimi/web"}\n',
    'packages/protocol/package.json': '{"name":"@hachimi/protocol"}\n',
    'tools/hachimi-ctl/package.json': '{"name":"@hachimi/ctl"}\n',
    'apps/server/src/http/main.ts': 'export const version = 1\n',
    'apps/web/src/App.tsx': 'export const app = 1\n',
    'packages/protocol/src/index.ts': 'export const proto = 1\n',
    'tsconfig.json': '{"compilerOptions":{}}\n',
  }
  for (const [rel, content] of Object.entries(baseFiles)) {
    writeRel(optDir, rel, content)
    writeRel(sourceDir, rel, content)
  }
  writeRel(optDir, 'node_modules/preserved/index.js', 'keep-root-nm')
  writeRel(optDir, 'apps/web/node_modules/preserved/index.js', 'keep-web-nm')
  writeRel(optDir, 'packages/protocol/node_modules/preserved/index.js', 'keep-proto-nm')
  writeRel(optDir, 'apps/web/dist/index.html', '<div id="root">v1</div>')

  const initialTreeSha = computeTreeSha256([...scanOptAllowedTree(optDir).files.values()])
  writeRel(optDir, '.release.json', JSON.stringify({
    jobId: null, source: 'ssh', commit: '1111111111111111111111111111111111111111',
    branch: 'main', treeSha256: initialTreeSha, deployedAtMs: 1000,
  }))

  let nowMs = 10_000
  const calls: string[] = []
  const stoppedServices = new Set<string>()
  const serverHandle = createUpdaterServer({
    workspaceRoot,
    optDir,
    stateDir,
    dbPath,
    commitDelayMs: 5,
    stabilityWindowMs: 40,
    stabilityPollMs: 10,
    startupHealthTimeoutMs: 200,
    ...(overrides.stageTtlMs !== undefined && { stageTtlMs: overrides.stageTtlMs }),
    ...(overrides.commitReadyTtlMs !== undefined && { commitReadyTtlMs: overrides.commitReadyTtlMs }),
    ...(overrides.canCommit && { canCommit: overrides.canCommit }),
    clock: overrides.clock ?? {
      now: () => nowMs,
      sleep: async (ms: number) => {
        await Promise.resolve()
        nowMs += ms
      },
    },
    diskSpaceCheck: overrides.diskSpaceCheck ?? (() => ({ availableBytes: 1024 * 1024 * 1024 })),
    stageReader: (src: string, wsRoot: string) => {
      const stream = new PassThrough()
      try {
        walkSourceToStream(src, (chunk: Buffer) => stream.write(chunk), wsRoot)
        stream.end()
      } catch (err) {
        stream.destroy(err instanceof Error ? err : new Error(String(err)))
      }
      return stream
    },
    builder: {
      buildWeb: overrides.buildWeb ?? (async ({ outDistDir }) => {
        writeRel(outDistDir, 'index.html', '<div id="root">v2</div>')
      }),
      typecheckServer: overrides.typecheckServer ?? (async () => undefined),
    },
    systemctl: {
      async stop(units: string[]) {
        calls.push('stop:' + units.join(','))
        for (const u of units) stoppedServices.add(u)
      },
      async restart(units: string[]) {
        calls.push('restart:' + units.join(','))
        for (const u of units) stoppedServices.delete(u)
      },
      async start(units: string[]) {
        calls.push('start:' + units.join(','))
        await overrides.startUnit?.(units)
      },
      async isActive() { return true },
      async isEnabled() { return true },
      showService: overrides.showService ?? (async () => ({
        activeState: 'active', nRestarts: 0, activeEnterTimestampMonotonic: '100',
      })),
    },
    healthCheck: {
      checkGateway: overrides.checkGateway ?? (async () => true),
      checkCaddyRoot: overrides.checkCaddyRoot ?? (async () => true),
    },
    sqliteBackup: overrides.sqliteBackup ?? {
      async backup(dbFile: string, backupFile: string) {
        calls.push('db:backup')
        mkdirSync(dirname(backupFile), { recursive: true })
        writeFileSync(backupFile, readFileSync(dbFile))
      },
      async restore(backupFile: string, dbFile: string) {
        calls.push('db:restore')
        writeFileSync(dbFile, readFileSync(backupFile))
      },
    },
    readLogs: overrides.readLogs ?? (async () => 'Bearer [REDACTED] sample log'),
  })

  return {
    root, workspaceRoot, sourceDir, optDir, stateDir, dbPath, socketPath, calls, serverHandle,
    setNow(value: number) { nowMs = value },
    async listen() {
      serverHandle.server.listen(socketPath)
      await once(serverHandle.server, 'listening')
      cleanups.push(async () => {
        await serverHandle.controller.waitIdle()
        await new Promise<void>((r) => serverHandle.server.close(() => r()))
      })
    },
  }
}

describe('VPS Online Updater stream, path, and security validation', () => {
  it('validates sourceDir boundaries and pure-JS git worktree metadata', () => {
    const root = tempDir('hch-git-')
    const ws = join(root, 'workspace')
    const mainRepo = join(ws, 'Hachimi')
    const wt = join(ws, 'wt-auth')
    mkdirSync(join(mainRepo, '.git/worktrees/wt-auth/refs/heads'), { recursive: true })
    mkdirSync(wt, { recursive: true })
    mkdirSync(join(ws, '.hachimi-worker'), { recursive: true })
    mkdirSync(join(ws, 'reports'), { recursive: true })

    const sha = 'a'.repeat(40)
    writeFileSync(join(mainRepo, '.git/worktrees/wt-auth/HEAD'), 'ref: refs/heads/feat/oauth\n')
    writeFileSync(join(mainRepo, '.git/worktrees/wt-auth/commondir'), '../..\n')
    mkdirSync(join(mainRepo, '.git/refs/heads/feat'), { recursive: true })
    writeFileSync(join(mainRepo, '.git/refs/heads/feat/oauth'), sha + '\n')
    writeFileSync(join(wt, '.git'), `gitdir: ${join(mainRepo, '.git/worktrees/wt-auth')}\n`)

    expect(readGitInfo(wt, ws)).toEqual({ branch: 'feat/oauth', commit: sha })
    expect(validateSourceDir(wt, ws).sourceDir).toBe(wt)
    expect(() => validateSourceDir(ws, ws)).toThrow(UpdaterError)
    expect(() => validateSourceDir(join(ws, '.hachimi-worker'), ws)).toThrow(UpdaterError)
    expect(() => validateSourceDir(join(ws, 'reports'), ws)).toThrow(UpdaterError)
    expect(() => validateSourceDir(root, ws)).toThrow(UpdaterError)

    const linkWt = join(ws, 'symlink-wt')
    symlinkSync(wt, linkWt)
    expect(() => validateSourceDir(linkWt, ws)).toThrow(UpdaterError)
  })

  it('rejects symlinks, hardlinks, FIFOs, path traversal, NUL, and size/count limits in stream validation', async () => {
    const h = createHarness()
    const stageOut = join(h.root, 'decoded')
    mkdirSync(stageOut, { recursive: true })

    // 1. Symlink in sourceDir rejected by stageReader
    writeRel(h.sourceDir, 'apps/web/src/real.ts', 'ok')
    symlinkSync(join(h.sourceDir, 'apps/web/src/real.ts'), join(h.sourceDir, 'apps/web/src/link.ts'))
    expect(() => walkSourceToStream(h.sourceDir, () => {}, h.workspaceRoot)).toThrow(/符号链接/)
    rmSync(join(h.sourceDir, 'apps/web/src/link.ts'))

    // 2. Hardlink in sourceDir rejected by stageReader
    linkSync(join(h.sourceDir, 'apps/web/src/real.ts'), join(h.sourceDir, 'apps/web/src/hard.ts'))
    expect(() => walkSourceToStream(h.sourceDir, () => {}, h.workspaceRoot)).toThrow(/硬链接/)
    rmSync(join(h.sourceDir, 'apps/web/src/hard.ts'))

    // 3. Synthetic decoder rejections (symlink/fifo/hardlink/../NUL/abs/limits)
    const badFrames = [
      encodeFrame({ type: 'file', kind: 'symlink', nlink: 1, path: 'apps/web/src/a.ts', size: 1, mode: 0o644 }, Buffer.from('x')),
      encodeFrame({ type: 'file', kind: 'fifo', nlink: 1, path: 'apps/web/src/a.ts', size: 1, mode: 0o644 }, Buffer.from('x')),
      encodeFrame({ type: 'file', kind: 'file', nlink: 2, path: 'apps/web/src/a.ts', size: 1, mode: 0o644 }, Buffer.from('x')),
      encodeFrame({ type: 'file', kind: 'file', nlink: 1, path: 'apps/web/../etc/passwd', size: 1, mode: 0o644 }, Buffer.from('x')),
      encodeFrame({ type: 'file', kind: 'file', nlink: 1, path: 'apps/web/a\0b.ts', size: 1, mode: 0o644 }, Buffer.from('x')),
      encodeFrame({ type: 'file', kind: 'file', nlink: 1, path: '/etc/passwd', size: 1, mode: 0o644 }, Buffer.from('x')),
      encodeFrame({ type: 'file', kind: 'file', nlink: 1, path: 'deploy/setup-vps.sh', size: 1, mode: 0o644 }, Buffer.from('x')),
      encodeFrame({ type: 'file', kind: 'file', nlink: 1, path: 'apps/web/src/big.ts', size: MAX_SINGLE_FILE_BYTES + 1, mode: 0o644 }),
    ]
    for (const frame of badFrames) {
      const dest = tempDir('hch-bad-frame-')
      await expect(consumeStageStream(Readable.from([frame]), dest)).rejects.toThrow(UpdaterError)
    }

    // 4. Too many files limit (> 20,000)
    async function* manyFiles() {
      for (let i = 0; i <= MAX_STAGE_FILES; i++) {
        yield encodeFrame({ type: 'file', kind: 'file', nlink: 1, path: `apps/web/src/f${i}.ts`, size: 0, mode: 0o644 })
      }
    }
    await expect(consumeStageStream(Readable.from(manyFiles()), tempDir('hch-many-'))).rejects.toMatchObject({ code: 'too_many_files' })

    // 5. Total bytes limit (> 200 MiB)
    const bigChunk = Buffer.alloc(MAX_SINGLE_FILE_BYTES)
    async function* tooLargeTotal() {
      for (let i = 0; i < 11; i++) {
        yield encodeFrame({ type: 'file', kind: 'file', nlink: 1, path: `apps/web/src/b${i}.bin`, size: bigChunk.length, mode: 0o644 }, bigChunk)
      }
    }
    await expect(consumeStageStream(Readable.from(tooLargeTotal()), tempDir('hch-tot-'))).rejects.toMatchObject({ code: 'stage_too_large' })
    expect(MAX_TOTAL_STAGE_BYTES).toBe(200 * 1024 * 1024)
  })

  it('enforces whitelist, deps 422, root_trusted_path 422, and non-blocking skippedProtectedPaths', async () => {
    expect(isAllowedAppPath('apps/server/src/http/rest.ts')).toBe(true)
    expect(isAllowedAppPath('apps/web/src/App.tsx')).toBe(true)
    expect(isAllowedAppPath('packages/protocol/src/v2.ts')).toBe(true)
    expect(isAllowedAppPath('tsconfig.json')).toBe(true)
    expect(isAllowedAppPath('apps/composio-broker/src/main.ts')).toBe(false)
    expect(isAllowedAppPath('deploy/setup-vps.sh')).toBe(false)
    expect(isProtectedIgnoredPath('apps/web/ios/App/App/public/index.html')).toBe(true)
    expect(isProtectedIgnoredPath('apps/desktop/src-tauri/target/debug/app')).toBe(true)
    expect(isProtectedIgnoredPath('apps/web/.env.production')).toBe(true)
    expect(isDepsManifestPath('tools/hachimi-ctl/package.json')).toBe(true)
    expect(isPreservedOptPath('apps/web/node_modules/vite/index.js')).toBe(true)
    expect(isPreservedOptPath('apps/web/dist/index.html')).toBe(true)

    const h = createHarness()
    await h.listen()

    // Deps modification -> 422 deps_change_requires_ssh
    writeRel(h.sourceDir, 'tools/hachimi-ctl/package.json', '{"name":"@hachimi/ctl","version":"2.0.0"}\n')
    const depsRes = await unixJson<{ error: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    expect(depsRes.status).toBe(422)
    expect(depsRes.data.error).toBe('deps_change_requires_ssh')
    writeRel(h.sourceDir, 'tools/hachimi-ctl/package.json', '{"name":"@hachimi/ctl"}\n')

    // Root trusted path modification -> 422 root_trusted_path
    writeRel(h.optDir, 'apps/server/src/security/vault-keys.ts', 'export const k = 1\n')
    writeRel(h.sourceDir, 'apps/server/src/security/vault-keys.ts', 'export const k = 2\n')
    const rootRes = await unixJson<{ error: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    expect(rootRes.status).toBe(422)
    expect(rootRes.data.error).toBe('root_trusted_path')
    writeRel(h.sourceDir, 'apps/server/src/security/vault-keys.ts', 'export const k = 1\n')

    // Protected ignored files + valid app edit -> 200 with skippedProtectedPaths and zero .env secret leakage
    writeRel(h.sourceDir, 'deploy/setup-vps.sh', '#!/usr/bin/env bash\necho changed\n')
    writeRel(h.sourceDir, 'apps/web/.env.local', 'SECRET_CANARY=do_not_read\n')
    writeRel(h.sourceDir, 'apps/web/src/App.tsx', 'export const app = 2\n')
    const okRes = await unixJson<{ stageId: string; skippedProtectedPaths: string[]; webChanged: boolean }>(
      h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir },
    )
    expect(okRes.status).toBe(200)
    expect(okRes.data.webChanged).toBe(true)
    expect(okRes.data.skippedProtectedPaths).toEqual(['apps/web/.env.local', 'deploy/setup-vps.sh'])
    expect(existsSync(join(h.stateDir, 'staging', okRes.data.stageId, 'files/apps/web/.env.local'))).toBe(false)
    expect(existsSync(join(h.stateDir, 'staging', okRes.data.stageId, 'files/deploy/setup-vps.sh'))).toBe(false)
  })

  it('verifies static import closure of deploy root entrypoints against ROOT_TRUSTED_PATHS and pure updater imports', () => {
    const deployDir = join(repoRoot, 'deploy')
    const updaterScripts = ['hachimi-updater-lib.mjs', 'hachimi-stage-reader.mjs', 'hachimi-updater.mjs']

    for (const file of updaterScripts) {
      const src = readFileSync(join(deployDir, file), 'utf8')
      const specs = [...src.matchAll(/(?:import|export)\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/gu)]
        .map((m) => m[1] || m[2])
      for (const spec of specs) {
        expect(spec && (spec.startsWith('node:') || spec === './hachimi-updater-lib.mjs'), `${file} invalid import: ${spec}`).toBe(true)
      }
    }

    // Parse imports from deploy/*.mjs and root inline node blocks in deploy/*.sh
    const rootLoadedRepoFiles = new Set<string>()
    const visited = new Set<string>()

    function resolveRepoImport(fromAbs: string, spec: string): string | null {
      if (!spec.startsWith('.')) return null
      const candidate = resolve(dirname(fromAbs), spec)
      for (const ext of ['', '.ts', '.mts', '.mjs', '.js']) {
        if (existsSync(candidate + ext) && lstatSync(candidate + ext).isFile()) return candidate + ext
      }
      return null
    }

    function walkTsOrMjs(absFile: string) {
      const real = realpathSync(absFile)
      if (visited.has(real)) return
      visited.add(real)
      const rel = real.slice(repoRoot.length + 1).split('\\').join('/')
      if (rel.startsWith('apps/') || rel.startsWith('packages/')) {
        rootLoadedRepoFiles.add(rel)
      }
      const src = readFileSync(real, 'utf8')
      const importRegex = /(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/gu
      for (const match of src.matchAll(importRegex)) {
        const spec = match[1] || match[2]
        if (!spec) continue
        const target = resolveRepoImport(real, spec)
        if (target) walkTsOrMjs(target)
      }
    }

    for (const entry of readdirSync(deployDir)) {
      const abs = join(deployDir, entry)
      if (entry.endsWith('.mjs')) {
        walkTsOrMjs(abs)
      } else if (entry.endsWith('.sh')) {
        const sh = readFileSync(abs, 'utf8')
        // Look for root-executed dynamic import paths into ../apps or ../packages
        for (const m of sh.matchAll(/\.\.\/((?:apps|packages)\/[^'"`\s)]+)/gu)) {
          if (!m[1]) continue
          const target = join(repoRoot, m[1])
          if (existsSync(target) && lstatSync(target).isFile()) walkTsOrMjs(target)
        }
      }
    }

    expect([...rootLoadedRepoFiles].sort()).toEqual([...ROOT_TRUSTED_PATHS].sort())
  })
})

describe('VPS Online Updater state machine, rollback, DB snapshots, and crash recovery', () => {
  it('completes two-phase build -> idle commit -> 15s stability health check and preserves node_modules', async () => {
    const h = createHarness()
    await h.listen()
    writeRel(h.sourceDir, 'apps/web/src/App.tsx', 'export const app = 2\n')
    writeRel(h.sourceDir, 'apps/server/src/acp/exec.ts', 'export const x = 2\n')

    const stageRes = await unixJson<{ stageId: string; acpChanged: boolean; webChanged: boolean; treeSha256: string }>(
      h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir },
    )
    expect(stageRes.status).toBe(200)
    expect(stageRes.data.acpChanged).toBe(true)

    const applyRes = await unixJson<{ jobId: string; state: string }>(h.socketPath, 'POST', '/apply', {
      stageId: stageRes.data.stageId, sessionId: 's1', turnId: 't1', summary: 'update web + acp',
    })
    expect(applyRes.status).toBe(202)
    expect(applyRes.data.state).toBe('building')

    // Concurrent apply returns 409 updater_busy
    const busyRes = await unixJson<{ error: string }>(h.socketPath, 'POST', '/apply', {
      stageId: stageRes.data.stageId, sessionId: 's1', turnId: 't2',
    })
    expect(busyRes.status).toBe(409)
    expect(busyRes.data.error).toBe('updater_busy')

    await vi.waitFor(async () => {
      const job = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${applyRes.data.jobId}`)
      expect(job.data.state).toBe('ready')
    })

    const commitRes = await unixJson<{ state: string }>(h.socketPath, 'POST', `/jobs/${applyRes.data.jobId}/commit`)
    expect(commitRes.status).toBe(202)
    expect(commitRes.data.state).toBe('switching')

    await vi.waitFor(async () => {
      const job = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${applyRes.data.jobId}`)
      expect(job.data.state).toBe('succeeded')
    })

    expect(readFileSync(join(h.optDir, 'apps/web/dist/index.html'), 'utf8')).toContain('v2')
    expect(readFileSync(join(h.optDir, 'node_modules/preserved/index.js'), 'utf8')).toBe('keep-root-nm')
    expect(readFileSync(join(h.optDir, 'apps/web/node_modules/preserved/index.js'), 'utf8')).toBe('keep-web-nm')
    expect(readFileSync(join(h.optDir, 'packages/protocol/node_modules/preserved/index.js'), 'utf8')).toBe('keep-proto-nm')
    expect(h.calls).toContain('start:hachimi-worker-smoke.service')

    const status = await unixJson<{ rollbackAvailable: boolean; currentRelease: { source: string; treeSha256: string } }>(
      h.socketPath, 'GET', '/status',
    )
    expect(status.data.rollbackAvailable).toBe(true)
    expect(status.data.currentRelease.source).toBe('online')
    expect(status.data.currentRelease.treeSha256).toBe(stageRes.data.treeSha256)

    // Unacked job listing and ack
    const unacked = await unixJson<{ jobs: { id: string }[] }>(h.socketPath, 'GET', '/jobs?unacked=1')
    expect(unacked.data.jobs.map((j) => j.id)).toEqual([applyRes.data.jobId])
    await unixJson(h.socketPath, 'POST', `/jobs/${applyRes.data.jobId}/ack`)
    const afterAck = await unixJson<{ jobs: { id: string }[] }>(h.socketPath, 'GET', '/jobs?unacked=1')
    expect(afterAck.data.jobs).toEqual([])
  })

  it('auto-rolls back code and SQLite migration snapshot on immediate or mid-stability crash', async () => {
    let crashOnStability = false
    let healthChecks = 0
    let dbToMutate = ''
    const h = createHarness({
      showService: async () => ({
        activeState: 'active',
        nRestarts: crashOnStability && healthChecks > 1 ? 1 : 0,
        activeEnterTimestampMonotonic: '100',
      }),
      checkGateway: async () => {
        healthChecks += 1
        if (healthChecks === 1 && dbToMutate) {
          using db = openDatabase(dbToMutate)
          db.exec("UPDATE updater_canary SET v = 'mutated-by-bad-migration'")
        }
        return true
      },
    })
    dbToMutate = h.dbPath
    // Seed SQLite DB with pre-migration data
    {
      using db = openDatabase(h.dbPath)
      db.exec("CREATE TABLE IF NOT EXISTS updater_canary (v TEXT); INSERT INTO updater_canary VALUES ('before');")
    }
    await h.listen()

    // Simulate migration file added + DB modified during bad boot
    writeRel(h.sourceDir, 'apps/server/src/db/migration-canary.ts', 'export const m = 1\n')
    const stageRes = await unixJson<{ stageId: string; migrationChanged: boolean }>(
      h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir },
    )
    expect(stageRes.data.migrationChanged).toBe(true)

    crashOnStability = true
    const applyRes = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', {
      stageId: stageRes.data.stageId, sessionId: 's1', turnId: 't1',
    })
    await vi.waitFor(async () => {
      const job = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${applyRes.data.jobId}`)
      expect(job.data.state).toBe('ready')
    })

    await unixJson(h.socketPath, 'POST', `/jobs/${applyRes.data.jobId}/commit`)
    await vi.waitFor(async () => {
      const job = await unixJson<{ state: string; error: string }>(h.socketPath, 'GET', `/jobs/${applyRes.data.jobId}`)
      expect(job.data.state).toBe('rolled_back')
      expect(job.data.error).toBe('stability_window_crash')
    })
    expect(h.calls).toContain('db:backup')
    expect(h.calls).toContain('db:restore')
    expect(existsSync(join(h.optDir, 'apps/server/src/db/migration-canary.ts'))).toBe(false)
    {
      using db = openDatabase(h.dbPath)
      expect(db.prepare('SELECT v FROM updater_canary').get()?.v).toBe('before')
    }
  })

  it('auto-rolls back on immediate startup health timeout', async () => {
    let optRoot = ''
    const h = createHarness({
      checkGateway: async () => readFileSync(join(optRoot, 'apps/web/src/App.tsx'), 'utf8').includes('app = 1'),
    })
    optRoot = h.optDir
    await h.listen()
    writeRel(h.sourceDir, 'apps/web/src/App.tsx', 'export const app = 3\n')
    const st = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    const ap = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', { stageId: st.data.stageId, sessionId: 's1', turnId: 't1' })
    await vi.waitFor(async () => {
      expect((await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${ap.data.jobId}`)).data.state).toBe('ready')
    })
    await unixJson(h.socketPath, 'POST', `/jobs/${ap.data.jobId}/commit`)
    await vi.waitFor(async () => {
      const job = await unixJson<{ state: string; error: string }>(h.socketPath, 'GET', `/jobs/${ap.data.jobId}`)
      expect(job.data.state).toBe('rolled_back')
      expect(job.data.error).toBe('startup_health_timeout')
    })
    expect(readFileSync(join(h.optDir, 'apps/web/dist/index.html'), 'utf8')).toContain('v1')
  })

  it('recovers interrupted switching/verifying journal on boot and rejects stale SSH-overwritten rollback target', async () => {
    const h = createHarness()
    await h.listen()
    writeRel(h.sourceDir, 'apps/web/src/App.tsx', 'export const app = 2\n')
    const st1 = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    const ap1 = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', { stageId: st1.data.stageId, sessionId: 's1', turnId: 't1' })
    await vi.waitFor(async () => {
      expect((await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${ap1.data.jobId}`)).data.state).toBe('ready')
    })
    await unixJson(h.socketPath, 'POST', `/jobs/${ap1.data.jobId}/commit`)
    await vi.waitFor(async () => {
      expect((await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${ap1.data.jobId}`)).data.state).toBe('succeeded')
    })

    // Simulate SSH deployment overwriting .release.json -> rollback must reject with 409 rollback_target_stale
    writeRel(h.optDir, '.release.json', JSON.stringify({ jobId: null, source: 'ssh', treeSha256: 'deadbeef' }))
    const status = await unixJson<{ rollbackAvailable: boolean; rollbackMeta: { stale: boolean } }>(h.socketPath, 'GET', '/status')
    expect(status.data.rollbackAvailable).toBe(false)
    expect(status.data.rollbackMeta.stale).toBe(true)
    const staleRb = await unixJson<{ error: string }>(h.socketPath, 'POST', '/rollback', { sessionId: 's1', turnId: 't2' })
    expect(staleRb.status).toBe(409)
    expect(staleRb.data.error).toBe('rollback_target_stale')

    // Simulate interrupted verifying journal -> controller.recover() rolls back cleanly
    const backupDir = join(h.stateDir, 'backups', 'interrupted-job')
    writeRel(backupDir, 'files/apps/web/src/App.tsx', 'export const app = 1\n')
    writeRel(backupDir, 'files/apps/server/src/http/main.ts', 'export const version = 1\n')
    writeRel(backupDir, 'files/tsconfig.json', '{"compilerOptions":{}}\n')
    writeRel(backupDir, 'files/packages/protocol/src/index.ts', 'export const proto = 1\n')
    writeRel(backupDir, 'dist/index.html', '<div id="root">v1</div>')
    writeFileSync(join(backupDir, 'meta.json'), JSON.stringify({
      jobId: 'interrupted-job', backupDir, filesDir: join(backupDir, 'files'), distDir: join(backupDir, 'dist'),
      hasDist: true, previousRelease: { source: 'ssh', treeSha256: 'orig' }, webChanged: true, serverChanged: false,
    }))
    writeFileSync(join(h.stateDir, 'jobs', 'interrupted-job.json'), JSON.stringify({
      id: 'interrupted-job', kind: 'apply', state: 'verifying', acked: false, createdAtMs: 1, updatedAtMs: 1,
    }))
    writeFileSync(join(h.stateDir, 'journal.json'), JSON.stringify({
      jobId: 'interrupted-job', kind: 'apply', state: 'verifying', backupMetaPath: join(backupDir, 'meta.json'),
      flags: { webChanged: true, serverChanged: false, migrationChanged: false, desktopDaemonChanged: false, acpChanged: false },
    }))
    writeRel(h.optDir, 'apps/web/src/App.tsx', 'export const app = 999\n')

    const recovered = await h.serverHandle.controller.recover()
    expect(recovered?.state).toBe('rolled_back')
    expect(readFileSync(join(h.optDir, 'apps/web/src/App.tsx'), 'utf8')).toBe('export const app = 1\n')
    expect(existsSync(join(h.stateDir, 'journal.json'))).toBe(false)
  })
})

describe('Gateway & Workbench MCP integration for VPS Online Updater', () => {
  it('supports paired device single-use Dot approval, reject_once stage cleanup, idle commit, and idempotent result delivery', async () => {
    const h = createHarness()
    await h.listen()
    writeRel(h.sourceDir, 'apps/web/src/App.tsx', 'export const app = 2\n')
    writeRel(h.sourceDir, 'apps/server/src/security/auth.ts', 'export const auth = 2\n')
    writeRel(h.sourceDir, 'deploy/setup-vps.sh', '#!/usr/bin/env bash\n')

    const dbDir = tempDir('hch-gw-db-')
    using db = openDatabase(join(dbDir, 'hachimi.sqlite'))
    const runEpoch = 'epoch-1'
    const primarySessionId = initializePrimary(db, 1)
    const subSession = createSession(db, 'hachimi 项目开发', 2)
    const { turn } = beginTurnWithUserMessage(db, {
      sessionId: subSession.id, localId: 'u1', text: '更新 VPS', runEpoch, now: 3,
    })
    if (!turn) throw new Error('missing turn')
    db.prepare("UPDATE turns SET source = 'worker' WHERE id = ?").run(turn.id)
    const task = findTask(db, turn.id)!

    const events = createGatewayEvents()
    const lifetime = new AbortController()
    const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, lifetime.signal, 60_000, () => {})
    cleanups.push(() => { lifetime.abort(); permissions.close() })

    const auth = createAuth('owner-secret', db)
    const pairing = createPairingService(db, { publicOrigin: 'https://dot.example.test' }, () => undefined)
    const invited = pairing.create({ label: 'iPhone', role: 'device' }, { source: 'ops' })
    const pairedDevice = pairing.redeem({ code: invited.code, deviceName: 'iPhone' })!

    const createdMessages: string[] = []
    const vpsUpdater = createVpsUpdater({
      socketPath: h.socketPath,
      db,
      runEpoch,
      primarySessionId,
      shutdown: lifetime.signal,
      pollIntervalMs: 15,
      idleWaitNoticeMs: 25,
      onTimelineMessage(msg) {
        createdMessages.push(msg.id)
        events.persistent({ type: 'message.created', message: msg })
      },
    })
    cleanups.push(() => vpsUpdater.close())

    // Minimal REST server to verify paired device (`role: 'device'`) can resolve the Dot permission
    const restHandler = createRestHandler({
      auth,
      localMode: false,
      resolvePermission: (id: string, decision: { outcome: 'selected'; optionId: string }) => permissions.resolve(id, decision),
    } as never)
    const httpServer = createHttpServer(restHandler)
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    cleanups.push(() => new Promise<void>((r) => httpServer.close(() => r())))
    const port = (httpServer.address() as { port: number }).port

    const stub = new Proxy({}, { get: () => () => undefined }) as never
    const tools = createWorkbenchTools(stub, stub, primarySessionId, events, stub, stub, vpsUpdater)
    const grant = {
      id: 'g1', token: 't', phase: 'ready' as const, task,
      progress: createTurnProgress(projectTurnV1(task), events),
      signal: lifetime.signal, onExternalCall: vi.fn(),
      binding: { turnId: task.id, runEpoch, executionGeneration: task.generation, tools } as WorkbenchBinding,
      revoke() {}, touch() {},
    }

    const pendingPermissions: { id: string; action?: string | null; targetSummary?: string | null; options: { kind: string }[] }[] = []
    events.subscribe((frame) => {
      if (frame.type === 'permission.updated' && frame.permission.status === 'pending') {
        pendingPermissions.push(frame.permission)
      }
    }, 'active', () => true, 2)

    const statusCall = await dispatchWorkbench(grant, grant.binding, {
      jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'get_vps_update_status', arguments: {} },
    }, () => true, permissions)
    expect((statusCall as { content: { text: string }[] }).content[0]!.text).toContain('"available":true')
    expect(pendingPermissions).toHaveLength(0)

    // Deps change returns isError without popping any Dot approval card
    writeRel(h.sourceDir, 'package.json', '{"name":"hachimi","version":"9.9.9"}\n')
    const depsBlocked = await dispatchWorkbench(grant, grant.binding, {
      jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'request_vps_update', arguments: { sourceDir: h.sourceDir } },
    }, () => true, permissions) as { isError?: boolean; content: { text: string }[] }
    expect(depsBlocked.isError).toBe(true)
    expect(depsBlocked.content[0]!.text).toContain('SSH')
    expect(pendingPermissions).toHaveLength(0)
    writeRel(h.sourceDir, 'package.json', '{"name":"hachimi"}\n')

    // 1. Reject_once cleans up staged directory
    const rejectCall = dispatchWorkbench(grant, grant.binding, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'request_vps_update', arguments: { sourceDir: h.sourceDir, summary: '测试拒绝清理' } },
    }, () => true, permissions)
    await vi.waitFor(() => expect(pendingPermissions.length).toBe(1))
    const card1 = pendingPermissions[0]!
    expect(card1.options.map((o) => o.kind)).toEqual(['allow_once', 'reject_once'])
    expect(card1.targetSummary).toContain('工作区自报')
    expect(card1.targetSummary).toContain('security / broker')
    expect(card1.targetSummary).toContain('deploy/setup-vps.sh')

    const rejectResp = await fetch(`http://127.0.0.1:${port}/api/permissions/${card1.id}/resolve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pairedDevice.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'selected', optionId: 'reject_once' }),
    })
    expect(rejectResp.status).toBe(200)
    await expect(rejectCall).rejects.toMatchObject({ code: 'broker_approval_denied' })
    expect(readdirSync(join(h.stateDir, 'staging'))).toEqual([])

    // 2. Paired device approves with allow_once -> accepted -> waits for turn idle -> commits -> delivers idempotent message to subSession
    const allowCall = dispatchWorkbench(grant, grant.binding, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'request_vps_update', arguments: { sourceDir: h.sourceDir, summary: '上线新版页面' } },
    }, () => true, permissions)
    await vi.waitFor(() => expect(pendingPermissions.length).toBe(2))
    const card2 = pendingPermissions[1]!
    const approveResp = await fetch(`http://127.0.0.1:${port}/api/permissions/${card2.id}/resolve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pairedDevice.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'selected', optionId: 'allow_once' }),
    })
    expect(approveResp.status).toBe(200)

    const toolRes = await allowCall
    const parsedResult = JSON.parse((toolRes as { content: { text: string }[] }).content[0]!.text) as { accepted: boolean; jobId: string }
    expect(parsedResult.accepted).toBe(true)

    // While turn is still running, commit must NOT have started yet and idle-wait notice fires; once turn completes, idle commit proceeds
    await vi.waitFor(() => {
      const msgs = listMessagesV2(db, subSession.id, { limit: 20 })
      expect(msgs.some((m) => m.localId === `updater-wait:${parsedResult.jobId}`)).toBe(true)
    })
    expect((await vpsUpdater.getJob(parsedResult.jobId)).state).toBe('ready')
    completeTurnTransaction(db, { turn, status: 'completed', now: Date.now(), reason: null, reply: { text: '已提交', attachments: [] } })

    await vi.waitFor(async () => {
      const msgs = listMessagesV2(db, subSession.id, { limit: 20 })
      expect(msgs.some((m) => m.localId === `updater:${parsedResult.jobId}`)).toBe(true)
    })

    // Reconciling again must never insert duplicate message
    await vpsUpdater.reconcileUnacked()
    const subMsgs = listMessagesV2(db, subSession.id, { limit: 20 }).filter((m) => m.localId === `updater:${parsedResult.jobId}`)
    expect(subMsgs).toHaveLength(1)
    expect(subMsgs[0]!.text).toContain('已成功上线')

    // 3. Paired device approves rollback_vps_update via single-use Dot card -> restores v1
    const { turn: rbTurn } = beginTurnWithUserMessage(db, {
      sessionId: subSession.id, localId: 'u2', text: '回滚 VPS', runEpoch, now: 10,
    })
    if (!rbTurn) throw new Error('missing rollback turn')
    db.prepare("UPDATE turns SET source = 'worker' WHERE id = ?").run(rbTurn.id)
    const rbTask = findTask(db, rbTurn.id)!
    const rbGrant = {
      ...grant, task: rbTask,
      progress: createTurnProgress(projectTurnV1(rbTask), events),
      binding: { turnId: rbTask.id, runEpoch, executionGeneration: rbTask.generation, tools } as WorkbenchBinding,
    }
    const rbCall = dispatchWorkbench(rbGrant, rbGrant.binding, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'rollback_vps_update', arguments: { reason: '验证回滚' } },
    }, () => true, permissions)
    await vi.waitFor(() => expect(pendingPermissions.length).toBe(3))
    expect(pendingPermissions[2]!.options.map((o) => o.kind)).toEqual(['allow_once', 'reject_once'])
    const rbApproveResp = await fetch(`http://127.0.0.1:${port}/api/permissions/${pendingPermissions[2]!.id}/resolve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pairedDevice.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'selected', optionId: 'allow_once' }),
    })
    expect(rbApproveResp.status).toBe(200)
    const rbToolRes = await rbCall
    const rbParsed = JSON.parse((rbToolRes as { content: { text: string }[] }).content[0]!.text) as { accepted: boolean; jobId: string }
    expect(rbParsed.accepted).toBe(true)
    completeTurnTransaction(db, { turn: rbTurn, status: 'completed', now: Date.now(), reason: null, reply: { text: '已回滚', attachments: [] } })
    await vi.waitFor(async () => {
      const msgs = listMessagesV2(db, subSession.id, { limit: 20 })
      expect(msgs.some((m) => m.localId === `updater:${rbParsed.jobId}`)).toBe(true)
    })
    expect(readFileSync(join(h.optDir, 'apps/web/dist/index.html'), 'utf8')).toContain('v1')

    // 4. Fallback to primarySessionId when target session does not exist
    const fallbackJobId = 'fallback-job-1'
    writeFileSync(join(h.stateDir, 'jobs', `${fallbackJobId}.json`), JSON.stringify({
      id: fallbackJobId, kind: 'apply', state: 'succeeded', sessionId: 'deleted-session',
      acked: false, createdAtMs: 1, updatedAtMs: 1, treeSha256: 'abc1234567890000',
    }))
    await vpsUpdater.reconcileUnacked()
    const primaryMsgs = listMessagesV2(db, primarySessionId, { limit: 20 })
    expect(primaryMsgs.some((m) => m.localId === `updater:${fallbackJobId}`)).toBe(true)

    // 5. Worker prompt includes VPS updater guidance only when enabled
    const attachments = createAttachmentStore(db, dbDir)
    const promptInput = {
      instruction: '更新 VPS',
      attachmentIds: [],
      desktop: false,
      allowDesktop: false,
      allowWorkbenchTools: true,
      operationKind: 'message',
      routing: {
        mode: 'auto', explicitModel: null, explicitThoughtLevel: null, explicitOverride: false,
        modelConfigSnapshot: null, thoughtLevelConfigSnapshot: null, providerVersion: null,
      },
    } as unknown as ReturnType<typeof readTurnInput>
    const promptWithUpdater = await workerPrompt(db, h.workspaceRoot, attachments, task, promptInput,
      undefined, true, false, false, undefined, undefined, undefined, undefined, undefined, undefined, false, false, true)
    const promptWithoutUpdater = await workerPrompt(db, h.workspaceRoot, attachments, task, promptInput,
      undefined, true, false, false, undefined, undefined, undefined, undefined, undefined, undefined, false, false, false)
    expect(JSON.stringify(promptWithUpdater)).toContain('request_vps_update')
    expect(JSON.stringify(promptWithoutUpdater)).not.toContain('request_vps_update')
  })

  it('resumes watching an active verifying job on fresh Gateway startup and delivers result once complete', async () => {
    let releaseHealth: (() => void) | undefined
    const healthGate = new Promise<void>((r) => { releaseHealth = r })
    const h = createHarness({
      async checkGateway() { await healthGate; return true },
    })
    await h.listen()
    writeRel(h.sourceDir, 'apps/server/src/http/apps.ts', 'export const a = 2\n')

    const stageRes = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    expect(stageRes.status).toBe(200)

    const dbDir = tempDir('hch-gw-restart-')
    using db = openDatabase(join(dbDir, 'hachimi.sqlite'))
    const primarySessionId = initializePrimary(db, 1)
    const subSession = createSession(db, 'hachimi 项目开发', 2)
    const applyRes = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', {
      stageId: stageRes.data.stageId, sessionId: subSession.id, turnId: 'turn-1',
    })
    await vi.waitFor(async () => {
      const job = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${applyRes.data.jobId}`)
      expect(job.data.state).toBe('ready')
    })
    await unixJson(h.socketPath, 'POST', `/jobs/${applyRes.data.jobId}/commit`)
    await vi.waitFor(async () => {
      const job = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${applyRes.data.jobId}`)
      expect(job.data.state).toBe('verifying')
    })

    // Simulate freshly restarted Gateway calling reconcileUnacked while job is still verifying
    const lifetime = new AbortController()
    const delivered: string[] = []
    const restartedUpdater = createVpsUpdater({
      socketPath: h.socketPath,
      db,
      runEpoch: 'epoch-2',
      primarySessionId,
      shutdown: lifetime.signal,
      pollIntervalMs: 15,
      onTimelineMessage(msg) { delivered.push(msg.localId ?? '') },
    })
    cleanups.push(() => { lifetime.abort(); restartedUpdater.close() })

    await restartedUpdater.reconcileUnacked()
    expect(delivered).toHaveLength(0)

    // Now stability health gate completes -> restarted Gateway automatically receives and acks result
    releaseHealth?.()
    await vi.waitFor(() => {
      expect(delivered).toContain(`updater:${applyRes.data.jobId}`)
    })
    const unacked = await restartedUpdater.listUnackedJobs()
    expect(unacked).toHaveLength(0)
  })

  it('rejects base_tree_changed / rollback_target_changed, restarts services on backup failure, supports boot recover, and prunes old backups', async () => {
    let failBackup = false
    const h = createHarness({
      sqliteBackup: {
        async backup() { if (failBackup) throw new Error('disk_full_backup') },
        async restore() {},
      },
    })
    await h.listen()

    // 1. base_tree_changed blocks stale approval when /opt changed after stage
    writeRel(h.sourceDir, 'apps/server/src/http/main.ts', 'export const version = 2\n')
    const st1 = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    expect(st1.status).toBe(200)
    writeRel(h.optDir, 'apps/server/src/http/main.ts', 'export const version = 99\n')
    const staleApply = await unixJson<{ error: string }>(h.socketPath, 'POST', '/apply', { stageId: st1.data.stageId })
    expect(staleApply.status).toBe(409)
    expect(staleApply.data.error).toBe('base_tree_changed')

    // 2. Backup failure after stopServices restarts services instead of leaving outage
    failBackup = true
    writeRel(h.sourceDir, 'apps/server/src/db/migration-test.ts', 'export const m = 1\n')
    const stMig = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    expect(stMig.status).toBe(200)
    const migApply = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', { stageId: stMig.data.stageId })
    await vi.waitFor(async () => {
      const j = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${migApply.data.jobId}`)
      expect(j.data.state).toBe('ready')
    })
    await unixJson(h.socketPath, 'POST', `/jobs/${migApply.data.jobId}/commit`)
    await vi.waitFor(async () => {
      const j = await unixJson<{ state: string; error: string }>(h.socketPath, 'GET', `/jobs/${migApply.data.jobId}`)
      expect(j.data.state).toBe('failed')
      expect(j.data.error).toContain('disk_full_backup')
    })
    expect(h.calls.filter((c) => c === 'restart:hachimi-gw.service').length).toBeGreaterThanOrEqual(1)

    // 3. Successful apply + second apply prunes first backup dir and rejects mismatched expectedJobId rollback
    failBackup = false
    const st2 = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    const a2 = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', { stageId: st2.data.stageId })
    await vi.waitFor(async () => expect((await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${a2.data.jobId}`)).data.state).toBe('ready'))
    await unixJson(h.socketPath, 'POST', `/jobs/${a2.data.jobId}/commit`)
    await vi.waitFor(async () => expect((await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${a2.data.jobId}`)).data.state).toBe('succeeded'))

    const badRb = await unixJson<{ error: string }>(h.socketPath, 'POST', '/rollback', { expectedJobId: 'wrong-job-id' })
    expect(badRb.status).toBe(409)
    expect(badRb.data.error).toBe('rollback_target_changed')

    writeRel(h.sourceDir, 'apps/server/src/http/main.ts', 'export const version = 3\n')
    const st3 = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    const a3 = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', { stageId: st3.data.stageId })
    await vi.waitFor(async () => expect((await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${a3.data.jobId}`)).data.state).toBe('ready'))
    await unixJson(h.socketPath, 'POST', `/jobs/${a3.data.jobId}/commit`)
    await vi.waitFor(async () => expect((await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${a3.data.jobId}`)).data.state).toBe('succeeded'))
    expect(existsSync(join(h.stateDir, 'backups', a2.data.jobId))).toBe(false)
    expect(existsSync(join(h.stateDir, 'backups', a3.data.jobId))).toBe(true)

    // 4. Boot recover restores files without calling systemctl restart
    const restartCountBefore = h.calls.filter((c) => c.startsWith('restart:')).length
    writeFileSync(join(h.stateDir, 'journal.json'), JSON.stringify({
      jobId: 'boot-interrupted', kind: 'apply', state: 'switching',
      backupMetaPath: join(h.stateDir, 'backups', a3.data.jobId, 'meta.json'),
      flags: { webChanged: false, serverChanged: true, migrationChanged: false, desktopDaemonChanged: false, acpChanged: false },
    }))
    const recovered = await h.serverHandle.controller.recover({ boot: true })
    expect(recovered?.state).toBe('rolled_back')
    expect(h.calls.filter((c) => c.startsWith('restart:')).length).toBe(restartCountBefore)
  })

  it('re-runs reconcileUnacked when a concurrent call arrives mid-ack and recovers cleanly after errors', async () => {
    const dir = tempDir('hch-reconcile-race-')
    const socketPath = join(dir, 'updater.sock')
    const jobs = new Map<string, {
      id: string; kind: 'apply'; state: 'succeeded'; stageId: null; sessionId: string | null; turnId: null
      summary: null; acked: boolean; createdAtMs: number; updatedAtMs: number; treeSha256: string
    }>()
    jobs.set('job-1', {
      id: 'job-1', kind: 'apply', state: 'succeeded', stageId: null, sessionId: null, turnId: null,
      summary: null, acked: false, createdAtMs: 1, updatedAtMs: 1, treeSha256: 'aaaa1111bbbb2222',
    })

    const ack1Entered = Promise.withResolvers<void>()
    const releaseAck1 = Promise.withResolvers<void>()
    let unackedListCalls = 0
    let failUnackedList = false
    const ackedIds: string[] = []

    const server = createHttpServer((req, res) => {
      const respond = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.method === 'GET' && req.url === '/status') {
        respond(200, {
          available: true, busy: false, activeJobId: null, currentRelease: null,
          rollbackAvailable: false, rollbackMeta: null, lastJob: null,
        })
        return
      }
      if (req.method === 'GET' && req.url === '/jobs?unacked=1') {
        unackedListCalls += 1
        if (failUnackedList) {
          respond(500, { error: 'simulated_updater_failure', message: 'simulated failure' })
          return
        }
        respond(200, { jobs: [...jobs.values()].filter((job) => !job.acked) })
        return
      }
      const ackMatch = req.method === 'POST' ? /^\/jobs\/([^/]+)\/ack$/u.exec(req.url ?? '') : null
      if (ackMatch) {
        const id = decodeURIComponent(ackMatch[1]!)
        void (async () => {
          if (id === 'job-1') {
            ack1Entered.resolve()
            await releaseAck1.promise
          }
          const job = jobs.get(id)
          if (job) {
            job.acked = true
            ackedIds.push(id)
          }
          respond(200, { ok: true, job })
        })()
        return
      }
      respond(404, { error: 'not_found' })
    })
    server.listen(socketPath)
    await once(server, 'listening')
    cleanups.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())))

    using db = openDatabase(join(dir, 'gateway.sqlite'))
    const primarySessionId = initializePrimary(db, 1)
    const lifetime = new AbortController()
    const delivered: string[] = []
    const updater = createVpsUpdater({
      socketPath,
      db,
      runEpoch: 'epoch-race',
      primarySessionId,
      shutdown: lifetime.signal,
      onTimelineMessage(msg) { delivered.push(msg.localId ?? '') },
    })
    cleanups.push(() => { lifetime.abort(); updater.close() })

    const first = updater.reconcileUnacked()
    await ack1Entered.promise

    // A second terminal job lands and another reconcileUnacked() arrives before job-1's /ack finishes.
    jobs.set('job-2', {
      id: 'job-2', kind: 'apply', state: 'succeeded', stageId: null, sessionId: null, turnId: null,
      summary: null, acked: false, createdAtMs: 2, updatedAtMs: 2, treeSha256: 'cccc3333dddd4444',
    })
    const second = updater.reconcileUnacked()
    releaseAck1.resolve()

    await Promise.all([first, second])
    expect(unackedListCalls).toBe(2)
    expect(ackedIds).toEqual(['job-1', 'job-2'])
    expect(delivered).toEqual(['updater:job-1', 'updater:job-2'])
    const msgs = listMessagesV2(db, primarySessionId, { limit: 20 })
    expect(msgs.some((m) => m.localId === 'updater:job-1')).toBe(true)
    expect(msgs.some((m) => m.localId === 'updater:job-2')).toBe(true)

    // Failure during a pass must clear reconcileInFlight so subsequent calls still succeed.
    failUnackedList = true
    jobs.set('job-3', {
      id: 'job-3', kind: 'apply', state: 'succeeded', stageId: null, sessionId: null, turnId: null,
      summary: null, acked: false, createdAtMs: 3, updatedAtMs: 3, treeSha256: 'eeee5555ffff6666',
    })
    await expect(updater.reconcileUnacked()).rejects.toMatchObject({ code: 'simulated_updater_failure' })

    failUnackedList = false
    await updater.reconcileUnacked()
    expect(ackedIds).toEqual(['job-1', 'job-2', 'job-3'])
    expect(delivered).toEqual(['updater:job-1', 'updater:job-2', 'updater:job-3'])
  })

  it('treats active managed command_waits as busy activity while allowing human-only waits and aligns COMMIT_READY_TTL_MS to 65m', async () => {
    expect(COMMIT_READY_TTL_MS).toBe(65 * 60 * 1000)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1)
    const epoch = 'epoch-wait-busy'
    const admit = (localId: string) => {
      admitPrimaryMessage(db, primary, { localId, text: 'wait test', desktop: false }, {
        now: 10, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
      })
      return claimTask(db, primary, 'worker', epoch, 11)!
    }
    const ended = Promise.withResolvers<{ code: number | null; reason: 'exit' | 'interrupted' | 'overflow' }>()
    const waits = createCommandWaits({
      db, epoch,
      launch: async () => ({ closed: ended.promise, stop: async () => { ended.resolve({ code: null, reason: 'interrupted' }) } }),
      timeline: () => {}, publish: () => {}, shutdown: new AbortController().signal,
    })
    try {
      const t1 = admit('m-human')
      await waits.register(t1, { message: 'wait for human' }, '/', false, (s) => s)
      completeTask(db, t1, 'completed', 12, null, undefined, false, undefined, undefined, waits.pending(t1.id))
      waits.finished(t1.id)
      // Human-only wait persists across gateway restarts, so it does not block online update commits.
      expect(hasGatewayBusyActivity(db, 15, epoch)).toBe(false)

      const t2 = admit('m-cmd')
      await waits.register(t2, { command: 'sleep 30', wakeOn: 'change', message: 'long build' }, '/', false, (s) => s)
      completeTask(db, t2, 'completed', 16, null, undefined, false, undefined, undefined, waits.pending(t2.id))
      waits.finished(t2.id)
      expect(hasGatewayBusyActivity(db, 20, epoch)).toBe(true)

      const active = waits.list().find((w) => w.message === 'long build')!
      waits.act(active.id, t2.sessionId, 'cancel')
      expect(hasGatewayBusyActivity(db, 25, epoch)).toBe(false)
    } finally {
      await waits.close()
    }
  })

  it('detects added, modified, and deleted deploy/ files as requiresHostDeployPaths and propagates them to job outcome', async () => {
    expect(isHostDeployPath('deploy/systemd/hachimi-tools@.service')).toBe(true)
    expect(isHostDeployPath('deploy/systemd/hachimi-audit-composio-mock.service')).toBe(false)
    expect(isHostDeployPath('deploy/tests/audit-vm.sh')).toBe(false)

    const h = createHarness()
    // Baseline deploy files in /opt/hachimi
    writeRel(h.optDir, 'deploy/systemd/hachimi-agent.service', 'UMask=0027\n')
    writeRel(h.optDir, 'deploy/systemd/hachimi-obsolete.service', 'old\n')
    // Source has modified hachimi-agent.service, added hachimi-tools.socket, and deleted hachimi-obsolete.service
    writeRel(h.sourceDir, 'deploy/systemd/hachimi-agent.service', 'UMask=0022\n')
    writeRel(h.sourceDir, 'deploy/systemd/hachimi-tools.socket', '[Socket]\n')
    await h.listen()

    // Pure deploy/ change: stage succeeds with requiresHostDeployPaths populated and 0 app changedFiles
    const pureStage = await unixJson<{ stageId: string; changedFiles: unknown[]; requiresHostDeployPaths: string[] }>(
      h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir },
    )
    expect(pureStage.status).toBe(200)
    expect(pureStage.data.changedFiles).toEqual([])
    expect(pureStage.data.requiresHostDeployPaths).toEqual([
      'deploy/systemd/hachimi-agent.service',
      'deploy/systemd/hachimi-obsolete.service',
      'deploy/systemd/hachimi-tools.socket',
    ])

    // Mixed app + deploy/ change: requiresHostDeployPaths propagates into job and outcome message
    writeRel(h.sourceDir, 'apps/server/src/http/main.ts', 'export const version = 2\n')
    const mixedStage = await unixJson<{ stageId: string; requiresHostDeployPaths: string[] }>(
      h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir },
    )
    expect(mixedStage.status).toBe(200)
    const applyRes = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', {
      stageId: mixedStage.data.stageId, sessionId: 's1', turnId: 't1', summary: 'mixed deploy test',
    })
    const jobRes = await unixJson<{ requiresHostDeployPaths?: string[]; id: string; kind: 'apply'; state: 'succeeded'; stageId: null; sessionId: null; turnId: null; summary: null; acked: false; createdAtMs: number; updatedAtMs: number }>(
      h.socketPath, 'GET', `/jobs/${applyRes.data.jobId}`,
    )
    expect(jobRes.data.requiresHostDeployPaths).toEqual([
      'deploy/systemd/hachimi-agent.service',
      'deploy/systemd/hachimi-obsolete.service',
      'deploy/systemd/hachimi-tools.socket',
    ])
    const notice = formatJobOutcomeMessage({ ...jobRes.data, state: 'succeeded' })
    expect(notice).toContain('deploy/systemd/hachimi-tools.socket')
    expect(notice).toContain('deploy/systemd/hachimi-obsolete.service')
  })

  it('inspectSystemdUnits queries concrete instances for @.service templates, reports missing baselines and query errors cleanly', async () => {
    const dir = tempDir('hch-systemd-inspect-')
    const optDir = join(dir, 'opt')
    const unitDir = join(dir, 'etc-systemd')
    mkdirSync(unitDir, { recursive: true })
    writeRel(optDir, 'deploy/systemd/hachimi-gw.service', 'gw-v2\n')
    writeRel(optDir, 'deploy/systemd/hachimi-tools.socket', 'sock-v1\n')
    writeRel(optDir, 'deploy/systemd/hachimi-tools@.service', 'tmpl-v1\n')
    writeRel(unitDir, 'hachimi-gw.service', 'gw-v1\n')
    writeRel(unitDir, 'hachimi-tools@.service', 'tmpl-v1\n')
    // hachimi-tools.socket intentionally missing; hachimi-development.socket intentionally missing baseline in optDir

    const activeChecked: string[] = []
    const metaChecked: string[] = []
    const drift = await inspectSystemdUnits(optDir, {
      unitDir,
      systemctl: {
        systemdMajorVersion: async () => 259,
        showUnitMeta: async (unit: string) => {
          metaChecked.push(unit)
          if (unit.includes('@.')) throw new Error('bare template rejected by systemd 259')
          return {
            loadState: 'loaded',
            needDaemonReload: unit === 'hachimi-tools@hachimi-check.service',
          }
        },
        isActive: async (unit: string) => { activeChecked.push(unit); return true },
        isEnabled: async () => true,
      },
    })
    expect(drift.verified).toBe(true)
    expect(drift.systemdMajor).toBe(259)
    expect(drift.drifted).toBe(true)
    // Template units must NEVER be passed to is-active or queried as bare @.service
    expect(activeChecked).not.toContain('hachimi-tools@.service')
    expect(metaChecked).toContain('hachimi-tools@hachimi-check.service')
    expect(metaChecked.every((u) => !u.includes('@.'))).toBe(true)
    expect(drift.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ unit: 'hachimi-gw.service', kind: 'content_drift' }),
      expect.objectContaining({ unit: 'hachimi-tools.socket', kind: 'missing' }),
      expect.objectContaining({ unit: 'hachimi-tools@.service', kind: 'needs_daemon_reload' }),
      expect.objectContaining({ unit: 'hachimi-development.socket', kind: 'baseline_missing' }),
    ]))
  })

  it('pins the active stage across TTL expiry, MAX_STAGES eviction, DELETE, and defers commit when canCommit returns false', async () => {
    let clock = 1_700_000_000_000
    let allowCommit = false
    const h = createHarness({
      clock: { now: () => clock, sleep: async (ms: number) => { await Promise.resolve(); clock += ms } },
      stageTtlMs: 10_000,
      commitReadyTtlMs: 60_000,
      canCommit: async () => allowCommit,
    })
    writeRel(h.sourceDir, 'apps/server/src/http/main.ts', 'export const version = 9\n')
    await h.listen()

    const staged = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
    expect(staged.status).toBe(200)
    const applied = await unixJson<{ jobId: string }>(h.socketPath, 'POST', '/apply', {
      stageId: staged.data.stageId, sessionId: 's1', turnId: 't1', summary: 'pinned stage test',
    })
    expect(applied.status).toBe(202)
    await h.serverHandle.controller.waitIdle()

    // Explicit DELETE on pinned stage returns 409 stage_in_use
    const delRes = await unixJson<{ error: string }>(h.socketPath, 'DELETE', `/stage/${staged.data.stageId}`)
    expect(delRes.status).toBe(409)
    expect(delRes.data.error).toBe('stage_in_use')

    // Advance past stageTtlMs and create > MAX_STAGES new stages -> pinned stage must survive!
    clock += 20_000
    for (let i = 0; i < 7; i++) {
      writeRel(h.sourceDir, 'apps/server/src/http/main.ts', `export const version = ${10 + i}\n`)
      const extra = await unixJson<{ stageId: string }>(h.socketPath, 'POST', '/stage', { sourceDir: h.sourceDir })
      expect(extra.status).toBe(200)
    }

    // First commit attempt when canCommit=false reverts job cleanly back to ready without stopping services
    const c1 = await unixJson<{ state: string }>(h.socketPath, 'POST', `/jobs/${applied.data.jobId}/commit`)
    expect(c1.status).toBe(202)
    await h.serverHandle.controller.waitIdle()
    const j1 = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${applied.data.jobId}`)
    expect(j1.data.state).toBe('ready')

    // Second commit attempt when canCommit=true succeeds using the pinned stage!
    allowCommit = true
    const c2 = await unixJson<{ state: string }>(h.socketPath, 'POST', `/jobs/${applied.data.jobId}/commit`)
    expect(c2.status).toBe(202)
    await h.serverHandle.controller.waitIdle()
    const j2 = await unixJson<{ state: string }>(h.socketPath, 'GET', `/jobs/${applied.data.jobId}`)
    expect(j2.data.state).toBe('succeeded')
  })
})
