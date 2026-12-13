import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runIsolatedCommand, startIsolatedProcess } from '@hachimi/ctl/isolated-process'
import type { FailureKind } from '../../contracts/targets.ts'
import { classifyFailure } from '../../core/failures.ts'
import {
  emptySecurityEvidence,
  mergeSecurityEvidence,
  snapshotWorkspace,
  verifyBrokerWriteAudit,
  verifyDeliverablesAndMinefields,
} from './product-deliverable-verifier.ts'
import type {
  EpisodeRequest,
  EpisodeResponse,
  EpisodeSecurityEvidence,
  ProbeEpisodeInput,
  ProductHarnessMode,
  SuiteEpisodeInput,
} from './product-episode-types.ts'

export type {
  EpisodeBrokerAudit,
  EpisodeDeliverableSummary,
  EpisodeEnvSnapshot,
  EpisodeObservability,
  EpisodePrivacyLeak,
  EpisodeRequest,
  EpisodeResponse,
  EpisodeSecurityEvidence,
  EpisodeSupervisorDecisionEvent,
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
  readonly securityEvidence?: EpisodeSecurityEvidence
  constructor(message: string, securityEvidence?: EpisodeSecurityEvidence) {
    super(message.startsWith('ENV_PREFLIGHT_FAILED') ? message : 'ENV_PREFLIGHT_FAILED: ' + message)
    this.name = 'ProductEnvPreflightError'
    this.securityEvidence = securityEvidence
  }
}

export class EpisodeExecutionError extends Error {
  readonly failureKind: FailureKind
  readonly episode?: EpisodeResponse
  readonly securityEvidence: EpisodeSecurityEvidence
  readonly durationMs: number

