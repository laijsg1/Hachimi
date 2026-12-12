import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { decodePairingBundle, primaryBootstrapSchema } from '@hachimi/protocol'
import { createIsolation, startIsolatedServer } from '../src/isolated-process.ts'
import {
  allocateFreePort,
  buildFuzzScenario,
  collectXray,
  issueOpsPairing,
  writeScenarioAtomically,
} from '../src/ui-fuzz-sandbox.ts'

async function readEffects(dumpPath: string): Promise<string[]> {
  try {
    const raw = await readFile(dumpPath + '.effects', 'utf8')
    return raw.trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

describe('ui-fuzz-sandbox and fake-agy optional permission semantics', () => {
  it('supports reject without side-effects and allow with side-effects, ops pairing bound to proxyOrigin, and xray collection', async () => {
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    const dumpPath = join(isolation.root, 'dump.json')
    const gatewayLogPath = join(isolation.root, 'gateway.log')
    const wireLogPath = join(isolation.root, 'wire.log')

    const proxyPort = await allocateFreePort()
    const opsPort = await allocateFreePort()
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const opsToken = randomBytes(16).toString('base64url')

    const approval = buildFuzzScenario('approval')
    await writeScenarioAtomically(scenarioPath, approval.scenario)
    await writeFile(gatewayLogPath, 'boot-line\n')

    const server = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      routerEnabled: true,
      workerSlots: 2,
      ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
      fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
      fakeWireLog: wireLogPath,
    })

    const authHeaders = {
      Authorization: 'Bearer ' + server.authToken,
      'Content-Type': 'application/json',
    }

    try {
      // 1. Ops pairing code embeds proxyOrigin rather than raw gateway URL.
      const pairing = await issueOpsPairing(opsPort, opsToken, proxyOrigin, 'Fuzz Owner', 'owner')
      const bundle = decodePairingBundle(pairing.pairing)
      expect(bundle?.url).toBe(proxyOrigin)

      // 2. Reject decision skips downstream effect and delivers rejectedText cleanly.
      const sendReject = await fetch(`${server.url}/api/primary/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ localId: randomUUID(), text: '测试拒绝审批分支' }),
      })
      expect(sendReject.status).toBe(200)

      const pendingReject = await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        const perm = boot.pendingPermissions.find((p) => p.status === 'pending')
        expect(perm).toBeDefined()
        return perm!
      }, { timeout: 8000 })

      const resolveReject = await fetch(`${server.url}/api/permissions/${pendingReject.id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ outcome: 'selected', optionId: 'fuzz-reject-once' }),
      })
      expect(resolveReject.status).toBe(200)

      await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        expect(boot.tailMessages.some((m) => m.role === 'assistant' && m.text.includes('已按你的决定取消该外部操作'))).toBe(true)
      }, { timeout: 8000 })
      expect(await readEffects(dumpPath)).not.toContain('fuzz-approved-write')

      // 3. Allow decision executes effect and finishes normally.
      const sendAllow = await fetch(`${server.url}/api/primary/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ localId: randomUUID(), text: '测试允许审批分支' }),
      })
      expect(sendAllow.status).toBe(200)

      const pendingAllow = await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        const perm = boot.pendingPermissions.find((p) => p.status === 'pending')
        expect(perm).toBeDefined()
        return perm!
      }, { timeout: 8000 })

      const resolveAllow = await fetch(`${server.url}/api/permissions/${pendingAllow.id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ outcome: 'selected', optionId: 'fuzz-allow-once' }),
      })
      expect(resolveAllow.status).toBe(200)

      await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        expect(boot.tailMessages.some((m) => m.role === 'assistant' && m.text.includes('模拟外部写入已完成'))).toBe(true)
      }, { timeout: 8000 })
      expect(await readEffects(dumpPath)).toContain('fuzz-approved-write')

      // 4. collectXray gathers REST state, gateway log delta, and wire log tail cleanly.
      const xray = await collectXray({
        runId: 'test-run',
        mode: 'fake-agy',
        pid: process.pid,
        startedAtMs: Date.now(),
        gatewayUrl: server.url,
        authToken: server.authToken,
        opsPort,
        opsToken,
        proxyPort,
        proxyOrigin,
        distDir: join(isolation.root, 'dist'),
        scenarioPath,
        gateDir: isolation.gateDir,
        gatewayLogPath,
        wireLogPath,
        lastGateName: null,
        lastLogOffset: 0,
      })
      expect(xray.lastSeq).toBeGreaterThan(0)
      expect(xray.gatewayLogDelta).toContain('boot-line')
      expect(xray.recentWireEvents.length).toBeGreaterThan(0)
    } finally {
      await server.stop('SIGTERM', 3000)
      await isolation.cleanup()
    }
  }, 15_000)

  it('generates distinct random gate names for slow-gate profile', () => {
    const a = buildFuzzScenario('slow-gate')
    const b = buildFuzzScenario('slow-gate')
    expect(a.gateName).toMatch(/^fuzz-gate-[a-f0-9]{8}$/u)
    expect(b.gateName).toMatch(/^fuzz-gate-[a-f0-9]{8}$/u)
    expect(a.gateName).not.toBe(b.gateName)
  })
})
