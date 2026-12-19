import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync, writeSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

export const DEFAULT_WORKSPACE_ROOT = '/var/lib/hachimi/workspace'
export const DEFAULT_OPT_DIR = '/opt/hachimi'
export const DEFAULT_STATE_DIR = '/var/lib/hachimi/updater'
export const DEFAULT_DB_PATH = '/var/lib/hachimi/gateway/hachimi.sqlite'

export const STAGE_TTL_MS = 65 * 60 * 1000, MAX_STAGES = 5, COMMIT_READY_TTL_MS = 65 * 60 * 1000
export const MAX_STAGE_FILES = 20_000, MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024, MAX_TOTAL_STAGE_BYTES = 200 * 1024 * 1024
export const STARTUP_HEALTH_TIMEOUT_MS = 30_000, STABILITY_WINDOW_MS = 15_000, STABILITY_POLL_MS = 2_000, IDLE_SHUTDOWN_MS = 5 * 60 * 1000

export const ROOT_TRUSTED_PATHS = Object.freeze([
  'apps/server/src/security/durable-file.ts',
  'apps/server/src/security/vault-keys.ts',
  'apps/server/src/security/vault-records.ts',
  'apps/server/src/acp/tool-hooks.ts',
])

const ROOT_TRUSTED_SET = new Set(ROOT_TRUSTED_PATHS)
const FORBIDDEN_WORKSPACE_SUBDIRS = new Set(['.hachimi-worker', 'reports', '.git', 'node_modules'])
const ALLOWED_TOP_LEVEL_FILES = new Set(['tsconfig.json', 'tsconfig.base.json'])
const ALLOWED_DIR_PREFIXES = ['apps/server/', 'apps/web/', 'packages/protocol/']
const DEPS_EXACT_PATHS = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'])
const DEPS_NESTED_RE = /^(?:apps|packages|tools)\/[^/]+\/package\.json$/u
const PROTECTED_TOP_DIRS = new Set(['deploy', 'tools', '.github', '.git', 'docs'])
const PROTECTED_ANYWHERE_DIRS = new Set(['node_modules', 'dist', 'target', 'xcuserdata'])

export class UpdaterError extends Error {
  constructor(status, code, message, details) {
    super(message || code)
    this.name = 'UpdaterError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function validateRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false
  if (/[\0\\\r\n]/u.test(relPath) || relPath.startsWith('/') || relPath.endsWith('/')) return false
  const parts = relPath.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false
  return posix.normalize(relPath) === relPath
}

export function isDepsManifestPath(relPath) {
  return validateRelativePath(relPath) && (DEPS_EXACT_PATHS.has(relPath) || DEPS_NESTED_RE.test(relPath))
}

export function isProtectedIgnoredPath(relPath) {
  if (!validateRelativePath(relPath)) return true
  const parts = relPath.split('/')
  if (PROTECTED_TOP_DIRS.has(parts[0]) || parts.some((part) => PROTECTED_ANYWHERE_DIRS.has(part))) return true
  if (relPath === 'ios/App/App/public' || relPath.startsWith('ios/App/App/public/')) return true
  if (relPath === 'apps/web/ios/App/App/public' || relPath.startsWith('apps/web/ios/App/App/public/')) return true
  if (relPath.includes('/ios/App/App/public/') || relPath.endsWith('/ios/App/App/public')) return true
  return parts[parts.length - 1].startsWith('.env')
}

export function isPreservedOptPath(relPath) {
  if (!validateRelativePath(relPath)) return false
  if (relPath === 'node_modules' || relPath.startsWith('node_modules/')) return true
  if (/^(?:apps|packages)\/[^/]+\/node_modules(?:\/|$)/u.test(relPath)) return true
  return relPath === 'apps/web/dist' || relPath.startsWith('apps/web/dist/')
}

export function isAllowedAppPath(relPath) {
  if (!validateRelativePath(relPath) || isProtectedIgnoredPath(relPath) || isDepsManifestPath(relPath)) return false
  return ALLOWED_TOP_LEVEL_FILES.has(relPath) || ALLOWED_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix))
}

export function isRootTrustedPath(relPath) {
  return ROOT_TRUSTED_SET.has(relPath)
}

export const isHostDeployPath = (relPath) => validateRelativePath(relPath) && relPath.startsWith('deploy/')
  && relPath !== 'deploy/systemd/hachimi-audit-composio-mock.service' && !relPath.startsWith('deploy/tests/')

function scanOptHostDeployPaths(optDir) {
  const paths = [], deployRoot = join(optDir, 'deploy')
  if (!existsSync(deployRoot)) return paths
  const walk = (absDir, relPrefix) => {
    let entries; try { entries = readdirSync(absDir).sort() } catch (e) { throw new UpdaterError(500, 'opt_deploy_scan_failed', `无法读取 ${relPrefix}: ${e instanceof Error ? e.message : String(e)}`) }
    for (const name of entries) {
      const relPath = `${relPrefix}/${name}`, absPath = join(absDir, name)
      let st; try { st = lstatSync(absPath) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { if (relPath !== 'deploy/tests' && !PROTECTED_ANYWHERE_DIRS.has(name)) walk(absPath, relPath) }
      else if (st.isFile() && isHostDeployPath(relPath)) paths.push(relPath)
    }
  }
  walk(deployRoot, 'deploy')
  return paths
}

export function detectSensitiveAreas(paths) {
  const areas = new Set()
  for (const relPath of paths) {
    if (relPath.startsWith('apps/server/src/acp/')) areas.add('acp')
    if (relPath.startsWith('apps/server/src/security/') || relPath.startsWith('apps/server/src/services/broker')
      || relPath === 'apps/server/src/services/permission-coordinator.ts' || relPath === 'apps/server/src/services/auth.ts'
      || relPath === 'apps/server/src/services/pairing.ts' || relPath === 'apps/server/src/services/workbench-tools.ts') areas.add('security_auth')
    if (/^apps\/server\/src\/db\/migration.*\.ts$/u.test(relPath)) areas.add('db_migration')
    if (relPath.startsWith('apps/server/src/desktop-daemon/')) areas.add('desktop_daemon')
    if (relPath.startsWith('packages/protocol/')) areas.add('protocol')
  }
  return [...areas]
}

export function validateSourceDir(sourceDir, workspaceRoot = DEFAULT_WORKSPACE_ROOT) {
  if (typeof sourceDir !== 'string' || !sourceDir || sourceDir.includes('\0')) {
    throw new UpdaterError(400, 'invalid_source_dir', 'sourceDir 无效')
  }
  let workspaceReal
  try { workspaceReal = realpathSync(workspaceRoot) } catch {
    throw new UpdaterError(400, 'invalid_workspace_root', '工作区根目录不存在')
  }
  const resolvedInput = resolve(sourceDir)
  let sourceStat
  try { sourceStat = lstatSync(resolvedInput) } catch {
    throw new UpdaterError(400, 'invalid_source_dir', 'sourceDir 不存在')
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new UpdaterError(400, 'invalid_source_dir', 'sourceDir 必须是真实目录，不能为符号链接')
  }
  const sourceReal = realpathSync(resolvedInput)
  const rel = relative(workspaceReal, sourceReal)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new UpdaterError(422, 'source_dir_outside_workspace', 'sourceDir 必须位于工作区子目录下（禁止工作区根目录本身）')
  }
  const firstSegment = rel.split(sep)[0]
  if (FORBIDDEN_WORKSPACE_SUBDIRS.has(firstSegment)) {
    throw new UpdaterError(422, 'source_dir_forbidden', `禁止从受保护目录 ${firstSegment} 发起更新`)
  }
  return { sourceDir: sourceReal, workspaceRoot: workspaceReal, relativeToWorkspace: rel.split(sep).join('/') }
}

