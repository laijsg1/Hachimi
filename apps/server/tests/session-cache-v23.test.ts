import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { migrate } from '../src/db/migrations.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'

it('upgrades populated v22 deliveries and preserves the partial unique index and all original values', () => {
  using db = openDatabase(':memory:', 22)
  const primary = initializePrimary(db, 1)
  const epoch = randomUUID()
  const message = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: randomUUID() }, {
    runEpoch: epoch, now: 100, deterministic: false, desktop: false, maxPromptBytes: 12_000_000,
  })
  if (message.result !== 'created') throw new Error('expected new message')
  db.prepare('INSERT INTO router_sessions(primary_session_id) VALUES(?)').run(primary)
  const insert = db.prepare(`INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,
    fence,origin_message_id,members_json,target_json,state) VALUES(?,?,?,1,?,?,1,?,'[]','{}',?)`)
  const scope = randomUUID()
  db.prepare(`INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,
    cwd,tool_profile,mcp_signature,environment_digest,status) VALUES(?,?,'account','credential','local','/tmp','coord','mcp','env','new')`).run(scope, primary)
  for (const [i, state] of ['committed', 'unknown', 'abandoned', 'sending'].entries()) {
    insert.run(randomUUID(), scope, message.turn.id, i + 1, epoch, message.message.id, state)
  }
  const before = db.prepare('SELECT * FROM session_deliveries ORDER BY attempt_no').all()
  const indexes = () => db.prepare("SELECT name FROM sqlite_schema WHERE type='index' ORDER BY name").all()
  const originalIndexes = indexes()
  transaction(db, () => migrate(db, 23))
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(23)
  expect(db.prepare('SELECT * FROM session_deliveries ORDER BY attempt_no').all()).toEqual(before)
  expect(indexes()).toEqual(originalIndexes)
  expect(db.prepare('SELECT storage_confirmed,cancelled_notice,home_purged_at_ms,workdir_purged_at_ms FROM session_bindings').get())
    .toEqual({ storage_confirmed: 1, cancelled_notice: 0, home_purged_at_ms: null, workdir_purged_at_ms: null })
  expect(() => insert.run(randomUUID(), scope, message.turn.id, 5, epoch, message.message.id, 'prepared')).toThrow(/UNIQUE/)
  db.exec("UPDATE session_deliveries SET state='cancelled' WHERE state='sending'")
  insert.run(randomUUID(), scope, message.turn.id, 5, epoch, message.message.id, 'prepared')
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  for (let i = 0; i < 2; i++) {
    using fresh = openDatabase(':memory:')
    expect(fresh.prepare('SELECT report_scope FROM attachments').all()).toEqual([])
    expect(fresh.prepare('SELECT source_message_seq FROM steer_queue').all()).toEqual([])
  }
})
