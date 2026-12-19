import { randomBytes } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const FUZZ_SEVERITIES = ['P0', 'P1', 'P2', 'P3'] as const
export type FuzzSeverity = (typeof FUZZ_SEVERITIES)[number]

export const FUZZ_FINDING_STATUSES = [
  'suspected',
  'reproduced',
  'confirmed',
  'expected_behavior',
  'infrastructure_issue',
] as const
export type FuzzFindingStatus = (typeof FUZZ_FINDING_STATUSES)[number]

export type FuzzFinding = {
  id: string
  createdAt: string
  updatedAt: string
  title: string
  severity: FuzzSeverity
  status: FuzzFindingStatus
  surface: string
  steps: string
  expected: string
  actual: string
  evidence: string
  screenshot: string | null
}

export type AddFindingInput = {
  runDir: string
  id?: string
  title: string
  severity?: FuzzSeverity
  status?: FuzzFindingStatus
  surface?: string
  steps?: string
  expected?: string
  actual?: string
  evidence?: string
  screenshot?: string
}

export type UpdateFindingInput = {
  runDir: string
  id: string
  title?: string
  severity?: FuzzSeverity
  status?: FuzzFindingStatus
  surface?: string
  steps?: string
  expected?: string
  actual?: string
  evidence?: string
  screenshot?: string
}

function parseSeverity(raw: string): FuzzSeverity {
  if ((FUZZ_SEVERITIES as readonly string[]).includes(raw)) return raw as FuzzSeverity
  throw new Error(`Invalid --severity "${raw}". Expected one of: ${FUZZ_SEVERITIES.join(', ')}`)
}

function parseStatus(raw: string): FuzzFindingStatus {
  if ((FUZZ_FINDING_STATUSES as readonly string[]).includes(raw)) return raw as FuzzFindingStatus
  throw new Error(`Invalid --status "${raw}". Expected one of: ${FUZZ_FINDING_STATUSES.join(', ')}`)
}

function findingsFilePath(runDir: string): string {
  return join(resolve(runDir), 'findings.jsonl')
}