function isInsideDir(parentReal, targetReal) {
  const rel = relative(parentReal, targetReal)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function safeReadTextWithin(baseReal, filePath, maxBytes = 8192) {
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null
    const real = realpathSync(filePath)
    return isInsideDir(baseReal, real) ? readFileSync(real, 'utf8') : null
  } catch { return null }
}

function resolveRealDirWithin(baseReal, dirPath) {
  try {
    const st = lstatSync(dirPath)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    const real = realpathSync(dirPath)
    return isInsideDir(baseReal, real) ? real : null
  } catch { return null }
}

export function readGitInfo(sourceDir, workspaceRoot = DEFAULT_WORKSPACE_ROOT) {
  let workspaceReal
  try { workspaceReal = realpathSync(workspaceRoot) } catch { return { branch: null, commit: null } }
  const dotGit = join(sourceDir, '.git')
  let gitDir = resolveRealDirWithin(workspaceReal, dotGit)
  if (!gitDir) {
    const pointer = safeReadTextWithin(workspaceReal, dotGit, 4096)
    const match = pointer && /^gitdir:\s*(.+)$/mu.exec(pointer.trim())
    if (!match) return { branch: null, commit: null }
    gitDir = resolveRealDirWithin(workspaceReal, resolve(sourceDir, match[1].trim()))
  }
  if (!gitDir) return { branch: null, commit: null }

  const headRaw = safeReadTextWithin(gitDir, join(gitDir, 'HEAD'), 4096)
  if (!headRaw) return { branch: null, commit: null }
  const head = headRaw.trim()
  if (/^[0-9a-f]{40,64}$/iu.test(head)) return { branch: null, commit: head.toLowerCase() }
  if (!head.startsWith('ref:')) return { branch: null, commit: null }
  const ref = head.slice(4).trim()
  if (!validateRelativePath(ref) || !ref.startsWith('refs/')) return { branch: null, commit: null }
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref

  const searchDirs = [gitDir]
  const commonDirRaw = safeReadTextWithin(gitDir, join(gitDir, 'commondir'), 4096)
  const commonReal = commonDirRaw ? resolveRealDirWithin(workspaceReal, resolve(gitDir, commonDirRaw.trim())) : null
  if (commonReal) searchDirs.push(commonReal)

  for (const dir of searchDirs) {
    const refContent = safeReadTextWithin(dir, join(dir, ref), 512)
    if (refContent && /^[0-9a-f]{40,64}$/iu.test(refContent.trim())) return { branch, commit: refContent.trim().toLowerCase() }
    const packed = safeReadTextWithin(dir, join(dir, 'packed-refs'), 4 * 1024 * 1024)
    if (!packed) continue
    for (const line of packed.split(/\r?\n/u)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue
      const space = line.indexOf(' ')
      if (space > 0 && line.slice(space + 1).trim() === ref) {
        const sha = line.slice(0, space).trim()
        if (/^[0-9a-f]{40,64}$/iu.test(sha)) return { branch, commit: sha.toLowerCase() }
      }
    }
  }
  return { branch, commit: null }
}

export function sha256Hex(bufferOrString) {
  return createHash('sha256').update(bufferOrString).digest('hex')
}

const DEPS_PKG_KEYS = ['name', 'version', 'type', 'packageManager', 'engines', 'exports', 'imports', 'bin', 'main', 'module',
  'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'pnpm']

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}'
}

export function depsManifestSha256(relPath, buf) {
  if (basename(relPath) !== 'package.json') return sha256Hex(buf)
  try {
    const parsed = JSON.parse(buf.toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return sha256Hex(buf)
    const projected = {}
    for (const key of DEPS_PKG_KEYS) if (Object.hasOwn(parsed, key)) projected[key] = parsed[key]
    return sha256Hex(canonicalJson(projected))
  } catch { return sha256Hex(buf) }
}

export function computeTreeSha256(fileEntries) {
  const sorted = [...fileEntries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const hash = createHash('sha256')
  for (const entry of sorted) hash.update(entry.path + '\0' + entry.sha256 + '\n')
  return hash.digest('hex')
}

export function fileSha256Strict(filePath) {
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1) throw new UpdaterError(422, 'invalid_file_type', `非法文件类型或硬链接: ${filePath}`)
    const buf = readFileSync(fd)
    return { sha256: sha256Hex(buf), buf, mode: st.mode & 0o777, size: buf.length }
  } finally { closeSync(fd) }
}

export function encodeFrame(headerObj, payload = Buffer.alloc(0)) {
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8')
  const lenBuf = Buffer.allocUnsafe(4)
  lenBuf.writeUInt32BE(headerBuf.length, 0)
  return Buffer.concat([lenBuf, headerBuf, payload])
}

