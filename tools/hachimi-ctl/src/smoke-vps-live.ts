import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { v2CapabilitiesSchema, vaultEntryCreateSchema, vaultEntrySchema, desktopViewsResponseSchema, desktopTicketV2ResponseSchema, desktopFocusResponseSchema, type DesktopView } from '@hachimi/protocol'
import { bwrapExecutable, readIsolationManifest, resolveLinuxIsolationBackend, rootFile } from '../../../apps/server/src/acp/linux-isolation.ts'
import { createWaitLauncher } from '../../../apps/server/src/acp/wait-command.ts'
import { readRouterFirewallReceipt } from '../../../apps/server/src/acp/router-vps.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { generateTotp } from '../../../apps/server/src/security/totp.ts'
import { createVaultStore } from '../../../apps/server/src/security/vault-store.ts'
import { createDesktopMcpBridge, defaultDesktopMcpUrl } from '../../../apps/server/src/services/desktop-mcp-bridge.ts'
import { fillVaultBrowser, listVaultLogins, scrubDesktopReply } from '../../../apps/server/src/services/vault-browser-fill.ts'
import { vaultEntries } from '../../../apps/server/src/services/vault-entries.ts'
import { createDesktopControlClient } from '../../../apps/server/src/services/desktop-control-client.ts'
import { fixtureOrigin, serveVpsVaultFixture, submissionDigest } from './smoke-desktop-vault.ts'
import { createIsolation, startIsolatedServer, runIsolatedCommand } from './isolated-process.ts'

