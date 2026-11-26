import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const fakeEntry = new URL('../../fake-agy/src/main.ts', import.meta.url)
const serverEntry = fileURLToPath(new URL('../../../apps/server/src/http/main.ts', import.meta.url))

export async function createIsolation() {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-'))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const workspace = join(root, 'workspace')
  const gateDir = join(root, 'gates')
  const executable = join(bin, 'fake-agy')
  const database = join(root, 'hachimi.sqlite')
  const cleanup = () => rm(root, { recursive: true, force: true })
  try {
    await Promise.all([home, bin, workspace, gateDir].map((directory) => mkdir(directory)))
    await writeFile(executable, '#!' + process.execPath + '\nimport(' + JSON.stringify(fakeEntry.href) + ')\n', {
      mode: 0o700,
    })
    return { root, executable, workspace, gateDir, database, environment: { HOME: home, PATH: bin, LANG: 'C' }, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export function validateLocalApnsUrl(value: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/u.exec(value)
  if (!match || Number(match[1]) > 65535) {
    throw new Error('隔离模式仅接受 http://127.0.0.1:<port> APNs 替身')
  }
  return value
}

export async function startIsolatedServer(isolation: Awaited<ReturnType<typeof createIsolation>>, apnsUrl: string) {
  const localApnsUrl = validateLocalApnsUrl(apnsUrl)
  const child = spawn(process.execPath, [serverEntry], {
    cwd: isolation.workspace,
    env: {
      ...isolation.environment,
      HACHIMI_PORT: '0',
      HACHIMI_DATABASE: isolation.database,
      HACHIMI_AGY: isolation.executable,
      HACHIMI_APNS_URL: localApnsUrl,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })

  const exited = new Promise<void>((resolve) => { child.once('close', () => resolve()) })
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  }

  const lines = createInterface({ input: child.stdout })
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', () => reject(new Error('隔离服务未能启动')))
      lines.once('line', (line) => {
        try {
          const address: unknown = JSON.parse(line)
          if (typeof address !== 'object' || address === null || !('port' in address)
            || typeof address.port !== 'number' || !Number.isInteger(address.port)
            || address.port < 1 || address.port > 65535) throw new Error('隔离服务未提供端口')
          resolve(address.port)
        } catch (error) {
          reject(error)
        }
      })
    })
    return { url: 'http://127.0.0.1:' + port, exited, stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    lines.close()
  }
}
