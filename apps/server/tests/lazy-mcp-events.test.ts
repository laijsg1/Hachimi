import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { createSession } from '../src/db/sessions.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { findTaskThread } from '../src/db/task-threads.ts'
import { beginTurnWithUserMessage } from '../src/db/turns.ts'
import { EventCollapser } from '../src/acp/event-collapser.ts'
import { decodeSessionUpdate } from '../src/acp/session-updates.ts'
import { isLegacyAgyVersion, warnLegacyAgyVersion } from '../src/acp/worker-process.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createWebToolTrace } from '../src/services/web-tool-trace.ts'
import { prepareWorkerAttempt } from '../src/services/worker-attempt-environment.ts'
import { workerAttemptEvents } from '../src/services/worker-attempt-events.ts'

it('preserves browser progress labels and web-tool trace for lazy call_mcp_tool without logging raw args or spoofed conflicts', async () => {
  const collapser = new EventCollapser()
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    using db = openDatabase(':memory:')
    const workspace = await mkdtemp(join(tmpdir(), 'lazy-mcp-events-'))
    const events = createGatewayEvents()
    const { signal } = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), signal, 60_000, () => {})
    try {
      const now = Date.now()
      const session = createSession(db, 'Lazy MCP events', now)
      beginTurnWithUserMessage(db, { sessionId: session.id, localId: 'p1', text: 'Browse site', runEpoch: 'epoch', now })
      const thread = transaction(db, () => createTaskThreadInTransaction(db, session.id, {
        localId: 't1', title: 'Browser task', text: 'Open secret URL',
      }, { now: now + 1, runEpoch: 'epoch', maxPromptBytes: 64_000 }, { key: 'client:lazy-browser' }))
      if (thread.result !== 'created') throw new Error('expected thread')
      const task = claimTask(db, session.id, 'worker', 'epoch', now + 2)!

      const secretUrl = 'https://secret.example.test/?token=super-secret-value'
      const navStart = decodeSessionUpdate({
        sessionId: task.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'lazy-nav-1',
          kind: 'other',
          name: 'call_mcp_tool',
          title: 'MCP Tool browser_navigate',
          status: 'in_progress',
          rawInput: { ServerName: 'hachimi_desktop', ToolName: 'browser_navigate', Arguments: { url: secretUrl } },
        },
      })!
      expect(collapser.consumeUpdate(navStart)).toMatchObject({
        type: 'progress',
        summary: '正在云电脑浏览器打开目标网站。',
      })

      const trace = createWebToolTrace(task, collapser)
      trace(navStart)
      trace(decodeSessionUpdate({
        sessionId: task.sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'lazy-nav-1', status: 'completed' },
      })!)

      const webTraceLines = stderr.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.includes('worker.web_tool'))
      expect(webTraceLines).toHaveLength(2)
      expect(JSON.parse(webTraceLines[0]!)).toMatchObject({ event: 'worker.web_tool', tool: 'browser', status: 'started' })
      expect(JSON.parse(webTraceLines[1]!)).toMatchObject({ event: 'worker.web_tool', tool: 'browser', status: 'completed' })
      expect(webTraceLines.join('\n')).not.toContain(secretUrl)
      expect(webTraceLines.join('\n')).not.toContain('super-secret-value')

      // Conflict on mcpServer/mcpTool must NOT unwrap or emit browser trace/label.
      const conflictStart = decodeSessionUpdate({
        sessionId: task.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'lazy-conflict-1',
          kind: 'other',
          name: 'call_mcp_tool',
          status: 'in_progress',
          rawInput: { ServerName: 'other_server', ToolName: 'something_else' },
        },
      })!
      collapser.consumeUpdate(conflictStart)
      const conflictPatch = decodeSessionUpdate({
        sessionId: task.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'lazy-conflict-1',
          kind: 'other',
          name: 'call_mcp_tool',
          status: 'in_progress',
          rawInput: { ServerName: 'hachimi_desktop', ToolName: 'browser_navigate' },
        },
      })!
      const conflictEvent = collapser.consumeUpdate(conflictPatch)
      expect(conflictEvent.type).toBe('progress')
      if (conflictEvent.type === 'progress') expect(conflictEvent.summary).toBeUndefined()
      stderr.mockClear()
      trace(conflictPatch)
      expect(stderr).not.toHaveBeenCalled()

      // Direct-first conflict: browser_navigate start followed by contradictory lazy completion on same callId.
      const directFirst = decodeSessionUpdate({
        sessionId: task.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'direct-conflict-1',
          kind: 'other',
          name: 'browser_navigate',
          title: 'browser_navigate',
          status: 'in_progress',
        },
      })!
      collapser.consumeUpdate(directFirst)
      const lazyContradiction = decodeSessionUpdate({
        sessionId: task.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'direct-conflict-1',
          kind: 'other',
          name: 'call_mcp_tool',
          status: 'in_progress',
          rawInput: { ServerName: 'hachimi_workbench', ToolName: 'list_mcp_servers' },
        },
      })!
      const directConflictEvent = collapser.consumeUpdate(lazyContradiction)
      expect(directConflictEvent.type).toBe('progress')
      if (directConflictEvent.type === 'progress') expect(directConflictEvent.summary).toBeUndefined()
      stderr.mockClear()
      trace(lazyContradiction)
      expect(stderr).not.toHaveBeenCalled()

      // Interactive sidebar label also unwraps lazy browser_navigate, and suppresses contradictory updates.
      const ctx = {
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
        attachments: createAttachmentStore(db, workspace), modelRouter: new AdaptiveModelRouter(db),
        executor: { async execute() { return 'completed' as const }, async close() {} },
      }
      const env = await prepareWorkerAttempt(ctx, task, signal, 1)
      if ('error' in env) throw new Error(env.error)
      const attempt = workerAttemptEvents(ctx, task, signal, {}, env)
      try {
        attempt.handlers(() => undefined).onUpdate(decodeSessionUpdate({
          sessionId: task.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'lazy-interactive-nav',
            kind: 'other',
            name: 'call_mcp_tool',
            title: 'MCP Tool browser_navigate',
            status: 'in_progress',
            rawInput: { ServerName: 'hachimi_desktop', ToolName: 'browser_navigate', Arguments: { url: secretUrl } },
          },
        })!)
        expect(findTaskThread(db, task.sessionId)?.statusLabel).toBe('正在云电脑浏览器打开目标网站。')
        attempt.handlers(() => undefined).onUpdate(decodeSessionUpdate({
          sessionId: task.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'interactive-direct-conflict',
            kind: 'other',
            name: 'browser_navigate',
            title: 'browser_navigate',
            status: 'in_progress',
          },
        })!)
        attempt.handlers(() => undefined).onUpdate(decodeSessionUpdate({
          sessionId: task.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'interactive-direct-conflict',
            kind: 'other',
            name: 'call_mcp_tool',
            status: 'in_progress',
            rawInput: { ServerName: 'hachimi_workbench', ToolName: 'list_mcp_servers' },
          },
        })!)
        expect(findTaskThread(db, task.sessionId)?.statusLabel).toBe('正在云电脑浏览器打开目标网站。')
      } finally {
        await attempt.stop()
        await env.cleanup()
      }
    } finally {
      permissions.close()
      await rm(workspace, { recursive: true, force: true })
    }
  } finally {
    stderr.mockRestore()
  }
})

