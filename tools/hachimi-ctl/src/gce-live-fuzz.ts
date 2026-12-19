import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { request as requestHttps } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  createAuditLeaseId, getAuditVmStatus, openAuditTunnel, startAuditVm, stopAuditVm, validateAuditVmConfig,
} from './audit-vm-client.ts'
import type { AuditVmConfig, AuditVmStartRequest } from './audit-vm-client.ts'
import { runIsolatedCommand } from './isolated-process.ts'
import { parsePositiveIntOption, runLocalLiveFuzz } from './live-ui-fuzz.ts'

const stage = '/opt/live-fuzz'

function required(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

function output(line: string) {
  appendFileSync(required('GITHUB_OUTPUT'), line + '\n')
}

function writeSshConfig(dir: string): AuditVmConfig {
  const config = validateAuditVmConfig({
    host: required('AUDIT_VM_HOST'),
    port: Number(process.env.AUDIT_VM_PORT || 22),
    privateKeyPath: join(dir, 'key'),
    knownHostsPath: join(dir, 'known_hosts'),
  })
  const name = config.port === 22 ? config.host : `[${config.host}]:${config.port}`
  writeFileSync(config.privateKeyPath, required('AUDIT_VM_SSH_KEY') + '\n', { mode: 0o600 })
  writeFileSync(config.knownHostsPath, `${name} ${required('AUDIT_VM_HOST_KEY_PUB')}\n`, { mode: 0o600 })
  return config
}

// Give Pi a per-run bearer token. The provider key stays outside the browser account,
// including its bash tools, configuration files, crash output and screenshots.
export async function startModelRelay(base: string, apiKey: string, send = requestHttps) {
  const endpoint = new URL(base.replace(/\/+$/u, '') + '/chat/completions')
  if (endpoint.protocol !== 'https:') throw new Error('Expected HTTPS model provider')
  const token = randomBytes(32).toString('hex')
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/chat/completions' ||
        req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(403).end()
      return
    }
    const upstream = send(endpoint, {
      method: 'POST', headers: {
        authorization: 'Bearer ' + apiKey, 'content-type': 'application/json',
        ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}),
      },
    }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, { 'content-type': reply.headers['content-type'] || 'text/event-stream' })
      reply.on('error', () => res.destroy()).pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })
  await new Promise<void>((ready, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', ready)
  })
  const address = server.address()
  if (!address || typeof address !== 'object') throw new Error('No relay port')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`, token,
    close() { server.close(); server.closeAllConnections() },
  }
}

async function explore(dir: string) {
  const steps = parsePositiveIntOption(required('STEPS'), '--steps', 25, 100)
  const model = required('FUZZ_LLM_MODEL')
  const base = required('FUZZ_LLM_BASE_URL')
  const key = required('FUZZ_LLM_API_KEY')
  mkdirSync(dir, { mode: 0o700 })
  const config = writeSshConfig(dir)
  const lease = {
    runId: required('GITHUB_RUN_ID'), runAttempt: required('GITHUB_RUN_ATTEMPT'),
    leaseId: createAuditLeaseId(), sha: required('CANDIDATE_SHA'),
  }
  writeFileSync(join(dir, 'lease.json'), JSON.stringify({ config, lease }), { mode: 0o600 })
  const deadline = Date.now() + 120_000
  let status
  for (;;) {
    try {
      status = await getAuditVmStatus(config)
      break
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await delay(3000)
    }
  }
  if (status.active) {
    output('foreign=true')
    throw new Error('Audit machine already has an active lease')
  }
  output('lease=requested')
  const started = await startAuditVm(config, lease)
  console.log('Verified GCE audit lease, real Router and worker capabilities for ' + started.sha)
  let disconnected = false
  const tunnel = await openAuditTunnel(config, {
    leaseId: lease.leaseId, remotePorts: started.ports, composioControlToken: started.composioControlToken,
    onUnexpectedExit: () => { disconnected = true },
  })
  try {
    const relay = await startModelRelay(base, key)
    try {
      const result = await runIsolatedCommand('sudo', [
        '-n', '-H', '-u', 'fuzz-live', 'env', `PATH=${dirname(process.execPath)}:/usr/bin:/bin`,
        process.execPath, 'tools/hachimi-ctl/src/gce-live-fuzz.ts', 'browser',
      ], {
        cwd: stage,
        input: JSON.stringify({
          targetUrl: tunnel.gatewayUrl, pairingCode: started.ownerPairingBundle, model, steps,
          token: relay.token, baseUrl: relay.baseUrl,
        }),
      })
      if (disconnected) throw new Error('Audit tunnel unexpectedly closed')
      if (result.exitCode !== 0) throw new Error('Live browser failed. See the sanitized evidence report.')
    } finally {
      relay.close()
    }
  } finally {
    await tunnel.close()
  }
}

async function stop(dir: string) {
  const { config, lease }: { config: AuditVmConfig, lease: AuditVmStartRequest } =
    JSON.parse(readFileSync(join(dir, 'lease.json'), 'utf8'))
  try {
    try {
      await stopAuditVm(config, lease)
    } finally {
      const status = await getAuditVmStatus(config)
      if (status.active) {
        if (!status.lease || !lease.leaseId.startsWith(status.lease.leaseIdPrefix) ||
            status.lease.runId !== lease.runId || status.lease.runAttempt !== lease.runAttempt) output('foreign=true')
        throw new Error('Audit machine still has an active lease')
      }
    }
    console.log('Verified audit lease released')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function browser() {
  const { token, targetUrl, pairingCode, steps, model, baseUrl } = JSON.parse(await text(process.stdin))
  process.env.FUZZ_LLM_API_KEY = token
  const summary = await runLocalLiveFuzz({
    mode: 'external', targetUrl, pairingCode, steps, model, baseUrl,
    distDir: join(stage, 'apps/web/dist'), skillDir: join(stage, 'tools/hachimi-ctl/skills/ui-stateful-fuzzer'),
    runDir: join(homedir(), 'walk'), piBin: join(stage, 'pi/node_modules/.bin/pi'),
    chromeExe: '/usr/bin/google-chrome', timeoutMs: 40 * 60_000,
  })
  if (summary.timedOut || summary.exitCode !== 0 || summary.exitSignal) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  switch (process.argv[2]) {
    case 'browser': await browser(); break
    case 'start': await explore(join(required('RUNNER_TEMP'), 'audit-ssh')); break
    case 'stop': await stop(join(required('RUNNER_TEMP'), 'audit-ssh')); break
    default: throw new Error('Expected start, browser or stop')
  }
}
