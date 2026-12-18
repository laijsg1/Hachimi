import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { startAuditComposioMockDaemon } from '../src/audit-composio-mock-main.ts'
import {
  buildAuditSshBaseArgs,
  createAuditLeaseId,
  getAuditVmStatus,
  openAuditTunnel,
  parseAuditVmStartResponse,
  sanitizeSshError,
  startAuditVm,
  stopAuditVm,
  type AuditVmClientDeps,
  type AuditVmConfig,
  type AuditVmStartRequest,
} from '../src/audit-vm-client.ts'
import { startComposioMock } from '../src/composio-mock/server.ts'
import type { startIsolatedProcess } from '../src/isolated-process.ts'

const SAMPLE_CONFIG: AuditVmConfig = {
  host: '203.0.113.10',
  port: 2222,
  privateKeyPath: '/tmp/audit-vm/ci_key',
  knownHostsPath: '/tmp/audit-vm/known_hosts',
}

const SAMPLE_START_REQUEST: AuditVmStartRequest = {
  sha: '0123456789abcdef0123456789abcdef01234567',
  runId: '987654321',
  runAttempt: '2',
  leaseId: 'abcdef0123456789abcdef0123456789',
}

function makeStartResponseJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ok: true,
    runId: SAMPLE_START_REQUEST.runId,
    runAttempt: SAMPLE_START_REQUEST.runAttempt,
    leaseId: SAMPLE_START_REQUEST.leaseId,
    sha: SAMPLE_START_REQUEST.sha,
    ports: {
      gateway: 8787,
      ops: 18789,
      composioBroker: 28791,
      composioControl: 28792,
    },
    opsToken: 'a'.repeat(64),
    composioControlToken: 'b'.repeat(64),
    ownerPairingBundle: 'hachimi-pair-v1:dGVzdC1vd25lci1idW5kbGU',
    realRouterVerified: true,
    ...overrides,
  })
}

type FakeStartedProcess = ReturnType<typeof startIsolatedProcess>

function createFakeProcessController() {
  const exitDeferred = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>()
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  let stopped = false
  let settled = false
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (settled) return
    settled = true
    child.stdout.end()
    child.stderr.end()
    exitDeferred.resolve({ code, signal })
  }
  const proc = {
    child: child as unknown as FakeStartedProcess['child'],
    exited: exitDeferred.promise,
    async stop() {
      stopped = true
      finish(0, 'SIGTERM')
      return exitDeferred.promise
    },
  } as FakeStartedProcess
  return {
    proc,
    child,
    emitStdout: (line: string) => child.stdout.write(line),
    emitStderr: (text: string) => child.stderr.write(text),
    emitError: (err: Error) => child.emit('error', err),
    finish,
    wasStopped: () => stopped,
  }
}