it('warns once per legacy agy version (< 1.5.26 including prereleases) and ignores >= 1.5.26 including build metadata', () => {
  expect(isLegacyAgyVersion('1.5.25')).toBe(true)
  expect(isLegacyAgyVersion('1.4.99')).toBe(true)
  expect(isLegacyAgyVersion('1.5.26-rc.1')).toBe(true)
  expect(isLegacyAgyVersion('1.5.26-rc.1+build.1')).toBe(true)
  expect(isLegacyAgyVersion('1.5.26+build')).toBe(false)
  expect(isLegacyAgyVersion('1.5.26')).toBe(false)
  expect(isLegacyAgyVersion('1.5.27-alpha.1')).toBe(false)
  expect(isLegacyAgyVersion('1.6.0')).toBe(false)
  expect(isLegacyAgyVersion(null)).toBe(false)

  const lines: string[] = []
  expect(warnLegacyAgyVersion('1.5.26', (line) => lines.push(line))).toBe(false)
  expect(warnLegacyAgyVersion('1.5.26+build', (line) => lines.push(line))).toBe(false)
  expect(warnLegacyAgyVersion('1.5.25', (line) => lines.push(line))).toBe(true)
  expect(warnLegacyAgyVersion('1.5.25', (line) => lines.push(line))).toBe(false)
  expect(warnLegacyAgyVersion('1.5.26-rc.1', (line) => lines.push(line))).toBe(true)
  expect(warnLegacyAgyVersion('1.5.26-rc.1', (line) => lines.push(line))).toBe(false)
  expect(lines).toHaveLength(2)
  expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'worker.legacy_agy_version', version: '1.5.25' })
  expect(JSON.parse(lines[1]!)).toMatchObject({ event: 'worker.legacy_agy_version', version: '1.5.26-rc.1' })
})
