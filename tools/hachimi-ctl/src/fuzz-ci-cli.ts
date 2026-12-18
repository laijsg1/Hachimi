import { access, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runIsolatedCommand } from './isolated-process.ts'
import { redactSensitiveText } from './fuzz-trace.ts'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const webDistIndex = join(repoRoot, 'apps/web/dist/index.html')

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      seed: { type: 'string' },
      replay: { type: 'string' },
      workers: { type: 'string' },
      'artifact-dir': { type: 'string' },
      grep: { type: 'string' },
    },
    strict: false,
  })

  try {
    await access(webDistIndex)
  } catch {
    console.error('apps/web/dist/index.html is missing. Run `pnpm build:web` first.')
    process.exitCode = 1
    return
  }

  const seed = typeof values.seed === 'string' && values.seed.length > 0
    ? values.seed
    : process.env.HACHIMI_FUZZ_SEED ?? '1337'
  const replay = typeof values.replay === 'string' && values.replay.length > 0
    ? resolve(repoRoot, values.replay)
    : process.env.HACHIMI_FUZZ_REPLAY
  const artifactDir = typeof values['artifact-dir'] === 'string' && values['artifact-dir'].length > 0
    ? resolve(repoRoot, values['artifact-dir'])
    : resolve(repoRoot, process.env.HACHIMI_FUZZ_ARTIFACT_DIR ?? 'fuzz-artifacts')
  const workers = typeof values.workers === 'string' && values.workers.length > 0
    ? values.workers
    : process.env.HACHIMI_FUZZ_WORKERS ?? (replay ? '1' : '2')

  await mkdir(artifactDir, { recursive: true })

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_BROWSERS_PATH: '0',
    HACHIMI_FUZZ_SEED: seed,
    HACHIMI_FUZZ_ARTIFACT_DIR: artifactDir,
    HACHIMI_FUZZ_WORKERS: workers,
  }
  delete env.NO_COLOR
  if (replay) env.HACHIMI_FUZZ_REPLAY = replay

  const args = ['exec', 'playwright', 'test', '-c', 'playwright.fuzz.config.ts']
  if (typeof values.grep === 'string' && values.grep.length > 0) {
    args.push('-g', values.grep)
  } else if (replay) {
    args.push('-g', 'Seeded PRNG exploration walk')
  }

  const startedAt = Date.now()
  const result = await runIsolatedCommand('pnpm', args, { cwd: repoRoot, env })
  const elapsedMs = Date.now() - startedAt
  if (result.output) process.stdout.write(redactSensitiveText(result.output) + '\n')
  if (result.errors) process.stderr.write(redactSensitiveText(result.errors) + '\n')
  console.log(`fuzz:ci finished in ${elapsedMs}ms (seed=${seed}${replay ? ', replay=' + replay : ''}, exit=${result.exitCode ?? 1})`)
  process.exitCode = result.exitCode ?? 1
}

await main()
