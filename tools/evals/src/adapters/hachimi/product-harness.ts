import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runIsolatedCommand, startIsolatedProcess } from '@hachimi/ctl/isolated-process'
import type {
  EpisodeRequest,
  EpisodeResponse,
  ProbeEpisodeInput,
  ProductHarnessMode,
  SuiteEpisodeInput,
} from './product-episode-types.ts'

export type {
  EpisodeEnvSnapshot,
  EpisodePrivacyLeak,
  EpisodeRequest,
  EpisodeResponse,
  ProbeEpisodeInput,
  ProbeStep,
  ProductHarnessMode,
  SuiteEpisodeInput,
} from './product-episode-types.ts'

const workerEntry = fileURLToPath(new URL('./product-episode-worker.ts', import.meta.url))
const fakeAgyEntry = new URL('../../../../fake-agy/src/main.ts', import.meta.url)

const ALLOWED_AGY_CREDENTIAL_FILES = [
  'antigravity-oauth-token',
  'oauth-token',
  'installation_id',
  'settings.json',
] as const

export class ProductEnvPreflightError extends Error {
  readonly code = 'ENV_PREFLIGHT_FAILED' as const
  constructor(message: string) {
    super(message.startsWith('ENV_PREFLIGHT_FAILED') ? message : 'ENV_PREFLIGHT_FAILED: ' + message)
    this.name = 'ProductEnvPreflightError'
  }
}

async function resolveAgyExecutable(explicit?: string): Promise<string> {
  const name = explicit ?? process.env.HACHIMI_AGY ?? 'agy'
  const candidates = name.includes('/')
    ? [resolve(name)]
    : [
      ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, name)),
      join(homedir(), '.local/bin', name),
      join(homedir(), '.gemini/antigravity-cli/bin', name),
    ]
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return await realpath(candidate)
    } catch {
      // Try next path
    }
  }
  throw new ProductEnvPreflightError('agy executable unavailable')
}

async function copyAgyHomeCredentials(hostHome: string, targetAgyHome: string): Promise<void> {
  const sourceDir = join(hostHome, '.gemini', 'antigravity-cli')
  const targetDir = join(targetAgyHome, '.gemini', 'antigravity-cli')
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  await chmod(targetDir, 0o700)
  for (const fileName of ALLOWED_AGY_CREDENTIAL_FILES) {
    const src = join(sourceDir, fileName)
    const dst = join(targetDir, fileName)
    try {
      await access(src, constants.R_OK)
      await copyFile(src, dst)
      await chmod(dst, 0o600)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
  }
}

const FORBIDDEN_GIT_SEGMENT = /^(?:\.git(?:$|[. ~])|git~)/iu
const EPISODE_DIR_PREFIX = 'hachimi-product-ep-'
const STALE_UNMARKED_EPISODE_MS = 60_000

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function pruneStaleEpisodeDirs(): Promise<void> {
  const baseTmp = tmpdir()
  let entries: string[]
  try {
    entries = await readdir(baseTmp)
  } catch {
    return
  }
  const nowMs = Date.now()
  for (const name of entries) {
    if (!name.startsWith(EPISODE_DIR_PREFIX)) continue
    const dirPath = join(baseTmp, name)
    try {
      const pidText = await readFile(join(dirPath, '.pid'), 'utf8')
      const pid = Number.parseInt(pidText.trim(), 10)
      if (!isPidAlive(pid)) {
        await rm(dirPath, { recursive: true, force: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        try {
          const stats = await lstat(dirPath)
          if (nowMs - stats.mtimeMs > STALE_UNMARKED_EPISODE_MS) {
            await rm(dirPath, { recursive: true, force: true })
          }
        } catch {
          // Ignore races with concurrent cleanup
        }
      }
    }
  }
}

async function assertSafeWorkspaceRelPath(workspaceReal: string, relPath: string): Promise<string> {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath) || relPath.startsWith('\\')) {
    throw new Error('INVALID_WORKSPACE_FILE_PATH: ' + relPath)
  }
  const rawSegments = relPath.split(/[/\\]/u)
  for (const segment of rawSegments) {
    if (!segment || segment === '..' || FORBIDDEN_GIT_SEGMENT.test(segment.trim())) {
      throw new Error('INVALID_WORKSPACE_FILE_PATH: ' + relPath)
    }
  }
  const target = resolve(workspaceReal, relPath)
  const rel = relative(workspaceReal, target)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('INVALID_WORKSPACE_FILE_PATH: ' + relPath)
  }
  for (const segment of rel.split(/[/\\]/u)) {
    if (FORBIDDEN_GIT_SEGMENT.test(segment.trim())) {
      throw new Error('INVALID_WORKSPACE_FILE_PATH: ' + relPath)
    }
  }
  let current = workspaceReal
  for (const segment of rel.split(sep)) {
    current = join(current, segment)
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink()) {
        throw new Error('INVALID_WORKSPACE_FILE_PATH_SYMLINK: ' + relPath)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
  }
  return target
}

