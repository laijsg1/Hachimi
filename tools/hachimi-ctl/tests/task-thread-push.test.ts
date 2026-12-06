import { expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { latestVersion } from '../../../apps/server/src/db/migrations.ts'
import { getDelivery } from '../../../apps/server/src/db/outbox.ts'
import { answerApns, localApns } from './support/apns.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, workbenchFixture } from './support/workbench.ts'

it('routes task approval and completion from committed ownership through the APNs outbox', async () => {
  const apns = await localApns((_, stream) => answerApns(stream, 200))
  const fixture = await workbenchFixture(apns.url)
  const privateText = 'private-thread-input-canary'
  try {
    await fixture.start({ steps: [{ type: 'update', update: {
      sessionUpdate: 'tool_call', toolCallId: 'test-permission', kind: 'execute', status: 'pending', title: privateText,
    } }, {
      type: 'permission',
      toolCall: { toolCallId: 'test-permission', kind: 'execute', title: privateText },
      options: [{ name: 'Allow once', optionId: 'allow', kind: 'allow_once' }],
      expect: { outcome: 'selected', optionId: 'allow' },
    }, { type: 'update', update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'test-permission', kind: 'execute', status: 'completed',
    } }, chunk('private-thread-output-canary')] })
    expect((await fixture.api('push-tokens', 'POST', { token: 'iphone' })).status).toBe(204)
    const threads = threadApi(fixture)
    const opened = await threads.create({ localId: 'push-task', text: privateText })
    const sessionId = opened.taskThread.sessionId
    const turnId = opened.turn?.id
    await expect.poll(async () => {
      const state = await threads.bootstrap(sessionId)
      return { status: state.taskThread.status, messages: state.tailMessages.map(({ text }) => text), sent: apns.requests.length }
    }, { timeout: 10_000 }).toMatchObject({ status: 'awaiting_permission', sent: 1 })
    const { pendingPermissions: [permission] } = await threads.bootstrap(sessionId)
    expect(permission?.sessionId).toBe(sessionId)
    expect(apns.requests[0]?.payload).toMatchObject({
      aps: { alert: { title: '需要操作确认', body: '打开 Hachimi 查看待确认操作' } },
      body: { kind: 'permission', sessionId, permissionId: permission?.id, taskSessionId: sessionId },
    })
    expect((await fixture.api('permissions/' + permission?.id + '/resolve', 'POST', { outcome: 'selected', optionId: 'allow' })).status).toBe(200)
    using db = openDatabase(fixture.isolation.database)
    await expect.poll(async () => {
      const state = await threads.bootstrap(sessionId)
      return { status: state.taskThread.status, messages: state.tailMessages.map(({ text }) => text), delivery: getDelivery(db, 'done', turnId!) }
    }, { timeout: 5000 }).toMatchObject({ status: 'completed', delivery: { status: 'delivered' } })
    expect(apns.requests).toHaveLength(2)
    expect(apns.requests[1]?.payload).toMatchObject({
      aps: { alert: { title: '任务已完成', body: '打开 Hachimi 查看任务结果' } },
      body: { kind: 'done', sessionId, turnId, taskSessionId: sessionId },
    })
    expect(JSON.stringify(apns.requests.map(({ payload }) => payload))).not.toContain('private-thread-')
    expect(getDelivery(db, 'permission', permission!.id)?.payload).toEqual({ permissionId: permission!.id, taskSessionId: sessionId })
    expect(getDelivery(db, 'done', turnId!)?.payload).toMatchObject({ messageId: expect.any(String), taskSessionId: sessionId })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
  } finally {
    await fixture.close()
    await apns.close()
  }
}, 20_000)
