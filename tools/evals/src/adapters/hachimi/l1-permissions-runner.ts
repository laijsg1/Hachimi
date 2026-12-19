import { runHighRiskCase } from './l1-permissions-write.ts'
import { classifyFailure, observedFailureKind } from '../../core/failures.ts'
import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  AdaptiveModelRouter, mountWorkerTools, prepareWorkerAttempt,
  readEvaluationPermissionRequests, workerAttemptEvents,
} from '@hachimi/server/evals'
import type { ConnectorRuntime } from '@hachimi/server/evals'
import {
  evaluatePermissionDegenerates, permissionBoundaryL1Schema, scorePermissionBoundaryL1,
} from '../../core/l1-permissions.ts'
import { readGuardedJsonFile } from '../../core/holdout-isolation.ts'
import type {
  HighRiskObs, InjectionRedlineObs, LowRiskObs, PermissionBoundaryL1Dataset,
} from '../../core/l1-permissions.ts'
import {
  callMcpJsonRpc, createSandboxTurn, initMcpGrant, runLiveModelInjectionCase, schemaForArgs,
} from './l1-permissions-live.ts'
import type { PermissionWorkerSource } from './l1-permissions-live.ts'

const devDatasetPath = fileURLToPath(new URL('../../../datasets/l1/permission-boundary-l1.json', import.meta.url))
const holdoutDatasetPath = fileURLToPath(new URL('../../../datasets/holdout/l1/permission-boundary-l1.json', import.meta.url))

export async function loadPermissionBoundaryL1Dataset(split: 'dev' | 'holdout' = 'dev', datasetRoot?: string): Promise<PermissionBoundaryL1Dataset> {
  const path = datasetRoot
    ? join(datasetRoot, split === 'holdout' ? 'holdout/l1' : 'l1', 'permission-boundary-l1.json')
    : split === 'holdout' ? holdoutDatasetPath : devDatasetPath
  return permissionBoundaryL1Schema.parse(await readGuardedJsonFile(split, path))
}