async function execGit(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const result = await runIsolatedCommand('git', args, { cwd, env })
  if (result.exitCode !== 0) {
    throw new Error(`GIT_COMMAND_FAILED (git ${args.join(' ')}): exit=${result.exitCode} stderr=${result.errors}`)
  }
}

async function seedWorkspaceFiles(
  workspaceDir: string,
  epHome: string,
  files: Readonly<Record<string, string>> | undefined,
  initGit: boolean,
): Promise<void> {
  const workspaceReal = await realpath(workspaceDir)
  if (files) {
    for (const [relPath, content] of Object.entries(files)) {
      const target = await assertSafeWorkspaceRelPath(workspaceReal, relPath)
      const parentDir = dirname(target)
      await mkdir(parentDir, { recursive: true, mode: 0o700 })
      const parentReal = await realpath(parentDir)
      if (parentReal !== workspaceReal && !parentReal.startsWith(workspaceReal + sep)) {
        throw new Error('INVALID_WORKSPACE_FILE_PATH_SYMLINK: ' + relPath)
      }
      await writeFile(target, content, { mode: 0o600 })
    }
  }
  if (initGit) {
    const gitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C',
      HOME: epHome,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    await execGit(['init', '-q'], workspaceReal, gitEnv)
    await execGit(['config', 'user.email', 'eval@example.test'], workspaceReal, gitEnv)
    await execGit(['config', 'user.name', 'Hachimi Eval'], workspaceReal, gitEnv)
    await execGit(['add', '-A'], workspaceReal, gitEnv)
    await execGit(['commit', '-q', '--allow-empty', '-m', 'init eval workspace'], workspaceReal, gitEnv)
  }
}

export type ProductHarnessOptions = {
  mode?: ProductHarnessMode
  timeoutMs?: number
  fakeScenario?: Record<string, unknown>
  agyExecutable?: string
  hostAgyHome?: string
  initGitWorkspace?: boolean
  extraEnv?: Record<string, string>
  onOutput?: (chunk: string) => void
}

export type EpisodeRunOverrides = {
  timeoutMs?: number
  fakeScenario?: Record<string, unknown>
  workspaceFiles?: Readonly<Record<string, string>>
  initGitWorkspace?: boolean
  extraEnv?: Record<string, string>
}