export async function consumeStageStream(readable, stagingFilesDir) {
  let buffer = Buffer.alloc(0)
  const files = []
  const deps = new Map()
  const protectedEntries = []
  const seenPaths = new Set()
  let gitInfo = { branch: null, commit: null }
  let totalBytes = 0

  function writeExclusiveFile(relPath, payload, mode) {
    const dest = join(stagingFilesDir, relPath)
    mkdirSync(dirname(dest), { recursive: true, mode: 0o755 })
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW
    const fd = openSync(dest, flags, ((mode ?? 0o644) & 0o755) | 0o600)
    try {
      for (let offset = 0; offset < payload.length;) offset += writeSync(fd, payload, offset, payload.length - offset)
    } finally { closeSync(fd) }
  }

  function processFrame(header, payload) {
    if (!header || typeof header !== 'object' || Array.isArray(header)) throw new UpdaterError(422, 'invalid_frame_header', '非法帧头')
    if (header.type === 'meta') {
      if (header.gitInfo && typeof header.gitInfo === 'object') {
        gitInfo = { branch: typeof header.gitInfo.branch === 'string' ? header.gitInfo.branch : null, commit: typeof header.gitInfo.commit === 'string' ? header.gitInfo.commit : null }
      }
      return
    }
    if (!validateRelativePath(header.path)) throw new UpdaterError(422, 'invalid_frame_path', `非法相对路径: ${String(header.path)}`)
    if (header.type === 'deps') {
      if (!isDepsManifestPath(header.path) || typeof header.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(header.sha256)) {
        throw new UpdaterError(422, 'invalid_deps_frame', `非法依赖清单帧: ${header.path}`)
      }
      deps.set(header.path, header.sha256)
      return
    }
    if (header.type === 'protected') {
      protectedEntries.push({ path: header.path, sha256: typeof header.sha256 === 'string' ? header.sha256 : null })
      return
    }
    if (header.type !== 'file') throw new UpdaterError(422, 'unknown_frame_type', `未知帧类型: ${String(header.type)}`)
    if (header.kind !== 'file') throw new UpdaterError(422, 'non_regular_file_rejected', `禁止非常规文件或符号链接: ${header.path}`)
    if (header.nlink !== 1) throw new UpdaterError(422, 'hardlink_rejected', `禁止硬链接文件: ${header.path}`)
    if (!isAllowedAppPath(header.path)) throw new UpdaterError(422, 'disallowed_path', `路径不在白名单内: ${header.path}`)
    if (seenPaths.has(header.path)) throw new UpdaterError(422, 'duplicate_file_path', `重复文件路径: ${header.path}`)
    seenPaths.add(header.path)
    if (!Number.isSafeInteger(header.size) || header.size < 0 || header.size !== payload.length) {
      throw new UpdaterError(422, 'invalid_file_size', `文件大小不匹配: ${header.path}`)
    }
    if (files.length >= MAX_STAGE_FILES) throw new UpdaterError(422, 'too_many_files', `文件数量超过上限 ${MAX_STAGE_FILES}`)
    if (header.size > MAX_SINGLE_FILE_BYTES) throw new UpdaterError(422, 'file_too_large', `单文件超过 20 MiB 上限: ${header.path}`)
    totalBytes += header.size
    if (totalBytes > MAX_TOTAL_STAGE_BYTES) throw new UpdaterError(422, 'stage_too_large', '总大小超过 200 MiB 上限')

    writeExclusiveFile(header.path, payload, header.mode)
    files.push({ path: header.path, size: header.size, mode: typeof header.mode === 'number' ? header.mode & 0o755 : 0o644, sha256: sha256Hex(payload) })
  }

  for await (const chunk of readable) {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf])
    while (buffer.length >= 4) {
      const headerLen = buffer.readUInt32BE(0)
      if (headerLen === 0 || headerLen > 1024 * 1024) throw new UpdaterError(422, 'invalid_frame_header_length', '帧头长度越界')
      if (buffer.length < 4 + headerLen) break
      let header
      try { header = JSON.parse(buffer.subarray(4, 4 + headerLen).toString('utf8')) } catch { throw new UpdaterError(422, 'invalid_frame_json', '帧头 JSON 解析失败') }
      const payloadLen = header?.type === 'file' ? header.size : 0
      if (!Number.isSafeInteger(payloadLen) || payloadLen < 0 || payloadLen > MAX_SINGLE_FILE_BYTES) throw new UpdaterError(422, 'file_too_large', `单文件大小越界: ${String(header?.path)}`)
      if (buffer.length < 4 + headerLen + payloadLen) break
      const payload = buffer.subarray(4 + headerLen, 4 + headerLen + payloadLen)
      buffer = buffer.subarray(4 + headerLen + payloadLen)
      processFrame(header, payload)
    }
  }
  if (buffer.length > 0) throw new UpdaterError(422, 'truncated_stage_stream', '采集流被截断')
  return { gitInfo, files, deps, protectedEntries, totalBytes, treeSha256: computeTreeSha256(files) }
}

export function scanOptAllowedTree(optDir) {
  const files = new Map()
  const deps = new Map()
  if (!existsSync(optDir)) return { files, deps }

  function walk(absDir, relPrefix) {
    let entries
    try { entries = readdirSync(absDir).sort() } catch { return }
    for (const name of entries) {
      const relPath = relPrefix ? `${relPrefix}/${name}` : name
      const absPath = join(absDir, name)
      let st
      try { st = lstatSync(absPath) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (isProtectedIgnoredPath(relPath)) {
        if (relPath === 'tools' && st.isDirectory()) {
          for (const pkg of readdirSync(absPath)) {
            const pkgJsonAbs = join(absPath, pkg, 'package.json')
            try {
              const pst = lstatSync(pkgJsonAbs)
              if (!pst.isSymbolicLink() && pst.isFile()) deps.set(`tools/${pkg}/package.json`, depsManifestSha256(`tools/${pkg}/package.json`, readFileSync(pkgJsonAbs)))
            } catch { /* ignore */ }
          }
        }
        continue
      }
      if (st.isDirectory()) walk(absPath, relPath)
      else if (st.isFile()) {
        if (isDepsManifestPath(relPath)) deps.set(relPath, depsManifestSha256(relPath, readFileSync(absPath)))
        else if (isAllowedAppPath(relPath)) {
          files.set(relPath, { path: relPath, size: st.size, mode: st.mode & 0o777, sha256: sha256Hex(readFileSync(absPath)) })
        }
      }
    }
  }
  walk(optDir, '')
  return { files, deps }
}

export function validateOutputTreeNoSymlinks(dir) {
  if (!existsSync(dir)) throw new UpdaterError(500, 'build_output_missing', '构建输出目录不存在')
  const entries = []
  function validate(relPath) {
    if (!validateRelativePath(relPath)) throw new UpdaterError(422, 'invalid_build_output_path', relPath)
  }
  function walk(absDir, relPrefix) {
    for (const name of readdirSync(absDir).sort()) {
      const relPath = relPrefix ? `${relPrefix}/${name}` : name
      validate(relPath)
      const st = lstatSync(join(absDir, name))
      if (st.isSymbolicLink()) throw new UpdaterError(422, 'symlink_in_build_output', relPath)
      if (st.isDirectory()) walk(join(absDir, name), relPath)
      else if (st.isFile()) {
        if (st.nlink !== 1) throw new UpdaterError(422, 'hardlink_in_build_output', relPath)
        entries.push({ path: relPath, absPath: join(absDir, name), mode: st.mode & 0o755 })
      } else throw new UpdaterError(422, 'non_regular_in_build_output', relPath)
    }
  }
  walk(dir, '')
  return entries
}

export function copyRegularTree(srcDir, destDir) {
  const entries = validateOutputTreeNoSymlinks(srcDir)
  mkdirSync(destDir, { recursive: true, mode: 0o755 })
  for (const entry of entries) {
    const target = join(destDir, entry.path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 })
    writeFileSync(target, readFileSync(entry.absPath), { mode: entry.mode | 0o644 })
  }
  return entries.length
}

