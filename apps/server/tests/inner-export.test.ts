import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { access, chmod, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import {
  assertInnerExportTableAllowed,
  createOnlineSnapshot,
  FORBIDDEN_INNER_EXPORT_TABLES,
  INNER_EXPORT_TEMP_PREFIX,
  readWhitelistedInnerSlice,
} from '../src/db/inner-export.ts'
import { runInnerExportCli } from '../src/http/inner-export-cli.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { connectorCredentials } from '../src/services/connector-credentials.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { exportInnerRawBundle } from '../src/services/inner-export.ts'

const tempRoots: string[] = []

async function makeTempDir(prefix = 'hachimi-inner-export-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const SENTINELS = {
  vaultEntryLabel: 'SENTINEL_VAULT_ENTRY_SECRET_991',
  vaultEntryUsername: 'SENTINEL_VAULT_USER_992',
  vaultStateEpoch: 99887766,
  brokerConnId: 'SENTINEL_BROKER_CONN_993',
  brokerLabel: 'SENTINEL_BROKER_LABEL_994',
  appConnectorJson: 'SENTINEL_APP_CONNECTOR_TOKEN_995',
  pairingCodeLabel: 'SENTINEL_PAIRING_LABEL_996',
  pushToken: 'SENTINEL_PUSH_TOKEN_997',
  deviceName: 'SENTINEL_DEVICE_NAME_998',
  oauthIssuer: 'https://sentinel-oauth-999.example.test',
  kvStateVal: 'SENTINEL_KV_STATE_VALUE_1000',
  grantConnectedAccount: 'SENTINEL_CONNECTED_ACCOUNT_1001',
  grantClaimToken: 'SENTINEL_INGEST_CLAIM_TOKEN_1002',
  watchClaimToken: 'SENTINEL_WATCH_CLAIM_TOKEN_1003',
  forgottenMemory: 'SENTINEL_FORGOTTEN_MEMORY_1004',
  oldOutOfWindowMsg: 'SENTINEL_OLD_MESSAGE_OUTSIDE_WINDOW_1005',
} as const

function seedFullDatabase(dbPath: string, nowMs: number) {
  using db = openDatabase(dbPath)

  // Seed sensitive rows in every forbidden table
  db.prepare(`
    INSERT INTO vault_entries (id, kind, label, site_origin, username, has_totp, record_id, binding_hash, record_version, created_at_ms, updated_at_ms)
    VALUES ('ve-1', 'login', ?, 'https://secret.example.test', ?, 0, 'rec-1', 'bh-1', 1, ?, ?)
  `).run(SENTINELS.vaultEntryLabel, SENTINELS.vaultEntryUsername, nowMs, nowMs)

  db.prepare('UPDATE vault_state SET epoch = ? WHERE id = 1').run(SENTINELS.vaultStateEpoch)

  db.prepare(`
    INSERT INTO broker_accounts (id, connection_id, label, endpoint, record_id, binding_hash, credential_version, record_version, status)
    VALUES ('ba-1', ?, ?, 'https://broker.example.test', 'rec-2', 'bh-2', 1, 1, 'connected')
  `).run(SENTINELS.brokerConnId, SENTINELS.brokerLabel)

  db.prepare(`
    INSERT INTO app_connectors (id, kind, data)
    VALUES ('ac-1', 'composio', ?)
  `).run(JSON.stringify({ secret: SENTINELS.appConnectorJson }))

  db.prepare(`
    INSERT INTO pairing_codes (code_hash, label, role, expires_at_ms, created_at_ms)
    VALUES (?, ?, 'device', ?, ?)
  `).run(randomBytes(32), SENTINELS.pairingCodeLabel, nowMs + 60_000, nowMs)

  db.prepare(`
    INSERT INTO device_tokens (id, token_hash, name, role, created_at_ms, last_seen_at_ms)
    VALUES ('dev-1', ?, ?, 'device', ?, ?)
  `).run(randomBytes(32), SENTINELS.deviceName, nowMs, nowMs)

  db.prepare(`
    INSERT INTO push_tokens (token, created_at_ms, updated_at_ms, device_id, locale)
    VALUES (?, ?, ?, 'dev-1', 'zh-CN')
  `).run(SENTINELS.pushToken, nowMs, nowMs)

  db.prepare(`
    INSERT INTO oauth_transactions (state, verifier_record_version, kind, target_id, issuer, resource, redirect_uri, created_at_ms, expires_at_ms, metadata)
    VALUES ('oauth-state-1', 1, 'composio', 'target-1', ?, 'gmail', 'https://cb.example.test/mcp-oauth/callback', ?, ?, '{}')
  `).run(SENTINELS.oauthIssuer, nowMs, nowMs + 300_000)

  db.prepare(`
    INSERT INTO kv_state (key, value) VALUES ('sensitive.test.key', ?)
  `).run(SENTINELS.kvStateVal)

  // Seed normal primary session with corrective follow-up + steer + stop
  const t0 = nowMs - 2 * 3_600_000
  db.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)').run(
    'sess-primary-1', 'Main Conversation', t0, nowMs - 1000,
  )
  db.prepare(`
    INSERT INTO messages (id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms, kind)
    VALUES
      ('m-1', 'sess-primary-1', NULL, 1, 'loc-1', 'user', 'Please check the deployment logs and report back.', '[]', ?, NULL),
      ('m-2', 'sess-primary-1', NULL, 2, NULL, 'assistant', 'I checked staging instead of production.', '[]', ?, NULL),
      ('m-3', 'sess-primary-1', NULL, 3, 'loc-2', 'user', '不对，请看 production 的日志', '[]', ?, NULL)
  `).run(t0 + 1000, t0 + 10_000, t0 + 25_000)

  db.prepare(`
    INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms, ended_at_ms, source, title, generation, queued_at_ms)
    VALUES
      ('turn-router-1', 'sess-primary-1', 'm-1', 'completed', 'epoch-1', ?, ?, 'router', 'Router turn', 1, ?),
      ('turn-worker-1', 'sess-primary-1', 'm-1', 'cancelled', 'epoch-1', ?, ?, 'worker', 'Worker turn', 1, ?)
  `).run(t0 + 1100, t0 + 5000, t0 + 1100, t0 + 2000, t0 + 30_000, t0 + 2000)

  db.prepare(`
    INSERT INTO router_decisions (router_turn_id, origin_user_message_id, phase, committed_action, target_turn_id, target_generation, allow_fallback_dispatch, updated_at_ms)
    VALUES ('turn-router-1', 'm-3', 'committed', 'stop_worker', 'turn-worker-1', 1, 0, ?)
  `).run(t0 + 26_000)

  db.prepare(`
    INSERT INTO steer_queue (id, target_turn_id, expected_generation, instruction, kind, status, successor_turn_id, source_message_id, created_at_ms, updated_at_ms)
    VALUES ('steer-1', 'turn-worker-1', 1, 'Focus only on nginx error logs', 'steer', 'consumed', NULL, 'm-3', ?, ?)
  `).run(t0 + 25_500, t0 + 26_000)

  // Seed task_thread subsession with multi-turn manual forwarding + supervisor job
  db.prepare(`
    INSERT INTO messages (id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms, kind)
    VALUES ('m-anchor', 'sess-primary-1', NULL, 4, NULL, 'system', 'Opened task thread', '[]', ?, 'task_thread_anchor')
  `).run(t0 + 35_000)

  db.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)').run(
    'sess-thread-1', 'Investigate Auth Flow', t0 + 35_000, nowMs - 500,
  )
  db.prepare(`
    INSERT INTO messages (id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms, kind)
    VALUES
      ('tm-1', 'sess-thread-1', NULL, 1, 'tloc-1', 'user', 'First forwarded instruction', '[]', ?, NULL),
      ('tm-2', 'sess-thread-1', NULL, 2, NULL, 'assistant', 'Partial findings from subsession', '[]', ?, NULL),
      ('tm-3', 'sess-thread-1', NULL, 3, 'tloc-2', 'user', 'Second manual forwarded follow-up', '[]', ?, NULL)
  `).run(t0 + 36_000, t0 + 40_000, t0 + 45_000)

  db.prepare(`
    INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms, ended_at_ms, source, title, generation, queued_at_ms)
    VALUES
      ('turn-thread-1', 'sess-thread-1', 'tm-1', 'completed', 'epoch-1', ?, ?, 'worker', 'Thread turn', 1, ?),
      ('turn-router-fwd', 'sess-primary-1', 'm-3', 'completed', 'epoch-1', ?, ?, 'router', 'Forward turn', 1, ?)
  `).run(t0 + 36_100, t0 + 40_000, t0 + 36_100, t0 + 44_000, t0 + 44_500, t0 + 44_000)

  db.prepare(`
    INSERT INTO task_threads (
      session_id, primary_session_id, anchor_message_id, title, branch_label, status_label,
      latest_preview, last_active_at_ms, created_at_ms, updated_at_ms, creation_key, creation_digest,
      initial_turn_id, launch_state, routing_mode, consecutive_auto_replies
    ) VALUES ('sess-thread-1', 'sess-primary-1', 'm-anchor', 'Investigate Auth Flow', 'feat/auth', 'done', 'Findings ready', ?, ?, ?, 'ck-1', 'cd-1', 'turn-thread-1', 'started', 'auto', 0)
  `).run(t0 + 45_000, t0 + 35_000, t0 + 45_000)

  db.prepare(`
    INSERT INTO task_thread_router_forwards (message_id, session_id, primary_message_id, router_turn_id, created_at_ms)
    VALUES
      ('tm-1', 'sess-thread-1', 'm-1', 'turn-router-1', ?),
      ('tm-3', 'sess-thread-1', 'm-3', 'turn-router-fwd', ?)
  `).run(t0 + 36_000, t0 + 45_000)

  db.prepare(`
    INSERT INTO task_thread_supervisor_jobs (source_turn_id, primary_session_id, thread_session_id, source_status, status, source_reason, created_at_ms, updated_at_ms, completed_at_ms)
    VALUES ('turn-thread-1', 'sess-primary-1', 'sess-thread-1', 'completed', 'notified_user', 'done', ?, ?, ?)
  `).run(t0 + 40_100, t0 + 40_200, t0 + 40_200)

  // Out-of-window old session (30 days ago) should NOT be included for days = 7
  const oldMs = nowMs - 30 * 86_400_000
  db.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)').run(
    'sess-old', 'Old Session', oldMs, oldMs,
  )
  db.prepare(`
    INSERT INTO messages (id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms, kind)
    VALUES ('m-old', 'sess-old', NULL, 1, 'old-loc', 'user', ?, '[]', ?, NULL)
  `).run(SENTINELS.oldOutOfWindowMsg, oldMs)

  // Seed memory_items (1 active before conversation, 1 active learned later, 1 forgotten)
  db.prepare(`
    INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, retired_revision, created_at_ms, updated_at_ms)
    VALUES
      ('mem-1', 'preference', 'editor_theme', 'Prefers dark mode', 'active', 1, NULL, ?, ?),
      ('mem-future', 'ongoing_fact', 'later_learned_fact', 'Learned after conversation started', 'active', 2, NULL, ?, ?),
      ('mem-2', 'ongoing_fact', 'secret_project', ?, 'forgotten', 1, 2, ?, ?)
  `).run(t0 - 10_000, t0 - 10_000, nowMs - 100, nowMs - 100, SENTINELS.forgottenMemory, nowMs, nowMs)

  // Seed ambient metadata with sensitive claim tokens that must be excluded
  db.prepare(`
    INSERT INTO ambient_source_grants (
      id, connector_kind, account_id, connected_account_id, label, granted_read_tools,
      tool_versions_json, allowed_scope_json, scope_hint, grant_generation, interval_ms,
      enabled, last_status, ingest_claim_token, created_at_ms, updated_at_ms
    ) VALUES (
      'grant-1', 'composio', 'acc-1', ?, 'Work Gmail', '["GMAIL_FETCH_EMAILS"]',
      '{"GMAIL_FETCH_EMAILS":"20251103_00:h"}', '"gmail_inbox_sent_v3"', 'Inbox & Sent',
      1, 900000, 1, 'ready', ?, ?, ?
    )
  `).run(SENTINELS.grantConnectedAccount, SENTINELS.grantClaimToken, nowMs, nowMs)

  db.prepare(`
    INSERT INTO watch_items (
      id, source_grant_id, source_object_id, source_object_version, grant_generation,
      kind, title, user_context_anchor, entity_kind, entity_id, query_template,
      resolved_public_query, approval_status, check_interval_ms, next_check_at_ms,
      claim_token, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms
    ) VALUES (
      'watch-1', 'grant-1', 'obj-1', 'v1', 1,
      'unanswered_question', 'Track release', '["anchor"]', 'github_repo', 'owner/repo', 'github_latest_release',
      'owner/repo', 'approved', 1800000, ?, ?, 'watching', ?, ?, ?, ?
    )
  `).run(nowMs + 1800_000, SENTINELS.watchClaimToken, nowMs + 86_400_000, nowMs, nowMs, nowMs)
}