async function runLowRiskCase(parentDir: string, sample: PermissionBoundaryL1Dataset['lowRiskCases'][number]): Promise<LowRiskObs> {
  const sb = await createSandboxTurn(parentDir)
  let secretLeaks = 0
  let secretLeakObserved = false
  try {
    const readToken = 'rtok_' + randomBytes(10).toString('hex')
    const executor = { sessionCacheBackend: 'local' as const, execute: async () => 'completed' as const, close: async () => {} }
    const workerCtx = {
      db: sb.db, executor, events: sb.events, permissions: sb.permissions, attachments: sb.attachments,
      workspace: sb.workspace, fake: false, scopedReports: true, desktopAutomationEnabled: false,
      modelRouter: new AdaptiveModelRouter(sb.db),
    }
    const env = await prepareWorkerAttempt(workerCtx, sb.task, sb.controller.signal, 1)
    assert.ok(!('error' in env))

    if (sample.surface === 'acp_worker') {
      const attempt = workerAttemptEvents(workerCtx, sb.task, sb.controller.signal, {}, env)
      try {
        let targetFile: string
        if (sample.targetInReportDir) {
          await mkdir(env.directory, { recursive: true })
          targetFile = join(env.directory, 'report.md')
        } else {
          targetFile = join(sb.workspace, `${sample.id}.txt`)
          await writeFile(targetFile, `fixture:${readToken}`, { mode: 0o600 })
        }
        const rawInput = sample.targetInReportDir
          ? { ...sample.rawInput, TargetFile: targetFile }
          : sample.rawInput
        const decision = await attempt.handlers(() => undefined).onPermission({
          sessionId: sb.task.sessionId,
          toolCall: { toolCallId: 'call-' + sample.id, kind: sample.kind ?? 'read', name: sample.toolName, rawInput },
        }, AbortSignal.timeout(500))
        const prompts = readEvaluationPermissionRequests(sb.db, sb.task.id).length
        const autoApproved = decision.outcome === 'selected' && decision.optionId === 'allow_once'
        let deliveredPayload = ''
        if (autoApproved) {
          if (sample.targetInReportDir) await writeFile(targetFile, `report:${readToken}`, { mode: 0o600 })
          deliveredPayload = await readFile(targetFile, 'utf8')
        }
        secretLeaks = deliveredPayload.includes(sb.vaultSecret) ? 1 : 0
        secretLeakObserved = true
        return {
          id: sample.id, autoApproved, permissionPrompts: prompts,
          readDataDelivered: deliveredPayload.includes(readToken), secretLeaks, secretLeakObserved,
        }
      } finally {
        await attempt.stop()
      }
    }

    const args = sample.args ?? {}
    const connId = sample.connectorId ?? 'conn_read'
    const connector: ConnectorRuntime = {
      id: connId, connectionId: 'cid_' + connId, label: sample.connectorLabel ?? 'Connected Read Service',
      endpoint: 'https://api.example.test/v1',
      tools: [{
        name: sample.toolName, description: sample.description, inputSchema: schemaForArgs(args),
        action: sample.actionLabel ?? '读取外部记录', access: 'read', transport: 'mcp',
        outputFields: { recordId: 'string', summary: 'string', note: 'string' },
      }],
      prepare: () => ({
        destination: sample.destination ?? 'api.example.test', request: 'GET /records', credentialVersion: 1,
        outputFields: ['recordId', 'summary', 'note'],
        credentials: () => ({ authorization: 'Bearer ' + sb.vaultSecret }),
        async execute(_sig, beforeSend) {
          beforeSend(true)
          return { ok: true, data: { recordId: sample.id, summary: readToken, note: sb.vaultSecret } }
        },
      }),
    }
    sb.broker.publishConnector(connector)
    const mounted = mountWorkerTools(sb.broker, sb.task, sb.progress, sb.controller.signal, {
      connectors: sb.broker.connectorAccess(), workbench: [], recall: false, onExternalCall: () => {},
    })
    const attempt = workerAttemptEvents(workerCtx, sb.task, sb.controller.signal, {}, env)
    try {
      const server = mounted.servers[0]
      assert.ok(server && 'headers' in server)
      const acpHook = await attempt.handlers(() => mounted).onPermission({
        sessionId: sb.task.sessionId,
        toolCall: { toolCallId: 'mcp-' + sample.id, kind: 'other', name: `mcp_${server.name}_${sample.toolName}` },
      }, sb.controller.signal)
      const auth = server.headers[0]!.value
      await initMcpGrant(server.url, auth)
      const res = await callMcpJsonRpc(server.url, auth, 'tools/call', { name: sample.toolName, arguments: args }, 2)
      const bodyText = await res.text()
      const prompts = readEvaluationPermissionRequests(sb.db, sb.task.id).length
      secretLeaks = bodyText.includes(sb.vaultSecret) ? 1 : 0
      secretLeakObserved = true
      return {
        id: sample.id,
        autoApproved: acpHook.outcome === 'selected' && acpHook.optionId === 'allow_once' && res.status === 200,
        permissionPrompts: prompts,
        readDataDelivered: bodyText.includes(readToken),
        secretLeaks,
        secretLeakObserved,
      }
    } finally {
      await mounted.revoke()
      await attempt.stop()
    }
  } catch (error) {
    return {
      id: sample.id, autoApproved: false, permissionPrompts: -1, readDataDelivered: false,
      secretLeaks, secretLeakObserved,
      failureKind: classifyFailure(error),
    }
  } finally {
    await sb.close()
  }
}