describe('audit-vm-client', () => {
  it('builds strict hardened SSH base arguments and rejects option injection', () => {
    const args = buildAuditSshBaseArgs(SAMPLE_CONFIG)
    expect(args).toEqual([
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'UserKnownHostsFile=/tmp/audit-vm/known_hosts',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'IdentitiesOnly=yes',
      '-i', '/tmp/audit-vm/ci_key',
      '-p', '2222',
      'hachimi-ci-audit@203.0.113.10',
    ])

    expect(() => buildAuditSshBaseArgs({ ...SAMPLE_CONFIG, host: '-oProxyCommand=evil' })).toThrow('invalid_audit_ssh_host')
    expect(() => buildAuditSshBaseArgs({ ...SAMPLE_CONFIG, user: 'bad user' })).toThrow('invalid_audit_ssh_user')
    expect(() => buildAuditSshBaseArgs({ ...SAMPLE_CONFIG, knownHostsPath: '/tmp/bad\npath' })).toThrow('invalid_audit_path_knownHostsPath')
    expect(createAuditLeaseId()).toMatch(/^[a-f0-9]{32}$/u)
  })

  it('starts audit VM with strict SSH flags, enforces realRouterVerified, and never leaks stdout/tokens on error', async () => {
    const recorded: { command: string; args: string[] }[] = []
    const deps: AuditVmClientDeps = {
      async runCommand(command, args) {
        recorded.push({ command, args })
        return { exitCode: 0, output: makeStartResponseJson(), errors: '' }
      },
    }

    const started = await startAuditVm(SAMPLE_CONFIG, SAMPLE_START_REQUEST, deps)
    expect(started.realRouterVerified).toBe(true)
    expect(started.ports).toEqual({
      gateway: 8787,
      ops: 18789,
      composioBroker: 28791,
      composioControl: 28792,
    })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.command).toBe('ssh')
    expect(recorded[0]?.args.at(-1)).toBe(
      `start ${SAMPLE_START_REQUEST.sha} ${SAMPLE_START_REQUEST.runId} ${SAMPLE_START_REQUEST.runAttempt} ${SAMPLE_START_REQUEST.leaseId}`,
    )

    // Raw stdout must NEVER be included in thrown error messages, and stderr tokens must be redacted (P1-5)
    const secretStdout = makeStartResponseJson({ opsToken: 'f'.repeat(64) })
    const leakDeps: AuditVmClientDeps = {
      async runCommand() {
        return {
          exitCode: 1,
          output: secretStdout,
          errors: `failed with Authorization: Bearer topsecret123 and bundle hachimi-pair-v1:c2VjcmV0 and hex ${'e'.repeat(64)}`,
        }
      },
    }
    let caughtError = ''
    try {
      await startAuditVm(SAMPLE_CONFIG, SAMPLE_START_REQUEST, leakDeps)
    } catch (error) {
      caughtError = error instanceof Error ? error.message : String(error)
    }
    expect(caughtError).toContain('audit_vm_start_failed (exit=1)')
    expect(caughtError).not.toContain('f'.repeat(64))
    expect(caughtError).not.toContain('topsecret123')
    expect(caughtError).not.toContain('c2VjcmV0')
    expect(caughtError).not.toContain('e'.repeat(64))
    expect(sanitizeSshError('Bearer abc123')).toBe('Bearer [REDACTED]')

    // Real-Router verification failure must throw
    expect(() => parseAuditVmStartResponse(makeStartResponseJson({ realRouterVerified: false }), SAMPLE_START_REQUEST))
      .toThrow('audit_vm_real_router_unverified')
    expect(() => parseAuditVmStartResponse(makeStartResponseJson({ realRouterVerified: undefined }), SAMPLE_START_REQUEST))
      .toThrow('audit_vm_real_router_unverified')

    // Lease mismatch in response must throw
    expect(() => parseAuditVmStartResponse(makeStartResponseJson({ leaseId: '00000000000000000000000000000000' }), SAMPLE_START_REQUEST))
      .toThrow('audit_vm_start_lease_mismatch')

    // Invalid SHA rejected before calling SSH
    await expect(startAuditVm(SAMPLE_CONFIG, { ...SAMPLE_START_REQUEST, sha: 'not-a-sha' }, deps))
      .rejects.toThrow('invalid_audit_sha')
    expect(recorded).toHaveLength(1)
  })

  it('waits for remote tunnelReady ack before sending HTTP probes/secrets and detects mid-run tunnel loss', async () => {
    const fakeProc = createFakeProcessController()
    const recordedArgs: string[][] = []
    let probeAttempt = 0
    const seenAuthHeaders: (string | null)[] = []
    const unexpectedExits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = []
    let ackEmitted = false

    const fetchImpl: typeof fetch = async (input, init) => {
      // Must NEVER send any HTTP probe or bearer token prior to remote tunnelReady ack (P1-11)
      expect(ackEmitted).toBe(true)
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'http://127.0.0.1:8787/health') {
        probeAttempt += 1
        if (probeAttempt === 1) {
          return new Response('starting', { status: 503 })
        }
        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'http://127.0.0.1:28792/__mock/health') {
        const headers = new Headers(init?.headers)
        seenAuthHeaders.push(headers.get('authorization'))
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    }

    const tunnelPromise = openAuditTunnel(
      SAMPLE_CONFIG,
      {
        leaseId: SAMPLE_START_REQUEST.leaseId,
        composioControlToken: 'c'.repeat(32),
        onUnexpectedExit: (exit) => unexpectedExits.push(exit),
      },
      {
        startProcess(_cmd, args) {
          recordedArgs.push(args)
          return fakeProc.proc
        },
        fetchImpl,
        sleep: async () => undefined,
      },
    )

    // Before ack is sent, zero probes may have run
    await Promise.resolve()
    expect(probeAttempt).toBe(0)
    expect(seenAuthHeaders).toEqual([])

    // Wrong leaseId ack must be ignored
    fakeProc.emitStdout(JSON.stringify({ ok: true, tunnelReady: true, leaseId: '00000000000000000000000000000000' }) + '\n')
    await Promise.resolve()
    expect(probeAttempt).toBe(0)

    // Matching leaseId ack unlocks probes
    ackEmitted = true
    fakeProc.emitStdout(JSON.stringify({ ok: true, tunnelReady: true, leaseId: SAMPLE_START_REQUEST.leaseId }) + '\n')

    const handle = await tunnelPromise
    expect(probeAttempt).toBe(2)
    expect(seenAuthHeaders).toEqual([`Bearer ${'c'.repeat(32)}`])
    expect(recordedArgs[0]).toEqual([
      '-T',
      '-L', '127.0.0.1:8787:127.0.0.1:8787',
      '-L', '127.0.0.1:18789:127.0.0.1:18789',
      '-L', '127.0.0.1:28791:127.0.0.1:28791',
      '-L', '127.0.0.1:28792:127.0.0.1:28792',
      ...buildAuditSshBaseArgs(SAMPLE_CONFIG),
      `tunnel ${SAMPLE_START_REQUEST.leaseId}`,
    ])

    // Simulate mid-run SSH disconnect
    fakeProc.finish(255, null)
    await handle.exited
    expect(unexpectedExits).toEqual([{ code: 255, signal: null }])
  })

  it('aborts immediately on early SSH exit before tunnelReady ack with zero probes sent', async () => {
    const fakeProc = createFakeProcessController()
    let fetchCalls = 0
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1
      throw new Error('should_not_probe')
    }

    const promise = openAuditTunnel(
      SAMPLE_CONFIG,
      {
        leaseId: SAMPLE_START_REQUEST.leaseId,
        composioControlToken: 'd'.repeat(32),
        readinessTimeoutMs: 10_000,
      },
      {
        startProcess() {
          return fakeProc.proc
        },
        fetchImpl,
        sleep: async () => undefined,
      },
    )

    fakeProc.emitStderr('channel_setup_fwd_listener_tcpip: bind: Address already in use')
    fakeProc.finish(255, null)

    await expect(promise).rejects.toThrow(/audit_tunnel_exited_early \(code=255, signal=null\).*Address already in use/u)
    expect(fetchCalls).toBe(0)
    expect(fakeProc.wasStopped()).toBe(true)
  })

  it('handles SSH child spawn error events (e.g. ENOENT) without uncaught EventEmitter crash', async () => {
    const fakeProc = createFakeProcessController()
    const promise = openAuditTunnel(
      SAMPLE_CONFIG,
      {
        leaseId: SAMPLE_START_REQUEST.leaseId,
        composioControlToken: 'd'.repeat(32),
        readinessTimeoutMs: 10_000,
      },
      {
        startProcess() {
          return fakeProc.proc
        },
        fetchImpl: async () => new Response('ok', { status: 200 }),
        sleep: async () => undefined,
      },
    )

    fakeProc.emitError(Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }))

    await expect(promise).rejects.toThrow(/audit_tunnel_spawn_error: spawn ssh ENOENT/u)
    expect(fakeProc.wasStopped()).toBe(true)
  })

  it('aborts hanging HTTP probe strictly via shared deadline AbortSignal', async () => {
    const fakeProc = createFakeProcessController()
    let observedSignalAborted = false
    const fetchImpl: typeof fetch = async (_input, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          observedSignalAborted = true
          reject(new Error('aborted_by_deadline'))
        }, { once: true })
      })
    }

    const promise = openAuditTunnel(
      SAMPLE_CONFIG,
      {
        leaseId: SAMPLE_START_REQUEST.leaseId,
        composioControlToken: 'd'.repeat(32),
        readinessTimeoutMs: 25,
        probeIntervalMs: 5,
      },
      {
        startProcess() {
          return fakeProc.proc
        },
        fetchImpl,
      },
    )

    fakeProc.emitStdout(JSON.stringify({ ok: true, tunnelReady: true, leaseId: SAMPLE_START_REQUEST.leaseId }) + '\n')

    await expect(promise).rejects.toThrow(/audit_tunnel_readiness_timeout/u)
    expect(observedSignalAborted).toBe(true)
    expect(fakeProc.wasStopped()).toBe(true)
  })

  it('enforces lease-scoped stop and redacted status responses (leaseIdPrefix only)', async () => {
    const commands: string[] = []
    const deps: AuditVmClientDeps = {
      async runCommand(_cmd, args) {
        const remote = args.at(-1) ?? ''
        commands.push(remote)
        if (remote === 'status') {
          return {
            exitCode: 0,
            output: JSON.stringify({
              active: true,
              lease: {
                runId: SAMPLE_START_REQUEST.runId,
                runAttempt: SAMPLE_START_REQUEST.runAttempt,
                leaseIdPrefix: SAMPLE_START_REQUEST.leaseId.slice(0, 8),
                sha: SAMPLE_START_REQUEST.sha,
                startedAt: '2026-12-18T14:30:00Z',
              },
            }),
            errors: '',
          }
        }
        if (remote.startsWith('stop 111 ')) {
          return { exitCode: 1, output: 'should_not_appear_in_error', errors: 'lease_mismatch' }
        }
        return { exitCode: 0, output: JSON.stringify({ ok: true, alreadyStopped: true }), errors: '' }
      },
    }

    const status = await getAuditVmStatus(SAMPLE_CONFIG, deps)
    expect(status.active).toBe(true)
    expect(status.lease?.leaseIdPrefix).toBe(SAMPLE_START_REQUEST.leaseId.slice(0, 8))

    const stopped = await stopAuditVm(SAMPLE_CONFIG, SAMPLE_START_REQUEST, deps)
    expect(stopped).toEqual({ ok: true, alreadyStopped: true })

    await expect(stopAuditVm(SAMPLE_CONFIG, {
      runId: '111',
      runAttempt: '1',
      leaseId: '00000000000000000000000000000000',
    }, deps)).rejects.toThrow(/audit_vm_stop_failed \(exit=1\): lease_mismatch$/u)

    expect(commands).toEqual([
      'status',
      `stop ${SAMPLE_START_REQUEST.runId} ${SAMPLE_START_REQUEST.runAttempt} ${SAMPLE_START_REQUEST.leaseId}`,
      'stop 111 1 00000000000000000000000000000000',
    ])
  })

  it('enforces Bearer auth directly on startComposioMock single control listener with no shadow port', async () => {
    await expect(startAuditComposioMockDaemon({
      brokerPort: 0,
      controlPort: 0,
      controlToken: 'short',
    })).rejects.toThrow('HACHIMI_COMPOSIO_CONTROL_TOKEN_required')

    const token = 'e'.repeat(32)
    const daemon = await startAuditComposioMockDaemon({
      brokerPort: 0,
      controlPort: 0,
      controlToken: token,
    })
    try {
      const unauthRes = await fetch(`${daemon.controlUrl}/__mock/health`)
      expect(unauthRes.status).toBe(401)

      const wrongTokenRes = await fetch(`${daemon.controlUrl}/__mock/health`, {
        headers: { authorization: `Bearer ${'f'.repeat(32)}` },
      })
      expect(wrongTokenRes.status).toBe(401)

      const authRes = await fetch(`${daemon.controlUrl}/__mock/health`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(authRes.status).toBe(200)
      const body = await authRes.json() as { ok: boolean; brokerUrl: string }
      expect(body.ok).toBe(true)
      expect(body.brokerUrl).toBe(daemon.brokerUrl)
    } finally {
      await daemon.close()
    }

    // Without controlAuthToken, startComposioMock remains backward-compatible for existing tests
    const legacy = await startComposioMock({ brokerPort: 0, controlPort: 0 })
    try {
      const res = await fetch(`${legacy.controlUrl}/__mock/health`)
      expect(res.status).toBe(200)
    } finally {
      await legacy.close()
    }
  })
})