const readJsonSafe = (filePath) => { try { return existsSync(filePath) ? JSON.parse(readFileSync(filePath, 'utf8')) : null } catch { return null } }
function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, filePath)
}
const validateId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(id)
const extractFlags = (s) => ({
  webChanged: Boolean(s?.webChanged), serverChanged: Boolean(s?.serverChanged), migrationChanged: Boolean(s?.migrationChanged),
  desktopDaemonChanged: Boolean(s?.desktopDaemonChanged), acpChanged: Boolean(s?.acpChanged),
})
function defaultDiskSpaceCheck(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stats = statfsSync(dir)
  return { availableBytes: Number(stats.bavail) * Number(stats.bsize) }
}
function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []; let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maxBytes) { rejectBody(new UpdaterError(413, 'payload_too_large', '请求体过大')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks, bytes).toString('utf8').trim()
      if (!raw) { resolveBody({}); return }
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) rejectBody(new UpdaterError(400, 'invalid_json', 'JSON 必须是对象'))
        else resolveBody(parsed)
      } catch { rejectBody(new UpdaterError(400, 'invalid_json', 'JSON 解析失败')) }
    })
    req.on('error', rejectBody)
  })
}
function sendHttpJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

export function createUpdaterController(deps) {
  const workspaceRoot = deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT, optDir = deps.optDir ?? DEFAULT_OPT_DIR
  const stateDir = deps.stateDir ?? DEFAULT_STATE_DIR, dbPath = deps.dbPath ?? DEFAULT_DB_PATH
  const now = deps.clock?.now ?? (() => Date.now()), sleep = deps.clock?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const startupHealthTimeoutMs = deps.startupHealthTimeoutMs ?? STARTUP_HEALTH_TIMEOUT_MS, stabilityWindowMs = deps.stabilityWindowMs ?? STABILITY_WINDOW_MS
  const stabilityPollMs = deps.stabilityPollMs ?? STABILITY_POLL_MS, commitDelayMs = deps.commitDelayMs ?? 1000
  const stageTtlMs = deps.stageTtlMs ?? STAGE_TTL_MS, commitReadyTtlMs = deps.commitReadyTtlMs ?? COMMIT_READY_TTL_MS
  const diskSpaceCheck = deps.diskSpaceCheck ?? defaultDiskSpaceCheck
  const stagingDir = join(stateDir, 'staging'), jobsDir = join(stateDir, 'jobs'), backupsDir = join(stateDir, 'backups'), dbBackupsDir = join(stateDir, 'db-backups')
  const journalPath = join(stateDir, 'journal.json'), rollbackTargetPath = join(stateDir, 'rollback-target.json'), releaseJsonPath = join(optDir, '.release.json')
  for (const dir of [stagingDir, jobsDir, backupsDir, dbBackupsDir]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  let activeJobId = null, activeStageId = null, readyTimer = null
  const inFlightTasks = new Set()
  const trackWork = (promise) => { inFlightTasks.add(promise); return promise.finally(() => { inFlightTasks.delete(promise) }) }
  const loadJob = (jobId) => (validateId(jobId) ? readJsonSafe(join(jobsDir, `${jobId}.json`)) : null)
  const saveJob = (job) => writeJsonAtomic(join(jobsDir, `${job.id}.json`), job)
  function listAllJobs() {
    let entries; try { entries = readdirSync(jobsDir) } catch { return [] }
    return entries.filter((n) => n.endsWith('.json')).map((n) => readJsonSafe(join(jobsDir, n))).filter((j) => j && j.id).sort((a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0))
  }
  function clearStaging(stageId, force = false) {
    if (!validateId(stageId)) return false
    if (!force && activeStageId && stageId === activeStageId) throw new UpdaterError(409, 'stage_in_use', '暂存快照正在被活动更新任务使用')
    const metaFile = join(stagingDir, `${stageId}.json`), dir = join(stagingDir, stageId)
    const existed = existsSync(metaFile) || existsSync(dir)
    rmSync(metaFile, { force: true }); rmSync(dir, { recursive: true, force: true })
    return existed
  }
  function cleanupExpiredStages() {
    let entries; try { entries = readdirSync(stagingDir) } catch { return }
    const stages = [], t = now()
    for (const name of entries) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5), meta = readJsonSafe(join(stagingDir, name))
      if (id === activeStageId) continue
      if (!meta || (typeof meta.expiresAtMs === 'number' && meta.expiresAtMs <= t)) clearStaging(id, true)
      else stages.push({ id, createdAtMs: meta.createdAtMs ?? 0 })
    }
    stages.sort((a, b) => a.createdAtMs - b.createdAtMs)
    while (stages.length > MAX_STAGES) clearStaging(stages.shift().id, true)
  }

  function getRollbackStatus() {
    const currentRelease = readJsonSafe(releaseJsonPath)
    const target = readJsonSafe(rollbackTargetPath)
    if (!target?.backupDir || !existsSync(target.backupDir)) {
      return { currentRelease, rollbackAvailable: false, rollbackMeta: null, target: null }
    }
    const stale = !currentRelease || currentRelease.source !== 'online'
      || !currentRelease.treeSha256 || currentRelease.treeSha256 !== target.deployedTreeSha256
    return {
      currentRelease, rollbackAvailable: !stale,
      rollbackMeta: { jobId: target.jobId, commit: target.previousRelease?.commit ?? null, branch: target.previousRelease?.branch ?? null,
        treeSha256: target.previousRelease?.treeSha256 ?? null, deployedTreeSha256: target.deployedTreeSha256 ?? null, ...extractFlags(target), createdAtMs: target.createdAtMs ?? null, stale },
      target,
    }
  }

  async function getStatus() {
    const { currentRelease, rollbackAvailable, rollbackMeta } = getRollbackStatus(), jobs = listAllJobs()
    let systemdDrift
    if (deps.inspectSystemdUnits) {
      try { systemdDrift = await deps.inspectSystemdUnits(optDir) }
      catch (error) { systemdDrift = { verified: false, reason: error instanceof Error ? error.message : String(error), drifted: false, issues: [] } }
    }
    return { available: true, busy: activeJobId !== null, activeJobId, currentRelease, rollbackAvailable, rollbackMeta,
      lastJob: jobs.length ? jobs[jobs.length - 1] : null, ...(systemdDrift ? { systemdDrift } : {}) }
  }
  function releaseLock() { if (readyTimer) { clearTimeout(readyTimer); readyTimer = null } activeJobId = null; activeStageId = null }
  function finishJob(job, state, error = null, logs = null) { job.state = state; if (error !== null) job.error = error; if (logs !== null) job.logs = logs; job.finishedAtMs = job.updatedAtMs = now(); saveJob(job) }
  function armReadyTimeout(job, stageId) {
    readyTimer = setTimeout(() => { if (activeJobId === job.id && job.state === 'ready') { finishJob(job, 'failed', 'commit_timeout'); if (stageId) clearStaging(stageId, true); releaseLock() } }, commitReadyTtlMs)
    readyTimer.unref?.()
  }

  async function stage({ sourceDir }) {
    cleanupExpiredStages()
    const validated = validateSourceDir(sourceDir, workspaceRoot)
    const stageId = randomUUID()
    const stageRoot = join(stagingDir, stageId)
    const stageFilesDir = join(stageRoot, 'files')
    mkdirSync(stageFilesDir, { recursive: true, mode: 0o700 })

    let streamed
    try {
      const readable = await deps.stageReader(validated.sourceDir, validated.workspaceRoot)
      streamed = await consumeStageStream(readable, stageFilesDir)
    } catch (error) {
      rmSync(stageRoot, { recursive: true, force: true })
      if (error instanceof UpdaterError) throw error
      throw new UpdaterError(422, 'stage_read_failed', error instanceof Error ? error.message : String(error))
    }

    try {
      const { availableBytes } = diskSpaceCheck(stateDir)
      if (availableBytes < (streamed.totalBytes > 0 ? streamed.totalBytes * 3 : 0)) {
        throw new UpdaterError(507, 'insufficient_disk_space', '磁盘可用空间不足（需要至少 3 倍快照空间）')
      }
      const currentOpt = scanOptAllowedTree(optDir)
      const changedDeps = []
      for (const [depPath, sha] of streamed.deps) if (currentOpt.deps.get(depPath) !== sha) changedDeps.push(depPath)
      for (const [depPath] of currentOpt.deps) if (!streamed.deps.has(depPath)) changedDeps.push(depPath)
      if (changedDeps.length > 0) {
        throw new UpdaterError(422, 'deps_change_requires_ssh', '检测到依赖或锁文件变更，请通过 SSH 部署', { paths: changedDeps.sort() })
      }

      const stagedByPath = new Map(streamed.files.map((f) => [f.path, f]))
      const changedFiles = []
      for (const f of streamed.files) {
        const cur = currentOpt.files.get(f.path)
        if (!cur) changedFiles.push({ path: f.path, change: 'added' })
        else if (cur.sha256 !== f.sha256) changedFiles.push({ path: f.path, change: 'modified' })
      }
      for (const [optPath] of currentOpt.files) if (!stagedByPath.has(optPath)) changedFiles.push({ path: optPath, change: 'deleted' })
      changedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

      const changedPaths = changedFiles.map((c) => c.path)
      const trustedHits = changedPaths.filter((p) => isRootTrustedPath(p))
      if (trustedHits.length > 0) {
        throw new UpdaterError(422, 'root_trusted_path', '检测到 Root 信任闭包文件变更，禁止在线更新，请走 SSH 部署', { paths: trustedHits })
      }

      const skippedProtectedSet = new Set(), stagedProtectedSet = new Set()
      for (const entry of streamed.protectedEntries) {
        stagedProtectedSet.add(entry.path)
        if (basename(entry.path).startsWith('.env') || !existsSync(join(optDir, entry.path))) { skippedProtectedSet.add(entry.path); continue }
        try { const optSt = lstatSync(join(optDir, entry.path)); if (!optSt.isFile() || sha256Hex(readFileSync(join(optDir, entry.path))) !== entry.sha256) skippedProtectedSet.add(entry.path) }
        catch { skippedProtectedSet.add(entry.path) }
      }
      for (const optDeployPath of scanOptHostDeployPaths(optDir)) if (!stagedProtectedSet.has(optDeployPath)) skippedProtectedSet.add(optDeployPath)
      const skippedProtectedPaths = [...skippedProtectedSet].sort()
      const requiresHostDeployPaths = skippedProtectedPaths.filter((p) => isHostDeployPath(p))

      const sensitiveAreas = detectSensitiveAreas(changedPaths)
      const acpChanged = sensitiveAreas.includes('acp')
      const migrationChanged = sensitiveAreas.includes('db_migration')
      const desktopDaemonChanged = sensitiveAreas.includes('desktop_daemon')
      const webChanged = changedPaths.some((p) => p.startsWith('apps/web/') || p.startsWith('packages/protocol/') || ALLOWED_TOP_LEVEL_FILES.has(p))
      const serverChanged = changedPaths.some((p) => p.startsWith('apps/server/') || p.startsWith('packages/protocol/') || ALLOWED_TOP_LEVEL_FILES.has(p))
      const currentRelease = readJsonSafe(releaseJsonPath)
      const baseTreeSha256 = computeTreeSha256([...currentOpt.files.values()])
      const driftWarning = Boolean(currentRelease?.treeSha256 && currentRelease.treeSha256 !== baseTreeSha256)
      const createdAtMs = now()
      const expiresAtMs = createdAtMs + stageTtlMs
      const stageMeta = {
        stageId, createdAtMs, expiresAtMs, sourceDir: validated.sourceDir, gitInfo: streamed.gitInfo,
        baseTreeSha256, treeSha256: streamed.treeSha256, totalBytes: streamed.totalBytes, files: streamed.files, changedFiles,
        webChanged, serverChanged, migrationChanged, desktopDaemonChanged, acpChanged, sensitiveAreas,
        skippedProtectedPaths, requiresHostDeployPaths, driftWarning,
      }
      writeJsonAtomic(join(stagingDir, `${stageId}.json`), stageMeta)
      cleanupExpiredStages()
      const { files: _files, totalBytes: _tb, createdAtMs: _c, ...response } = stageMeta
      return response
    } catch (error) { clearStaging(stageId); throw error }
  }

  async function applyAllowedFilesToOpt(sourceFilesDir, targetManifestFiles) {
    const currentOpt = scanOptAllowedTree(optDir)
    const wanted = new Set(targetManifestFiles.map((f) => f.path))
    for (const [relPath] of currentOpt.files) if (!wanted.has(relPath)) rmSync(join(optDir, relPath), { force: true })
    for (const f of targetManifestFiles) {
      const dst = join(optDir, f.path)
      const relDir = dirname(f.path)
      if (relDir && relDir !== '.') {
        let cur = optDir
        for (const seg of relDir.split('/')) { cur = join(cur, seg); if (!existsSync(cur)) { mkdirSync(cur, { mode: 0o755 }); chmodSync(cur, 0o755) } }
      }
      const tmp = `${dst}.${randomUUID()}.tmp`
      const mode = ((f.mode ?? 0o644) & 0o755) | 0o644
      writeFileSync(tmp, readFileSync(join(sourceFilesDir, f.path)), { mode })
      chmodSync(tmp, mode)
      renameSync(tmp, dst)
    }
    await deps.setOptPermissions?.(optDir)
  }

  async function swapWebDistAtomic(newDistDir) {
    if (!existsSync(newDistDir)) return
    const webDir = join(optDir, 'apps/web')
    const liveDist = join(webDir, 'dist')
    mkdirSync(webDir, { recursive: true, mode: 0o755 })
    const stagedNext = join(webDir, `.dist.next.${randomUUID()}`)
    const stagedPrev = join(webDir, `.dist.prev.${randomUUID()}`)
    copyRegularTree(newDistDir, stagedNext)
    await deps.setOptPermissions?.(stagedNext)
    try {
      if (existsSync(liveDist)) renameSync(liveDist, stagedPrev)
      renameSync(stagedNext, liveDist)
      rmSync(stagedPrev, { recursive: true, force: true })
      await deps.restoreWebContext?.(liveDist)
    } catch (error) {
      if (!existsSync(liveDist) && existsSync(stagedPrev)) { try { renameSync(stagedPrev, liveDist) } catch { /* ignore */ } }
      rmSync(stagedNext, { recursive: true, force: true })
      throw error
    }
  }

  async function applyBackupToOpt(backupMeta, markRestorePending = false) {
    const filesMap = scanOptAllowedTree(backupMeta.filesDir).files
    await applyAllowedFilesToOpt(backupMeta.filesDir, [...filesMap.values()])
    if (backupMeta.hasDist && existsSync(backupMeta.distDir)) await swapWebDistAtomic(backupMeta.distDir)
    else if (!backupMeta.hasDist) rmSync(join(optDir, 'apps/web/dist'), { recursive: true, force: true })
    if (backupMeta.previousRelease) writeJsonAtomic(releaseJsonPath, backupMeta.previousRelease)
    else rmSync(releaseJsonPath, { force: true })
    if (backupMeta.migrationChanged && backupMeta.dbBackupPath && existsSync(backupMeta.dbBackupPath)) {
      await deps.sqliteBackup.restore(backupMeta.dbBackupPath, dbPath, { markRestorePending })
    }
  }

  async function stopServices(flags) {
    await deps.systemctl.stop(['hachimi-gw.service', 'hachimi-agent.service', 'hachimi-agent.socket'])
    let routerWasActive = false
    if (flags.serverChanged && (await deps.systemctl.isActive('hachimi-router.service'))) {
      routerWasActive = true
      await deps.systemctl.stop(['hachimi-router.service'])
    }
    let desktopWasActive = false
    if (flags.desktopDaemonChanged && (await deps.systemctl.isActive('hachimi-desktop.service'))) {
      desktopWasActive = true
      await deps.systemctl.stop(['hachimi-desktop.service'])
    }
    return { routerWasActive, desktopWasActive }
  }

  async function startServices(flags, stoppedState) {
    await deps.systemctl.restart(['hachimi-agent.socket'])
    await deps.systemctl.restart(['hachimi-agent.service'])
    await deps.systemctl.restart(['hachimi-gw.service'])
    if (stoppedState?.routerWasActive || (flags.serverChanged && (await deps.systemctl.isEnabled?.('hachimi-router.service')))) {
      await deps.systemctl.restart(['hachimi-router.service'])
    }
    if (stoppedState?.desktopWasActive || (flags.desktopDaemonChanged && (await deps.systemctl.isEnabled?.('hachimi-desktop.service')))) {
      await deps.systemctl.restart(['hachimi-desktop.service'])
    }
  }

  async function verifyHealthGate(flags) {
    const startDeadline = now() + startupHealthTimeoutMs
    let baseline = null
    while (true) {
      const ok = await deps.healthCheck.checkGateway().catch(() => false)
      const gwInfo = await deps.systemctl.showService('hachimi-gw.service').catch(() => null)
      const agentInfo = await deps.systemctl.showService('hachimi-agent.service').catch(() => null)
      if (ok && gwInfo?.activeState === 'active' && agentInfo?.activeState === 'active') { baseline = { gwInfo, agentInfo }; break }
      if (now() >= startDeadline) throw new Error('startup_health_timeout')
      await sleep(Math.min(stabilityPollMs, Math.max(50, startDeadline - now())))
    }
    const windowEnd = now() + stabilityWindowMs
    while (now() < windowEnd) {
      await sleep(Math.min(stabilityPollMs, Math.max(10, windowEnd - now())))
      const ok = await deps.healthCheck.checkGateway().catch(() => false)
      const gwInfo = await deps.systemctl.showService('hachimi-gw.service').catch(() => null)
      const agentInfo = await deps.systemctl.showService('hachimi-agent.service').catch(() => null)
      if (
        !ok || gwInfo?.activeState !== 'active' || agentInfo?.activeState !== 'active'
        || gwInfo.nRestarts !== baseline.gwInfo.nRestarts || gwInfo.activeEnterTimestampMonotonic !== baseline.gwInfo.activeEnterTimestampMonotonic
        || agentInfo.nRestarts !== baseline.agentInfo.nRestarts || agentInfo.activeEnterTimestampMonotonic !== baseline.agentInfo.activeEnterTimestampMonotonic
      ) throw new Error('stability_window_crash')
    }
    if (flags.webChanged && !(await deps.healthCheck.checkCaddyRoot().catch(() => false))) throw new Error('caddy_root_check_failed')
    if (flags.acpChanged) await deps.systemctl.start(['hachimi-worker-smoke.service'])
  }

  async function restoreFromBackupMeta(backupMeta, flags) {
    const stoppedState = await stopServices(flags)
    await applyBackupToOpt(backupMeta)
    await startServices(flags, stoppedState)
    await verifyHealthGate(flags)
  }

  async function runBuildPhase(job, stageMeta) {
    const stageFilesDir = join(stagingDir, stageMeta.stageId, 'files')
    const jobWorkDir = join(jobsDir, job.id)
    mkdirSync(jobWorkDir, { recursive: true, mode: 0o700 })
    try {
      if (stageMeta.webChanged) {
        const outDistDir = join(jobWorkDir, 'dist')
        await deps.builder.buildWeb({ stageFilesDir, optDir, outDistDir, jobId: job.id })
        validateOutputTreeNoSymlinks(outDistDir)
        job.hasBuiltDist = true
      }
      if (stageMeta.serverChanged) await deps.builder.typecheckServer({ stageFilesDir, optDir, jobId: job.id })
      job.state = 'ready'
      job.readyAtMs = now()
      job.updatedAtMs = job.readyAtMs
      saveJob(job)
      armReadyTimeout(job, stageMeta.stageId)
    } catch (error) {
      finishJob(job, 'failed', error instanceof Error ? error.message : String(error))
      clearStaging(stageMeta.stageId, true)
      releaseLock()
    }
  }

  function pruneOldBackups(keepBackupDir, keepDbBackupPath) {
    const keepDir = keepBackupDir ? resolve(keepBackupDir) : null
    const keepDb = keepDbBackupPath ? resolve(keepDbBackupPath) : null
    try { for (const name of readdirSync(backupsDir)) { const p = resolve(backupsDir, name); if (p !== keepDir) rmSync(p, { recursive: true, force: true }) } } catch { /* ignore */ }
    try { for (const name of readdirSync(dbBackupsDir)) { const p = resolve(dbBackupsDir, name); if (p !== keepDb) rmSync(p, { force: true }) } } catch { /* ignore */ }
  }

  async function executeSwitchAndVerify(job) {
    if (commitDelayMs > 0) await sleep(commitDelayMs)
    if (deps.canCommit && !(await deps.canCommit(job).catch(() => false))) {
      job.state = 'ready'; job.updatedAtMs = now(); saveJob(job); rmSync(journalPath, { force: true }); armReadyTimeout(job, job.stageId); return
    }
    const backupDir = join(backupsDir, job.id), backupFilesDir = join(backupDir, 'files'), backupDistDir = join(backupDir, 'dist')
    const dbBackupPath = join(dbBackupsDir, `${job.id}.sqlite`), flags = extractFlags(job)
    let backupMeta = null, stoppedState = null
    try {
      const preStageMeta = job.kind === 'apply' ? readJsonSafe(join(stagingDir, `${job.stageId}.json`)) : null
      if (job.kind === 'apply' && (!preStageMeta || !existsSync(join(stagingDir, job.stageId, 'files')))) throw new Error('stage_missing_during_commit')
      stoppedState = await stopServices(flags)
      const currentOpt = scanOptAllowedTree(optDir)
      if (job.kind === 'apply' && job.baseTreeSha256 && computeTreeSha256([...currentOpt.files.values()]) !== job.baseTreeSha256) {
        throw new Error('base_tree_changed')
      }
      mkdirSync(backupFilesDir, { recursive: true, mode: 0o700 })
      for (const [relPath] of currentOpt.files) {
        const src = join(optDir, relPath), dst = join(backupFilesDir, relPath)
        mkdirSync(dirname(dst), { recursive: true, mode: 0o755 })
        writeFileSync(dst, readFileSync(src), { mode: lstatSync(src).mode & 0o777 })
      }
      const liveDist = join(optDir, 'apps/web/dist')
      const hasDist = existsSync(liveDist) ? (copyRegularTree(liveDist, backupDistDir), true) : false
      const previousRelease = readJsonSafe(releaseJsonPath)
      if (flags.migrationChanged) await deps.sqliteBackup.backup(dbPath, dbBackupPath)
      backupMeta = {
        jobId: job.id, backupDir, filesDir: backupFilesDir, distDir: backupDistDir, hasDist,
        previousRelease, ...flags, dbBackupPath: flags.migrationChanged ? dbBackupPath : null, createdAtMs: now(),
      }
      writeJsonAtomic(join(backupDir, 'meta.json'), backupMeta)
      if (job.kind === 'rollback') await applyBackupToOpt(job.rollbackBackupMeta, true)
      else {
        const stageMeta = readJsonSafe(join(stagingDir, `${job.stageId}.json`))
        if (!stageMeta) throw new Error('stage_missing_during_commit')
        await applyAllowedFilesToOpt(join(stagingDir, job.stageId, 'files'), stageMeta.files)
        if (flags.webChanged && job.hasBuiltDist) await swapWebDistAtomic(join(jobsDir, job.id, 'dist'))
        writeJsonAtomic(releaseJsonPath, {
          jobId: job.id, source: 'online', commit: stageMeta.gitInfo?.commit ?? null,
          branch: stageMeta.gitInfo?.branch ?? null, treeSha256: stageMeta.treeSha256, deployedAtMs: now(),
        })
      }
      await startServices(flags, stoppedState)
      job.state = 'verifying'; job.updatedAtMs = now(); saveJob(job)
      writeJsonAtomic(journalPath, { jobId: job.id, kind: job.kind, state: 'verifying', backupMetaPath: join(backupDir, 'meta.json'), flags })
      await verifyHealthGate(flags)
      if (job.kind === 'apply') {
        writeJsonAtomic(rollbackTargetPath, { ...backupMeta, deployedTreeSha256: job.treeSha256 })
        pruneOldBackups(backupMeta.backupDir, backupMeta.dbBackupPath)
      } else {
        rmSync(rollbackTargetPath, { force: true })
        pruneOldBackups(null, null)
      }
      rmSync(journalPath, { force: true })
      finishJob(job, 'succeeded')
    } catch (error) {
      const failureReason = error instanceof Error ? error.message : String(error)
      const logs = await deps.readLogs?.().catch(() => null)
      if (backupMeta) {
        try {
          await restoreFromBackupMeta(backupMeta, flags)
          rmSync(journalPath, { force: true })
          finishJob(job, 'rolled_back', failureReason, logs ?? null)
        } catch (rollbackError) {
          finishJob(job, 'rollback_failed', `${failureReason}; rollback_error=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`, logs ?? null)
        }
      } else {
        if (stoppedState) await startServices(flags, stoppedState).catch(() => undefined)
        rmSync(backupDir, { recursive: true, force: true })
        rmSync(dbBackupPath, { force: true })
        rmSync(journalPath, { force: true })
        finishJob(job, 'failed', failureReason, logs ?? null)
      }
    } finally {
      if (job.stageId) clearStaging(job.stageId, true)
      rmSync(join(jobsDir, job.id), { recursive: true, force: true })
      releaseLock()
    }
  }

  function apply({ stageId, sessionId, turnId, summary }) {
    cleanupExpiredStages()
    if (!validateId(stageId)) throw new UpdaterError(400, 'invalid_stage_id', 'stageId 无效')
    const stageMeta = readJsonSafe(join(stagingDir, `${stageId}.json`))
    if (!stageMeta) throw new UpdaterError(404, 'stage_not_found', '暂存快照不存在或已失效')
    if (stageMeta.expiresAtMs <= now()) { clearStaging(stageId); throw new UpdaterError(410, 'stage_expired', '暂存快照已过期，请重新发起') }
    if (activeJobId !== null) throw new UpdaterError(409, 'updater_busy', '已有更新任务正在执行', { activeJobId })
    if (stageMeta.baseTreeSha256 && computeTreeSha256([...scanOptAllowedTree(optDir).files.values()]) !== stageMeta.baseTreeSha256) {
      clearStaging(stageId)
      throw new UpdaterError(409, 'base_tree_changed', '审批期间线上版本已变更，请重新发起暂存与审批')
    }
    const t = now()
    const job = {
      id: randomUUID(), kind: 'apply', state: 'building', stageId, baseTreeSha256: stageMeta.baseTreeSha256 ?? null,
      sessionId: typeof sessionId === 'string' ? sessionId : null, turnId: typeof turnId === 'string' ? turnId : null,
      summary: typeof summary === 'string' ? summary : null, sourceDir: stageMeta.sourceDir, gitInfo: stageMeta.gitInfo,
      treeSha256: stageMeta.treeSha256, changedFiles: stageMeta.changedFiles, ...extractFlags(stageMeta),
      sensitiveAreas: stageMeta.sensitiveAreas, requiresHostDeployPaths: Array.isArray(stageMeta.requiresHostDeployPaths) ? stageMeta.requiresHostDeployPaths : [],
      acked: false, createdAtMs: t, updatedAtMs: t,
    }
    activeJobId = job.id; activeStageId = stageId
    saveJob(job)
    trackWork(runBuildPhase(job, stageMeta))
    return { jobId: job.id, state: 'building' }
  }

  function rollback({ sessionId, turnId, summary, expectedJobId }) {
    if (activeJobId !== null) throw new UpdaterError(409, 'updater_busy', '已有更新任务正在执行', { activeJobId })
    const { target, currentRelease } = getRollbackStatus()
    if (!target) throw new UpdaterError(404, 'rollback_unavailable', '当前没有可回滚的历史版本')
    if (expectedJobId && target.jobId !== expectedJobId) {
      throw new UpdaterError(409, 'rollback_target_changed', '审批期间回滚目标已变化，请重新确认后再回滚')
    }
    if (!currentRelease || currentRelease.source !== 'online' || !currentRelease.treeSha256 || currentRelease.treeSha256 !== target.deployedTreeSha256) {
      throw new UpdaterError(409, 'rollback_target_stale', '当前版本已由 SSH 变更，在线回滚目标已失效')
    }
    const t = now()
    const job = {
      id: randomUUID(), kind: 'rollback', state: 'ready', stageId: null,
      sessionId: typeof sessionId === 'string' ? sessionId : null, turnId: typeof turnId === 'string' ? turnId : null,
      summary: typeof summary === 'string' ? summary : null,
      gitInfo: { commit: target.previousRelease?.commit ?? null, branch: target.previousRelease?.branch ?? null },
      treeSha256: target.previousRelease?.treeSha256 ?? null, ...extractFlags(target),
      rollbackBackupMeta: target, acked: false, createdAtMs: t, readyAtMs: t, updatedAtMs: t,
    }
    activeJobId = job.id; activeStageId = null
    saveJob(job)
    armReadyTimeout(job, null)
    return { jobId: job.id, state: 'ready' }
  }

  function commit(jobId) {
    const job = loadJob(jobId)
    if (!job) throw new UpdaterError(404, 'job_not_found', '更新任务不存在')
    if (job.state !== 'ready') throw new UpdaterError(409, 'job_not_ready', `任务当前状态为 ${job.state}，无法提交`, { state: job.state })
    if (readyTimer) { clearTimeout(readyTimer); readyTimer = null }
    job.state = 'switching'
    job.updatedAtMs = now()
    saveJob(job)
    writeJsonAtomic(journalPath, {
      jobId: job.id, kind: job.kind, state: 'switching', backupMetaPath: join(backupsDir, job.id, 'meta.json'), flags: extractFlags(job),
    })
    trackWork(executeSwitchAndVerify(job))
    return { jobId: job.id, state: 'switching' }
  }

  function listUnackedJobs() {
    const terminal = new Set(['succeeded', 'failed', 'rolled_back', 'rollback_failed'])
    return listAllJobs().filter((job) => terminal.has(job.state) && !job.acked)
  }

  function ackJob(jobId) {
    const job = loadJob(jobId)
    if (!job) throw new UpdaterError(404, 'job_not_found', '更新任务不存在')
    job.acked = true
    job.ackedAtMs = now()
    job.updatedAtMs = job.ackedAtMs
    saveJob(job)
    return job
  }

  async function recover({ boot = false } = {}) {
    let recoveredJob = null
    const journal = readJsonSafe(journalPath)
    if (journal && (journal.state === 'switching' || journal.state === 'verifying')) {
      const job = loadJob(journal.jobId) ?? { id: journal.jobId, kind: journal.kind ?? 'apply', state: journal.state, acked: false, createdAtMs: now() }
      const backupMeta = journal.backupMetaPath ? readJsonSafe(journal.backupMetaPath) : null
      const flags = journal.flags ?? extractFlags(backupMeta)
      if (backupMeta) {
        try {
          if (boot) await applyBackupToOpt(backupMeta)
          else await restoreFromBackupMeta(backupMeta, flags)
          rmSync(journalPath, { force: true })
          finishJob(job, 'rolled_back', 'recovered_from_interrupted_update')
        } catch (error) { finishJob(job, 'rollback_failed', `recover_failed: ${error instanceof Error ? error.message : String(error)}`) }
      } else {
        rmSync(journalPath, { force: true })
        finishJob(job, 'failed', 'interrupted_before_backup')
      }
      recoveredJob = job
    }
    for (const job of listAllJobs()) {
      if ((job.state === 'building' || job.state === 'ready' || job.state === 'switching' || job.state === 'verifying') && recoveredJob?.id !== job.id) {
        finishJob(job, 'failed', 'updater_restarted')
      }
    }
    releaseLock()
    return recoveredJob
  }

  async function manualRollbackCli() {
    const target = readJsonSafe(rollbackTargetPath)
    if (!target?.backupDir || !existsSync(target.backupDir)) throw new UpdaterError(404, 'rollback_unavailable', '未找到可回滚备份')
    await restoreFromBackupMeta(target, extractFlags(target))
    rmSync(rollbackTargetPath, { force: true })
    return { ok: true, restoredJobId: target.jobId }
  }

  return {
    getStatus, stage, deleteStage: clearStaging, apply, rollback, commit, getJob: loadJob,
    listUnackedJobs, ackJob, recover, manualRollbackCli,
    waitIdle: () => Promise.allSettled([...inFlightTasks]),
    isBusy: () => activeJobId !== null || inFlightTasks.size > 0,
  }
}