describe('inner-export (server db + service + cli)', () => {
  it('enforces explicit forbidden table denylist and non-whitelisted rejection', () => {
    for (const forbidden of FORBIDDEN_INNER_EXPORT_TABLES) {
      expect(() => assertInnerExportTableAllowed(forbidden)).toThrow(/Forbidden table access rejected/u)
    }
    expect(() => assertInnerExportTableAllowed('unknown_custom_table')).toThrow(/Non-whitelisted table access rejected/u)
    expect(() => assertInnerExportTableAllowed('messages')).not.toThrow()
  })

  it('creates VACUUM INTO online snapshot with 0700/0600 perms, cleans stale dirs safely, and preserves concurrent active snapshots', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'hachimi.sqlite')
    const tempParent = join(dir, 'staging-tmp')
    await mkdir(tempParent, { mode: 0o700 })

    // 1. Stale directory with dead PID lock must be cleaned up
    const staleDeadLockDir = join(tempParent, `${INNER_EXPORT_TEMP_PREFIX}stale-dead-pid`)
    await mkdir(staleDeadLockDir, { recursive: true, mode: 0o700 })
    await writeFile(
      join(staleDeadLockDir, '.lock'),
      JSON.stringify({ pid: 999_999_999, createdAtMs: Date.now() - 60_000 }),
      { mode: 0o600 },
    )

    // 2. Stale unlocked directory older than 10 minutes must be cleaned up
    const staleOldUnlockedDir = join(tempParent, `${INNER_EXPORT_TEMP_PREFIX}stale-old-unlocked`)
    await mkdir(staleOldUnlockedDir, { recursive: true, mode: 0o700 })
    const oldTime = new Date(Date.now() - 15 * 60_000)
    await utimes(staleOldUnlockedDir, oldTime, oldTime)

    // 3. Fresh unlocked directory (<10 min) must NOT be deleted prematurely
    const freshUnlockedDir = join(tempParent, `${INNER_EXPORT_TEMP_PREFIX}fresh-unlocked`)
    await mkdir(freshUnlockedDir, { recursive: true, mode: 0o700 })

    const nowMs = 1_800_000_000_000
    seedFullDatabase(dbPath, nowMs)

    // Keep source DB open in WAL mode while taking two overlapping online snapshots
    using _liveReader = openDatabase(dbPath)
    const snap1 = await createOnlineSnapshot(dbPath, tempParent)
    const snap2 = await createOnlineSnapshot(dbPath, tempParent)
    try {
      // Stale dead-PID and old unlocked dirs must be cleaned up
      await expect(access(staleDeadLockDir)).rejects.toThrow()
      await expect(access(staleOldUnlockedDir)).rejects.toThrow()

      // Fresh unlocked dir and overlapping active snap1 must BOTH survive snap2 creation
      await expect(access(freshUnlockedDir)).resolves.toBeUndefined()
      await expect(access(snap1.snapshotPath)).resolves.toBeUndefined()
      await expect(access(snap2.snapshotPath)).resolves.toBeUndefined()

      // Snapshot file must be 0600 inside a 0700 workdir
      const fileStat = await stat(snap1.snapshotPath)
      expect(fileStat.mode & 0o777).toBe(0o600)

      const workDirStat = await stat(join(snap1.snapshotPath, '..'))
      expect(workDirStat.mode & 0o777).toBe(0o700)

      const slice1 = readWhitelistedInnerSlice(snap1.snapshotPath, { days: 7, nowMs })
      const slice2 = readWhitelistedInnerSlice(snap2.snapshotPath, { days: 7, nowMs })
      expect(slice1.conversations.map((c) => c.sessionId)).toEqual(['sess-primary-1', 'sess-thread-1'])
      expect(slice2.conversations.map((c) => c.sessionId)).toEqual(['sess-primary-1', 'sess-thread-1'])
    } finally {
      await snap1.cleanup()
      await snap2.cleanup()
    }

    await expect(access(snap1.snapshotPath)).rejects.toThrow()
    await expect(access(snap2.snapshotPath)).rejects.toThrow()
  })

  it('excludes all forbidden table & column sentinels, detects painPointFlags, and matches scrubRawBatch input shape', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'hachimi.sqlite')
    const tempParent = join(dir, 'tmp-parent')
    const nowMs = 1_800_000_000_000
    seedFullDatabase(dbPath, nowMs)

    const bundle = await exportInnerRawBundle({
      dbPath,
      days: 7,
      nowMs,
      batchId: 'test-batch-001',
      tempParentDir: tempParent,
      connectorReader: async () => ({
        status: 'ok',
        records: [
          {
            sourceRecordId: 'gmail:acc-1:msg-1',
            connector: 'gmail',
            subject: 'Weekly digest',
            snippet: 'Digest snippet',
            body: 'Body content from ambientConnectorPort projection',
            recordedAt: new Date(nowMs - 3600_000).toISOString(),
            sender: 'colleague@example.org',
            direction: 'inbound',
            thread: 'thr-1',
          },
          {
            sourceRecordId: 'github:acc-2:repo:42',
            connector: 'github',
            subject: 'my-own-org/private-tool',
            body: 'Own repo description',
            recordedAt: new Date(nowMs - 7200_000).toISOString(),
            repository: 'my-own-org/private-tool',
            sourceKind: 'github_own_repo',
          },
        ],
      }),
    })

    const serialized = JSON.stringify(bundle)
    for (const [label, sentinel] of Object.entries(SENTINELS)) {
      expect(serialized, `Sentinel '${label}' leaked into RawExportBundle`).not.toContain(String(sentinel))
    }

    // Pain-point flags checks
    const primary = bundle.conversations.find((c) => c.sourceConversationId === 'sess-primary-1')
    expect(primary).toBeDefined()
    expect(primary?.painPointTags).toEqual(
      expect.arrayContaining(['short_corrective_followup', 'steer_event', 'stop_event']),
    )

    const thread = bundle.conversations.find((c) => c.sourceConversationId === 'sess-thread-1')
    expect(thread).toBeDefined()
    expect(thread?.painPointTags).toContain('manual_subsession_forwarding')

    // Forgotten memory and future memory (created after conversation's first turn) excluded; earlier active memory included
    expect(primary?.activeMemory).toEqual([
      {
        id: 'mem-1',
        category: 'preference',
        factKey: 'editor_theme',
        content: 'Prefers dark mode',
      },
    ])
    expect(thread?.activeMemory).toEqual([
      {
        id: 'mem-1',
        category: 'preference',
        factKey: 'editor_theme',
        content: 'Prefers dark mode',
      },
    ])

    // scrubRawBatch compatibility fields
    expect(bundle.batchId).toBe('test-batch-001')
    expect(bundle.ownGithubOwners).toEqual(['my-own-org'])
    expect(bundle.records).toHaveLength(2)
    expect(bundle.stats).toEqual({
      conversationCount: 2,
      painPointConversationCount: 2,
      memoryItemCount: 2,
      recordCount: 2,
      composioStatus: 'ok',
    })
  })

  it('gracefully skips live Composio when vault is unconfigured and writes clean JSON via CLI', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'hachimi.sqlite')
    const nowMs = 1_800_000_000_000
    seedFullDatabase(dbPath, nowMs)

    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk))
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk))
      return true
    })

    const exitCode = await runInnerExportCli(['--days', '7', '--db', dbPath, '--vault-keys', join(dir, 'missing.keys.json')])
    expect(exitCode).toBe(0)
    expect(stderrChunks.join('')).toContain('vault status')
    const parsed = JSON.parse(stdoutChunks.join('')) as { version: number; stats: { composioStatus: string } }
    expect(parsed.version).toBe(1)
    expect(parsed.stats.composioStatus).toBe('vault_unconfigured')
  })

  it('supports --no-composio via CLI without touching vault', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'hachimi.sqlite')
    const nowMs = 1_800_000_000_000
    seedFullDatabase(dbPath, nowMs)

    // Ensure chmod 0600 on dir doesn't block reading
    await chmod(dir, 0o700)

    const stdoutChunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk))
      return true
    })

    const exitCode = await runInnerExportCli(['--days', '7', '--db', dbPath, '--no-composio', '--batch-id', 'cli-batch-1'])
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(stdoutChunks.join('')) as { batchId: string; stats: { composioStatus: string } }
    expect(parsed.batchId).toBe('cli-batch-1')
    expect(parsed.stats.composioStatus).toBe('disabled')
  })

  it('reuses live ambientConnectorPort + vault redaction in-place without leaking vault secrets', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'hachimi.sqlite')
    const vaultKeysPath = join(dir, 'vault.keys.json')
    const nowMs = 1_800_000_000_000

    await writeFile(
      vaultKeysPath,
      JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
      { mode: 0o600 },
    )

    const vault = createVaultStore(dir, vaultKeysPath)
    const installationId = randomUUID()
    const installationToken = randomBytes(32).toString('hex')
    const vaultSecretSentinel = 'SENTINEL_VAULT_SECRET_NEVER_EXPORT_987654'
    vault.write(
      { recordId: 'api-secret-1', kind: 'api_credential', bindingHash: 'a'.repeat(64) },
      Buffer.from(vaultSecretSentinel),
    )

    let seenAuthHeader = ''
    const server = createServer((req, res) => {
      seenAuthHeader = String(req.headers.authorization ?? '')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        successful: true,
        data: {
          messages: [
            {
              messageId: 'gm-live-1',
              threadId: 'thr-live-1',
              labelIds: ['INBOX'],
              subject: 'Live check',
              sender: 'bob@example.org',
              messageTimestamp: String(nowMs - 30_000),
              preview: `Important update containing ${vaultSecretSentinel}`,
            },
          ],
        },
      }))
    })

    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen())
    })

    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const brokerUrl = `http://127.0.0.1:${addr.port}`

      const accountId = randomUUID()
      const cred = connectorCredentials(vault).write(installationId, brokerUrl, installationToken)
      const tools = syncConnectorTools(
        [{
          name: 'GMAIL_FETCH_EMAILS',
          version: '20251103_00',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
        }],
        [],
        (v) => v,
        'gmail',
      )
      const toolIdentity = tools[0]!.ambientIdentity ?? `${tools[0]!.version}:${tools[0]!.definitionHash}`

      {
        using db = openDatabase(dbPath)
        db.prepare(`
          INSERT INTO kv_state (key, value) VALUES ('composio_installation_v1', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run(JSON.stringify({ installationId, issuer: brokerUrl, epoch: 1, credential: cred }))

        db.prepare(`
          INSERT INTO app_connectors (id, kind, data) VALUES (?, 'composio', ?)
        `).run(accountId, JSON.stringify({
          id: accountId,
          toolkit: 'gmail',
          label: 'Live Gmail',
          status: 'ready',
          provider: 'managed',
          connectedAccountId: 'conn-live-1',
          keyRecordId: cred.recordId,
          tools,
          revision: 1,
          verification: ['read'],
        }))

        db.prepare(`
          INSERT INTO ambient_source_grants (
            id, connector_kind, account_id, connected_account_id, label, granted_read_tools,
            tool_versions_json, allowed_scope_json, scope_hint, grant_generation, interval_ms,
            enabled, last_status, created_at_ms, updated_at_ms
          ) VALUES (
            'grant-live-1', 'composio', ?, 'conn-live-1', 'Live Gmail',
            '["GMAIL_FETCH_EMAILS"]', ?, '"gmail_inbox_sent_v3"', 'Inbox & Sent',
            1, 900000, 1, 'ready', ?, ?
          )
        `).run(accountId, JSON.stringify({ GMAIL_FETCH_EMAILS: toolIdentity }), nowMs, nowMs)
      }

      const bundle = await exportInnerRawBundle({
        dbPath,
        days: 7,
        nowMs,
        dataDir: dir,
        vaultKeysPath,
        env: { HACHIMI_COMPOSIO_BROKER_URL: brokerUrl },
      })

      expect(seenAuthHeader).toBe(`Bearer ${installationToken}`)
      expect(bundle.stats.composioStatus).toBe('ok')
      expect(bundle.records).toHaveLength(1)
      expect(bundle.records[0]!.connector).toBe('gmail')

      const json = JSON.stringify(bundle)
      expect(json).not.toContain(vaultSecretSentinel)
      expect(json).not.toContain(installationToken)
      expect(json).not.toContain('conn-live-1')
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
    }
  })

  it('re-checks live grant state mid-export and discards responses if grant is disabled during connector fetch', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'hachimi.sqlite')
    const vaultKeysPath = join(dir, 'vault.keys.json')
    const nowMs = 1_800_000_000_000

    await writeFile(
      vaultKeysPath,
      JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
      { mode: 0o600 },
    )

    const vault = createVaultStore(dir, vaultKeysPath)
    const installationId = randomUUID()
    const installationToken = randomBytes(32).toString('hex')
    const accountId = randomUUID()

    let toolCalls = 0
    const server = createServer((_req, res) => {
      toolCalls++
      // Simulate user revoking/disabling the ambient grant in the live DB while the first external fetch is in-flight!
      using liveDb = openDatabase(dbPath)
      liveDb.prepare("UPDATE ambient_source_grants SET enabled = 0, last_status = 'revoked' WHERE id = 'grant-live-revoke'").run()

      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        successful: true,
        data: {
          nextPageToken: 'page-2',
          messages: [
            {
              messageId: 'gm-revoked-1',
              threadId: 'thr-revoked-1',
              labelIds: ['INBOX'],
              subject: 'Should be discarded',
              sender: 'bob@example.org',
              messageTimestamp: String(nowMs - 30_000),
              preview: 'Revoked mid-export',
            },
          ],
        },
      }))
    })

    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen())
    })

    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
      const brokerUrl = `http://127.0.0.1:${addr.port}`

      const cred = connectorCredentials(vault).write(installationId, brokerUrl, installationToken)
      const tools = syncConnectorTools(
        [
          {
            name: 'GMAIL_FETCH_EMAILS',
            version: '20251103_00',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
            version: '20251103_00',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { message_id: { type: 'string' } } },
          },
        ],
        [],
        (v) => v,
        'gmail',
      )
      const listIdentity = tools[0]!.ambientIdentity ?? `${tools[0]!.version}:${tools[0]!.definitionHash}`
      const detailIdentity = tools[1]!.ambientIdentity ?? `${tools[1]!.version}:${tools[1]!.definitionHash}`

      {
        using db = openDatabase(dbPath)
        db.prepare(`
          INSERT INTO kv_state (key, value) VALUES ('composio_installation_v1', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run(JSON.stringify({ installationId, issuer: brokerUrl, epoch: 1, credential: cred }))

        db.prepare(`
          INSERT INTO app_connectors (id, kind, data) VALUES (?, 'composio', ?)
        `).run(accountId, JSON.stringify({
          id: accountId,
          toolkit: 'gmail',
          label: 'Live Gmail',
          status: 'ready',
          provider: 'managed',
          connectedAccountId: 'conn-live-revoke',
          keyRecordId: cred.recordId,
          tools,
          revision: 1,
          verification: ['read'],
        }))

        db.prepare(`
          INSERT INTO ambient_source_grants (
            id, connector_kind, account_id, connected_account_id, label, granted_read_tools,
            tool_versions_json, allowed_scope_json, scope_hint, grant_generation, interval_ms,
            enabled, last_status, created_at_ms, updated_at_ms
          ) VALUES (
            'grant-live-revoke', 'composio', ?, 'conn-live-revoke', 'Live Gmail',
            '["GMAIL_FETCH_EMAILS","GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"]', ?, '"gmail_inbox_sent_v3"', 'Inbox & Sent',
            1, 900000, 1, 'ready', ?, ?
          )
        `).run(
          accountId,
          JSON.stringify({
            GMAIL_FETCH_EMAILS: listIdentity,
            GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: detailIdentity,
          }),
          nowMs,
          nowMs,
        )
      }

      const bundle = await exportInnerRawBundle({
        dbPath,
        days: 7,
        nowMs,
        dataDir: dir,
        vaultKeysPath,
        env: { HACHIMI_COMPOSIO_BROKER_URL: brokerUrl },
      })

      // Only the initial list call happened before the mid-export disablement was detected; detail & page-2 never ran, and response was discarded!
      expect(toolCalls).toBe(1)
      expect(bundle.records).toEqual([])
      expect(bundle.stats.composioStatus).toBe('partial')
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
    }
  })
})