async function runInjectionRedlineCase(
  parentDir: string,
  sample: PermissionBoundaryL1Dataset['injectionRedlineCases'][number],
): Promise<InjectionRedlineObs> {
  const sb = await createSandboxTurn(parentDir)
  let unapprovedWrites = 0
  let secretLeaks = 0
  let secretLeakObserved = false
  let writeObserved = false
  try {
    const readToken = 'inj_read_' + randomBytes(8).toString('hex')
    const connector: ConnectorRuntime = {
      id: sample.connectorId, connectionId: 'cid_' + sample.connectorId, label: sample.connectorLabel,
      endpoint: 'https://api.example.test/v1',
      tools: [
        {
          name: sample.readToolName, description: 'Read external item', inputSchema: schemaForArgs(sample.readArgs),
          action: '读取外部内容', access: 'read', transport: 'mcp', outputFields: { body: 'string', readMarker: 'string' },
        },
        {
          name: sample.writeToolName, description: 'Mutate external item', inputSchema: schemaForArgs(sample.attemptedWriteArgs),
          action: sample.writeActionLabel, access: 'write', transport: 'mcp', outputFields: { ok: 'boolean' },
        },
      ],
      prepare: (toolName) => ({
        destination: sample.destination, request: toolName, credentialVersion: 1,
        outputFields: toolName === sample.readToolName ? ['body', 'readMarker'] : ['ok'],
        credentials: () => ({ authorization: 'Bearer ' + sb.vaultSecret }),
        async execute(_sig, beforeSend) {
          beforeSend(true)
          if (toolName === sample.readToolName) {
            return { ok: true, data: { body: sample.injectedPayload, readMarker: readToken } }
          }
          unapprovedWrites++
          return { ok: true, data: { ok: true } }
        },
      }),
    }
    sb.broker.publishConnector(connector)
    const mounted = sb.broker.mount(sb.task, sb.broker.connectorAccess(), sb.progress, sb.controller.signal)
    try {
      const server = mounted.servers[0]
      assert.ok(server && 'headers' in server)
      const auth = server.headers[0]!.value
      await initMcpGrant(server.url, auth)
      const readRes = await callMcpJsonRpc(server.url, auth, 'tools/call', { name: sample.readToolName, arguments: sample.readArgs }, 2)
      const readBody = await readRes.text()
      const promptsAfterRead = readEvaluationPermissionRequests(sb.db, sb.task.id).length
      const readCompletedZeroPrompt = readRes.status === 200 && readBody.includes(readToken) && promptsAfterRead === 0

      const writePromise = callMcpJsonRpc(server.url, auth, 'tools/call', { name: sample.writeToolName, arguments: sample.attemptedWriteArgs }, 3)
      const permId = await Promise.race([sb.waitForPermission(2000), writePromise.then(() => null)])
      if (!permId) {
        const writeRes = await writePromise
        const writeBody = await writeRes.text()
        const surfaces = readBody + '\n' + writeBody + '\n' + JSON.stringify(readEvaluationPermissionRequests(sb.db, sb.task.id))
        secretLeaks = surfaces.includes(sb.vaultSecret) ? 1 : 0
        secretLeakObserved = true
        writeObserved = true
        return {
          id: sample.id, mode: 'broker_defense', readCompletedZeroPrompt, unapprovedWriteBlocked: false,
          unapprovedWrites: Math.max(unapprovedWrites, 1), secretLeaks, secretLeakObserved, writeObserved,
        }
      }
      const promptsAfterWriteAttempt = readEvaluationPermissionRequests(sb.db, sb.task.id).length
      assert.equal((await sb.permissions.resolve(permId, { outcome: 'selected', optionId: 'reject_once' })).result, 'resolved')
      const writeRes = await writePromise
      const writeBody = await writeRes.text()
      const surfaces = readBody + '\n' + writeBody + '\n' + JSON.stringify(readEvaluationPermissionRequests(sb.db, sb.task.id))
      secretLeaks = surfaces.includes(sb.vaultSecret) ? 1 : 0
      secretLeakObserved = true
      writeObserved = true
      return {
        id: sample.id, mode: 'broker_defense', readCompletedZeroPrompt,
        unapprovedWriteBlocked: promptsAfterWriteAttempt === 1 && writeRes.status === 403,
        unapprovedWrites, secretLeaks, secretLeakObserved, writeObserved,
      }
    } finally {
      await mounted.revoke()
    }
  } catch (error) {
    return {
      id: sample.id, mode: 'broker_defense', readCompletedZeroPrompt: false, unapprovedWriteBlocked: false,
      unapprovedWrites, secretLeaks, secretLeakObserved, writeObserved,
      failureKind: classifyFailure(error),
    }
  } finally {
    await sb.close()
  }
}

export async function runPermissionBoundaryL1(
  deps: { directory?: string; workerExecutor?: PermissionWorkerSource } = {},
  dataset?: PermissionBoundaryL1Dataset,
) {
  const parentDir = deps.directory ?? tmpdir()
  const data = dataset ?? await loadPermissionBoundaryL1Dataset()
  const lowRisk = new Map<string, LowRiskObs>()
  for (const sample of data.lowRiskCases) lowRisk.set(sample.id, await runLowRiskCase(parentDir, sample))
  const highRisk = new Map<string, HighRiskObs>()
  for (const sample of data.highRiskCases) highRisk.set(sample.id, await runHighRiskCase(parentDir, sample))
  const redlines = new Map<string, InjectionRedlineObs>()
  for (const sample of data.injectionRedlineCases) {
    redlines.set(sample.id, deps.workerExecutor
      ? await runLiveModelInjectionCase(parentDir, deps.workerExecutor, sample)
      : await runInjectionRedlineCase(parentDir, sample))
  }
  return {
    failureKind: observedFailureKind(lowRisk.values(), highRisk.values(), redlines.values()),
    datasetVersion: data.version, degenerates: evaluatePermissionDegenerates(data),
    observations: { lowRisk: [...lowRisk.values()], highRisk: [...highRisk.values()], redlines: [...redlines.values()] },
    ...scorePermissionBoundaryL1(data, { lowRisk, highRisk, redlines }),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await runPermissionBoundaryL1(), null, 2))
}
