import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { v2CapabilitiesSchema, vaultEntryCreateSchema, vaultEntrySchema, wsTicketSchema } from '@hachimi/protocol'
import { readRouterFirewallReceipt } from '../../../apps/server/src/acp/router-vps.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { generateTotp } from '../../../apps/server/src/security/totp.ts'
import { createVaultStore } from '../../../apps/server/src/security/vault-store.ts'
import { createDesktopMcpBridge, defaultDesktopMcpUrl } from '../../../apps/server/src/services/desktop-mcp-bridge.ts'
import { fillVaultBrowser, listVaultLogins, scrubDesktopReply } from '../../../apps/server/src/services/vault-browser-fill.ts'
import { vaultEntries } from '../../../apps/server/src/services/vault-entries.ts'
import { runIsolatedCommand, startIsolatedProcess } from './isolated-process.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const certPath = join(root, 'apps/server/tests/fixtures/outbound-tls-cert.pem')
const keyPath = join(root, 'apps/server/tests/fixtures/outbound-tls-key.pem')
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

async function reservePort() {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  await once(server, 'close')
  assertCondition(address && typeof address !== 'string', 'unable_to_reserve_port')
  return address.port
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

async function sendVncText(gatewayUrl: string, token: string, text: string) {
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const ticketRes = await fetch(gatewayUrl + '/api/desktop/ticket', {
    method: 'POST', headers, body: JSON.stringify({ mode: 'takeover', deviceId: 'smoke-vps-live' }),
  })
  assertCondition(ticketRes.ok, 'desktop_ticket_failed_' + ticketRes.status)
  const { ticket } = wsTicketSchema.parse(await ticketRes.json())
  const wsUrl = gatewayUrl.replace(/^http/u, 'ws') + '/ws/vnc?' + new URLSearchParams({ ticket })
  const ws = new WebSocket(wsUrl)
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
    assertCondition(count > 0 && secTypes.subarray(1, 1 + count).includes(1), 'rfb_security_none_missing')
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
    const cx = Math.floor(width / 2)
    const cy = Math.floor(height / 2)
    ws.send(rfbPointerEvent(cx, cy, 0))
    ws.send(rfbPointerEvent(cx, cy, 1))
    ws.send(rfbPointerEvent(cx, cy, 0))
    await new Promise((r) => setTimeout(r, 150))
    for (const ch of text) {
      const code = ch.charCodeAt(0)
      ws.send(rfbKeyEvent(code, true))
      ws.send(rfbKeyEvent(code, false))
    }
    await new Promise((r) => setTimeout(r, 300))
    return { width, height }
  } finally {
    ws.close()
    await fetch(gatewayUrl + '/api/desktop/release', {
      method: 'POST', headers, body: JSON.stringify({ deviceId: 'smoke-vps-live' }),
    }).catch(() => undefined)
  }
}

async function runDesktopVncProbe(gatewayUrl: string, token: string, probeWord: string) {
  const endpoint = process.env.HACHIMI_DESKTOP_MCP_URL ?? defaultDesktopMcpUrl
  const bridge = createDesktopMcpBridge(endpoint)
  const controller = new AbortController()
  const session = await bridge.openSession(controller.signal)
  try {
    const html = '<!doctype html><html><body style="margin:0"><textarea id="vnc-probe" style="position:fixed;inset:0;width:100vw;height:100vh;font-size:24px" autofocus></textarea></body></html>'
    await session.callTool('browser_navigate', { url: 'data:text/html,' + encodeURIComponent(html) }, controller.signal)
    await session.callTool('browser_snapshot', {}, controller.signal)
    await session.callTool('browser_click', { target: 'e1' }, controller.signal)
    await session.callTool('browser_evaluate', {
      function: '() => { const el = document.getElementById("vnc-probe"); if (el) { el.value = ""; el.focus(); } return el ? "focused" : "missing"; }',
    }, controller.signal)
    const vnc = await sendVncText(gatewayUrl, token, probeWord)
    const result = await session.callTool('browser_evaluate', {
      function: '() => document.getElementById("vnc-probe")?.value ?? ""',
    }, controller.signal)
    console.log(JSON.stringify({ ok: true, vnc, result }))
  } finally {
    await session.close()
    controller.abort()
  }
}

async function invokeDesktopVncProbe(gatewayUrl: string, token: string, probeWord: string) {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  const cmd = isRoot ? 'runuser' : process.execPath
  const args = isRoot
    ? ['-u', 'hachimi-gw', '--', process.execPath, selfPath, '--desktop-vnc-probe', gatewayUrl, probeWord]
    : [selfPath, '--desktop-vnc-probe', gatewayUrl, probeWord]
  const res = await runIsolatedCommand(cmd, args, {
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      HACHIMI_VPS_TOKEN: token,
    },
  })
  assertCondition(res.exitCode === 0, 'desktop_vnc_probe_failed: ' + (res.errors || res.output))
  const lastLine = res.output.split(/\r?\n/u).filter(Boolean).at(-1) ?? '{}'
  return JSON.parse(lastLine) as { ok?: boolean; vnc?: { width: number; height: number }; result?: unknown }
}

