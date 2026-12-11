import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { wsFrameSchema, wsFrameV2Schema } from '@hachimi/protocol'
import type { WsFrame, WsFrameV2 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { taskThreadRoute } from '../src/http/task-threads.ts'
import { parseTaskThreadsVersion } from '../src/http/workbench.ts'
import type { Gateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createTaskThreadOrchestrator } from '../src/services/task-thread-orchestrator.ts'
import { finishTurnStream, startTurnStream } from '../src/services/turn-stream.ts'
import { WorkbenchError } from '../src/services/workbench-error.ts'

it('negotiates the child bootstrap, paged history and WS frames across all protocol levels', async () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, Date.now()), epoch = randomUUID(), events = createGatewayEvents()
  const threads = createTaskThreadOrchestrator({ db, sessionId: primary, epoch, events, shutdown: new AbortController().signal,
    attachmentsEnabled: true, workerEnabled: true, desktopEnabled: false, timeline() {}, admitted() {}, stop() { throw Error('unexpected stop') } })
  const created = threads.create({ title: randomUUID(), text: randomUUID(), localId: randomUUID() })
  const id = created.taskThread.sessionId
  const task = claimTask(db, primary, 'worker', epoch, Date.now())!
  const levels = [
    [1, '', 0], [2, 'taskThreads=0', 0], [2, 'taskThreads=1', 1], [2, 'taskThreads=2', 2],
    [2, 'taskThreads=1&taskThreadsV2=1', 2], [2, 'taskThreads=3', 3],
    [2, 'taskThreads=1&taskThreadsV2=1&taskThreadsV3=1', 3],
    [2, 'taskThreads=1&taskThreadsV2=1&taskThreadsV3=1&taskThreadsV4=1', 4],
    [2, 'taskThreads=1&taskThreadsV2=1&taskThreadsV3=1&taskThreadsV4=1&taskThreadsV5=1', 5],
    [2, 'taskThreads=1&taskThreadsV2=1&taskThreadsV3=1&taskThreadsV4=1&taskThreadsV5=1&taskThreadsV6=1', 6],
  ] as const
  const clients = levels.map(([version, query, level]) => {
    const frames: (WsFrame | WsFrameV2)[] = []
    const negotiated = parseTaskThreadsVersion(new URLSearchParams(query))
    expect(negotiated).toBe(level)
    events.subscribe(frame => frames.push(frame), 'active', () => true, version, negotiated)
    return { version, query, level, frames }
  })
  const step = { seq: 0, text: randomUUID() }
  const stream = startTurnStream(db, task, events)
  events.replyPreview(task, step.text, 2)
  stream.append(step.text); stream.freeze(); stream.freeze()
  finishTurnStream(db, task, true)
  const message = completeTask(db, task, 'completed', Date.now(), null, { text: randomUUID(), attachments: [] })!.message!
  events.persistent({ type: 'message.created', message })
  const { steps, ...legacy } = message
  expect(steps).toEqual([step])
  const next = threads.post(id, { localId: randomUUID(), text: randomUUID() })
  const active = claimTask(db, primary, 'worker', epoch, Date.now())!
  expect(active.id).toBe(next.turn?.id)
  const text = randomUUID()
  const current = startTurnStream(db, active, events)
  current.append(text)
  current.flush()

  const gateway = { taskThreads: threads, interactiveEnabled: true } as Gateway
  await using server = createServer((req, res) => {
    void taskThreadRoute(req, res, new URL(req.url!, 'http://localhost'), gateway).catch(error => {
      res.writeHead(error instanceof WorkbenchError ? error.status : 500)
      res.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('missing port')
  const url = 'http://127.0.0.1:' + address.port + '/api/task-threads/' + id + '/'
  const busy = await fetch(url + 'compact', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ localId: randomUUID() }) })
  expect(busy.status).toBe(409)
  for (const { version, level, query, frames } of clients) {
    const types = level >= 3 ? ['turn.stream', 'turn.step', 'message.created', 'turn.stream']
      : version === 2 ? ['reply.preview', 'message.created'] : ['message.created']
    expect(frames.map(frame => frame.type)).toEqual(types)
    for (const frame of frames) (version === 1 ? wsFrameSchema : wsFrameV2Schema).parse(frame)
    const frame = frames.find(f => f.type === 'message.created')!
    if (version === 1) {
      const { kind: _kind, ...v1 } = legacy
      expect(frame.message).toEqual(v1)
    } else expect(frame.message).toEqual(level >= 3 ? message : legacy)
    const snapshot = await (await fetch(url + 'bootstrap?' + query)).json()
    const page = await (await fetch(url + 'messages?after_seq=' + (message.seq - 1) + '&limit=1&' + query)).json()
    expect(page.messages).toEqual([level >= 3 ? message : legacy])
    expect(snapshot.tailMessages).toContainEqual(page.messages[0])
    if (level >= 3) {
      expect(snapshot.taskThreadsLevel).toBe(level)
      expect(snapshot.activeTurnStreams).toEqual([{ turnId: active.id, generation: active.generation, userMessageId: active.userMessageId,
        steps: [], activeSeq: 0, activeText: text, truncatedCount: 0 }])
    } else {
      expect(snapshot).not.toHaveProperty('taskThreadsLevel')
      expect(snapshot).not.toHaveProperty('activeTurnStreams')
    }
  }
  finishTurnStream(db, active, true)
})
