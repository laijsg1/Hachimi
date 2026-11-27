import { randomUUID } from 'node:crypto'
import { RequestError } from '@agentclientprotocol/sdk'
import type { agyAuthAccountStateSchema, AgyAuthAttempt, AgyAuthMode } from '@hachimi/protocol'
import type { z } from 'zod'
import { connectAcpClient } from './acp-client.ts'
import { scanAuthorizationUrl, validLoginCode } from './auth-code.ts'
import { launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'

export class AuthExecutorError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

type Status = { state: z.infer<typeof agyAuthAccountStateSchema>; canLogout: boolean; version?: string }
export type AuthExecutorStatus = Status & { revision?: string; busy?: boolean; attempt?: AgyAuthAttempt }
export type AuthExecutor = {
  status(principalId?: string, probeAccount?: boolean): Promise<AuthExecutorStatus>
  start(mode: AgyAuthMode, principalId: string): Promise<AgyAuthAttempt>
  complete(id: string, code: string, principalId: string): Promise<AgyAuthAttempt>
  cancel(id: string, principalId: string): Promise<void>
  logout(): Promise<void>
  close(): Promise<void>
}

type Child = ReturnType<typeof launchAcpProcess>
type Attempt = {
  value: AgyAuthAttempt
  principalId: string
  child: Child
  timer: ReturnType<typeof setTimeout>
  ready: PromiseWithResolvers<void>
  stopScan?: () => void
  draining?: Promise<void>
}

const oauthMethod = 'oauth-personal'
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'expired'])
const unavailable: Status = { state: 'unavailable', canLogout: false }

function connect(child: Child) {
  return connectAcpClient(child, { onUpdate() {}, async onPermission() { return { outcome: 'cancelled' } } })
}

