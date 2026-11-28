import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { access, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { vpsProvisionEventSchema } from '@hachimi/protocol'
import type { VpsProvisionRequest, VpsProvisionStage } from '@hachimi/protocol'
import { launchProvisionProcess } from '../acp/process-launcher.ts'

export type VpsProvisionRunner = (input: VpsProvisionRequest, progress: (stage: VpsProvisionStage) => void, signal: AbortSignal) => Promise<string>

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const probe = 'if systemctl is-active --quiet hachimi-gw.service; then exit 0; else exit 42; fi'
const pair = 'sudo -n /opt/hachimi/deploy/pair-vps.sh --owner'

export function pairingFromOutput(output: string) {
  const lines = output.split(/\r?\n/u).filter((line) => line.startsWith('hachimi-pair-v1:'))
  const result = vpsProvisionEventSchema.safeParse({ pairing: lines.length === 1 ? lines[0] : undefined })
  if (!result.success || !('pairing' in result.data)) throw new Error('VPS 未返回有效配对码')
  return result.data.pairing
}

async function processResult(program: string, args: string[], signal: AbortSignal, input?: Readable, collect = false) {
  const child = launchProvisionProcess(program, args, signal)
  const exit = once(child, 'close')
  const written = input ? pipeline(input, child.stdin, { signal }).catch(() => false) : child.stdin.end()
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    if (collect && output.length <= 65536) output += chunk
  })
  const [status] = await exit
  if (await written === false && status === 0) throw new Error('VPS 未完整接收部署包')
  return { status, output }
}

async function withSource(use: (path: string) => Promise<void>, signal: AbortSignal) {
  const packaged = join(root, 'deploy/vps-source.tar.gz')
  if (await access(packaged).then(() => true, () => false)) return use(packaged)
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-vps-'))
  try {
    const archive = join(directory, 'source.tar.gz')
    const command = await processResult('/bin/bash', ['-c', 'cd -- "$1" && bash deploy/package-vps-source.sh "$2"', 'package', root, archive], signal)
    if (command.status !== 0) throw new Error('无法打包 Hachimi 部署文件')
    await use(archive)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

const provision: VpsProvisionRunner = async ({ host, user, port, keyPath }, progress, signal) => {
  const key = await realpath(keyPath.startsWith('~/') ? join(homedir(), keyPath.slice(2)) : keyPath).catch(() => null)
  if (!key || !(await stat(key)).isFile()) throw new Error('找不到 SSH 密钥文件')
  const target = host.startsWith('[') ? host.slice(1, -1) : host
  const args = ['-F', '/dev/null', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
    '-p', String(port), '-i', key.replaceAll('%', '%%'), '-l', user, '--', target]
  const ssh = (command: string, input?: Readable, collect = false) =>
    processResult('/usr/bin/ssh', [...args, command], signal, input, collect)
  progress('connecting')
  const { status } = await ssh(probe)
  if (status === 42) {
    progress('installing')
    const script = await readFile(join(root, 'deploy/provision-vps-remote.sh'), 'utf8')
    await withSource(async (path) => {
      const install = await ssh('sudo -n /bin/bash -c ' + shellQuote(script) + ' hachimi ' + target, createReadStream(path))
      if (install.status === 45) throw new Error('VPS 上已有部署任务，请稍后重试')
      if (install.status === 46) throw new Error('VPS 已部署，正在等待 HTTPS 可用。请检查 DNS 与端口后重试')
      if (install.status !== 0) throw new Error('VPS 安装失败，请检查系统和 SSH 用户的免密码 sudo 权限')
    }, signal)
  } else if (status !== 0) throw new Error('SSH 连接失败，请检查主机、主机密钥和登录凭据')
  progress('pairing')
  const result = await ssh(pair, undefined, true)
  if (result.status !== 0) throw new Error('VPS 生成配对码失败，请检查 HTTPS 配置和 sudo 权限')
  return pairingFromOutput(result.output)
}

export function vpsProvisionRunner(env: NodeJS.ProcessEnv, isolated: boolean): VpsProvisionRunner {
  const fixture = isolated ? env.HACHIMI_TEST_VPS_PAIRING_FILE : undefined
  if (isolated && !fixture) throw new Error('隔离模式下禁止发起真实 SSH 部署')
  const run: VpsProvisionRunner = fixture ? async (_, progress) => {
    for (const stage of ['connecting', 'installing', 'pairing'] as const) progress(stage)
    return pairingFromOutput(await readFile(fixture, 'utf8'))
  } : provision
  let running = false
  return async (input, progress, signal) => {
    if (running) throw new Error('已有 VPS 配置正在运行')
    running = true
    try { return await run(input, progress, signal) }
    finally { running = false }
  }
}
