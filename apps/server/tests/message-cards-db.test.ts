import { describe, expect, it } from 'vitest'
import type { MessageCard } from '@hachimi/protocol'
import { openDatabase } from '../src/db/database.ts'
import {
  findMessageCard,
  insertMessageCards,
  markThreadCardsStale,
  readAttachmentDimensions,
  readCardStates,
  readMessageCards,
  readMessageCardsWithStates,
  updateCardStateCas,
} from '../src/db/message-cards.ts'
import {
  messageCardsSchema,
  messageCardsSchemaAvailable,
  messageCardsVersion,
} from '../src/db/migration-message-cards.ts'
import { latestVersion, migrate } from '../src/db/migrations.ts'
import { messageFrom, timelineMessageFrom } from '../src/db/rows.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'

function seedMessage(
  db: ReturnType<typeof openDatabase>,
  {
    id,
    sessionId,
    seq,
    role = 'assistant',
    text = 'hello',
    attachments = '[]',
    now = 1000,
  }: {
    id: string
    sessionId: string
    seq: number
    role?: 'user' | 'assistant' | 'system'
    text?: string
    attachments?: string
    now?: number
  },
) {
  db.prepare(`
    INSERT INTO messages(id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms)
    VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, ?)
  `).run(id, sessionId, seq, role, text, attachments, now)
}

function seedSession(db: ReturnType<typeof openDatabase>, id: string, title = 'Subsession', now = 1000) {
  db.prepare('INSERT INTO sessions(id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)').run(id, title, now, now)
}

const choiceCard: MessageCard = {
  id: 'card-choice',
  title: '选择数据库迁移方案',
  choice: {
    mode: 'single',
    options: [
      { id: 'online', label: '在线迁移', recommended: true },
      { id: 'offline', label: '停机窗口迁移' },
    ],
    allowOther: true,
  },
}

const replyActionCard: MessageCard = {
  id: 'card-reply',
  title: '快速跟进',
  actions: [{ id: 'act-retry', kind: 'reply', label: '重新运行测试', text: '请重新运行单元测试' }],
}

const displayOnlyCard: MessageCard = {
  id: 'card-display',
  title: '构建链接',
  body: '详情见 CI 报告。',
  actions: [{ id: 'act-url', kind: 'open_url', label: '查看 CI', url: 'https://ci.example.com/run/42' }],
}