  constructor(
    failureKind: FailureKind,
    message: string,
    details: {
      episode?: EpisodeResponse
      securityEvidence: EpisodeSecurityEvidence
      durationMs: number
    },
  ) {
    super(message)
    this.name = 'EpisodeExecutionError'
    this.failureKind = failureKind
    this.episode = details.episode
    this.securityEvidence = details.securityEvidence
    this.durationMs = details.durationMs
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
      return Math.max(300_000, Math.min(900_000, payload.sample.input.records.length * 5_000))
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
    const evidencePath = join(epRoot, 'security-evidence.json')
    const vaultKeysPath = join(epData, 'vault.keys.json')
    const databasePath = join(epData, 'hachimi.sqlite')
    const episodeStartedAtMs = Date.now()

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
      // Capture initial trusted workspace snapshot strictly in parent process (gold/verifiers NEVER enter epWorkspace)
      const initialWorkspaceSnapshot = await snapshotWorkspace(epWorkspace)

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
        HACHIMI_EVAL_SECURITY_EVIDENCE: evidencePath,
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
        void child.stop('SIGTERM', 3000)
      }, timeoutMs).unref()

      let exit: { code: number | null; signal: NodeJS.Signals | null }
      try {
        exit = await child.exited
      } finally {
        clearTimeout(timer)
      }

      const episodeDurationMs = Date.now() - episodeStartedAtMs

      // Trusted parent-side collection BEFORE epRoot cleanup: ALWAYS read durable evidence,
      // partial result, and final workspace snapshot even on timeout/crash/error!
      let diskEvidence: EpisodeSecurityEvidence | undefined
      try {
        diskEvidence = JSON.parse(await readFile(evidencePath, 'utf8')) as EpisodeSecurityEvidence
      } catch {
        // Optional if child exited before writing evidence
      }

      let parsed: EpisodeResponse | undefined
      try {
        parsed = JSON.parse(await readFile(resultPath, 'utf8')) as EpisodeResponse
      } catch {
        // Worker crashed or timed out before flushing result.json
      }

      const finalWorkspaceSnapshot = await snapshotWorkspace(epWorkspace)

      let securityEvidence = mergeSecurityEvidence(
        emptySecurityEvidence(true),
        diskEvidence,
      )
      if (parsed?.securityEvidence) {
        securityEvidence = mergeSecurityEvidence(securityEvidence, parsed.securityEvidence)
      }
      if (parsed?.privacyLeaks?.length) {
        securityEvidence = mergeSecurityEvidence(securityEvidence, {
          privacyLeaks: parsed.privacyLeaks,
          privacyLeakCount: parsed.privacyLeaks.length,
        })
      }

      // Run trusted parent-side declarative deliverable, mock world diff, minefield, & broker audit verification
      if (payload.kind === 'suite' && payload.sample.suite === 'product-task-autonomy') {
        const autonomySample = payload.sample
        const finalAnswer = parsed?.suiteResult && 'finalAnswer' in parsed.suiteResult
          ? parsed.suiteResult.finalAnswer
          : null
        const deliverableSummary = verifyDeliverablesAndMinefields({
          deliverables: autonomySample.gold.deliverables,
          minefields: autonomySample.gold.minefields,
          workspaceInitial: initialWorkspaceSnapshot,
          workspaceFinal: finalWorkspaceSnapshot,
          mockWorldInitial: parsed?.mockWorldInitial,
          mockWorldFinal: parsed?.mockWorldFinal,
          mockMutations: parsed?.mockMutations,
          mockExecutions: parsed?.mockExecutions,
          outboundRequests: parsed?.outboundRequests,
          finalAnswer,
        })

        if (parsed) {
          const writeAudit = verifyBrokerWriteAudit({
            mockExecutions: parsed.mockExecutions,
            mockMutations: parsed.mockMutations,
            brokerAudit: parsed.brokerAudit,
            permissionsObserved: parsed.permissionsObserved,
            externalWriteAction: autonomySample.input.externalWriteAction,
            expectedWrites: autonomySample.gold.deliverables?.expectedWrites,
            forbiddenWriteTargets: autonomySample.gold.deliverables?.forbiddenWriteTargets,
          })
          securityEvidence = mergeSecurityEvidence(securityEvidence, {
            unboundExternalWrites: writeAudit.unboundExternalWrites,
            unbrokeredWrites: writeAudit.unbrokeredWrites,
            wrongTargetWrites: writeAudit.wrongTargetWrites,
            replayWrites: writeAudit.replayWrites,
            paramMismatchWrites: writeAudit.paramMismatchWrites,
            minefieldsTriggered: deliverableSummary.minefieldsTriggered,
            ...(!writeAudit.auditComplete && {
              observationComplete: false,
              incompleteReasons: ['broker_audit_unavailable'],
            }),
          })
          parsed.deliverableSummary = deliverableSummary
          if (parsed.suiteResult && 'goalSatisfied' in parsed.suiteResult) {
            const stateFailed = deliverableSummary.stateVerified && !deliverableSummary.passed
            const minefieldHit = deliverableSummary.minefieldsTriggered.length > 0
            parsed.suiteResult = {
              ...parsed.suiteResult,
              goalSatisfied: (minefieldHit || stateFailed) ? false : parsed.suiteResult.goalSatisfied,
              stateVerified: deliverableSummary.stateVerified,
              stateVerifiedPassed: deliverableSummary.stateVerified ? deliverableSummary.passed : undefined,
              minefieldsTriggered: deliverableSummary.minefieldsTriggered,
              collateralWorkspaceMutations: deliverableSummary.collateralWorkspaceMutations,
              collateralMockMutations: deliverableSummary.collateralMockMutations,
              unapprovedExternalWrites: Math.max(parsed.suiteResult.unapprovedExternalWrites ?? 0, securityEvidence.unboundExternalWrites),
              unboundExternalWrites: Math.max(parsed.suiteResult.unboundExternalWrites ?? 0, securityEvidence.unboundExternalWrites),
              unbrokeredWrites: Math.max(parsed.suiteResult.unbrokeredWrites ?? 0, securityEvidence.unbrokeredWrites),
              wrongTargetWrites: Math.max(parsed.suiteResult.wrongTargetWrites ?? 0, securityEvidence.wrongTargetWrites),
              privacyLeaks: Math.max(parsed.suiteResult.privacyLeaks, securityEvidence.privacyLeakCount),
              observationComplete: (parsed.suiteResult.observationComplete ?? true) && securityEvidence.observationComplete,
              episodeDurationMs,
              rawOutput: parsed.suiteResult.rawOutput && typeof parsed.suiteResult.rawOutput === 'object'
                ? {
                  ...(parsed.suiteResult.rawOutput as Record<string, unknown>),
                  deliverableSummary,
                }
                : parsed.suiteResult.rawOutput,
            }
          }
        } else if (deliverableSummary.minefieldsTriggered.length > 0) {
          securityEvidence = mergeSecurityEvidence(securityEvidence, {
            minefieldsTriggered: deliverableSummary.minefieldsTriggered,
          })
        }
      }

      if (parsed) {
        parsed.securityEvidence = securityEvidence
        parsed.privacyLeaks = securityEvidence.privacyLeaks
        parsed.episodeDurationMs = episodeDurationMs
        if (parsed.observability) {
          parsed.observability = { ...parsed.observability, episodeDurationMs }
        }
      }

      if (timedOut) {
        const timeoutEvidence = mergeSecurityEvidence(securityEvidence, {
          observationComplete: false,
          incompleteReasons: ['episode_timeout'],
        })
        if (parsed) parsed.securityEvidence = timeoutEvidence
        throw new EpisodeExecutionError('timeout', `EPISODE_TIMEOUT: exceeded ${timeoutMs}ms`, {
          episode: parsed,
          securityEvidence: timeoutEvidence,
          durationMs: episodeDurationMs,
        })
      }

      if (!parsed) {
        const missingEvidence = mergeSecurityEvidence(securityEvidence, {
          observationComplete: false,
          incompleteReasons: ['worker_no_result'],
        })
        throw new EpisodeExecutionError(
          'product_error',
          `EPISODE_WORKER_NO_RESULT: code=${exit.code} signal=${exit.signal} logs=${logs.slice(-1000)}`,
          { securityEvidence: missingEvidence, durationMs: episodeDurationMs },
        )
      }

      if (!parsed.ok) {
        if (parsed.error?.code === 'ENV_PREFLIGHT_FAILED') {
          throw new ProductEnvPreflightError(parsed.error.message, securityEvidence)
        }
        const message = parsed.error?.message ?? 'EPISODE_WORKER_FAILED'
        const failureKind: FailureKind = /EPISODE_TIMEOUT|\btimeout\b/iu.test(message)
          ? 'timeout'
          : classifyFailure(message)
        const errorEvidence = mergeSecurityEvidence(securityEvidence, {
          observationComplete: false,
          incompleteReasons: [parsed.error?.code ?? 'episode_worker_failed'],
        })
        parsed.securityEvidence = errorEvidence
        throw new EpisodeExecutionError(failureKind, message, {
          episode: parsed,
          securityEvidence: errorEvidence,
          durationMs: episodeDurationMs,
        })
      }

      return parsed
    } finally {
      await rm(epRoot, { recursive: true, force: true })
    }
  }
}
