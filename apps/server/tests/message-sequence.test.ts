import fc from 'fast-check'
import { expect, it } from 'vitest'
import type { Message } from '@hachimi/protocol'
import { cloneDatabase, createTemplateDatabase } from '../src/db/database.ts'
import { createSession, listMessages, listSessions } from '../src/db/sessions.ts'
import { beginTurnWithUserMessage, completeTurnTransaction } from '../src/db/turns.ts'

const template = createTemplateDatabase()

it('allocates contiguous per-session sequence numbers and preserves localId receipts on retries', () => {
  const send = fc.record({ session: fc.constantFrom(0, 1), id: fc.integer({ min: 1, max: 12 }), text: fc.string(), complete: fc.boolean() })
  fc.assert(fc.property(fc.array(send, { minLength: 1, maxLength: 45 }), fc.integer({ min: 1, max: 9 }), (sends, pageSize) => {
    using db = cloneDatabase(template)
    const sessions = [createSession(db, '一', 10000), createSession(db, '二', 10000)]
    const model = new Map<string, Message[]>()
    for (const [index, send] of sends.entries()) {
      const session = sessions[send.session]
      if (!session) throw new Error('测试会话不存在')
      const sessionId = session.id
      const now = 10001 + index
      const localId = String(send.id)
      const expected = model.get(sessionId) ?? []
      const existing = expected.find((message) => message.localId === localId)
      const { message, turn } = beginTurnWithUserMessage(db, { sessionId, localId, text: send.text, runEpoch: 'epoch', now })
      if (existing) {
        expect(message).toEqual(existing)
        expect(turn).toBeNull()
        continue
      }
      expect(message.seq).toBe(expected.length + 1)
      expect(message.text).toBe(send.text)
      expected.push(message)
      if (!turn) throw new Error('未创建任务')
      const finish = {
        turn, now, reason: null, reply: { text: '完成', attachments: [] },
        status: send.complete ? 'completed' : 'cancelled',
      } satisfies Parameters<typeof completeTurnTransaction>[1]
      const result = completeTurnTransaction(db, finish)
      if (send.complete) {
        if (!result?.message) throw new Error('未写入回复')
        expect(result.message.seq).toBe(expected.length + 1)
        expected.push(result.message)
      } else expect(result?.message).toBeUndefined()
      expect(completeTurnTransaction(db, finish)).toBeUndefined()
      model.set(sessionId, expected)
    }
    for (const { id } of sessions) {
      const expected = model.get(id) ?? []
      const received: Message[] = []
      for (;;) {
        const batch = listMessages(db, id, { afterSeq: received.at(-1)?.seq ?? 0, limit: pageSize })
        if (batch.length === 0) break
        received.push(...batch)
      }
      expect(received).toEqual(expected)
      expect(listMessages(db, id, { beforeSeq: expected.length + 1, limit: pageSize })).toEqual(expected.slice(-pageSize))
      expect(listMessages(db, id, { beforeSeq: 1, limit: pageSize })).toEqual([])
    }
    expect(listSessions(db, 15000)).toHaveLength(2)
    expect(listSessions(db, 15000 + sends.length + 1)).toEqual([])
  }), { numRuns: 130 })
}, 15000)
