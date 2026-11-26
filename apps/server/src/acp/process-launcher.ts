import { spawn } from 'node:child_process'
import { appendFile } from 'node:fs/promises'

const baseEnvKeys = ['PATH', 'HOME', 'LANG'] as const

export type LaunchOptions = {
  executable: string
  args: readonly string[]
  cwd: string
  environment?: Partial<Record<typeof baseEnvKeys[number], string>>
  fakeAgy?: { scenarioPath: string; dumpPath: string; gateDir: string }
  stderrLogPath?: string
}

function childEnvironment(options: LaunchOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const source = options.environment ?? process.env
  for (const key of baseEnvKeys) {
    if (source[key] !== undefined) env[key] = source[key]
  }

  if (options.fakeAgy) {
    env.FAKE_AGY_SCENARIO = options.fakeAgy.scenarioPath
    env.FAKE_AGY_DUMP = options.fakeAgy.dumpPath
    env.FAKE_AGY_GATE_DIR = options.fakeAgy.gateDir
  }
  return env
}

export function launchAcpProcess(options: LaunchOptions) {
  const child = spawn(options.executable, options.args, {
    cwd: options.cwd,
    env: childEnvironment(options),
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderrBytes = 0
  let spawnError: Error | undefined

  child.stderr.on('data', (chunk: Buffer) => { stderrBytes += chunk.length })
  child.on('error', (error) => { spawnError = error })

  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve, reject) => {
    child.once('close', async (code, signal) => {
      try {
        if (options.stderrLogPath && stderrBytes) {
          await appendFile(options.stderrLogPath, JSON.stringify({ stderrBytes }) + '\n', { mode: 0o600 })
        }
        resolve({ code, signal, error: spawnError })
      } catch (error) {
        reject(error)
      }
    })
  })

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    closed,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    },
  }
}
