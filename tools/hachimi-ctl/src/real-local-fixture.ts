import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { runIsolatedCommand, startIsolatedProcess } from './isolated-process.ts'

const bundledGatewayEntry = fileURLToPath(
  new URL('../../../apps/desktop/dist/gateway/apps/server/src/http/main.mjs', import.meta.url),
)

function findRealAgy(): string {
  const home = homedir()
  const candidates = [
    process.env.HACHIMI_AGY,
    join(home, '.local/bin/agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ].filter((value): value is string => Boolean(value && isAbsolute(value)))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('未找到本机真实 agy 可执行文件，请先安装并登录 agy 或设置 HACHIMI_AGY。')
}

export type RealLocalGatewayOptions = {
  gatewayLogPath?: string
  publicOrigin?: string
}

export async function startRealLocalGateway(runTag: string, options: RealLocalGatewayOptions = {}) {
  if (!existsSync(bundledGatewayEntry)) {
    throw new Error('未找到桌面打包网关，请先运行 pnpm build:web && pnpm build:desktop-gateway。')
  }
  const agy = findRealAgy()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-real-e2e-')))
  const data = join(root, 'data')
  const workspace = join(root, 'workspace')
  const repoDir = join(workspace, 'real-e2e-repo')
  const expectedGreeting = `hello from mac-real-e2e-${runTag}`

  const cleanupDir = () => rm(root, { recursive: true, force: true })
  try {
    await mkdir(data, { recursive: true, mode: 0o700 })
    await mkdir(repoDir, { recursive: true, mode: 0o750 })
    const vaultKeysPath = join(data, 'vault.keys.json')
    await writeFile(
      vaultKeysPath,
      JSON.stringify({ currentKeyId: 'local', keys: { local: randomBytes(32).toString('base64') } }),
      { mode: 0o600 },
    )
    await writeFile(join(repoDir, 'index.mjs'), `export const greeting = ${JSON.stringify(expectedGreeting)}\n`)

    const gitEnv = { PATH: process.env.PATH, HOME: homedir(), LANG: 'C' }
    for (const args of [
      ['init', '-b', 'main'],
      ['config', 'user.email', 'real-e2e@local.test'],
      ['config', 'user.name', 'Real E2E'],
      ['add', '.'],
      ['commit', '-m', 'init real e2e repo'],
    ]) {
      const result = await runIsolatedCommand('git', args, { cwd: repoDir, env: gitEnv })
      if (result.exitCode !== 0) throw new Error(`初始化临时 Git 仓库失败: ${result.errors || result.output}`)
    }

    const authToken = `real-local-${randomBytes(16).toString('hex')}`
    const opsToken = `real-ops-${randomBytes(16).toString('hex')}`
    const home = homedir()
    const pathEntries = [
      ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.local/bin'),
      join(home, '.cargo/bin'),
      join(home, 'Library/pnpm'),
    ]
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: [...new Set(pathEntries)].join(delimiter),
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      HACHIMI_LOCAL_MODE: '1',
      HACHIMI_PORT: '0',
      HACHIMI_BIND_HOST: '127.0.0.1',
      HACHIMI_ALLOW_LAN: '0',
      HACHIMI_DATABASE: join(data, 'hachimi.sqlite'),
      HACHIMI_DATA_DIR: data,
      HACHIMI_VAULT_KEYS_PATH: vaultKeysPath,
      HACHIMI_WORKSPACE: workspace,
      HACHIMI_AUTH_TOKEN: authToken,
      HACHIMI_VAULT_OPS_TOKEN: opsToken,
      HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'true',
      HACHIMI_AGY: agy,
      ...(options.publicOrigin ? { HACHIMI_PUBLIC_ORIGIN: options.publicOrigin } : {}),
    }

    let stderrLog = ''
    let logWriteChain = Promise.resolve()
    const proc = startIsolatedProcess(process.execPath, [bundledGatewayEntry], {
      cwd: workspace,
      env,
      onOutput(chunk) {
        if (stderrLog.length < 4096) stderrLog += chunk
        if (options.gatewayLogPath) {
          logWriteChain = logWriteChain.then(() => appendFile(options.gatewayLogPath!, chunk, { mode: 0o600 })).catch(() => {})
        }
      },
    })

    const lines = createInterface({ input: proc.child.stdout! })
    const deadline = AbortSignal.timeout(20_000)
    try {
      const ready = await new Promise<{ host: string; port: number }>((resolve, reject) => {
        proc.child.once('error', reject)
        proc.child.once('close', () => reject(new Error(`本机网关启动退出: ${stderrLog.trim()}`)))
        deadline.addEventListener('abort', () => reject(new Error(`本机网关启动超时: ${stderrLog.trim()}`)), { once: true })
        lines.on('line', (line) => {
          try {
            const parsed: unknown = JSON.parse(line)
            if (
              typeof parsed === 'object' && parsed !== null
              && 'host' in parsed && typeof parsed.host === 'string'
              && 'port' in parsed && typeof parsed.port === 'number'
              && Number.isInteger(parsed.port) && parsed.port > 0
            ) {
              resolve({ host: parsed.host, port: parsed.port })
            }
          } catch {
            // Ignore non-JSON log lines before readiness JSON.
          }
        })
      })
      return {
        url: `http://127.0.0.1:${ready.port}`,
        authToken,
        repoDir,
        expectedGreeting,
        async stop() {
          await proc.stop('SIGTERM', 5000)
          await logWriteChain
          await cleanupDir()
        },
      }
    } catch (error) {
      await proc.stop('SIGKILL', 2000)
      throw error
    } finally {
      lines.close()
    }
  } catch (error) {
    await cleanupDir()
    throw error
  }
}