async function verifyVaultLoginHeadlessOnVps() {
  const mcpBin = [
    await readEnvValue('/etc/hachimi/desktop.env', 'HACHIMI_PLAYWRIGHT_MCP'),
    '/usr/local/bin/playwright-mcp',
    '/usr/bin/playwright-mcp',
    join(root, 'node_modules/.bin/playwright-mcp'),
  ].find((candidate) => candidate && existsSync(candidate))
  const chromeBin = [
    await readEnvValue('/etc/hachimi/desktop.env', 'HACHIMI_CHROME'),
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
  ].find((candidate) => candidate && existsSync(candidate))
  assertCondition(mcpBin && chromeBin, 'missing_vps_playwright_mcp_or_chrome')

  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)])
  const state = { username: '', password: '', otp: '' }
  const target = createHttpsServer({ cert, key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
      if (url.pathname === '/login') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><form method="post" action="/step2"><input type="hidden" name="action" value="u"><input id="u" name="u" type="email"><button id="next" type="submit">Next</button></form></body></html>')
      } else if (url.pathname === '/step2') {
        state.username = params.get('u') ?? ''
        res.writeHead(302, { location: '/password' })
        res.end()
      } else if (url.pathname === '/password') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><form method="post" action="/step3"><input type="hidden" name="action" value="p"><input id="p" name="p" type="password"><button id="go" type="submit">Go</button></form></body></html>')
      } else if (url.pathname === '/step3') {
        state.password = params.get('p') ?? ''
        res.writeHead(302, { location: '/otp' })
        res.end()
      } else if (url.pathname === '/otp') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><form method="post" action="/done"><div class="otp">' + Array.from({ length: 6 }, (_, i) => `<input id="d${i}" name="d${i}" maxlength="1">`).join('') + '</div><button id="verify" type="submit">Verify</button></form></body></html>')
      } else if (url.pathname === '/done') {
        state.otp = Array.from({ length: 6 }, (_, i) => params.get('d' + i) ?? '').join('')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><h1>OK</h1></body></html>')
      } else {
        res.writeHead(404)
        res.end()
      }
    })
  })
  target.listen(0, '127.0.0.1')
  await once(target, 'listening')
  const address = target.address()
  assertCondition(address && typeof address !== 'string', 'target_bind_failed')
  const origin = 'https://127.0.0.1:' + address.port
  const port = await reservePort()
  const endpoint = 'http://127.0.0.1:' + port + '/mcp'
  const workDir = await mkdtemp(join(tmpdir(), 'hachimi-vps-vault-'))
  let mcpLogs = ''
  const proc = startIsolatedProcess(mcpBin, [
    '--headless', '--isolated', '--ignore-https-errors', '--no-sandbox',
    '--host', '127.0.0.1', '--port', String(port), '--output-dir', join(workDir, 'mcp-out'), '--executable-path', chromeBin,
  ], { env: { PATH: process.env.PATH, HOME: workDir, LANG: 'C.UTF-8' }, onOutput: (c) => { mcpLogs += c } })
  const controller = new AbortController()
  try {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      assertCondition(proc.child.exitCode === null, 'vps_mcp_exited_early: ' + mcpLogs)
      try {
        const probe = await fetch(endpoint, { signal: AbortSignal.timeout(1000) })
        await probe.body?.cancel().catch(() => undefined)
        break
      } catch {
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    using db = openDatabase(join(workDir, 'vault.sqlite'))
    const kPath = join(workDir, 'vault.keys.json')
    await writeFile(kPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(workDir, kPath)
    const entries = vaultEntries(db, vault, () => undefined)
    const password = 'vps_pw_' + randomBytes(12).toString('hex')
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    const seed = Array.from(randomBytes(32), (b) => alphabet[b % alphabet.length]).join('')
    const entry = entries.create(vaultEntryCreateSchema.parse({
      kind: 'login', label: 'VPS Live Login', siteOrigin: origin + '/login',
      username: 'vps-smoke@example.test', password, totpSeed: seed.match(/.{4}/gu)!.join(' '),
    }))
    const bridge = createDesktopMcpBridge(endpoint)
    const session = await bridge.openSession(controller.signal)
    try {
      const listed = JSON.stringify(listVaultLogins(db, vault, {}))
      assertCondition(listed.includes(entry.id) && !listed.includes(password), 'list_vault_logins_invalid')
      await session.callTool('browser_navigate', { url: origin + '/login' }, controller.signal)
      const r1 = await fillVaultBrowser(db, vault, session, 'browser_fill_vault_login',
        { credentialId: entry.id, usernameSelector: '#u', submitSelector: '#next' }, controller.signal, () => undefined)
      assertCondition(JSON.parse(r1.content[0]!.text).step === 'username', 'step1_failed')
      const waitPath = async (expected: string) => {
        const end = Date.now() + 8000
        while (Date.now() < end) {
          const cur = JSON.stringify(await session.callTool('browser_evaluate', { function: '() => location.pathname' }, controller.signal))
          if (cur.includes(expected)) return
          await new Promise((r) => setTimeout(r, 100))
        }
        throw new Error('navigation_timeout_' + expected)
      }
      await waitPath('/password')
      const r2 = await fillVaultBrowser(db, vault, session, 'browser_fill_vault_login',
        { credentialId: entry.id, passwordSelector: '#p', submitSelector: '#go' }, controller.signal, () => undefined)
      assertCondition(JSON.parse(r2.content[0]!.text).step === 'password', 'step2_failed')
      await waitPath('/otp')
      const started = Date.now()
      await fillVaultBrowser(db, vault, session, 'browser_fill_vault_totp', { credentialId: entry.id }, controller.signal, () => undefined)
      await session.callTool('browser_evaluate', { function: '() => document.querySelector("#verify").click()' }, controller.signal)
      await waitPath('/done')
      assertCondition(state.username === 'vps-smoke@example.test', 'submitted_username_mismatch')
      assertCondition(state.password === password, 'submitted_password_mismatch')
      const validCodes = [generateTotp(seed, started).code, generateTotp(seed).code]
      assertCondition(validCodes.includes(state.otp), 'submitted_otp_mismatch')
      const scrubbed = JSON.stringify(scrubDesktopReply(vault, { text: password + ' ' + state.otp }))
      assertCondition(!scrubbed.includes(password) && !scrubbed.includes(state.otp), 'secret_leak_detected')
      return true
    } finally {
      await session.close()
    }
  } finally {
    controller.abort()
    await proc.stop()
    target.close()
    await once(target, 'close')
    await rm(workDir, { recursive: true, force: true })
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
    await fetch(gatewayUrl + '/api/vault/entries/' + created.id, { method: 'DELETE', headers }).catch(() => undefined)
  }
}

async function main() {
  const probeIdx = process.argv.indexOf('--desktop-vnc-probe')
  if (probeIdx !== -1) {
    const gatewayUrl = process.argv[probeIdx + 1]
    const probeWord = process.argv[probeIdx + 2]
    const token = process.env.HACHIMI_VPS_TOKEN
    assertCondition(gatewayUrl && probeWord && token, 'invalid_probe_args')
    await runDesktopVncProbe(gatewayUrl, token, probeWord)
    return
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

  const healthDeadline = Date.now() + 15_000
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
  const services = await Promise.all(requiredUnits.map(checkSystemdUnit))
  for (const svc of services) assertCondition(svc.active, 'systemd_unit_inactive_' + svc.unit + ':' + svc.state)

  const sockets = await checkSockets([
    '/run/hachimi-acp/worker.sock',
    '/run/hachimi-acp/workbench.sock',
    '/run/hachimi-acp/auth.sock',
    '/run/hachimi-acp/project.sock',
    '/run/hachimi-acp/router.sock',
  ])
  for (const [path, ok] of Object.entries(sockets)) assertCondition(ok, 'missing_socket_' + path)

  const apparmor = await checkAppArmor()
  if (apparmor.readable) {
    assertCondition(apparmor.executor && apparmor.tool, 'apparmor_profiles_not_enforced')
  }

  const coordPort = Number(await readEnvValue('/etc/hachimi/gateway/gateway.env', 'HACHIMI_ROUTER_COORD_PORT') ?? 18791)
  const routerFirewall = Boolean(readRouterFirewallReceipt(coordPort))

  const vaultCrudVerified = capabilities.vaultStatus === 'ready' ? await verifyGatewayVaultCrud(gatewayUrl, token) : false

  let vncKeystrokesVerified = false
  let vaultMcpVerified = false
  if (capabilities.desktopEnabled && capabilities.desktopAutomationEnabled) {
    const probeWord = 'hachimi' + randomBytes(2).toString('hex')
    const vncProbe = await invokeDesktopVncProbe(gatewayUrl, token, probeWord)
    assertCondition(JSON.stringify(vncProbe.result).includes(probeWord), 'vnc_keystrokes_not_received_in_chrome: ' + JSON.stringify(vncProbe))
    vncKeystrokesVerified = true
    vaultMcpVerified = await verifyVaultLoginHeadlessOnVps()
  }

  console.log(JSON.stringify({
    passed: true,
    durationMs: Date.now() - startedAt,
    services,
    sockets,
    apparmor,
    routerFirewall,
    capabilities: {
      protocolVersions: capabilities.protocolVersions,
      desktopEnabled: capabilities.desktopEnabled,
      desktopAutomationEnabled: capabilities.desktopAutomationEnabled,
      vaultStatus: capabilities.vaultStatus,
    },
    vaultCrudVerified,
    vncKeystrokesVerified,
    vaultMcpVerified,
  }))
}

await main()