export function createAuthExecutor(options: LaunchOptions, timings: { loginMs?: number; operationMs?: number; startWaitMs?: number } = {}): AuthExecutor {
  const { loginMs = 300_000, operationMs = 15_000, startWaitMs = 8000 } = timings
  let attempt: Attempt | undefined
  const terminalOwners = new Map<string, string>()
  let account: Status = { state: 'unknown', canLogout: false }
  let revision: string | undefined
  let probing: Promise<Status> | undefined
  let loggingOut = false
  let closed = false
  const children = new Set<Child>()

  function spawn(codeLogin = false) {
    if (closed) throw new AuthExecutorError(503, 'executor_unavailable')
    const child = launchAcpProcess({ ...options, args: codeLogin ? ['acp', '--login'] : ['acp'], stderrLogPath: undefined }, true)
    children.add(child)
    child.stdin.on('error', () => { void stop(child) })
    void child.closed.then(() => children.delete(child), () => children.delete(child))
    return child
  }

  async function stop(child: Child) {
    await child.stop().catch(() => undefined)
  }

  function busy() {
    return Boolean(loggingOut || (attempt && (!terminal.has(attempt.value.phase) || attempt.draining)))
  }

  function snapshot(principalId?: string): AuthExecutorStatus {
    const running = busy()
    const visible = attempt?.principalId === principalId ? attempt : undefined
    return { ...account, revision, busy: running || undefined, attempt: visible && { ...visible.value } }
  }

  function finish(entry: Attempt, phase: AgyAuthAttempt['phase'], error?: string) {
    if (entry.draining || terminal.has(entry.value.phase)) return entry.draining
    clearTimeout(entry.timer)
    entry.stopScan?.()
    delete entry.value.authorizationUrl
    entry.draining = stop(entry.child).then(() => {
      entry.value = { id: entry.value.id, mode: entry.value.mode, expiresAtMs: entry.value.expiresAtMs, phase, error }
      if (phase === 'succeeded') {
        account = { ...account, state: 'signed_in' }
        revision = randomUUID()
      }
      terminalOwners.set(entry.value.id, entry.principalId)
      const oldest = terminalOwners.keys().next().value
      if (terminalOwners.size > 64 && oldest) terminalOwners.delete(oldest)
      entry.draining = undefined
      entry.ready.resolve()
    })
    return entry.draining
  }

  async function withAcp<Result>(run: (client: ReturnType<typeof connect>) => Promise<Result>) {
    const child = spawn()
    const client = connect(child)
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => timeout.reject(new AuthExecutorError(504, 'auth_timeout')), operationMs).unref()
    try {
      return await Promise.race([
        run(client),
        child.closed.then(() => { throw new Error('ACP closed') }),
        timeout.promise,
      ])
    } catch (error) {
      await stop(child)
      const exit = await child.closed
      if (exit.error && 'code' in exit.error && ['ENOENT', 'EACCES'].includes(String(exit.error.code))) {
        throw new AuthExecutorError(503, 'executor_unavailable')
      }
      throw error
    } finally {
      clearTimeout(timer)
      client.close()
      await stop(child)
    }
  }

  async function probe(): Promise<Status> {
    let result: Status = { state: 'unknown', canLogout: false }
    try {
      await withAcp(async (client) => {
        const init = await client.initialize()
        result = { ...result, canLogout: Boolean(init.agentCapabilities?.auth?.logout), version: init.agentInfo?.version?.slice(0, 512) }
        try {
          await client.probeSession(options.cwd)
          result.state = 'signed_in'
        } catch (error) {
          if (error instanceof RequestError && error.code === -32000 && /auth(?:entication)? required/iu.test(error.message)) result.state = 'signed_out'
        }
      })
    } catch (error) {
      if (error instanceof AuthExecutorError && error.code === 503) return unavailable
    }
    return result
  }

  async function browser(entry: Attempt) {
    const client = connect(entry.child)
    try {
      const init = await client.initialize()
      if (entry.draining || entry.value.phase !== 'starting') return
      account = { ...account, canLogout: Boolean(init.agentCapabilities?.auth?.logout), version: init.agentInfo?.version?.slice(0, 512) }
      if (!init.authMethods?.some(({ id }) => id === oauthMethod)) throw new Error('Unavailable')
      entry.value.phase = 'awaiting_browser'
      entry.ready.resolve()
      await client.authenticate(oauthMethod)
      await finish(entry, 'succeeded')
    } catch {
      await finish(entry, 'failed', 'login_failed')
    } finally {
      client.close()
    }
  }

  function codeLogin(entry: Attempt) {
    entry.stopScan = scanAuthorizationUrl(entry.child.stdout, entry.child.stderr, (url) => {
      if (entry.draining || entry.value.phase !== 'starting') return
      entry.value.phase = 'awaiting_code'
      entry.value.authorizationUrl = url
      entry.ready.resolve()
    }, () => { void finish(entry, 'failed', 'login_failed') })
    void entry.child.closed.then(({ code }) => {
      const success = code === 0 && entry.value.phase === 'verifying'
      return finish(entry, success ? 'succeeded' : 'failed', success ? undefined : 'login_failed')
    }, () => finish(entry, 'failed', 'login_failed'))
  }

  function owned(id: string, principalId: string) {
    if (!attempt || attempt.value.id !== id || attempt.principalId !== principalId) throw new AuthExecutorError(404, 'attempt_not_found')
    return attempt
  }

  return {
    async status(principalId, probeAccount = true) {
      if (closed) return unavailable
      if (probeAccount && !busy()) {
        const current = revision
        const pending = probing ??= probe().finally(() => { probing = undefined })
        const result = await pending
        if (!busy() && current === revision) account = result
      }
      return snapshot(principalId)
    },
    async start(mode, principalId) {
      if (busy()) throw new AuthExecutorError(409, 'auth_busy')
      const child = spawn(mode === 'code')
      const entry: Attempt = {
        value: { id: randomUUID(), mode, phase: 'starting', expiresAtMs: Date.now() + loginMs },
        principalId, child, ready: Promise.withResolvers<void>(),
        timer: setTimeout(() => { void finish(entry, 'expired') }, loginMs).unref(),
      }
      attempt = entry
      if (mode === 'code') codeLogin(entry)
      else void browser(entry)
      const timeout = Promise.withResolvers<void>()
      const timer = setTimeout(timeout.resolve, startWaitMs).unref()
      await Promise.race([entry.ready.promise, timeout.promise])
      clearTimeout(timer)
      return { ...entry.value }
    },
    async complete(id, code, principalId) {
      const entry = owned(id, principalId)
      if (entry.draining || entry.value.phase !== 'awaiting_code' || !entry.value.authorizationUrl) throw new AuthExecutorError(409, 'attempt_not_ready')
      if (!validLoginCode(code, entry.value.authorizationUrl)) throw new AuthExecutorError(400, 'invalid_login_code')
      entry.value.phase = 'verifying'
      delete entry.value.authorizationUrl
      entry.child.stdin.end(code + '\n')
      return { ...entry.value }
    },
    async cancel(id, principalId) {
      if (terminalOwners.get(id) === principalId) return
      await finish(owned(id, principalId), 'cancelled')
    },
    async logout() {
      if (busy()) throw new AuthExecutorError(409, 'auth_busy')
      loggingOut = true
      try {
        await withAcp(async (client) => {
          const init = await client.initialize()
          if (!init.agentCapabilities?.auth?.logout) throw new AuthExecutorError(409, 'logout_unavailable')
          await client.logout()
          account = { state: 'signed_out', canLogout: true, version: init.agentInfo?.version?.slice(0, 512) }
          revision = randomUUID()
          attempt = undefined
        })
      } catch (error) {
        if (error instanceof AuthExecutorError) throw error
        throw new AuthExecutorError(502, 'logout_failed')
      } finally {
        loggingOut = false
      }
    },
    async close() {
      closed = true
      if (attempt) await finish(attempt, 'cancelled')
      await Promise.all([...children].map(stop))
    },
  }
}
