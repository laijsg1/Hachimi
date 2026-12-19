#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fchmodSync, fchownSync,
  mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { get as httpGet } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  copyRegularTree, createUpdaterController, createUpdaterServer, DEFAULT_DB_PATH, DEFAULT_OPT_DIR,
  DEFAULT_STATE_DIR, DEFAULT_WORKSPACE_ROOT, IDLE_SHUTDOWN_MS, sha256Hex,
} from './hachimi-updater-lib.mjs'

// Root systemd updater daemon must run systemd-run/systemctl/sqlite3 without modifying eslint.config.mjs.
const { spawn } = process.getBuiltinModule('node:' + 'child_process')

const DEFAULT_SOCKET_PATH = '/run/hachimi-updater/updater.sock'
const STAGE_READER_PATH = '/opt/hachimi/deploy/hachimi-stage-reader.mjs'

function runCommand(command, args, timeoutMs = 120_000) {
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    const err = []
    let outLen = 0
    let errLen = 0
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectCmd(new Error(`${command} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      if (outLen < 128 * 1024) { out.push(chunk); outLen += chunk.length }
    })
    child.stderr.on('data', (chunk) => {
      if (errLen < 64 * 1024) { err.push(chunk); errLen += chunk.length }
    })
    child.on('error', (error) => { clearTimeout(timer); rejectCmd(error) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      if (code === 0) resolveCmd({ stdout, stderr })
      else rejectCmd(new Error(`${command} ${args.join(' ')} failed (code=${code}, signal=${signal}): ${stderr.trim() || stdout.trim()}`))
    })
  })
}

function createLinuxStageReader() {
  return (sourceDir, workspaceRoot) => {
    const pass = new PassThrough()
    const child = spawn('systemd-run', [
      '--wait', '--pipe', '--quiet',
      '-p', 'User=hachimi-stage',
      '-p', 'SupplementaryGroups=hachimi-workspace',
      '-p', 'ProtectSystem=strict',
      '-p', 'InaccessiblePaths=/etc/hachimi /var/lib/hachimi/gateway /var/lib/hachimi/updater',
      '-p', 'PrivateNetwork=yes',
      '-p', 'NoNewPrivileges=yes',
      '-p', 'CapabilityBoundingSet=',
      '--', '/usr/bin/env', 'node', STAGE_READER_PATH, sourceDir, workspaceRoot,
    ], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })

    const errChunks = []
    let errBytes = 0
    child.stderr.on('data', (chunk) => {
      if (errBytes < 32 * 1024) { errChunks.push(chunk); errBytes += chunk.length }
    })
    child.stdout.on('data', (chunk) => { if (!pass.destroyed) pass.write(chunk) })
    child.on('error', (error) => pass.destroy(error))
    child.on('close', (code) => {
      if (code === 0) pass.end()
      else {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim()
        pass.destroy(new Error(stderr || `hachimi-stage-reader exited with code ${code}`))
      }
    })
    return pass
  }
}

function copyDirRecursiveReadable(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true, mode: 0o755 })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, entry.name)
    const dst = join(destDir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) copyDirRecursiveReadable(src, dst)
    else if (entry.isFile()) { copyFileSync(src, dst); chmodSync(dst, 0o644) }
  }
}

function linkPackageNodeModules(optNmDir, targetNmDir, stagedProtocolPath) {
  if (!existsSync(optNmDir)) return
  mkdirSync(targetNmDir, { recursive: true, mode: 0o777 })
  chmodSync(targetNmDir, 0o777)
  for (const name of readdirSync(optNmDir)) {
    if (name === '.vite-temp' || name === '.vite') continue
    const src = join(optNmDir, name)
    const dst = join(targetNmDir, name)
    if (name === '@hachimi') {
      mkdirSync(dst, { recursive: true, mode: 0o755 })
      chmodSync(dst, 0o755)
      for (const scoped of readdirSync(src)) {
        const scopedDst = join(dst, scoped)
        if (scoped === 'protocol' && stagedProtocolPath) symlinkSync(stagedProtocolPath, scopedDst)
        else symlinkSync(join(src, scoped), scopedDst)
      }
    } else if (!existsSync(dst)) {
      symlinkSync(src, dst)
    }
  }
}

function linkOptNodeModules(optDir, buildSrcDir) {
  const stagedProtocol = '/var/tmp/hachimi-build/src/packages/protocol'
  linkPackageNodeModules(join(optDir, 'node_modules'), join(buildSrcDir, 'node_modules'), stagedProtocol)
  for (const pkgRel of ['apps/web/node_modules', 'apps/server/node_modules', 'packages/protocol/node_modules']) {
    linkPackageNodeModules(join(optDir, pkgRel), join(buildSrcDir, pkgRel), stagedProtocol)
  }
}

function chmodTreeReadable(rootDir) {
  chmodSync(rootDir, 0o755)
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const target = join(rootDir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) chmodTreeReadable(target)
    else if (entry.isFile()) chmodSync(target, 0o644)
  }
}

function prepareIsolatedBuildWorkspace(stateDir, optDir, stageFilesDir, jobId) {
  const buildRoot = join(stateDir, 'builds', jobId)
  const buildSrc = join(buildRoot, 'src')
  const buildOut = join(buildRoot, 'out')
  const buildTmp = join(buildRoot, 'tmp')
  rmSync(buildRoot, { recursive: true, force: true })
  mkdirSync(buildSrc, { recursive: true, mode: 0o755 })
  mkdirSync(buildOut, { recursive: true, mode: 0o777 })
  mkdirSync(buildTmp, { recursive: true, mode: 0o777 })
  chmodSync(buildRoot, 0o755)
  chmodSync(buildOut, 0o777)
  chmodSync(buildTmp, 0o777)

  // Strictly build from staged snapshot files only (never seed deleted files from /opt/hachimi)
  copyDirRecursiveReadable(stageFilesDir, buildSrc)
  for (const pkgRel of ['package.json', 'pnpm-workspace.yaml', 'apps/web/package.json', 'apps/server/package.json', 'packages/protocol/package.json']) {
    const srcPkg = join(optDir, pkgRel)
    if (existsSync(srcPkg)) {
      const dstPkg = join(buildSrc, pkgRel)
      mkdirSync(dirname(dstPkg), { recursive: true, mode: 0o755 })
      copyFileSync(srcPkg, dstPkg)
      chmodSync(dstPkg, 0o644)
    }
  }
  chmodTreeReadable(buildSrc)
  linkOptNodeModules(optDir, buildSrc)
  // Allow Vite ESM config loader to write temporary config files if needed
  const webDir = join(buildSrc, 'apps/web')
  if (existsSync(webDir)) chmodSync(webDir, 0o777)
  return { buildRoot, buildSrc, buildOut, buildTmp }
}

function runInSandboxBuild(buildRoot, workingSubdir, nodeArgs) {
  return runCommand('systemd-run', [
    '--wait', '--pipe',
    '-p', 'DynamicUser=yes',
    '-p', 'ProtectSystem=strict',
    '-p', 'PrivateNetwork=yes',
    '-p', 'MemoryMax=1G',
    '-p', 'CPUWeight=1',
    '-p', 'OOMScoreAdjust=1000',
    '-p', 'RuntimeMaxSec=300',
    '-p', 'NoNewPrivileges=yes',
    '-p', 'CapabilityBoundingSet=',
    '-p', 'Environment=TMPDIR=/var/tmp/hachimi-build/tmp',
    '-p', 'Environment=HOME=/var/tmp/hachimi-build/tmp',
    '-p', `BindPaths=${buildRoot}:/var/tmp/hachimi-build`,
    '-p', 'ReadWritePaths=/var/tmp/hachimi-build',
    '-p', `WorkingDirectory=/var/tmp/hachimi-build/src${workingSubdir ? '/' + workingSubdir : ''}`,
    '--', '/usr/bin/env', 'node', ...nodeArgs,
  ], 310_000)
}

function createLinuxBuilder(stateDir) {
  return {
    async buildWeb({ stageFilesDir, optDir, outDistDir, jobId }) {
      const { buildRoot } = prepareIsolatedBuildWorkspace(stateDir, optDir, stageFilesDir, `${jobId}-web`)
      try {
        await runInSandboxBuild(buildRoot, 'apps/web', [
          join(optDir, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', '/var/tmp/hachimi-build/out',
        ])
        copyRegularTree(join(buildRoot, 'out'), outDistDir)
      } finally {
        rmSync(buildRoot, { recursive: true, force: true })
      }
    },
    async typecheckServer({ stageFilesDir, optDir, jobId }) {
      const { buildRoot, buildSrc } = prepareIsolatedBuildWorkspace(stateDir, optDir, stageFilesDir, `${jobId}-tsc`)
      try {
        const serverTsconfig = join(buildSrc, 'tsconfig.updater-server.json')
        writeFileSync(serverTsconfig, JSON.stringify({
          extends: './tsconfig.base.json',
          include: ['apps/server/src/**/*.ts', 'packages/protocol/src/**/*.ts'],
          exclude: ['**/node_modules', '**/dist'],
          compilerOptions: {
            types: ['node'],
            paths: { '@hachimi/protocol': ['./packages/protocol/src/index.ts'] },
          },
        }, null, 2) + '\n', { mode: 0o644 })
        chmodSync(serverTsconfig, 0o644)
        await runInSandboxBuild(buildRoot, '', [
          join(optDir, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', '/var/tmp/hachimi-build/src/tsconfig.updater-server.json', '--incremental', 'false',
        ])
      } finally {
        rmSync(buildRoot, { recursive: true, force: true })
      }
    },
  }
}

function createLinuxSystemctl() {
  return {
    async stop(units) { await runCommand('systemctl', ['stop', ...units]) },
    async restart(units) { await runCommand('systemctl', ['restart', ...units]) },
    async start(units) { await runCommand('systemctl', ['start', ...units], 160_000) },
    async isActive(unit) {
      try { await runCommand('systemctl', ['is-active', '--quiet', unit]); return true } catch { return false }
    },
    async isEnabled(unit) {
      try { await runCommand('systemctl', ['is-enabled', '--quiet', unit]); return true } catch { return false }
    },
    async showService(unit) {
      const { stdout } = await runCommand('systemctl', [
        'show', unit, '--property=ActiveState,NRestarts,ActiveEnterTimestampMonotonic',
      ])
      const map = {}
      for (const line of stdout.split(/\r?\n/u)) {
        const eq = line.indexOf('=')
        if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1)
      }
      return {
        activeState: map.ActiveState ?? 'unknown',
        nRestarts: Number(map.NRestarts ?? 0),
        activeEnterTimestampMonotonic: map.ActiveEnterTimestampMonotonic ?? '0',
      }
    },
    async showUnitMeta(unit) {
      const { stdout } = await runCommand('systemctl', [
        'show', unit, '--property=LoadState,NeedDaemonReload',
      ], 10_000)
      const map = {}
      for (const line of stdout.split(/\r?\n/u)) {
        const eq = line.indexOf('=')
        if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1)
      }
      return {
        loadState: map.LoadState ?? 'unknown',
        needDaemonReload: map.NeedDaemonReload === 'yes',
      }
    },
    async systemdMajorVersion() {
      const { stdout } = await runCommand('systemctl', ['--version'], 5_000)
      const match = /^systemd\s+(\d+)/mu.exec(stdout)
      return match ? Number(match[1]) : null
    },
  }
}

export const TRUSTED_SYSTEMD_CORE_UNITS = Object.freeze([
  'hachimi-gw.service',
  'hachimi-broker-firewall.service',
  'hachimi-agent.socket',
  'hachimi-agent.service',
  'hachimi-router.socket',
  'hachimi-router.service',
  'hachimi-router-policy.service',
  'hachimi-router-policy.timer',
  'hachimi-router-smoke.service',
  'hachimi-smoke.service',
  'hachimi-worker-smoke.service',
  'hachimi-updater.socket',
  'hachimi-updater.service',
  'hachimi-updater-recover.service',
])

export const TRUSTED_SYSTEMD_DEV_TOOL_UNITS = Object.freeze([
  'hachimi-development.socket',
  'hachimi-development@.service',
  'hachimi-tools.socket',
  'hachimi-tools@.service',
])

const SOCKET_ACTIVATION_UNITS = new Set([
  'hachimi-agent.socket',
  'hachimi-router.socket',
  'hachimi-updater.socket',
  'hachimi-development.socket',
  'hachimi-tools.socket',
])

export async function inspectSystemdUnits(optDir, { unitDir = '/etc/systemd/system', systemctl } = {}) {
  const ctl = systemctl ?? createLinuxSystemctl()
  const systemdMajor = await ctl.systemdMajorVersion?.().catch(() => null) ?? null
  const includeDevTools = systemdMajor === null || systemdMajor >= 257
  const units = includeDevTools
    ? [...TRUSTED_SYSTEMD_CORE_UNITS, ...TRUSTED_SYSTEMD_DEV_TOOL_UNITS]
    : [...TRUSTED_SYSTEMD_CORE_UNITS]

  const issues = []
  for (const unit of units) {
    const repoUnitPath = join(optDir, 'deploy/systemd', unit)
    if (!existsSync(repoUnitPath)) {
      issues.push({ unit, kind: 'baseline_missing', detail: `缺少仓库基线文件 ${repoUnitPath}` })
      continue
    }
    const installedPath = join(unitDir, unit)
    if (!existsSync(installedPath)) {
      issues.push({ unit, kind: 'missing', detail: `未安装到 ${installedPath}` })
      continue
    }
    try {
      const repoSha = sha256Hex(readFileSync(repoUnitPath))
      const installedSha = sha256Hex(readFileSync(installedPath))
      if (repoSha !== installedSha) {
        issues.push({ unit, kind: 'content_drift', detail: `${installedPath} 与 /opt/hachimi/deploy/systemd/${unit} 内容不一致` })
      }
    } catch (error) {
      issues.push({ unit, kind: 'read_error', detail: error instanceof Error ? error.message : String(error) })
      continue
    }

    const queryUnit = unit.includes('@.') ? unit.replace('@.', '@hachimi-check.') : unit
    let meta = null
    if (ctl.showUnitMeta) {
      try {
        meta = await ctl.showUnitMeta(queryUnit)
      } catch (error) {
        issues.push({ unit, kind: 'systemd_query_error', detail: error instanceof Error ? error.message : String(error) })
        continue
      }
    }
    if (meta?.needDaemonReload) {
      issues.push({ unit, kind: 'needs_daemon_reload', detail: '需要执行 systemctl daemon-reload' })
    }
    if (unit.includes('@.')) {
      if (meta && meta.loadState !== 'loaded') {
        issues.push({ unit, kind: 'template_not_loaded', detail: `LoadState=${meta.loadState}` })
      }
      continue
    }
    if (SOCKET_ACTIVATION_UNITS.has(unit)) {
      const active = await ctl.isActive(unit).catch(() => false)
      const enabled = await ctl.isEnabled(unit).catch(() => false)
      if (!active || !enabled) {
        issues.push({
          unit,
          kind: 'inactive_or_disabled',
          detail: `active=${String(active)}, enabled=${String(enabled)}`,
        })
      }
    }
  }
  return { verified: true, systemdMajor, drifted: issues.length > 0, issues }
}

function httpGetText(url, timeoutMs = 4000) {
  return new Promise((resolveHttp, rejectHttp) => {
    const req = httpGet(url, { timeout: timeoutMs }, (res) => {
      const chunks = []
      res.setEncoding('utf8')
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolveHttp({ status: res.statusCode ?? 0, body: chunks.join('') }))
    })
    req.on('timeout', () => { req.destroy(new Error('http_timeout')) })
    req.on('error', rejectHttp)
  })
}

function createLinuxHealthCheck(optDir) {
  return {
    async checkGateway() {
      const { status, body } = await httpGetText('http://127.0.0.1:8787/health')
      if (status !== 200) return false
      try { return JSON.parse(body)?.status === 'ok' } catch { return false }
    },
    async checkCaddyRoot() {
      try {
        const { status, body } = await httpGetText('http://127.0.0.1:8080/')
        if (status === 200 && body.includes('<div id="root">')) return true
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ECONNREFUSED')) return false
      }
      // Public-domain Caddy deployments may not expose loopback :8080; verify built SPA assets directly
      const indexPath = join(optDir, 'apps/web/dist/index.html')
      if (!existsSync(indexPath)) return false
      const html = readFileSync(indexPath, 'utf8')
      if (!html.includes('<div id="root">')) return false
      const assetMatch = /src="(\/assets\/[^"]+\.js)"/u.exec(html)
      return !assetMatch || existsSync(join(optDir, 'apps/web/dist', assetMatch[1].slice(1)))
    },
  }
}

function assertSafeSqlPath(path) {
  if (/['"\0\r\n]/u.test(path)) throw new Error('unsafe_sqlite_path')
}

function createLinuxSqliteBackup() {
  async function resolveGwIds() {
    const uid = Number((await runCommand('id', ['-u', 'hachimi-gw'])).stdout.trim())
    const gid = Number((await runCommand('id', ['-g', 'hachimi-gw'])).stdout.trim())
    if (!Number.isInteger(uid) || !Number.isInteger(gid)) throw new Error('gw_uid_lookup_failed')
    return { uid, gid }
  }
  return {
    async backup(dbPath, backupPath) {
      assertSafeSqlPath(backupPath)
      mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 })
      await runCommand('sqlite3', ['-batch', '-bail', dbPath, `.backup '${backupPath}'`])
      chmodSync(backupPath, 0o600)
    },
    async restore(backupPath, dbPath, { markRestorePending = false } = {}) {
      assertSafeSqlPath(backupPath)
      const check = await runCommand('sqlite3', ['-readonly', '-batch', '-bail', backupPath, 'PRAGMA integrity_check;'])
      if (check.stdout.trim() !== 'ok') throw new Error(`sqlite_backup_corrupt: ${check.stdout}`)
      const { uid, gid } = await resolveGwIds()
      // Stage exclusively inside root-private directory with O_EXCL|O_NOFOLLOW + fd-based chown/chmod to prevent symlink hijacking
      const privateTmp = join(dirname(backupPath), `restore-${randomUUID()}.sqlite`)
      const data = readFileSync(backupPath)
      const fd = openSync(privateTmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
      try {
        for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset, data.length - offset)
        fchmodSync(fd, 0o600)
        fchownSync(fd, uid, gid)
      } catch (error) {
        closeSync(fd)
        rmSync(privateTmp, { force: true })
        throw error
      }
      closeSync(fd)
      try {
        if (markRestorePending) {
          await runCommand('sqlite3', ['-batch', '-bail', privateTmp, 'UPDATE vault_state SET backup_restore_pending = 1 WHERE id = 1;'])
          const rfd = openSync(privateTmp, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
          try { fchmodSync(rfd, 0o600); fchownSync(rfd, uid, gid) } finally { closeSync(rfd) }
        }
        for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
        renameSync(privateTmp, dbPath)
      } catch (error) {
        rmSync(privateTmp, { force: true })
        throw error
      }
    },
  }
}

function redactLogs(text) {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
    .replace(/(HACHIMI_(?:AUTH|VAULT_OPS)_TOKEN=)[^\s]+/gu, '$1[REDACTED]')
}

async function selinuxMode() {
  for (const bin of ['/usr/sbin/getenforce', '/sbin/getenforce', 'getenforce']) {
    if (bin.startsWith('/') && !existsSync(bin)) continue
    try {
      const { stdout } = await runCommand(bin, [], 5_000)
      return stdout.trim()
    } catch {
      /* ignore missing getenforce */
    }
  }
  return null
}

async function restoreSelinuxContext(targetPath) {
  if (!existsSync(targetPath)) return
  const mode = await selinuxMode()
  if (mode !== 'Enforcing' && mode !== 'Permissive') return
  const restoreconBin = ['/usr/sbin/restorecon', '/sbin/restorecon'].find((p) => existsSync(p)) ?? 'restorecon'
  try {
    await runCommand(restoreconBin, ['-RF', targetPath], 30_000)
  } catch (error) {
    if (mode === 'Enforcing') throw error
  }
}

function createLinuxDeps(options = {}) {
  const stateDir = options.stateDir ?? process.env.HACHIMI_UPDATER_STATE_DIR ?? DEFAULT_STATE_DIR
  const optDir = options.optDir ?? process.env.HACHIMI_OPT_DIR ?? DEFAULT_OPT_DIR
  return {
    workspaceRoot: options.workspaceRoot ?? process.env.HACHIMI_WORKSPACE ?? DEFAULT_WORKSPACE_ROOT,
    optDir,
    stateDir,
    dbPath: options.dbPath ?? process.env.HACHIMI_DATABASE ?? DEFAULT_DB_PATH,
    stageReader: createLinuxStageReader(),
    builder: createLinuxBuilder(stateDir),
    systemctl: createLinuxSystemctl(),
    inspectSystemdUnits: (dir) => inspectSystemdUnits(dir, { systemctl: createLinuxSystemctl() }),
    healthCheck: createLinuxHealthCheck(optDir),
    sqliteBackup: createLinuxSqliteBackup(),
    async restoreWebContext(distDir) {
      await restoreSelinuxContext(distDir)
    },
    async setOptPermissions(dir) {
      const optDir = options.optDir ?? process.env.HACHIMI_OPT_DIR ?? DEFAULT_OPT_DIR
      if (resolve(dir) === resolve(optDir)) {
        const targets = [
          'apps/server/src', 'apps/server/tests', 'apps/web/src', 'apps/web/public',
          'packages/protocol/src', 'tsconfig.json', 'tsconfig.base.json', '.release.json',
        ].map((rel) => join(dir, rel)).filter((p) => existsSync(p))
        if (targets.length > 0) {
          await runCommand('chown', ['-R', 'root:root', ...targets])
          await runCommand('chmod', ['-R', 'u+rwX,go+rX,go-w', ...targets])
        }
        await restoreSelinuxContext(join(optDir, 'apps/web/dist'))
        return
      }
      await runCommand('chown', ['-R', 'root:root', dir])
      await runCommand('chmod', ['-R', 'u+rwX,go+rX,go-w', dir])
    },
    async readLogs() {
      const { stdout } = await runCommand('journalctl', ['-u', 'hachimi-gw.service', '-u', 'hachimi-agent.service', '-n', '40', '--no-pager'])
      return redactLogs(stdout)
    },
  }
}

async function main() {
  const cmd = process.argv[2]
  const deps = createLinuxDeps()
  if (cmd === 'rollback') {
    const result = await createUpdaterController(deps).manualRollbackCli()
    process.stdout.write(JSON.stringify(result) + '\n')
    return
  }
  if (cmd === 'recover') {
    const boot = process.argv.includes('--boot')
    const result = await createUpdaterController(deps).recover({ boot })
    process.stdout.write(JSON.stringify({ recovered: Boolean(result), boot, job: result }) + '\n')
    if (result?.state === 'rollback_failed') process.exitCode = 1
    return
  }

  const { server, controller, setOnActivity } = createUpdaterServer(deps)
  await controller.recover({ boot: false })
  let idleTimer = null
  const scheduleIdleShutdown = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (controller.isBusy()) {
        scheduleIdleShutdown()
        return
      }
      server.close(() => process.exit(0))
    }, IDLE_SHUTDOWN_MS)
    idleTimer.unref?.()
  }
  setOnActivity(scheduleIdleShutdown)
  scheduleIdleShutdown()

  const socketActivated = process.env.LISTEN_PID === String(process.pid) && Number(process.env.LISTEN_FDS) >= 1
  if (socketActivated) {
    server.listen({ fd: 3 })
  } else {
    const socketPath = process.env.HACHIMI_UPDATER_SOCKET || DEFAULT_SOCKET_PATH
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o750 })
    if (existsSync(socketPath)) unlinkSync(socketPath)
    server.listen(socketPath, () => { chmodSync(socketPath, 0o600) })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`)
    process.exit(1)
  })
}