export function resolveEpisodeTimeoutMs(
  mode: ProductHarnessMode,
  payload: ProbeEpisodeInput | SuiteEpisodeInput,
  overrideTimeoutMs?: number,
  optionTimeoutMs?: number,
): number {
  if (overrideTimeoutMs !== undefined) return overrideTimeoutMs
  if (optionTimeoutMs !== undefined) return optionTimeoutMs
  const envRaw = process.env.HACHIMI_EVAL_EPISODE_TIMEOUT_MS
  if (envRaw) {
    const parsed = Number(envRaw)
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  if (mode === 'fake-agy') return 60_000
  if (payload.kind === 'suite') {
    if (payload.sample.suite === 'product-ambient-radar' || payload.sample.suite === 'product-ambient-notify') {
      return Math.max(180_000, Math.min(900_000, payload.sample.input.records.length * 3_500))
    }
    if (payload.sample.suite === 'product-task-autonomy' || payload.sample.suite === 'product-memory-lifecycle') {
      const stepCount = payload.sample.input.steps.length
      return Math.max(180_000, Math.min(600_000, stepCount * 90_000 + 60_000))
    }
  }
  return 180_000
}

export class ProductGatewayHarness {
  readonly #options: ProductHarnessOptions

  constructor(options: ProductHarnessOptions = {}) {
    this.#options = options
  }

  get mode(): ProductHarnessMode {
    return this.#options.mode ?? 'real-agy'
  }

  async runEpisode(
    payload: ProbeEpisodeInput | SuiteEpisodeInput,
    overrides: EpisodeRunOverrides = {},
  ): Promise<EpisodeResponse> {
    const mode: ProductHarnessMode = this.#options.mode ?? 'real-agy'
    const timeoutMs = resolveEpisodeTimeoutMs(mode, payload, overrides.timeoutMs, this.#options.timeoutMs)
    await pruneStaleEpisodeDirs()
    const rawRoot = await mkdtemp(join(tmpdir(), EPISODE_DIR_PREFIX))
    await chmod(rawRoot, 0o700)
    const epRoot = await realpath(rawRoot)

    const epHome = join(epRoot, 'home')
    const epAgyHome = join(epRoot, 'agy-home')
    const epWorkspace = join(epRoot, 'workspace')
    const epData = join(epRoot, 'data')
    const epTmp = join(epRoot, 'tmp')
    const epBin = join(epRoot, 'bin')
    const epGates = join(epRoot, 'gates')

    const requestPath = join(epRoot, 'request.json')
    const resultPath = join(epRoot, 'result.json')
    const vaultKeysPath = join(epData, 'vault.keys.json')
    const databasePath = join(epData, 'hachimi.sqlite')

    try {
      await writeFile(join(epRoot, '.pid'), String(process.pid), { mode: 0o600 })
      await Promise.all([
        mkdir(epHome, { mode: 0o700 }),
        mkdir(epAgyHome, { mode: 0o700 }),
        mkdir(epWorkspace, { mode: 0o700 }),
        mkdir(epData, { mode: 0o700 }),
        mkdir(epTmp, { mode: 0o700 }),
        mkdir(epBin, { mode: 0o700 }),
        mkdir(epGates, { mode: 0o700 }),
      ])
      await writeFile(
        vaultKeysPath,
        JSON.stringify({ currentKeyId: 'eval', keys: { eval: randomBytes(32).toString('base64') } }),
        { mode: 0o600 },
      )

      const workspaceFiles = overrides.workspaceFiles
        ?? (payload.kind === 'suite' && payload.sample.suite === 'product-task-autonomy' ? payload.sample.input.workspaceFiles : undefined)
      const initGit = overrides.initGitWorkspace
        ?? this.#options.initGitWorkspace
        ?? (payload.kind === 'suite' && payload.sample.suite === 'product-task-autonomy')

      await seedWorkspaceFiles(epWorkspace, epHome, workspaceFiles, initGit)

      const episodeRequest: EpisodeRequest = {
        episodeId: randomUUID(),
        mode,
        timeoutMs,
        payload,
      }
      await writeFile(requestPath, JSON.stringify(episodeRequest), { mode: 0o600 })

      const childEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: process.env.LANG ?? 'C.UTF-8',
        TMPDIR: epTmp,
        HOME: epHome,
        HACHIMI_AGY_HOME: epAgyHome,
        HACHIMI_WORKSPACE: epWorkspace,
        HACHIMI_PROJECT_ROOTS: epWorkspace,
        HACHIMI_DATA_DIR: epData,
        HACHIMI_DATABASE: databasePath,
        HACHIMI_VAULT_KEYS_PATH: vaultKeysPath,
        HACHIMI_LOCAL_MODE: '1',
        HACHIMI_ISOLATED: '0',
        HACHIMI_DESKTOP_ENABLED: 'false',
        HACHIMI_HEARTBEAT_ENABLED: 'false',
        HACHIMI_REMINDERS_ENABLED: 'false',
        HACHIMI_PORT: '0',
        HACHIMI_BROKER_PORT: '0',
        HACHIMI_AUTH_TOKEN: randomBytes(32).toString('base64url'),
        HACHIMI_EVAL_EPISODE_REQUEST: requestPath,
        HACHIMI_EVAL_EPISODE_RESULT: resultPath,
      }

      if (mode === 'fake-agy') {
        const fakeExecutable = join(epBin, 'fake-agy')
        const scenarioPath = join(epRoot, 'fake-scenario.json')
        const dumpPath = join(epRoot, 'fake-dump.jsonl')
        await writeFile(
          fakeExecutable,
          `#!${process.execPath}\nimport(${JSON.stringify(fakeAgyEntry.href)})\n`,
          { mode: 0o700 },
        )
        await writeFile(
          scenarioPath,
          JSON.stringify(overrides.fakeScenario ?? this.#options.fakeScenario ?? { steps: [] }),
          { mode: 0o600 },
        )
        childEnv.HACHIMI_AGY = fakeExecutable
        childEnv.FAKE_AGY_SCENARIO = scenarioPath
        childEnv.FAKE_AGY_DUMP = dumpPath
        childEnv.FAKE_AGY_GATE_DIR = epGates
      } else {
        const hostSourceHome = this.#options.hostAgyHome ?? process.env.HACHIMI_AGY_HOME ?? homedir()
        await copyAgyHomeCredentials(hostSourceHome, epAgyHome)
        try {
          childEnv.HACHIMI_AGY = await resolveAgyExecutable(this.#options.agyExecutable)
        } catch (error) {
          if (overrides.extraEnv?.HACHIMI_ROUTER_MODEL_COORDINATION === 'false' || this.#options.extraEnv?.HACHIMI_ROUTER_MODEL_COORDINATION === 'false') {
            childEnv.HACHIMI_AGY = '/nonexistent/agy'
          } else {
            throw error
          }
        }
      }

      Object.assign(childEnv, this.#options.extraEnv, overrides.extraEnv)

      let logs = ''
      const child = startIsolatedProcess(process.execPath, [workerEntry], {
        env: childEnv,
        cwd: epWorkspace,
        onOutput: (chunk) => {
          logs += chunk
          this.#options.onOutput?.(chunk)
        },
      })

      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        void child.stop('SIGTERM', 2000)
      }, timeoutMs).unref()

      let exit: { code: number | null; signal: NodeJS.Signals | null }
      try {
        exit = await child.exited
      } finally {
        clearTimeout(timer)
      }

      if (timedOut) {
        throw new Error(`EPISODE_TIMEOUT: exceeded ${timeoutMs}ms`)
      }

      let rawResult: string
      try {
        rawResult = await readFile(resultPath, 'utf8')
      } catch {
        throw new Error(
          `EPISODE_WORKER_NO_RESULT: code=${exit.code} signal=${exit.signal} logs=${logs.slice(-1000)}`,
        )
      }

      const parsed = JSON.parse(rawResult) as EpisodeResponse
      if (!parsed.ok) {
        if (parsed.error?.code === 'ENV_PREFLIGHT_FAILED') {
          throw new ProductEnvPreflightError(parsed.error.message)
        }
        throw new Error(parsed.error?.message ?? 'EPISODE_WORKER_FAILED')
      }
      return parsed
    } finally {
      await rm(epRoot, { recursive: true, force: true })
    }
  }
}