const selfPath = fileURLToPath(import.meta.url)

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function readEnvValue(path: string, key: string) {
  const content = await readFile(path, 'utf8').catch(() => '')
  for (const raw of content.split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1 || line.slice(0, eq).trim() !== key) continue
    return line.slice(eq + 1).trim().replace(/^["']|["']$/gu, '')
  }
  return undefined
}

async function checkSystemdUnit(unit: string) {
  const result = await runIsolatedCommand('systemctl', ['is-active', unit])
  return { unit, active: result.exitCode === 0 && result.output.trim() === 'active', state: result.output.trim() || result.errors.trim() }
}

async function detectSystemdMajor() {
  const result = await runIsolatedCommand('systemctl', ['--version'])
  const match = /^systemd\s+(\d+)/mu.exec(result.output)
  return match ? Number(match[1]) : 0
}

async function checkUnitMeta(unit: string) {
  const result = await runIsolatedCommand('systemctl', ['show', unit, '--property=LoadState,NeedDaemonReload'])
  const map: Record<string, string> = {}
  for (const line of result.output.split(/\r?\n/u)) {
    const eq = line.indexOf('=')
    if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return { loadState: map.LoadState ?? 'unknown', needDaemonReload: map.NeedDaemonReload === 'yes' }
}

async function verifyUnitFileSync(optDir: string, unit: string) {
  const [repoBuf, installedBuf] = await Promise.all([
    readFile(join(optDir, 'deploy/systemd', unit)),
    readFile(join('/etc/systemd/system', unit)),
  ])
  const repoSha = createHash('sha256').update(repoBuf).digest('hex')
  const installedSha = createHash('sha256').update(installedBuf).digest('hex')
  assertCondition(repoSha === installedSha, 'systemd_unit_content_drift_' + unit)
}

async function runWaitEnvProbe(nonce: string) {
  const workspace = process.env.HACHIMI_WORKSPACE ?? '/var/lib/hachimi/workspace'
  const workerSocket = process.env.HACHIMI_EXECUTOR_SOCKET ?? '/run/hachimi-acp/worker.sock'
  const launch = createWaitLauncher({ workspace, workerSocket })
  const command = `umask && echo "HOME=$HOME" && test -z "$(ls -A "$HOME/.gemini" 2>/dev/null)" && echo "PROBE_OK_${nonce}"`
  for (const environment of ['clean', 'tools'] as const) {
    const chunks: Buffer[] = []
    const proc = await launch({ cwd: workspace, project: false, command, environment, output: (d) => chunks.push(d) })
    let timer: ReturnType<typeof setTimeout> | undefined
    const exit = await (async () => {
      try {
        return await Promise.race([
          proc.closed,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => { void proc.stop().finally(() => reject(new Error('wait_env_probe_timeout_' + environment))) }, 30_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    })()
    const output = Buffer.concat(chunks).toString('utf8')
    assertCondition(exit.reason === 'exit' && exit.code === 0, `wait_env_probe_failed_${environment}:${JSON.stringify(exit)}:${output}`)
    assertCondition(/(?:^|\n)0?022(?:\r?\n|$)/u.test(output), `wait_env_probe_umask_mismatch_${environment}:${output}`)
    assertCondition(output.includes(`PROBE_OK_${nonce}`), `wait_env_probe_marker_missing_${environment}:${output}`)
    if (environment === 'clean') {
      assertCondition(output.includes('HOME=/run/hachimi-build/home'), `wait_env_probe_clean_home_mismatch:${output}`)
    } else {
      assertCondition(output.includes('HOME=/var/lib/hachimi/agent'), `wait_env_probe_tools_home_mismatch:${output}`)
    }
  }
}

async function checkSockets(paths: string[]) {
  const results: Record<string, boolean> = {}
  for (const socketPath of paths) {
    const info = await stat(socketPath).catch(() => undefined)
    results[socketPath] = Boolean(info?.isSocket())
  }
  return results
}

async function checkAppArmor() {
  const profiles = await readFile('/sys/kernel/security/apparmor/profiles', 'utf8').catch(() => '')
  const lines = profiles.split(/\r?\n/u)
  const executor = lines.some((line) => line.startsWith('hachimi-executor ') && line.includes('(enforce)'))
  const tool = lines.some((line) => line.startsWith('hachimi-agy-tool ') && line.includes('(enforce)'))
  return { readable: profiles.length > 0, executor, tool }
}

function rfbPointerEvent(x: number, y: number, mask: number) {
  const buf = Buffer.alloc(6)
  buf[0] = 5
  buf[1] = mask
  buf.writeUInt16BE(x, 2)
  buf.writeUInt16BE(y, 4)
  return buf
}

function rfbKeyEvent(keysym: number, down: boolean) {
  const buf = Buffer.alloc(8)
  buf[0] = 4
  buf[1] = down ? 1 : 0
  buf.writeUInt32BE(keysym, 4)
  return buf
}

async function sendVncText(gatewayUrl: string, token: string, text: string, first: DesktopView, next: DesktopView, checkFence: () => Promise<void>) {
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const deviceId = 'smoke-' + text
  const identity = (view: DesktopView) => ({ scopeId: view.scopeId, expectedOwnerId: view.ownerId, expectedIncarnation: view.incarnation })
  const ticketRes = await fetch(gatewayUrl + '/api/desktop/ticket', {
    method: 'POST', headers, body: JSON.stringify({ mode: 'takeover', protocol: 2, deviceId, ...identity(first) }),
  })
  assertCondition(ticketRes.ok, 'desktop_ticket_failed_' + ticketRes.status)
  const { ticket, leaseId } = desktopTicketV2ResponseSchema.parse(await ticketRes.json())
  assertCondition(leaseId, 'missing_lease_id')
  const wsUrl = gatewayUrl.replace(/^http/u, 'ws') + '/ws/vnc?' + new URLSearchParams({ ticket })
  const ws = new WebSocket(wsUrl, { handshakeTimeout: 5000 })
  const frames: Buffer[] = []
  ws.on('message', (data) => {
    if (Buffer.isBuffer(data)) frames.push(data)
    else if (Array.isArray(data)) frames.push(Buffer.concat(data))
  })
  const waitBytes = async (minBytes: number, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const total = frames.reduce((sum, b) => sum + b.length, 0)
      if (total >= minBytes) return Buffer.concat(frames)
      await new Promise((r) => setTimeout(r, 40))
    }
    throw new Error('vnc_handshake_timeout')
  }
  try {
    await once(ws, 'open')
    const greeting = await waitBytes(12)
    assertCondition(greeting.subarray(0, 12).toString('ascii').startsWith('RFB 003.'), 'invalid_rfb_greeting')
    frames.length = 0
    ws.send(Buffer.from('RFB 003.008\n', 'ascii'))
    const secTypes = await waitBytes(2)
    const count = secTypes[0] ?? 0
    assertCondition(count > 0 && (await waitBytes(1 + count)).subarray(1, 1 + count).includes(1), 'rfb_security_none_missing')
    frames.length = 0
    ws.send(Buffer.from([1]))
    const secResult = await waitBytes(4)
    assertCondition(secResult.readUInt32BE(0) === 0, 'rfb_security_rejected')
    frames.length = 0
    ws.send(Buffer.from([1]))
    const serverInit = await waitBytes(24)
    const width = serverInit.readUInt16BE(0)
    const height = serverInit.readUInt16BE(2)
    assertCondition(width >= 640 && height >= 480, 'unexpected_vnc_geometry_' + width + 'x' + height)
    await waitBytes(24 + serverInit.readUInt32BE(20))
    async function sendFenceBarrier() {
      const payload = randomBytes(8)
      const fence = Buffer.alloc(9 + payload.length)
      fence[0] = 248
      fence.writeUInt32BE(0x80000001, 4)
      fence[8] = payload.length
      payload.copy(fence, 9)
      ws.send(fence)
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        for (const frame of frames.splice(0)) {
          if (frame[0] !== 248 || frame.length < 9) continue
          const flags = frame.readUInt32BE(4)
          if (flags & 0x80000000) {
            const reply = Buffer.from(frame)
            reply.writeUInt32BE(flags & 3, 4)
            ws.send(reply)
          } else if ((flags & 1) && frame.subarray(9).equals(payload)) return
        }
        await delay(25)
      }
      throw new Error('vnc_input_fence_timeout')
    }
    frames.length = 0
    // A client BlockBefore reply proves TigerVNC has consumed the pointer click & keystrokes before
    // the independent HTTP focus request can close the gateway input gate.
    async function typeAndDrain(word: string) {
      const x = Math.floor(width / 2)
      const y = Math.floor(height / 2)
      for (const mask of [0, 1, 0]) ws.send(rfbPointerEvent(x, y, mask))
      await sendFenceBarrier()
      // Allow Chromium's renderer to process the X11 click & focus the textarea before keystrokes arrive.
      await delay(150)
      for (const ch of word) {
        ws.send(rfbKeyEvent(ch.charCodeAt(0), true))
        ws.send(rfbKeyEvent(ch.charCodeAt(0), false))
      }
      await sendFenceBarrier()
    }
    const encodings = Buffer.from([2, 0, 0, 1, 0, 0, 0, 0])
    encodings.writeInt32BE(-312, 4)
    ws.send(encodings)
    await checkFence()
    await typeAndDrain(text + 'a')
    ws.send(JSON.stringify({ type: 'hachimi.cutover', cutoverSeq: 1 }))
    const focus = await fetch(gatewayUrl + '/api/desktop/focus', {
      method: 'POST', headers, body: JSON.stringify({ deviceId, leaseId, ...identity(next), cutoverSeq: 1 }),
      signal: AbortSignal.timeout(12_000),
    })
    assertCondition(focus.ok && desktopFocusResponseSchema.parse(await focus.json()).scopeId === next.scopeId, 'cutover_failed')
    await typeAndDrain(text + 'b')
  } finally {
    try {
      const released = await fetch(gatewayUrl + '/api/desktop/release', {
        method: 'POST', headers, body: JSON.stringify({ deviceId, leaseId }), signal: AbortSignal.timeout(5000),
      })
      assertCondition(released.status === 204, 'desktop_release_failed')
    } finally { ws.terminate() }
  }
}

type Session = Awaited<ReturnType<ReturnType<typeof createDesktopMcpBridge>['openSession']>>

async function observed(session: Session, expression: string, signal: AbortSignal) {
  const result = await session.callTool('browser_evaluate', { function: expression }, signal) as { content?: { text?: string }[] }
  const text = result.content?.[0]?.text
  assertCondition(typeof text === 'string' && text.startsWith('### Result\n'), 'unexpected_browser_evaluate_result')
  return JSON.parse(text.slice('### Result\n'.length)) as unknown
}

async function waitForValue(session: Session, expression: string, expected: string, signal: AbortSignal) {
  const deadline = Date.now() + 10_000
  do {
    try {
      if (await observed(session, expression, signal) === expected) return
    } catch (error) {
      if (signal.aborted) throw error
      // Transient navigation (e.g. Execution context was destroyed) can occur right after form submit.
    }
    await delay(100, undefined, { signal })
  } while (Date.now() < deadline)
  throw new Error('desktop_page_did_not_reach_expected_state')
}

async function verifyVault(nonce: string, session: Session, scope: { scopeId: string; grantGen: number },
  control: ReturnType<typeof createDesktopControlClient>, signal: AbortSignal) {
  const origin = fixtureOrigin(nonce)
  await session.callTool('browser_navigate', { url: 'about:blank' }, signal)
  await session.callTool('browser_evaluate', { function: `() => { document.title = ${JSON.stringify(nonce)} }` }, signal)
  await waitForValue(session, '() => document.title', 'fixture-ready', signal)
  const workDir = await mkdtemp(join(tmpdir(), 'hachimi-vault-smoke-'))
  try {
    using db = openDatabase(join(workDir, 'vault.sqlite'))
    const keyPath = join(workDir, 'vault.keys.json')
    await writeFile(keyPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(workDir, keyPath)
    const password = randomBytes(24).toString('hex')
    const seed = Array.from(randomBytes(32), byte => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[byte % 32]).join('')
    const username = 'smoke@example.test'
    const entry = vaultEntries(db, vault, () => {}).create(vaultEntryCreateSchema.parse({
      kind: 'login', label: 'Smoke', siteOrigin: origin, username, password, totpSeed: seed,
    }))
    assertCondition(JSON.stringify(listVaultLogins(db, vault, {})).includes(entry.id), 'vault_entry_missing')
    await session.callTool('browser_navigate', { url: origin + '/login' }, signal)
    const binding = { ...scope, control: {
      async vaultInspect(...args: Parameters<typeof control.vaultInspect>) {
        const inspected = await control.vaultInspect(...args).catch(() => { throw new Error('transactional_inspect_required') })
        assertCondition(inspected.origin === origin, 'vault_inspect_wrong_origin')
        return inspected
      },
      vaultFill: control.vaultFill,
    } }
    const fill = (name: 'browser_fill_vault_login' | 'browser_fill_vault_totp', selectors: object) => fillVaultBrowser(db, vault, session, name,
      { credentialId: entry.id, ...selectors }, signal, () => signal.throwIfAborted(), binding)
    await fill('browser_fill_vault_login', { usernameSelector: '#u', submitSelector: '#next' })
    await waitForValue(session, '() => location.pathname', '/password', signal)
    await fill('browser_fill_vault_login', { passwordSelector: '#p', submitSelector: '#go' })
    await waitForValue(session, '() => location.pathname', '/otp', signal)
    const started = Date.now()
    await fill('browser_fill_vault_totp', {})
    await session.callTool('browser_evaluate', { function: '() => { document.querySelector("#verify").click() }' }, signal)
    await waitForValue(session, '() => location.pathname', '/done', signal)
    const digest = await observed(session, '() => document.querySelector("output").textContent', signal)
    const codes = [generateTotp(seed, started).code, generateTotp(seed).code]
    const usedCode = codes.find(code => submissionDigest(username, password, code) === digest)
    assertCondition(usedCode, 'vault_submission_mismatch')
    const scrubbed = JSON.stringify(scrubDesktopReply(vault, { text: password + ' ' + usedCode }))
    assertCondition(!scrubbed.includes(password) && !scrubbed.includes(usedCode), 'vault_redaction_failed')
  } finally { await rm(workDir, { recursive: true, force: true }) }
}

async function navigateConcurrently(sessions: Session[], nonce: string, signal: AbortSignal) {
  const waiting = new Map<string, ServerResponse>()
  const labels = ['a', 'b']
  const server = createServer((req, res) => {
    const label = labels.find(id => req.url === '/' + nonce + '/' + id)
    if (!label || waiting.has(label)) return res.writeHead(404).end()
    waiting.set(label, res)
    // Neither navigation can return until both scoped tool calls reach the server.
    if (waiting.size === labels.length) for (const [id, reply] of waiting) {
      reply.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      reply.end('<title>' + nonce + id + '</title><textarea autofocus style="position:fixed;inset:0;width:100%;height:100%"></textarea>')
    }
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening', { signal })
    const address = server.address()
    assertCondition(address && typeof address === 'object', 'concurrency_target_not_listening')
    await Promise.all(sessions.map((session, i) => session.callTool('browser_navigate',
      { url: 'http://127.0.0.1:' + address.port + '/' + nonce + '/' + labels[i] }, signal)))
    assertCondition(waiting.size === 2, 'worker_navigations_did_not_overlap')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

async function runDesktopProbe(gatewayUrl: string, token: string, nonce: string) {
  const endpoint = process.env.HACHIMI_DESKTOP_MCP_URL ?? defaultDesktopMcpUrl
  const bridge = createDesktopMcpBridge(endpoint)
  const control = createDesktopControlClient(endpoint)
  const stop = new AbortController()
  const interrupt = () => stop.abort()
  process.once('SIGTERM', interrupt)
  process.once('SIGINT', interrupt)
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(100_000)])
  const scopes = ['a', 'b'].map(label => {
    const scopeId = 'smoke-' + nonce + '-' + label
    return { scopeId, label, ownerId: scopeId, grantGen: 1 }
  })
  const sessions: Session[] = []
  async function views(requestSignal = signal) {
    const response = await fetch(gatewayUrl + '/api/desktop/views', { headers: { authorization: 'Bearer ' + token }, signal: requestSignal })
    assertCondition(response.ok, 'desktop_views_failed')
    return desktopViewsResponseSchema.parse(await response.json())
  }
  try {
    for (const scope of scopes) {
      await control.activateScope(scope, signal)
      sessions.push(await bridge.openSession(signal, scope))
    }
    await navigateConcurrently(sessions, nonce, signal)
    const state = await views()
    const [a, b] = scopes.map(scope => state.views.find(view => view.scopeId === scope.scopeId && view.windowAlive
      && view.ownerId === scope.ownerId && view.activeTitle === nonce + scope.label))
    assertCondition(a && b && a.scopeId !== b.scopeId, 'two_scoped_windows_missing')
    await sendVncText(gatewayUrl, token, nonce, a, b, async () => {
      const fenced = await control.getStatus(signal)
      assertCondition(fenced.daemonFence === 'fenced' && fenced.focusedScopeId === a.scopeId, 'takeover_fence_missing')
      await Promise.all(sessions.map(async session => {
        const deadline = AbortSignal.timeout(2000)
        try {
          await session.callTool('browser_evaluate', { function: '() => { document.title = "unexpected-worker-effect" }' }, deadline)
        } catch (error) {
          if (deadline.aborted && !signal.aborted) return
          throw error
        }
        throw new Error('worker_executed_during_human_takeover')
      }))
    })
    await Promise.all(sessions.map((session, i) => waitForValue(session, '() => document.title', nonce + scopes[i]!.label, signal)))
    await Promise.all(sessions.map((session, i) => waitForValue(session, '() => document.querySelector("textarea").value', nonce + scopes[i]!.label, signal)))
    await verifyVault(nonce, sessions[0]!, scopes[0]!, control, signal)
  } finally {
    try { await Promise.all(sessions.map(session => session.close())) }
    finally {
      process.off('SIGTERM', interrupt)
      process.off('SIGINT', interrupt)
      const revoked = await Promise.allSettled(scopes.map(scope => control.revokeScope({ ...scope, closeWindows: true })))
      assertCondition(revoked.every(result => result.status === 'fulfilled' && result.value.ok && !result.value.ignored), 'desktop_scope_cleanup_failed')
      assertCondition(!(await views(AbortSignal.timeout(5000))).views.some(view => scopes.some(scope => scope.scopeId === view.scopeId)), 'desktop_windows_left_open')
    }
  }
}

async function verifyGatewayVaultCrud(gatewayUrl: string, token: string) {
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const password = 'gw_pw_' + randomBytes(12).toString('hex')
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const seed = Array.from(randomBytes(32), (b) => alphabet[b % alphabet.length]).join('')
  const createRes = await fetch(gatewayUrl + '/api/vault/entries', {
    method: 'POST', headers, body: JSON.stringify({
      kind: 'login', label: 'smoke-vps-live-temp', siteOrigin: 'https://smoke-check.example.test',
      username: 'smoke@example.test', password, totpSeed: seed.match(/.{4}/gu)!.join(' - '),
    }),
  })
  assertCondition(createRes.status === 201, 'gateway_vault_create_failed_' + createRes.status)
  const created = vaultEntrySchema.parse(await createRes.json())
  try {
    const listRes = await fetch(gatewayUrl + '/api/vault/entries', { headers })
    assertCondition(listRes.ok, 'gateway_vault_list_failed_' + listRes.status)
    const listText = await listRes.text()
    assertCondition(listText.includes(created.id) && !listText.includes(password) && !listText.includes(seed), 'gateway_vault_leak')
    return true
  } finally {
    const deleted = await fetch(gatewayUrl + '/api/vault/entries/' + created.id, { method: 'DELETE', headers })
    assertCondition(deleted.ok, 'isolated_vault_delete_failed')
  }
}

async function verifyOauthRedirectReachability(oauthRedirectUri: string, configuredDomain: string | undefined) {
  let oauthUrl: URL
  try {
    oauthUrl = new URL(oauthRedirectUri)
  } catch {
    throw new Error('oauth_redirect_invalid_url:' + oauthRedirectUri)
  }
  assertCondition(
    oauthUrl.protocol === 'https:'
    && oauthUrl.pathname === '/mcp-oauth/callback'
    && !oauthUrl.search
    && !oauthUrl.hash
    && !oauthUrl.username
    && !oauthUrl.password,
    'oauth_redirect_invalid:' + oauthRedirectUri,
  )
  if (configuredDomain && oauthUrl.hostname.endsWith('.ts.net') && !configuredDomain.endsWith('.ts.net')) {
    throw new Error('oauth_redirect_stale_tailscale:' + oauthRedirectUri + '_for_domain_' + configuredDomain)
  }
  let healthRes: Response
  try {
    healthRes = await fetch(oauthUrl.origin + '/health', { redirect: 'manual', signal: AbortSignal.timeout(8000) })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error('oauth_health_unreachable:' + oauthUrl.origin + ':' + reason)
  }
  assertCondition(healthRes.ok, 'oauth_health_status_' + healthRes.status + '_' + oauthUrl.origin)
  const healthBody = await healthRes.text()
  let healthStatus: unknown
  try {
    healthStatus = (JSON.parse(healthBody) as { status?: unknown }).status
  } catch {
    throw new Error('oauth_health_invalid_json_' + oauthUrl.origin)
  }
  assertCondition(healthStatus === 'ok', 'oauth_health_unexpected_body_' + oauthUrl.origin)

  let callbackRes: Response
  try {
    callbackRes = await fetch(oauthUrl.href, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error('oauth_callback_unreachable:' + oauthUrl.href + ':' + reason)
  }
  assertCondition(callbackRes.status === 400, 'oauth_callback_unexpected_status_' + callbackRes.status + '_' + oauthUrl.href)
  return true
}

async function main() {
  const [mode, nonce, url] = process.argv.slice(2)
  if (mode === '--vault-fixture' || mode === '--desktop-probe' || mode === '--wait-env-probe') {
    assertCondition(nonce && /^[a-f0-9]{24}$/u.test(nonce), 'invalid_probe_nonce')
    if (mode === '--vault-fixture') return serveVpsVaultFixture(nonce)
    if (mode === '--wait-env-probe') return runWaitEnvProbe(nonce)
    const token = process.env.HACHIMI_VPS_TOKEN
    assertCondition(url && token, 'missing_probe_gateway')
    return runDesktopProbe(url, token, nonce)
  }

  if (process.platform !== 'linux' && !process.argv.includes('--allow-non-linux')) {
    console.log(JSON.stringify({ skipped: true, reason: 'linux_vps_only' }))
    return
  }

  const startedAt = Date.now()
  const gwPort = await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_PORT')
  const gatewayUrl = (process.env.HACHIMI_VPS_URL ?? ('http://127.0.0.1:' + (gwPort || '8787'))).replace(/\/+$/u, '')
  const token = process.env.HACHIMI_VPS_TOKEN ?? await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_AUTH_TOKEN')
  assertCondition(token, 'missing_gateway_bearer_token')
  // Authenticating a paired device updates its last-seen row in the production DB.
  assertCondition(!/^hch_dev_[\w-]{43}$/u.test(token), 'smoke_requires_gateway_bearer_instead_of_device_token')

  const healthDeadline = Date.now() + 25_000
  let healthOk = false
  while (Date.now() < healthDeadline) {
    try {
      const healthRes = await fetch(gatewayUrl + '/health', { signal: AbortSignal.timeout(2000) })
      if (healthRes.ok) {
        healthOk = true
        break
      }
    } catch {
      // Gateway may still be completing SQLite migration/startup right after systemd restart.
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  assertCondition(healthOk, 'health_timeout_' + gatewayUrl)
  const capRes = await fetch(gatewayUrl + '/api/v2/capabilities', { headers: { authorization: 'Bearer ' + token } })
  assertCondition(capRes.ok, 'capabilities_failed_' + capRes.status)
  const capabilities = v2CapabilitiesSchema.parse(await capRes.json())
  assertCondition(capabilities.protocolVersions.includes(2), 'unexpected_protocol_version')
  const routerDisabled = await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_ROUTER_MODEL_COORDINATION') === 'false'
  if (!routerDisabled) {
    assertCondition(capabilities.routerModelCoordinationEnabled, 'router_coordination_unavailable')
  }

  const requiredUnits = ['hachimi-gw.service', 'hachimi-agent.socket', 'hachimi-router.socket']
  if (capabilities.desktopEnabled) requiredUnits.push('hachimi-desktop.service')
  const systemdMajor = await detectSystemdMajor()
  const optDir = process.env.HACHIMI_OPT_DIR ?? '/opt/hachimi'
  const devToolSockets = systemdMajor >= 257 ? ['hachimi-development.socket', 'hachimi-tools.socket'] : []
  const devToolTemplates = systemdMajor >= 257 ? ['hachimi-development@.service', 'hachimi-tools@.service'] : []
  const services = await Promise.all([...requiredUnits, ...devToolSockets].map(checkSystemdUnit))
  for (const svc of services) assertCondition(svc.active, 'systemd_unit_inactive_' + svc.unit + ':' + svc.state)

  let devToolUnitsVerified = false
  let devToolProbesVerified = false
  if (systemdMajor >= 257) {
    for (const sockUnit of devToolSockets) {
      const enabled = await runIsolatedCommand('systemctl', ['is-enabled', sockUnit])
      assertCondition(enabled.exitCode === 0 && enabled.output.trim() === 'enabled', 'systemd_unit_not_enabled_' + sockUnit)
      const meta = await checkUnitMeta(sockUnit)
      assertCondition(!meta.needDaemonReload, 'systemd_unit_needs_daemon_reload_' + sockUnit)
      await verifyUnitFileSync(optDir, sockUnit)
    }
    for (const tmplUnit of devToolTemplates) {
      const meta = await checkUnitMeta(tmplUnit.replace('@.', '@hachimi-check.'))
      assertCondition(meta.loadState === 'loaded', 'systemd_template_not_loaded_' + tmplUnit + ':' + meta.loadState)
      assertCondition(!meta.needDaemonReload, 'systemd_unit_needs_daemon_reload_' + tmplUnit)
      await verifyUnitFileSync(optDir, tmplUnit)
    }
    devToolUnitsVerified = true
  }

  const sockets = await checkSockets([
    '/run/hachimi-acp/worker.sock',
    '/run/hachimi-acp/workbench.sock',
    '/run/hachimi-acp/auth.sock',
    '/run/hachimi-acp/project.sock',
    '/run/hachimi-acp/router.sock',
    ...(systemdMajor >= 257 ? ['/run/hachimi-acp/development.sock', '/run/hachimi-acp/tools.sock'] : []),
  ])
  for (const [path, ok] of Object.entries(sockets)) assertCondition(ok, 'missing_socket_' + path)

  if (systemdMajor >= 257) {
    const probeNonce = randomBytes(12).toString('hex')
    const waitProbe = await runIsolatedCommand('runuser', ['-u', 'hachimi-gw', '--', process.execPath, selfPath, '--wait-env-probe', probeNonce], {
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    })
    assertCondition(waitProbe.exitCode === 0, 'wait_env_probe_failed: ' + waitProbe.errors + ' ' + waitProbe.output)
    devToolProbesVerified = true
  }

  const isolationBackend = resolveLinuxIsolationBackend()
  const isolationManifest = readIsolationManifest()
  let apparmor: Awaited<ReturnType<typeof checkAppArmor>> | undefined
  let bwrapVerified = false
  if (isolationBackend === 'apparmor') {
    apparmor = await checkAppArmor()
    assertCondition(apparmor.readable && apparmor.executor && apparmor.tool, 'apparmor_profiles_not_enforced')
  } else {
    assertCondition(isolationManifest?.backend === 'bwrap-systemd', 'isolation_manifest_missing_or_invalid')
    rootFile(bwrapExecutable, 'linux_bwrap_invalid')
    accessSync(bwrapExecutable, constants.X_OK)
    bwrapVerified = true
  }

  const coordPort = Number(await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_ROUTER_COORD_PORT') ?? 18791)
  const routerFirewall = Boolean(readRouterFirewallReceipt(coordPort))
  assertCondition(routerFirewall, 'router_firewall_missing')

  const configuredDomain = await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_DOMAIN')
  const oauthRedirectUri = await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_OAUTH_REDIRECT_URI')
  let oauthCallbackVerified = false
  if (oauthRedirectUri && process.env.HACHIMI_SKIP_OAUTH_REACHABILITY !== '1') {
    oauthCallbackVerified = await verifyOauthRedirectReachability(oauthRedirectUri, configuredDomain)
  }

  let vaultCrudVerified = false
  if (capabilities.vaultStatus === 'ready') {
    const isolation = await createIsolation()
    try {
      const vaultKeysPath = join(isolation.root, 'vault.keys.json')
      await writeFile(vaultKeysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
      const isolated = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', { vaultKeysPath, heartbeat: false })
      try { vaultCrudVerified = await verifyGatewayVaultCrud(isolated.url, isolated.authToken) }
      finally { await isolated.stop() }
    } finally { await isolation.cleanup() }
  }

  if (capabilities.desktopEnabled) {
    assertCondition(capabilities.desktopAutomationEnabled, 'desktop_daemon_unavailable')
    const id = randomBytes(12).toString('hex')
    const endpoint = await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_DESKTOP_MCP_URL') ?? defaultDesktopMcpUrl
    const results = await Promise.all([
      runIsolatedCommand('runuser', ['-u', 'hachimi-desk', '--', process.execPath, selfPath, '--vault-fixture', id]),
      runIsolatedCommand('runuser', ['-u', 'hachimi-gw', '--', process.execPath, selfPath, '--desktop-probe', id, gatewayUrl], {
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HACHIMI_VPS_TOKEN: token, HACHIMI_DESKTOP_MCP_URL: endpoint },
      }),
    ])
    const failed = results.flatMap((result, i) => result.exitCode === 0 ? [] : [(i ? 'scope probe: ' : 'HTTPS fixture: ') + result.errors])
    assertCondition(!failed.length, 'desktop_probe_failed: ' + failed.join('\n'))
  }

  console.log(JSON.stringify({
    passed: true,
    durationMs: Date.now() - startedAt,
    services,
    sockets,
    systemdMajor,
    devToolUnitsVerified,
    devToolProbesVerified,
    isolationBackend,
    isolationManifest,
    apparmor,
    bwrapVerified,
    routerFirewall,
    oauthCallbackVerified,
    capabilities: {
      protocolVersions: capabilities.protocolVersions,
      desktopEnabled: capabilities.desktopEnabled,
      desktopAutomationEnabled: capabilities.desktopAutomationEnabled,
      vaultStatus: capabilities.vaultStatus,
    },
    vaultCrudVerified,
    vncKeystrokesVerified: capabilities.desktopEnabled,
    multiWindowVerified: capabilities.desktopEnabled,
    vaultMcpVerified: capabilities.desktopEnabled,
  }))
}

await main()
