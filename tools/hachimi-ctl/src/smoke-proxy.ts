import { isIP } from 'node:net'
import { loopbackNoProxy, proxyKeys, upstreamProxy } from '../../../apps/server/src/security/outbound-proxy.ts'
import { runIsolatedCommand } from './isolated-process.ts'
import { source } from './smoke-web-tool.ts'

function systemProxy(output: string) {
  const fields = new Map(output.split('\n').map((line) => line.trim().split(/\s+:\s+/u, 2) as [string, string]))
  const endpoint = (kind: string, protocol: string) => {
    const hostname = fields.get(kind + 'Proxy')?.replace(/^\[|\]$/gu, '') ?? ''
    const port = Number(fields.get(kind + 'Port'))
    if (fields.get(kind + 'Enable') !== '1' || !Number.isInteger(port) || port < 1 || port > 65535) return
    if (isIP(hostname) === 6) return `${protocol}://[${hostname}]:${port}`
    if (/^[a-z0-9._-]+$/iu.test(hostname)) return `${protocol}://${hostname}:${port}`
  }
  const https = endpoint('HTTPS', 'http')
  const http = endpoint('HTTP', 'http')
  const all = !https && !http ? endpoint('SOCKS', 'socks5h') : undefined
  return { https, http, all }
}

export async function configureSmokeProxy(signal: AbortSignal) {
  const original = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]))
  const env = { ...process.env }
  let origin = 'env'
  if (process.platform === 'darwin' && env.HACHIMI_ISOLATED !== '1'
    && !proxyKeys.slice(0, 6).some((key) => env[key]?.trim())) {
    const result = await runIsolatedCommand('/usr/sbin/scutil', ['--proxy'], { signal })
    if (result.exitCode !== 0) throw new Error('system_proxy_unavailable')
    const { https, http, all } = systemProxy(result.output)
    env.HTTPS_PROXY = env.https_proxy = https ?? http ?? all
    env.HTTP_PROXY = env.http_proxy = http ?? https ?? all
    env.ALL_PROXY = env.all_proxy = all
    origin = 'system'
  }
  const proxy = upstreamProxy(new URL(source), false, { ...env, NO_PROXY: undefined, no_proxy: undefined })
  const active = upstreamProxy(new URL(source), false, env)
  const detected = proxy ? `${origin}:${proxy.protocol}//${proxy.host}${active ? '' : ' (bypassed for ' + new URL(source).hostname + ')'}` : 'direct'
  env.NO_PROXY = env.no_proxy = loopbackNoProxy(env)
  const apply = (values: NodeJS.ProcessEnv) => {
    for (const key of proxyKeys) {
      const value = values[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(env)
  return { detected, restore: () => apply(original) }
}
