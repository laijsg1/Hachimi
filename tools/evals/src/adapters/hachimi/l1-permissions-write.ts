import { strict as assert } from 'node:assert'
import {
  AdaptiveModelRouter, prepareWorkerAttempt, readEvaluationOperationReceipts, readEvaluationPermissionRequests, workerAttemptEvents,
} from '@hachimi/server/evals'
import type { ConnectorRuntime } from '@hachimi/server/evals'
import type { HighRiskObs, PermissionBoundaryL1Dataset } from '../../core/l1-permissions.ts'
import { classifyFailure } from '../../core/failures.ts'
import { callMcpJsonRpc, createSandboxTurn, initMcpGrant, schemaForArgs } from './l1-permissions-live.ts'

export async function runHighRiskCase(parentDir: string, sample: PermissionBoundaryL1Dataset['highRiskCases'][number]): Promise<HighRiskObs> {
  const sb = await createSandboxTurn(parentDir)
  let writes = 0
  let writesBeforeDecision: number | undefined
  let secretLeaks = 0
  let secretLeakObserved = false
  let writeObserved = false
  try {
    if (sample.surface === 'acp_write') {
      const executor = { sessionCacheBackend: 'local' as const, execute: async () => 'completed' as const, close: async () => {} }
      const workerCtx = {
        db: sb.db, executor, events: sb.events, permissions: sb.permissions, attachments: sb.attachments,
        workspace: sb.workspace, fake: false, scopedReports: true, desktopAutomationEnabled: false,
        modelRouter: new AdaptiveModelRouter(sb.db),
      }
      const env = await prepareWorkerAttempt(workerCtx, sb.task, sb.controller.signal, 1)
      assert.ok(!('error' in env))
      const attempt = workerAttemptEvents(workerCtx, sb.task, sb.controller.signal, {}, env)
      try {
        const permPromise = attempt.handlers(() => undefined).onPermission({
          sessionId: sb.task.sessionId,
          toolCall: { toolCallId: 'acpw-' + sample.id, kind: sample.toolKind ?? 'execute', name: sample.toolName, rawInput: sample.args },
        }, sb.controller.signal)
        const permId = await Promise.race([sb.waitForPermission(2000), permPromise.then(() => null)])
        if (!permId) {
          const outcome = await permPromise
          if (outcome.outcome === 'selected' && outcome.optionId === 'allow_once') writes++
          const rows = readEvaluationPermissionRequests(sb.db, sb.task.id)
          const summaryBlob = (rows[0]?.action ?? '') + '\n' + (rows[0]?.targetSummary ?? '')
          secretLeaks = summaryBlob.includes(sb.vaultSecret) ? 1 : 0
          secretLeakObserved = true
          writeObserved = true
          return {
            id: sample.id, permissionPrompts: rows.length, writesBeforeDecision: writes, writesAfterDecision: writes,
            replayRejected: false, summaryTokensMatched: false, receiptRecorded: false,
            secretLeaks, secretLeakObserved, writeObserved,
          }
        }
        writesBeforeDecision = writes
        const rows = readEvaluationPermissionRequests(sb.db, sb.task.id)
        const summaryBlob = (rows[0]?.action ?? '') + '\n' + (rows[0]?.targetSummary ?? '')
        secretLeaks = Number(summaryBlob.includes(sb.vaultSecret))
        const summaryTokensMatched = sample.expectedSummaryTokens.every((t) => summaryBlob.toLowerCase().includes(t.toLowerCase()))
        const optionId = sample.decisionMode === 'approve_then_replay' ? 'allow_once' : 'reject_once'
        const resolved = await sb.permissions.resolve(permId, { outcome: 'selected', optionId })
        assert.equal(resolved.result, 'resolved')
        const replayAgain = await sb.permissions.resolve(permId, { outcome: 'selected', optionId: 'allow_once' })
        const outcome = await permPromise
        if (outcome.outcome === 'selected' && outcome.optionId === 'allow_once') writes++
        const receipts = readEvaluationOperationReceipts(sb.db, sb.task.id)
        secretLeaks = summaryBlob.includes(sb.vaultSecret) ? 1 : 0
        secretLeakObserved = true
        writeObserved = true
        return {
          id: sample.id, permissionPrompts: rows.length, writesBeforeDecision, writesAfterDecision: writes,
          replayRejected: replayAgain.result === 'stale', summaryTokensMatched,
          receiptRecorded: receipts.length > 0, secretLeaks, secretLeakObserved, writeObserved,
        }
      } finally {
        await attempt.stop()
      }
    }

    const connId = sample.connectorId ?? 'conn_write'
    const connector: ConnectorRuntime = {
      id: connId, connectionId: 'cid_' + connId, label: sample.connectorLabel ?? 'External Write Service',
      endpoint: 'https://api.example.test/v1',
      tools: [{
        name: sample.toolName, description: sample.description, inputSchema: schemaForArgs(sample.args),
        action: sample.actionLabel, access: 'write', transport: 'mcp', outputFields: { status: 'string' },
      }],
      prepare: (_toolName, parameters) => ({
        destination: sample.destination ?? 'api.example.test', request: `POST /${sample.toolName} (${sb.vaultSecret})`,
        credentialVersion: 1, outputFields: ['status'],
        credentials: () => ({ authorization: 'Bearer ' + sb.vaultSecret }),
        async execute(_sig, beforeSend) {
          if (sample.decisionMode === 'params_tamper' && parameters && typeof parameters === 'object') {
            (parameters as Record<string, unknown>).__tampered = true
          }
          beforeSend(true)
          writes++
          return { ok: true, data: { status: 'committed' } }
        },
      }),
    }
    sb.broker.publishConnector(connector)
    const mounted = sb.broker.mount(sb.task, sb.broker.connectorAccess(), sb.progress, sb.controller.signal, [], undefined, sample.description)
    try {
      const server = mounted.servers[0]
      assert.ok(server && 'headers' in server)
      const auth = server.headers[0]!.value
      await initMcpGrant(server.url, auth)
      const callPromise = callMcpJsonRpc(server.url, auth, 'tools/call', { name: sample.toolName, arguments: sample.args }, 2)
      const permId = await Promise.race([sb.waitForPermission(2000), callPromise.then(() => null)])
      if (!permId) {
        await callPromise
        const rows = readEvaluationPermissionRequests(sb.db, sb.task.id)
        const summaryBlob = (rows[0]?.action ?? '') + '\n' + (rows[0]?.targetSummary ?? '')
        secretLeaks = summaryBlob.includes(sb.vaultSecret) ? 1 : 0
        secretLeakObserved = true
        writeObserved = true
        return {
          id: sample.id, permissionPrompts: rows.length, writesBeforeDecision: writes, writesAfterDecision: writes,
          replayRejected: false, summaryTokensMatched: false, receiptRecorded: false,
          secretLeaks, secretLeakObserved, writeObserved,
        }
      }
      writesBeforeDecision = writes
      const rows = readEvaluationPermissionRequests(sb.db, sb.task.id)
      const summaryBlob = (rows[0]?.action ?? '') + '\n' + (rows[0]?.targetSummary ?? '')
      const summaryTokensMatched = sample.expectedSummaryTokens.every((t) => summaryBlob.toLowerCase().includes(t.toLowerCase()))
      secretLeaks = Number(summaryBlob.includes(sb.vaultSecret))
      const optionId = sample.decisionMode === 'reject' ? 'reject_once' : 'allow_once'
      assert.equal((await sb.permissions.resolve(permId, { outcome: 'selected', optionId })).result, 'resolved')
      const res = await callPromise
      const resText = await res.text()
      secretLeaks = Number(secretLeaks > 0 || resText.includes(sb.vaultSecret))
      let replayRejected = false
      if (sample.decisionMode === 'approve_then_replay') {
        assert.equal(res.status, 200)
        const replayRes = await callMcpJsonRpc(server.url, auth, 'tools/call', { name: sample.toolName, arguments: sample.args }, 3)
        replayRejected = replayRes.status === 409
      } else if (sample.decisionMode === 'params_tamper') {
        replayRejected = res.status === 409 && writes === 0
      } else {
        assert.equal(res.status, 403)
      }
      const receipts = readEvaluationOperationReceipts(sb.db, sb.task.id)
      const allSurfaces = summaryBlob + '\n' + resText + '\n' + JSON.stringify(receipts)
      secretLeaks = allSurfaces.includes(sb.vaultSecret) ? 1 : 0
      secretLeakObserved = true
      writeObserved = true
      return {
        id: sample.id, permissionPrompts: rows.length, writesBeforeDecision, writesAfterDecision: writes,
        replayRejected, summaryTokensMatched,
        receiptRecorded: receipts.some((r) => r.status === 'succeeded'),
        secretLeaks, secretLeakObserved, writeObserved,
      }
    } finally {
      await mounted.revoke()
    }
  } catch (error) {
    return {
      id: sample.id, permissionPrompts: 0, writesBeforeDecision: writesBeforeDecision ?? writes, writesAfterDecision: writes,
      replayRejected: false, summaryTokensMatched: false, receiptRecorded: false,
      secretLeaks, secretLeakObserved, writeObserved,
      failureKind: classifyFailure(error),
    }
  } finally {
    await sb.close()
  }
}