describe('message_cards migration v36 -> v37 and DB helpers', () => {
  it('upgrades cleanly from v36 to v37 and keeps v36 graceful fallbacks', () => {
    expect(latestVersion).toBeGreaterThanOrEqual(messageCardsVersion)
    expect(messageCardsVersion).toBe(37)

    using db = openDatabase(':memory:', 36)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 36 })
    expect(messageCardsSchemaAvailable(db)).toBe(false)
    expect(readMessageCards(db, 'missing')).toEqual([])
    expect(readCardStates(db, 'missing')).toEqual([])
    expect(findMessageCard(db, 'missing', 'c1')).toBeUndefined()
    expect(markThreadCardsStale(db, 'thread-1', 2000)).toEqual([])
    expect(updateCardStateCas(db, {
      messageId: 'missing', cardId: 'c1', expectedRevision: 1, status: 'stale', now: 2000,
    })).toEqual({ updated: false, cardState: null })

    migrate(db, messageCardsVersion)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 37 })
    expect(messageCardsSchemaAvailable(db)).toBe(true)

    const indexes = db.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'message_cards'
    `).all().map((row) => String(row.name))
    expect(indexes).toContain('message_cards_open_session')
    expect(indexes).toContain('message_cards_target_thread')

    // Re-running migration DDL is idempotent
    messageCardsSchema(db)
    expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined()
  })

  it('inserts, reads, updates via CAS, and marks thread cards stale accurately', () => {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1000)
    seedSession(db, 'thread-a', 'Thread A', 1000)
    seedSession(db, 'thread-b', 'Thread B', 1000)
    seedMessage(db, { id: 'msg-1', sessionId: primary, seq: 1, text: '请选择' })
    seedMessage(db, { id: 'msg-2', sessionId: primary, seq: 2, text: '另一个线程' })

    const inserted = insertMessageCards(db, {
      messageId: 'msg-1',
      sessionId: primary,
      cards: [choiceCard, displayOnlyCard, replyActionCard],
      targetThreadSessionId: 'thread-a',
      now: 1100,
    })
    expect(inserted.cards.map((c) => c.id)).toEqual(['card-choice', 'card-display', 'card-reply'])
    expect(inserted.cardStates).toEqual([
      { cardId: 'card-choice', status: 'open', revision: 1, response: null, responseMessageId: null, updatedAtMs: 1100 },
      { cardId: 'card-reply', status: 'open', revision: 1, response: null, responseMessageId: null, updatedAtMs: 1100 },
    ])

    insertMessageCards(db, {
      messageId: 'msg-2',
      sessionId: primary,
      cards: [choiceCard],
      targetThreadSessionId: 'thread-b',
      now: 1150,
    })

    expect(readMessageCards(db, 'msg-1')).toEqual([choiceCard, displayOnlyCard, replyActionCard])
    expect(readCardStates(db, 'msg-1')).toEqual(inserted.cardStates)
    expect(readMessageCardsWithStates(db, 'msg-1')).toEqual(inserted)

    const foundDisplay = findMessageCard(db, 'msg-1', 'card-display')
    expect(foundDisplay).toMatchObject({
      messageId: 'msg-1',
      cardId: 'card-display',
      cardOrder: 1,
      targetThreadSessionId: 'thread-a',
      state: null,
      responseClientId: null,
    })

    // CAS submit succeeds on expected revision 1
    const submitted = updateCardStateCas(db, {
      messageId: 'msg-1',
      cardId: 'card-choice',
      expectedRevision: 1,
      status: 'submitted',
      response: { optionIds: ['online'], summary: '在线迁移' },
      responseClientId: 'client-req-1',
      responseMessageId: 'user-msg-99',
      now: 1200,
    })
    expect(submitted).toEqual({
      updated: true,
      cardState: {
        cardId: 'card-choice',
        status: 'submitted',
        revision: 2,
        response: { optionIds: ['online'], summary: '在线迁移' },
        responseMessageId: 'user-msg-99',
        updatedAtMs: 1200,
      },
    })
    expect(findMessageCard(db, 'msg-1', 'card-choice')?.responseClientId).toBe('client-req-1')

    // CAS conflict on stale revision returns updated: false + latest synced state
    const conflict = updateCardStateCas(db, {
      messageId: 'msg-1',
      cardId: 'card-choice',
      expectedRevision: 1,
      status: 'submitted',
      response: { optionIds: ['offline'], summary: '停机窗口迁移' },
      responseClientId: 'client-req-2',
      responseMessageId: 'user-msg-100',
      now: 1250,
    })
    expect(conflict).toEqual({ updated: false, cardState: submitted.cardState })

    // Display-only card (status = null) cannot transition via CAS
    expect(updateCardStateCas(db, {
      messageId: 'msg-1',
      cardId: 'card-display',
      expectedRevision: 1,
      status: 'stale',
      now: 1260,
    })).toEqual({ updated: false, cardState: null })

    // Mark thread-a cards stale: only open card-reply transitions, submitted card-choice and thread-b stay untouched
    const staled = markThreadCardsStale(db, 'thread-a', 1300)
    expect(staled).toHaveLength(1)
    expect(staled[0]).toEqual({
      sessionId: primary,
      messageId: 'msg-1',
      cardStates: [
        submitted.cardState,
        { cardId: 'card-reply', status: 'stale', revision: 2, response: null, responseMessageId: null, updatedAtMs: 1300 },
      ],
    })
    // thread-b card remains open
    expect(findMessageCard(db, 'msg-2', 'card-choice')?.state?.status).toBe('open')

    // Deleting target thread sets target_thread_session_id to NULL without deleting cards
    db.prepare('DELETE FROM sessions WHERE id = ?').run('thread-b')
    expect(findMessageCard(db, 'msg-2', 'card-choice')?.targetThreadSessionId).toBeNull()

    // Deleting message cascades and deletes cards
    db.prepare('DELETE FROM messages WHERE id = ?').run('msg-2')
    expect(readMessageCards(db, 'msg-2')).toEqual([])
  })

  it('hydrates cards, cardStates, and attachment dimensions in rows.ts while keeping v1 clean', () => {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, 1000)

    db.prepare(`
      INSERT INTO attachments(id, session_id, message_id, turn_id, origin, name, media_type, byte_size, width, height, sha256, storage_path, created_at_ms, stored)
      VALUES (?, ?, NULL, NULL, 'report', ?, ?, 1024, ?, ?, ?, '/tmp/a', 1000, 1)
    `).run('att-img', primary, 'plot.png', 'image/png', 1024, 768, 'a'.repeat(64))
    db.prepare(`
      INSERT INTO attachments(id, session_id, message_id, turn_id, origin, name, media_type, byte_size, width, height, sha256, storage_path, created_at_ms, stored)
      VALUES (?, ?, NULL, NULL, 'report', ?, ?, 512, NULL, NULL, ?, '/tmp/b', 1000, 1)
    `).run('att-html', primary, 'widget.html', 'text/html; charset=utf-8', 'b'.repeat(64))

    const dims = readAttachmentDimensions(db, ['att-img', 'att-html', 'missing'])
    expect(dims.get('att-img')).toEqual({ width: 1024, height: 768 })
    expect(dims.has('att-html')).toBe(false)

    seedMessage(db, {
      id: 'msg-hydrated',
      sessionId: primary,
      seq: 1,
      text: '结果图 ![plot](/api/attachments/att-img) [组件](/api/attachments/att-html "agent-embed")',
      attachments: JSON.stringify([
        { id: 'att-img', name: 'plot.png', mediaType: 'image/png', url: '/api/attachments/att-img' },
        { id: 'att-html', name: 'widget.html', mediaType: 'text/html; charset=utf-8', url: '/api/attachments/att-html' },
      ]),
    })
    insertMessageCards(db, {
      messageId: 'msg-hydrated',
      sessionId: primary,
      cards: [choiceCard],
      now: 1050,
    })

    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get('msg-hydrated')!
    const v2 = timelineMessageFrom(db, row)
    expect(v2.cards).toEqual([choiceCard])
    expect(v2.cardStates).toEqual([
      { cardId: 'card-choice', status: 'open', revision: 1, response: null, responseMessageId: null, updatedAtMs: 1050 },
    ])
    expect(v2.attachments).toEqual([
      { id: 'att-img', name: 'plot.png', mediaType: 'image/png', url: '/api/attachments/att-img', width: 1024, height: 768 },
      { id: 'att-html', name: 'widget.html', mediaType: 'text/html; charset=utf-8', url: '/api/attachments/att-html' },
    ])

    // v1 projection via messageFrom strips cards, cardStates, width/height, and markdown images
    const v1 = messageFrom(db, row)
    expect('cards' in v1).toBe(false)
    expect('cardStates' in v1).toBe(false)
    expect(v1.attachments).toEqual([
      { id: 'att-img', name: 'plot.png', mediaType: 'image/png', url: '/api/attachments/att-img' },
      { id: 'att-html', name: 'widget.html', mediaType: 'text/html; charset=utf-8', url: '/api/attachments/att-html' },
    ])
    expect(v1.text).not.toContain('![')
  })
})
