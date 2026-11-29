import { once } from 'node:events'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { connect, isIP } from 'node:net'
import type { Socket } from 'node:net'

export const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'] as const

const loopback = ['127.0.0.1', 'localhost', '::1']
const hostnameOf = (url: URL) => url.hostname.replace(/^\[|\]$/gu, '')
const proxyValues = (value?: string) => value?.split(/[,\s]+/u).filter(Boolean) ?? []
const macProxyTtlMs = 5000

type MacProxyConfig = { https?: string; http?: string; all?: string; exceptions: string[] }
let macProxyReader: (() => string | undefined) | undefined
let macProxyCache: { expiresAt: number; value: MacProxyConfig | undefined } | undefined

export function registerMacProxyReader(reader: (() => string | undefined) | undefined) {
  const previous = macProxyReader
  macProxyReader = reader
  macProxyCache = undefined
  return previous
}

export function parseScutilProxy(output: string): MacProxyConfig {
  const fields = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false
  for (const rawLine of output.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (inExceptions) {
      if (trimmed === '}') {
        inExceptions = false
        continue
      }
      const sep = trimmed.indexOf(' : ')
      if (sep !== -1) {
        const entry = trimmed.slice(sep + 3).trim()
        if (entry && entry !== '<local>' && !/[<>,\s]/u.test(entry)) exceptions.push(entry)
      }
      continue
    }
    if (trimmed === 'ExceptionsList : <array> {') {
      inExceptions = true
      continue
    }
    const sep = trimmed.indexOf(' : ')
    if (sep !== -1) fields.set(trimmed.slice(0, sep).trim(), trimmed.slice(sep + 3).trim())
  }
  const endpoint = (enable: string, proxy: string, portKey: string, scheme: string) => {
    if (fields.get(enable) !== '1') return
    const host = (fields.get(proxy) ?? '').replace(/^\[|\]$/gu, '')
    const port = Number(fields.get(portKey))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return
    if (isIP(host) === 6) return scheme + '://[' + host + ']:' + port
    if (host && /^[A-Za-z0-9._-]+$/u.test(host)) return scheme + '://' + host + ':' + port
  }
  const httpsProxy = endpoint('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http')
  const httpProxy = endpoint('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http')
  const allProxy = !httpsProxy && !httpProxy ? endpoint('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5h') : undefined
  return { https: httpsProxy, http: httpProxy, all: allProxy, exceptions }
}

function cachedMacProxy() {
  if (process.platform !== 'darwin' || !macProxyReader) return
  const now = Date.now()
  if (macProxyCache && now < macProxyCache.expiresAt) return macProxyCache.value
  let parsed: MacProxyConfig | undefined
  try {
    const output = macProxyReader()
    if (output) parsed = parseScutilProxy(output)
  } catch {
    parsed = undefined
  }
  macProxyCache = { expiresAt: now + macProxyTtlMs, value: parsed }
  return parsed
}

export function loopbackNoProxy(env: NodeJS.ProcessEnv = {}) {
  return [...new Set([...proxyValues(env.NO_PROXY), ...proxyValues(env.no_proxy), ...loopback])].join(',')
}

function matchesBypass(target: URL, entries: readonly string[]) {
  const host = hostnameOf(target).replace(/\.$/u, '')
  if (loopback.includes(host)) return true
  const port = target.port || '443'
  return entries.some((entry) => {
    if (entry === '*' || entry === host) return true
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/u.exec(entry.toLowerCase())
    if (!match?.[1] || (match[2] && match[2] !== port)) return false
    const domain = match[1].replace(/^\[|\]$|\.$/gu, '')
    const suffix = domain.replace(/^\*?\./u, '')
    return host === suffix || (suffix !== domain && host.endsWith('.' + suffix))
  })
}

function bypassProxy(target: URL, env: NodeJS.ProcessEnv) {
  return matchesBypass(target, [...proxyValues(env.no_proxy), ...proxyValues(env.NO_PROXY)])
}

function validateProxyUrl(value: string) {
  const url = new URL(value.includes('://') ? value : 'http://' + value)
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)
    || !url.hostname || (url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('outbound_proxy_invalid')
  }
  return url
}

export function proxyEnvironment(env: NodeJS.ProcessEnv = process.env): Partial<Record<typeof proxyKeys[number], string>> {
  if (env.HACHIMI_ISOLATED === '1') return {}
  if (proxyKeys.slice(0, 6).some((key) => Boolean(env[key]?.trim()))) {
    const result: Partial<Record<typeof proxyKeys[number], string>> = {}
    for (const key of proxyKeys.slice(0, 6)) {
      if (env[key] !== undefined) result[key] = env[key]
    }
    result.NO_PROXY = result.no_proxy = loopbackNoProxy(env)
    return result
  }
  const system = env === process.env ? cachedMacProxy() : undefined
  const https = system?.https ?? system?.http ?? system?.all
  const http = system?.http ?? system?.https ?? system?.all
  const all = system?.all
  const noProxy = loopbackNoProxy({
    NO_PROXY: [env.NO_PROXY, ...(system?.exceptions ?? [])].filter(Boolean).join(','),
    no_proxy: env.no_proxy,
  })
  return {
    ...(https ? { HTTPS_PROXY: https, https_proxy: https } : {}),
    ...(http ? { HTTP_PROXY: http, http_proxy: http } : {}),
    ...(all ? { ALL_PROXY: all, all_proxy: all } : {}),
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  }
}