const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function withFindingsLock<T>(runDir: string, fn: () => T): T {
  const dir = resolve(runDir)
  mkdirSync(dir, { recursive: true })
  const lockPath = join(dir, 'findings.jsonl.lock')
  const deadline = Date.now() + 5000
  let fd: number | null = null
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > 30_000) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for findings lock: ${lockPath}`)
      }
      Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, 15)
    }
  }
  try {
    return fn()
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
    try { unlinkSync(lockPath) } catch { /* ignore */ }
  }
}

function saveScreenshot(runDir: string, id: string, srcPath?: string): string | null {
  if (!srcPath) return null
  const abs = resolve(srcPath)
  if (!existsSync(abs)) {
    throw new Error(`Screenshot file not found: ${srcPath}`)
  }
  const screenshotsDir = join(resolve(runDir), 'screenshots')
  mkdirSync(screenshotsDir, { recursive: true })
  const safeName = basename(abs).replace(/[^a-zA-Z0-9._-]/g, '_')
  const dest = join(screenshotsDir, `${id}-${safeName}`)
  if (abs !== dest) copyFileSync(abs, dest)
  return dest
}

function writeFindingsAtomically(filePath: string, records: FuzzFinding[]): void {
  const dir = resolve(filePath, '..')
  mkdirSync(dir, { recursive: true })
  const payload = records.length > 0 ? records.map((item) => JSON.stringify(item)).join('\n') + '\n' : ''
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

export function listFindings(runDir: string): FuzzFinding[] {
  const filePath = findingsFilePath(runDir)
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FuzzFinding)
}

export function addFinding(input: AddFindingInput): FuzzFinding {
  const runDir = resolve(input.runDir)
  mkdirSync(join(runDir, 'screenshots'), { recursive: true })
  return withFindingsLock(runDir, () => {
    const existing = listFindings(runDir)
    let id = input.id?.trim()
    if (id) {
      if (existing.some((item) => item.id === id)) {
        throw new Error(`Duplicate finding id: ${id}`)
      }
    } else {
      let seq = existing.length + 1
      while (existing.some((item) => item.id === `BUG-${String(seq).padStart(3, '0')}`)) {
        seq += 1
      }
      id = `BUG-${String(seq).padStart(3, '0')}`
    }
    const now = new Date().toISOString()
    const record: FuzzFinding = {
      id,
      createdAt: now,
      updatedAt: now,
      title: input.title,
      severity: input.severity ?? 'P2',
      status: input.status ?? 'suspected',
      surface: input.surface ?? '',
      steps: input.steps ?? '',
      expected: input.expected ?? '',
      actual: input.actual ?? '',
      evidence: input.evidence ?? '',
      screenshot: saveScreenshot(runDir, id, input.screenshot),
    }
    writeFindingsAtomically(findingsFilePath(runDir), [...existing, record])
    return record
  })
}

export function updateFinding(input: UpdateFindingInput): FuzzFinding {
  const runDir = resolve(input.runDir)
  return withFindingsLock(runDir, () => {
    const all = listFindings(runDir)
    const idx = all.findIndex((item) => item.id === input.id)
    if (idx === -1) {
      throw new Error(`Finding not found: ${input.id}`)
    }
    const current = all[idx]!
    const next: FuzzFinding = {
      ...current,
      updatedAt: new Date().toISOString(),
      ...(input.title ? { title: input.title } : {}),
      ...(input.severity ? { severity: input.severity } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.surface !== undefined && input.surface !== '' ? { surface: input.surface } : {}),
      ...(input.steps !== undefined && input.steps !== '' ? { steps: input.steps } : {}),
      ...(input.expected !== undefined && input.expected !== '' ? { expected: input.expected } : {}),
      ...(input.actual !== undefined && input.actual !== '' ? { actual: input.actual } : {}),
      ...(input.evidence !== undefined && input.evidence !== '' ? { evidence: input.evidence } : {}),
      ...(input.screenshot ? { screenshot: saveScreenshot(runDir, input.id, input.screenshot) } : {}),
    }
    all[idx] = next
    writeFindingsAtomically(findingsFilePath(runDir), all)
    return next
  })
}

function runCli(argv: string[]): number {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'run-dir': { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      severity: { type: 'string' },
      status: { type: 'string' },
      surface: { type: 'string' },
      steps: { type: 'string' },
      expected: { type: 'string' },
      actual: { type: 'string' },
      evidence: { type: 'string' },
      screenshot: { type: 'string' },
    },
  })
  const cmd = positionals[0] ?? 'add'
  const runDir = resolve(values['run-dir'] ?? process.env.FUZZ_RUN_DIR ?? '.')

  if (cmd === 'list') {
    process.stdout.write(JSON.stringify(listFindings(runDir), null, 2) + '\n')
    return 0
  }
  if (cmd === 'add') {
    if (!values.title) {
      process.stderr.write(
        'Usage: fuzz-report-bug.ts add --run-dir <dir> --title "..." [--severity P0|P1|P2|P3] [--status suspected|reproduced|confirmed|expected_behavior|infrastructure_issue] [--surface "..."] [--steps "..."] [--expected "..."] [--actual "..."] [--evidence "..."] [--screenshot /path/to.png]\n',
      )
      return 1
    }
    const record = addFinding({
      runDir,
      id: values.id,
      title: values.title,
      severity: values.severity ? parseSeverity(values.severity) : 'P2',
      status: values.status ? parseStatus(values.status) : 'suspected',
      surface: values.surface,
      steps: values.steps,
      expected: values.expected,
      actual: values.actual,
      evidence: values.evidence,
      screenshot: values.screenshot,
    })
    process.stdout.write(JSON.stringify({ ok: true, action: 'added', record }) + '\n')
    return 0
  }
  if (cmd === 'update') {
    if (!values.id) {
      process.stderr.write(
        'Usage: fuzz-report-bug.ts update --run-dir <dir> --id BUG-001 [--status suspected|reproduced|confirmed|expected_behavior|infrastructure_issue] [--evidence "..."] [--screenshot /path/to.png]\n',
      )
      return 1
    }
    const record = updateFinding({
      runDir,
      id: values.id,
      title: values.title,
      severity: values.severity ? parseSeverity(values.severity) : undefined,
      status: values.status ? parseStatus(values.status) : undefined,
      surface: values.surface,
      steps: values.steps,
      expected: values.expected,
      actual: values.actual,
      evidence: values.evidence,
      screenshot: values.screenshot,
    })
    process.stdout.write(JSON.stringify({ ok: true, action: 'updated', record }) + '\n')
    return 0
  }
  process.stderr.write(`Unknown command: ${cmd}\n`)
  return 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
