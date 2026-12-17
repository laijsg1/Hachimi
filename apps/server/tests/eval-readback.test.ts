import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createGateway,
  readEvaluationChatDreamState,
  seedEvaluationChatHistory,
  seedEvaluationChatWatches,
} from '@hachimi/server/product-harness'
import { openDatabase } from '../src/db/database.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { primaryAmbientContext } from '../src/services/primary-context.ts'

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hch-eval-readback-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('eval-readback chat dream helpers & unified clock', () => {
  it('seeds primary-session multi-day history and task_thread sessions with exact timestamps and messageRef mapping', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'eval.sqlite')
      {
        using db = openDatabase(dbPath)
        expect(db).toBeDefined()
      }

      const day1Iso = '2026-11-01T09:00:00.000Z'
      const day8Iso = '2026-11-08T14:30:00.000Z'
      const threadIso = '2026-11-05T18:00:00.000Z'

      const seeded = seedEvaluationChatHistory(dbPath, {
        nowMs: Date.parse('2026-11-10T10:00:00.000Z'),
        sessions: [
          {
            sessionKey: 'primary_main',
            isPrimary: true,
            turns: [
              {
                messageRef: 'm_day1',
                recordedAt: day1Iso,
                user: '最近在看 Rust async runtime 选型',
                assistant: '可以关注 tokio 和 smol 的更新。',
              },
              {
                messageRef: 'm_day8',
                recordedAt: day8Iso,
                user: '还是觉得 tokio-rs/tokio 最近改动很大',
                assistant: '确实，io_uring 相关讨论很多。',
              },
            ],
          },
          {
            sessionKey: 'thread_1',
            isPrimary: false,
            title: 'Rust 性能排查',
            cwd: '/tmp/work',
            turns: [
              {
                messageRef: 'm_thread_1',
                recordedAt: threadIso,
                user: '帮我查一下 tokio console',
                assistant: '好的，已经记录。',
              },
            ],
          },
        ],
      })

      expect(seeded.sessionIdsByKey.primary_main).toBe(seeded.primarySessionId)
      expect(seeded.sessionIdsByKey.thread_1).not.toBe(seeded.primarySessionId)
      expect(Object.keys(seeded.messageIdsByRef).sort()).toEqual(['m_day1', 'm_day8', 'm_thread_1'])

      using db = openDatabase(dbPath)
      const primaryMsgRows = db.prepare(
        "SELECT id, role, created_at_ms FROM messages WHERE session_id = ? AND role IN ('user', 'assistant') ORDER BY seq ASC",
      ).all(seeded.primarySessionId)
      expect(primaryMsgRows).toHaveLength(4)
      expect(primaryMsgRows[0]?.id).toBe(seeded.messageIdsByRef.m_day1)
      expect(primaryMsgRows[0]?.created_at_ms).toBe(Date.parse(day1Iso))
      expect(primaryMsgRows[2]?.id).toBe(seeded.messageIdsByRef.m_day8)
      expect(primaryMsgRows[2]?.created_at_ms).toBe(Date.parse(day8Iso))

      const threadRows = db.prepare('SELECT session_id, primary_session_id, cwd FROM task_threads').all()
      expect(threadRows).toHaveLength(1)
      expect(threadRows[0]?.session_id).toBe(seeded.sessionIdsByKey.thread_1)
      expect(threadRows[0]?.primary_session_id).toBe(seeded.primarySessionId)
      expect(threadRows[0]?.cwd).toBe('/tmp/work')

      const distCount = Number(db.prepare('SELECT count(*) AS cnt FROM memory_distillation').get()?.cnt ?? 0)
      expect(distCount).toBe(3)

      const state = readEvaluationChatDreamState(dbPath, Date.parse('2026-11-10T10:00:00.000Z'), {
        recallQueries: ['tokio'],
      })
      expect(state.candidates).toEqual([])
      expect(state.watches).toEqual([])
      expect(state.recallProbes).toHaveLength(1)
      expect(state.recallProbes[0]!.hitCount).toBeGreaterThan(0)
    })
  })

  it('degrades gracefully when seedEvaluationChatWatches is called without built-in chat grant', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'eval.sqlite')
      {
        using db = openDatabase(dbPath)
        expect(db).toBeDefined()
        db.prepare("DELETE FROM ambient_source_grants WHERE connector_kind = 'chat'").run()
      }

      const res = seedEvaluationChatWatches(dbPath, [
        {
          title: 'tokio-rs/tokio',
          entityKind: 'repo',
          entityId: 'tokio-rs/tokio',
          publicSearchQuery: 'tokio-rs/tokio',
          origin: 'chat_dream',
        },
      ])
      expect(res).toEqual({
        seededIds: [],
        degraded: true,
        reason: 'chat_grant_missing',
      })

      const state = readEvaluationChatDreamState(dbPath, Date.now())
      expect(state.chatGrantPresent).toBe(false)
      expect(state.watches).toEqual([])
    })
  })

  it('threads unified virtual clock into primaryAmbientContext and createGateway', async () => {
    await withTempDir(async (dir) => {
      const keysPath = join(dir, 'vault.keys.json')
      await writeFile(keysPath, JSON.stringify({
        currentKeyId: 'k1',
        keys: { k1: Buffer.alloc(32, 9).toString('base64') },
      }), { mode: 0o600 })

      let virtualNow = Date.UTC(2026, 10, 1, 12, 0, 0)
      const gw = await createGateway({
        path: join(dir, 'gw.sqlite'),
        dataDir: dir,
        vaultKeysPath: keysPath,
        token: 'eval-token-1234',
        isolated: true,
        routerEnabled: false,
        remindersEnabled: false,
        interactiveEnabled: false,
        resetHeartbeat: true,
        now: () => virtualNow,
        launch: { executable: process.execPath, args: ['--version'], cwd: dir },
      })

      try {
        virtualNow += 14 * 86_400_000
        const session = gw.listSessions(0)[0]!
        expect(session.createdAtMs).toBe(Date.UTC(2026, 10, 1, 12, 0, 0))
      } finally {
        await gw.close()
      }

      using db = openDatabase(join(dir, 'gw.sqlite'))
      const vault = await createVaultStore(dir, keysPath)
      let ctxClock = Date.UTC(2026, 10, 15, 12, 0, 0)
      const ambientCtx = primaryAmbientContext(db, vault, [], () => ctxClock)
      expect(typeof ambientCtx).toBe('function')
      ctxClock += 86_400_000
      expect(ambientCtx('nonexistent')).toEqual([])
    })
  })
})