export function upstreamProxy(target: URL, isolated = false, env = process.env) {
  if (isolated || env.HACHIMI_ISOLATED === '1' || bypassProxy(target, env)) return
  const value = [env.https_proxy, env.HTTPS_PROXY, env.http_proxy, env.HTTP_PROXY, env.all_proxy, env.ALL_PROXY]
    .find((entry) => entry?.trim())
  if (value) return validateProxyUrl(value)
  if (env !== process.env) return
  const system = cachedMacProxy()
  if (!system || matchesBypass(target, system.exceptions)) return
  const systemValue = (target.protocol === 'http:' ? system.http ?? system.https : system.https ?? system.http) ?? system.all
  if (systemValue) return validateProxyUrl(systemValue)
}

export async function connectAddress(address: string, port: number, signal: AbortSignal) {
  const socket = connect({ host: address, port, family: isIP(address), autoSelectFamily: false })
  try {
    await once(socket, 'connect', { signal })
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

function credentials(proxy: URL) {
  return [decodeURIComponent(proxy.username), decodeURIComponent(proxy.password)] as const
}

function connectHttpProxy(proxy: URL, target: URL, signal: AbortSignal) {
  const authority = target.hostname + ':' + (target.port || '443')
  const connector = proxy.protocol === 'https:' ? https : http
  return new Promise<Socket>((resolve, reject) => {
    const [username, password] = credentials(proxy)
    const req = connector({
      hostname: hostnameOf(proxy), port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT', path: authority, agent: false, signal, maxHeaderSize: 8192,
      headers: {
        host: authority,
        ...(username || password ? { 'proxy-authorization': 'Basic ' + Buffer.from(username + ':' + password).toString('base64') } : {}),
      },
    })
    req.once('error', reject)
    req.once('connect', (response, socket: Socket, head) => {
      if (response.statusCode !== 200 || signal.aborted) {
        socket.destroy()
        reject(new Error('outbound_proxy_connect_failed'))
        return
      }
      if (head.length) socket.unshift(head)
      resolve(socket)
    })
    req.end()
  })
}

async function readBytes(socket: Socket, size: number, signal: AbortSignal): Promise<Buffer> {
  while (true) {
    signal.throwIfAborted()
    const data: Buffer | null = socket.read(size)
    if (data?.length === size) return data
    if (socket.destroyed || socket.readableEnded) throw new Error('outbound_proxy_closed')
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        socket.off('readable', onReadable).off('end', onClose).off('close', onClose).off('error', finish)
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve()
      }
      const onReadable = () => finish()
      const onClose = () => finish(new Error('outbound_proxy_closed'))
      const onAbort = () => finish(signal.reason)
      socket.once('readable', onReadable).once('end', onClose).once('close', onClose).once('error', finish)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

function socksAddress(target: URL) {
  const hostname = hostnameOf(target)
  if (isIP(hostname) === 4) return Buffer.from([1, ...hostname.split('.').map(Number)])
  if (isIP(hostname) === 6) {
    const [left = '', right] = hostname.split('::')
    const prefix = left.split(':').filter(Boolean)
    const suffix = right?.split(':').filter(Boolean) ?? []
    const words = [...prefix, ...Array<string>(8 - prefix.length - suffix.length).fill('0'), ...suffix]
    const buffer = Buffer.alloc(17, 4)
    words.forEach((word, index) => buffer.writeUInt16BE(Number.parseInt(word, 16), index * 2 + 1))
    return buffer
  }
  const host = Buffer.from(hostname)
  if (host.length > 255) throw new Error('outbound_proxy_address_invalid')
  return Buffer.concat([Buffer.from([3, host.length]), host])
}

async function connectSocksProxy(proxy: URL, target: URL, signal: AbortSignal) {
  const socket = connect({ host: hostnameOf(proxy), port: Number(proxy.port || 1080) })
  try {
    const [username, password] = credentials(proxy).map((value) => Buffer.from(value))
    if (!username || !password || username.length > 255 || password.length > 255) throw new Error('outbound_proxy_credentials_invalid')
    const method = username.length || password.length ? 2 : 0
    socket.write(Buffer.from([5, 1, method]))
    const hello = await readBytes(socket, 2, signal)
    if (hello[0] !== 5 || hello[1] !== method) throw new Error('outbound_proxy_auth_failed')
    if (method === 2) {
      socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([password.length]), password]))
      if ((await readBytes(socket, 2, signal))[1] !== 0) throw new Error('outbound_proxy_auth_failed')
    }
    const port = Buffer.alloc(2)
    port.writeUInt16BE(Number(target.port || 443))
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddress(target), port]))
    const reply = await readBytes(socket, 4, signal)
    if (reply[0] !== 5 || reply[1] !== 0) throw new Error('outbound_proxy_connect_failed')
    const size = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : reply[3] === 3 ? (await readBytes(socket, 1, signal))[0] : undefined
    if (size === undefined) throw new Error('outbound_proxy_address_invalid')
    await readBytes(socket, size + 2, signal)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export function connectProxy(proxy: URL, target: URL, signal: AbortSignal) {
  signal.throwIfAborted()
  return proxy.protocol.startsWith('socks') ? connectSocksProxy(proxy, target, signal) : connectHttpProxy(proxy, target, signal)
}

export async function connectSequential<T>(addresses: readonly string[], signal: AbortSignal, timeout: number,
  connectOne: (address: string, attempt: AbortSignal) => Promise<T>) {
  let failure: unknown
  const deadline = performance.now() + timeout
  for (const [index, address] of addresses.entries()) {
    signal.throwIfAborted()
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining < 1) break
    const budget = Math.max(1, Math.ceil(remaining / (addresses.length - index)))
    const timer = AbortSignal.timeout(budget)
    try { return await connectOne(address, AbortSignal.any([signal, timer])) }
    catch (error) { failure = error }
  }
  signal.throwIfAborted()
  throw failure ?? new Error('outbound_connect_failed')
}