export function createUpdaterServer(deps) {
  const controller = createUpdaterController(deps)
  let onActivity = deps.onActivity

  const reqRoute = async (method, pathname, url, req) => {
    if (method === 'GET' && pathname === '/status') return [200, await controller.getStatus()]
    if (method === 'POST' && pathname === '/stage') return [200, await controller.stage(await readJsonBody(req))]
    const stageMatch = /^\/stage\/([^/]+)$/u.exec(pathname)
    if (method === 'DELETE' && stageMatch?.[1]) return [200, { deleted: controller.deleteStage(decodeURIComponent(stageMatch[1])) }]
    if (method === 'POST' && pathname === '/apply') return [202, controller.apply(await readJsonBody(req))]
    if (method === 'POST' && pathname === '/rollback') return [202, controller.rollback(await readJsonBody(req))]
    if (method === 'GET' && pathname === '/jobs') return url.searchParams.get('unacked') === '1' ? [200, { jobs: controller.listUnackedJobs() }] : [400, { error: 'missing_unacked_filter' }]
    const commitMatch = /^\/jobs\/([^/]+)\/commit$/u.exec(pathname)
    if (method === 'POST' && commitMatch?.[1]) return [202, controller.commit(decodeURIComponent(commitMatch[1]))]
    const ackMatch = /^\/jobs\/([^/]+)\/ack$/u.exec(pathname)
    if (method === 'POST' && ackMatch?.[1]) return [200, { ok: true, job: controller.ackJob(decodeURIComponent(ackMatch[1])) }]
    const jobMatch = /^\/jobs\/([^/]+)$/u.exec(pathname)
    if (method === 'GET' && jobMatch?.[1]) { const job = controller.getJob(decodeURIComponent(jobMatch[1])); return job ? [200, job] : [404, { error: 'job_not_found' }] }
    return [404, { error: 'not_found' }]
  }
  const server = createServer((req, res) => {
    onActivity?.()
    const url = new URL(req.url ?? '/', 'http://localhost')
    void reqRoute(req.method ?? 'GET', url.pathname, url, req).then(([status, data]) => sendHttpJson(res, status, data)).catch((error) => {
      if (res.destroyed) return
      if (error instanceof UpdaterError) return sendHttpJson(res, error.status, { error: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) })
      return sendHttpJson(res, 500, { error: 'internal_error', message: error instanceof Error ? error.message : String(error) })
    })
  })
  return { server, controller, setOnActivity(fn) { onActivity = fn } }
}
