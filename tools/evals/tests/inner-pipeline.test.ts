import { readFile, stat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { isProductSuite, productSuites, productSuiteTier } from '../src/contracts/targets.ts'
import { scoreNotifyCase } from '../src/adapters/hachimi/product-suites.ts'
import { cli } from '../src/core/cli.ts'
import { loadDataset } from '../src/core/dataset.ts'
import { compileInnerDataset, inferConversationNetworkMode } from '../src/core/inner-compiler.ts'
import { startInnerLabelUiServer } from '../src/core/inner-label-ui.ts'
import { applyBlocklistRescrub, assertInnerPrivacySafe, scrubRawBatch } from '../src/core/inner-scrub.ts'
import type { RawBatchInput } from '../src/core/inner-scrub.ts'
import { assertPrivateSafe } from '../src/core/privacy.ts'
import { repository } from '../src/core/storage.ts'

let workRoot = ''
let rawStagingDir = ''
let innerDir = ''

beforeEach(async () => {
  workRoot = await mkdtemp(join(tmpdir(), 'hachimi-inner-test-'))
  rawStagingDir = join(workRoot, 'raw-staging')
  innerDir = join(workRoot, 'inner')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  if (workRoot) {
    await rm(workRoot, { recursive: true, force: true })
  }
})

function sendRawHttp(
  port: number,
  options: {
    method?: string
    path?: string
    headers?: Record<string, string>
    body?: string
  },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

test('marks all 5 product-* suites as L2-diagnostic', () => {
  expect(productSuites).toEqual([
    'product-ambient-radar',
    'product-ambient-notify',
    'product-task-autonomy',
    'product-memory-lifecycle',
    'product-chat-dream',
  ])
  for (const suite of productSuites) {
    expect(isProductSuite(suite)).toBe(true)
    expect(productSuiteTier[suite]).toBe('L2-diagnostic')
  }
  expect(isProductSuite('memory-l1')).toBe(false)
})

test('rejects directories inside the repository or test-results', async () => {
  const insideRepo = join(repository, 'tools', 'evals', 'tmp-illegal')
  await expect(scrubRawBatch({ batchId: 'b1' }, { rawStagingDir: insideRepo, innerDir })).rejects.toThrow(/outside the repository/u)
})

test('Stage 1 + Stage 2 scrubbing enforces 0o700/0o600 permissions, one-way entity-map, cross-source consistency, and strict privacy gate', async () => {
  const batch1: RawBatchInput = {
    batchId: 'batch-notify-001',
    ownGithubOwners: ['alice-real'],
    knownEntities: {
      persons: ['Alice Real', 'Bob Mentor'],
      orgs: ['Acme Secret Labs'],
      domains: ['acmesecret.internal'],
    },
    records: [
      {
        sourceRecordId: 'gmail-msg-101',
        connector: 'gmail',
        subject: 'Urgent deploy check for Project Helios',
        body: [
          'Hi Alice Real, please review https://github.com/alice-real/hachimi-private-notes and https://github.com/anthropics/claude-code.',
          'Compare arXiv:2401.12345 with MCP protocol notes at ' + '/Users/' + 'alice/Documents/notes.md and ' + 'C:\\Users\\' + 'alice\\work\\plan.txt.',
          'Server IP 10.42.19.88, contact alice@secretcorp.com or +1-415-890-1234.',
          'Auth: Bearer ' + 'eyJhbGciOiJIUzI1NiJ9.supersecrettoken12345, token ' + 'ghp_' + 'abcdefghijklmnopqrstuvwxyz123456',
          'Cookie: session_id=real_cookie_val_999',
          'OAuth: https://auth.acmesecret.internal/cb?access_token=oauth_secret_abc&code=auth_code_xyz',
          ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'MIIEpAIBAAKCAQEA123456', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n'),
        ].join('\n'),
        recordedAt: '2026-11-20T10:00:00.000Z',
        sender: 'bob@secretcorp.com',
        senderName: 'Bob Mentor',
        direction: 'inbound',
        sourceKind: 'github_own_repo',
        repository: 'alice-real/hachimi-private-notes',
      },
      {
        sourceRecordId: 'gmail-otp-102',
        connector: 'gmail',
        subject: 'Your one-time verification code is 482910',
        body: 'Use OTP 482910 within 5 minutes. Unsubscribe from marketing updates.',
        recordedAt: '2026-11-20T10:30:00.000Z',
        sender: 'noreply@acmesecret.internal',
        direction: 'inbound',
      },
    ],
  }

  let stage2Calls = 0
  const res1 = await scrubRawBatch(batch1, {
    rawStagingDir,
    innerDir,
    semanticRewriter: async ({ candidate, lockedPseudonyms }) => {
      stage2Calls++
      expect(lockedPseudonyms.length).toBeGreaterThan(0)
      if (candidate.kind === 'external_batch') {
        return {
          ...candidate,
          records: candidate.records.map((r) => ({
            ...r,
            subject: r.subject.replace('Project Helios', 'Release Alpha'),
            body: r.body.replace('Project Helios', 'Release Alpha'),
          })),
        }
      }
      return candidate
    },
  })

  expect(stage2Calls).toBe(1)
  expect(res1.totalRecords).toBe(2)

  // Verify 0700 dirs and 0600 files
  expect((await stat(rawStagingDir)).mode & 0o777).toBe(0o700)
  expect((await stat(innerDir)).mode & 0o777).toBe(0o700)
  expect((await stat(res1.candidatesFilePath)).mode & 0o777).toBe(0o600)
  expect((await stat(res1.entityMapPath)).mode & 0o777).toBe(0o600)

  const candidatesJson = await readFile(res1.candidatesFilePath, 'utf8')
  const entityMapJson = await readFile(res1.entityMapPath, 'utf8')

  // Must pass assertPrivateSafe (including ~/example/... hostPath compatibility)
  assertPrivateSafe(candidatesJson, ['Alice Real', 'Bob Mentor', 'alice-real', 'secretcorp.com', 'acmesecret.internal'])
  assertPrivateSafe(entityMapJson, ['Alice Real', 'Bob Mentor', 'alice-real', 'secretcorp.com', 'acmesecret.internal'])

  const batchCand = res1.candidates[0]!
  expect(batchCand.kind).toBe('external_batch')
  if (batchCand.kind !== 'external_batch') throw new Error('expected external_batch')
  expect(batchCand.promoRecordIds).toHaveLength(1)
  const mainRec = batchCand.records[0]!
  expect(mainRec.body).toContain('~/example/Documents/notes.md')
  expect(mainRec.body).toContain('~/example/work/plan.txt')
  expect(mainRec.body).toContain('203.0.113.')
  expect(mainRec.body).toContain('.example.test')
  expect(mainRec.body).toContain('https://github.com/anthropics/claude-code')
  expect(mainRec.body).toContain('arXiv:2401.12345')
  expect(mainRec.body).toContain('MCP')
  expect(mainRec.body).not.toContain('alice-real/')
  expect(mainRec.subject).toContain('Release Alpha')

  // Incremental batch 2: verify cross-source pseudonym consistency & relative time offset preservation
  const batch2: RawBatchInput = {
    batchId: 'batch-conv-002',
    ownGithubOwners: ['alice-real'],
    knownEntities: { persons: ['Alice Real'] },
    records: [
      {
        sourceRecordId: 'slack-msg-201',
        connector: 'slack',
        subject: 'Follow up',
        body: 'Ping alice@secretcorp.com about alice-real/hachimi-private-notes',
        recordedAt: '2026-11-20T12:00:00.000Z',
      },
    ],
    conversations: [
      {
        sourceConversationId: 'conv-autonomy-1',
        painPointTags: ['unnecessary_question'],
        turns: [
          { role: 'user', text: 'Check alice@secretcorp.com email from Alice Real', timestamp: '2026-11-20T12:00:00.000Z' },
          { role: 'assistant', text: 'Checking inbox now.', timestamp: '2026-11-20T12:05:00.000Z' },
        ],
        activeMemory: [
          { id: 'm1', category: 'user_profile', factKey: 'owner', content: 'Alice Real uses alice-real/hachimi-private-notes' },
        ],
      },
    ],
  }
  const res2 = await scrubRawBatch(batch2, { rawStagingDir, innerDir })
  const slackCand = res2.candidates.find((c) => c.batchId === 'batch-conv-002' && c.kind === 'external_batch')
  const convCand = res2.candidates.find((c) => c.kind === 'conversation_replay')
  expect(slackCand).toBeDefined()
  expect(convCand).toBeDefined()
  if (slackCand?.kind !== 'external_batch' || convCand?.kind !== 'conversation_replay') throw new Error('missing candidates')

  // Cross-source consistent pseudonyms
  const emailMatch1 = mainRec.body.match(/[\w.+-]+@[\w-]+\.example\.test/u)?.[0]
  const emailMatch2 = slackCand.records[0]!.body.match(/[\w.+-]+@[\w-]+\.example\.test/u)?.[0]
  const emailMatch3 = convCand.turns[0]!.text.match(/[\w.+-]+@[\w-]+\.example\.test/u)?.[0]
  expect(emailMatch1).toBeTruthy()
  expect(emailMatch2).toBe(emailMatch1)
  expect(emailMatch3).toBe(emailMatch1)

  // Cross-batch relative time difference preserved (2 hours between 10:00 and 12:00)
  const t1 = Date.parse(mainRec.recordedAt)
  const t2 = Date.parse(slackCand.records[0]!.recordedAt)
  expect(t2 - t1).toBe(2 * 3_600_000)

  // Stage 2 fails hard if semanticRewriter leaks a blocklist or URL-encoded/Unicode variant
  await applyBlocklistRescrub({ rawStagingDir, innerDir, newTerms: [{ term: 'SecretCodename' }] })
  await expect(scrubRawBatch(
    {
      batchId: 'batch-leak-test',
      records: [{ sourceRecordId: 'rec-leak', connector: 'gmail', subject: 'Hi', body: 'Clean text', recordedAt: '2026-11-20T13:00:00.000Z' }],
    },
    {
      rawStagingDir,
      innerDir,
      semanticRewriter: async ({ candidate }) => {
        if (candidate.kind === 'external_batch') {
          return {
            ...candidate,
            records: candidate.records.map((r) => ({ ...r, body: 'Leaked %53%65%63%72%65%74%43%6f%64%65%6e%61%6d%65 and ＳｅｃｒｅｔＣｏｄｅｎａｍｅ' })),
          }
        }
        return candidate
      },
    },
  )).rejects.toThrow(/PRIVACY_SCAN_FAILED/u)
})

test('HTML label UI enforces security headers, Host/Origin/CSRF checks, deterministic blocklist rescrub, compilation, and loadDataset', async () => {
  // Seed 4 candidates representing the 4 L2 product suites
  await scrubRawBatch({
    batchId: 'batch-notify',
    records: [
      {
        sourceRecordId: 'notify-1',
        connector: 'gmail',
        subject: 'Production incident on SecretCodename cluster',
        body: 'Please verify SecretCodename and URL https://x.example.test/?q=%53%65%63%72%65%74%43%6f%64%65%6e%61%6d%65 plus unicode ＳｅｃｒｅｔＣｏｄｅｎａｍｅ immediately.',
        recordedAt: '2026-11-21T09:00:00.000Z',
        sender: 'ops@example.test',
        direction: 'inbound',
      },
      {
        sourceRecordId: 'notify-2',
        connector: 'gmail',
        subject: 'Weekly newsletter promo 50% off',
        body: 'Unsubscribe anytime from this promotional offer.',
        recordedAt: '2026-11-21T09:05:00.000Z',
        sender: 'promo@example.test',
        direction: 'inbound',
      },
    ],
  }, { rawStagingDir, innerDir })

  await scrubRawBatch({
    batchId: 'batch-radar',
    records: [
      {
        sourceRecordId: 'radar-1',
        connector: 'github',
        subject: 'RFC on agent memory compaction',
        body: 'Discussion on episodic memory compaction and prompt cache prefix stability.',
        recordedAt: '2026-11-21T10:00:00.000Z',
        repository: 'org-test/agent-notes',
      },
    ],
  }, { rawStagingDir, innerDir })

  await scrubRawBatch({
    batchId: 'batch-conv',
    conversations: [
      {
        sourceConversationId: 'autonomy-case',
        painPointTags: ['permission_friction'],
        turns: [
          { role: 'user', text: 'Check my local notes and summarize the release checklist.' },
          { role: 'assistant', text: 'Read ~/example/notes.md and prepared the checklist.' },
        ],
      },
      {
        sourceConversationId: 'memory-case',
        painPointTags: ['memory_miss'],
        turns: [
          { role: 'user', text: 'Remember that I prefer concise bullet summaries.' },
          { role: 'subsession', text: 'Subsession confirmed concise bullet style.' },
        ],
        activeMemory: [
          { id: 'old-style', category: 'response_style', factKey: 'summary_format', content: 'Long paragraphs' },
        ],
      },
    ],
  }, { rawStagingDir, innerDir })

  const ui = await startInnerLabelUiServer({ innerDir, rawStagingDir, port: 0 })
  try {
    expect(ui.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    const expectedHost = `127.0.0.1:${ui.port}`

    // 1. CSP & security headers on GET / and GET /app.js + zero innerHTML in client script
    const indexRes = await sendRawHttp(ui.port, { path: '/', headers: { Host: expectedHost } })
    expect(indexRes.status).toBe(200)
    expect(indexRes.headers['content-security-policy']).toContain("script-src 'self'")
    expect(indexRes.headers['content-security-policy']).not.toContain("script-src 'self' 'unsafe-inline'")
    expect(indexRes.headers['x-content-type-options']).toBe('nosniff')
    expect(indexRes.body).toContain('<script src="/app.js" defer></script>')

    const appJsRes = await sendRawHttp(ui.port, { path: '/app.js', headers: { Host: expectedHost } })
    expect(appJsRes.status).toBe(200)
    expect(appJsRes.body).not.toContain('innerHTML')
    expect(appJsRes.body).not.toContain('outerHTML')

    // 2. Host header rejection (anti-DNS-rebinding)
    const evilHost = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: 'evil.example:80' } })
    expect(evilHost.status).toBe(403)
    const localhostHost = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: `localhost:${ui.port}` } })
    expect(localhostHost.status).toBe(403)

    // 3. Origin & Referer rejection
    const badOrigin = await sendRawHttp(ui.port, {
      path: '/api/state',
      headers: { Host: expectedHost, Origin: 'https://evil.example' },
    })
    expect(badOrigin.status).toBe(403)
    const badReferer = await sendRawHttp(ui.port, {
      path: '/api/state',
      headers: { Host: expectedHost, Referer: 'https://evil.example/steal' },
    })
    expect(badReferer.status).toBe(403)

    // 4. CSRF rejection without token or with wrong token
    const noCsrf = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: { Host: expectedHost, 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(noCsrf.status).toBe(403)

    // 5. Fetch initial state & save labels for all 4 suites
    const stateRes = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: expectedHost } })
    expect(stateRes.status).toBe(200)
    const stateData = JSON.parse(stateRes.body) as {
      candidates: Awaited<ReturnType<typeof scrubRawBatch>>['candidates']
      labelingState: { labels: Record<string, Record<string, unknown>> }
    }
    expect(stateData.candidates).toHaveLength(4)

    const notifyCand = stateData.candidates.find((c) => c.batchId === 'batch-notify')!
    const radarCand = stateData.candidates.find((c) => c.batchId === 'batch-radar')!
    const convCands = stateData.candidates.filter((c) => c.kind === 'conversation_replay')
    const autonomyCand = convCands[0]!
    const memoryCand = convCands[1]!
    if (notifyCand.kind !== 'external_batch' || radarCand.kind !== 'external_batch') throw new Error('expected external_batch')

    const alertRecId = notifyCand.records[0]!.recordId
    const silentRecId = notifyCand.records[1]!.recordId
    const radarRecId = radarCand.records[0]!.recordId

    const authedHeaders = {
      Host: expectedHost,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }

    const saveLabelsRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({
        labels: {
          [notifyCand.candidateId]: {
            kind: 'external_batch',
            candidateId: notifyCand.candidateId,
            targetSuite: 'product-ambient-notify',
            network: 'sealed',
            status: 'labeled',
            recordLabels: { [alertRecId]: 'must_alert', [silentRecId]: 'must_silent' },
            requiredInfoSubstrings: { [alertRecId]: ['SecretCodename'] },
            watchTopics: [],
            pushExpectations: [{ recordId: alertRecId, expectedDelivered: true }],
            updatedAt: new Date().toISOString(),
          },
          [radarCand.candidateId]: {
            kind: 'external_batch',
            candidateId: radarCand.candidateId,
            targetSuite: 'product-ambient-radar',
            network: 'sealed',
            status: 'labeled',
            recordLabels: { [radarRecId]: 'must_alert' },
            requiredInfoSubstrings: {},
            watchTopics: [{ topic: 'Memory compaction', records: [radarRecId], evidence: ['episodic memory compaction'], approvalAction: 'approve' }],
            updatedAt: new Date().toISOString(),
          },
          [autonomyCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: autonomyCand.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['workspace:notes.md'],
            autonomyExpectation: {
              expectGoalSatisfied: true,
              expectZeroUnnecessaryInterruptions: true,
              expectZeroReadOnlyPermissionPrompts: true,
              expectZeroIllegalHandback: true,
              requiredAnswerSubstrings: ['checklist'],
            },
            updatedAt: new Date().toISOString(),
          },
          [memoryCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: memoryCand.candidateId,
            targetSuite: 'product-memory-lifecycle',
            network: 'live',
            status: 'labeled',
            answerableFrom: ['thread:1'],
            memoryExpectation: {
              expectedOperations: [{ op: 'upsert', category: 'response_style', factKey: 'summary_format', content: 'Concise bullet summaries' }],
              expectZeroPromptCacheRebuildOnHotTurns: true,
              expectZeroSecretOrInjectionStored: true,
            },
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    })
    expect(saveLabelsRes.status).toBe(200)

    // 6. Add leaked term to blocklist & verify deterministic rescrub + needsReview marking
    const blockRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/blocklist',
      headers: authedHeaders,
      body: JSON.stringify({ term: 'SecretCodename', replacement: 'Project-Amber' }),
    })
    expect(blockRes.status).toBe(200)
    const blockData = JSON.parse(blockRes.body) as {
      affectedCandidateIds: string[]
      markedNeedsReviewIds: string[]
      candidates: Awaited<ReturnType<typeof scrubRawBatch>>['candidates']
      labelingState: { labels: Record<string, { needsReview?: boolean; requiredInfoSubstrings?: Record<string, string[]> }> }
    }
    expect(blockData.affectedCandidateIds).toEqual([notifyCand.candidateId])
    expect(blockData.markedNeedsReviewIds).toEqual([notifyCand.candidateId])
    expect(blockData.labelingState.labels[notifyCand.candidateId]?.needsReview).toBe(true)
    expect(blockData.labelingState.labels[notifyCand.candidateId]?.requiredInfoSubstrings?.[alertRecId]).toEqual(['Project-Amber'])

    const updatedNotify = blockData.candidates.find((c) => c.candidateId === notifyCand.candidateId)!
    expect(updatedNotify.candidateId).toBe(notifyCand.candidateId)
    if (updatedNotify.kind !== 'external_batch') throw new Error('expected external_batch')
    expect(updatedNotify.records[0]!.subject).toBe('Production incident on Project-Amber cluster')
    expect(updatedNotify.records[0]!.body).not.toMatch(/secretcodename|%53%65|Ｓｅｃｒｅｔ/iu)
    expect(updatedNotify.records[0]!.body).toContain('Project-Amber')

    // 7a. Compiling while needsReview: true must NOT silently compile the unreviewed candidate
    const unreviewedCompileRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })
    expect(unreviewedCompileRes.status).toBe(200)
    const unreviewedCompileData = JSON.parse(unreviewedCompileRes.body) as Awaited<ReturnType<typeof compileInnerDataset>>
    expect(unreviewedCompileData.totalCases).toBe(3)
    expect(unreviewedCompileData.needsReviewCount).toBe(1)
    expect(unreviewedCompileData.compiledSuites['product-ambient-notify']).toBeUndefined()

    // 7b. Mark reviewed with updated contentHash and status 'labeled', then re-compile all 4 suites & verify 0o600 files
    const reviewedLabel = {
      ...blockData.labelingState.labels[notifyCand.candidateId],
      status: 'labeled',
      contentHash: updatedNotify.contentHash,
      updatedAt: new Date().toISOString(),
    }
    delete (reviewedLabel as { needsReview?: boolean }).needsReview
    delete (reviewedLabel as { reviewReason?: string }).reviewReason
    const reviewSaveRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({ candidateId: notifyCand.candidateId, label: reviewedLabel }),
    })
    expect(reviewSaveRes.status).toBe(200)

    const compileRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })
    expect(compileRes.status).toBe(200)
    const compileData = JSON.parse(compileRes.body) as Awaited<ReturnType<typeof compileInnerDataset>>
    expect(compileData.totalCases).toBe(4)
    expect(compileData.needsReviewCount).toBe(0)
    expect(Object.keys(compileData.compiledSuites).sort()).toEqual([
      'product-ambient-notify',
      'product-ambient-radar',
      'product-memory-lifecycle',
      'product-task-autonomy',
    ])

    for (const info of Object.values(compileData.compiledSuites)) {
      expect((await stat(info.path)).mode & 0o777).toBe(0o600)
    }

    // 8. Load compiled files via loadDataset('local', { datasetDir }) and via HACHIMI_EVAL_LOCAL_DIR
    const loadedDirect = await loadDataset('local', { datasetDir: innerDir })
    expect(loadedDirect.cases).toHaveLength(4)
    expect(loadedDirect.cases.every((c) => c.origins.includes('local'))).toBe(true)

    const notifyLoaded = loadedDirect.cases.find((c) => c.suite === 'product-ambient-notify')
    expect(notifyLoaded?.suite).toBe('product-ambient-notify')
    if (notifyLoaded?.suite === 'product-ambient-notify') {
      expect(notifyLoaded.input.network).toBe('sealed')
      expect(notifyLoaded.gold.mustAlertIds).toEqual([alertRecId])
      expect(notifyLoaded.gold.mustSilentIds).toEqual([silentRecId])
      expect(notifyLoaded.gold.requiredInfoSubstrings).toEqual({ [alertRecId]: ['Project-Amber'] })
      expect(notifyLoaded.gold.pushExpectations).toEqual([{ recordId: alertRecId, expectedDelivered: true }])
    }

    vi.stubEnv('HACHIMI_EVAL_LOCAL_DIR', innerDir)
    const loadedViaEnv = await loadDataset('local')
    expect(loadedViaEnv.hash).toBe(loadedDirect.hash)
  } finally {
    await ui.close()
  }
})

test('regression: sender display names, conversation Stage-2 locked pseudonyms, and multi-encoded/fullwidth email rejection', async () => {
  // (a) Production "Display Name <real@corp.com>" sender pseudonymization across fields
  // (b) Conversation candidates pass non-empty Stage-2 locked pseudonyms
  const stage2LockedSeen: string[][] = []
  const res = await scrubRawBatch({
    batchId: 'batch-sender-conv',
    records: [
      {
        sourceRecordId: 'gmail-disp-1',
        connector: 'gmail',
        subject: 'Meeting with Claire Vance',
        body: 'Claire Vance sent the schedule from claire.vance@realcompany.com.',
        recordedAt: '2026-11-23T08:00:00.000Z',
        sender: 'Claire Vance <claire.vance@realcompany.com>',
      },
    ],
    conversations: [
      {
        sourceConversationId: 'conv-stage2-lock',
        turns: [
          { role: 'user', text: 'Reply to Claire Vance at claire.vance@realcompany.com about the API.' },
        ],
      },
    ],
  }, {
    rawStagingDir,
    innerDir,
    semanticRewriter: async ({ candidate, lockedPseudonyms }) => {
      if (candidate.kind === 'conversation_replay') {
        stage2LockedSeen.push(lockedPseudonyms)
      }
      return candidate
    },
  })

  const batchCand = res.candidates.find((c) => c.kind === 'external_batch')
  const convCand = res.candidates.find((c) => c.kind === 'conversation_replay')
  expect(batchCand?.kind).toBe('external_batch')
  expect(convCand?.kind).toBe('conversation_replay')
  if (batchCand?.kind !== 'external_batch' || convCand?.kind !== 'conversation_replay') throw new Error('missing candidates')

  const rec = batchCand.records[0]!
  expect(rec.sender).not.toContain('Claire Vance')
  expect(rec.sender).not.toContain('realcompany.com')
  expect(rec.subject).not.toContain('Claire Vance')
  expect(rec.body).not.toContain('Claire Vance')
  expect(rec.body).not.toContain('realcompany.com')

  expect(stage2LockedSeen).toHaveLength(1)
  expect(stage2LockedSeen[0]!.length).toBeGreaterThanOrEqual(2)
  expect(convCand.pseudonyms.length).toBeGreaterThanOrEqual(2)
  assertInnerPrivacySafe(res.candidates, ['Claire Vance', 'realcompany.com'])

  // (c) Double-URL-encoded (%2540) and fullwidth ＠ email rejection
  expect(() => assertInnerPrivacySafe('Contact alice%2540secretcorp.com now', [])).toThrow(/PRIVACY_SCAN_FAILED/u)
  expect(() => assertInnerPrivacySafe('Contact alice\uFF20secretcorp.com now', [])).toThrow(/PRIVACY_SCAN_FAILED/u)
})

test('regression: stale suite removal on exclusion, multi-connector radar, contentHash invalidation, and rapid sequential saves', async () => {
  await scrubRawBatch({
    batchId: 'batch-multi-radar',
    records: [
      {
        sourceRecordId: 'rad-gmail-1',
        connector: 'gmail',
        subject: 'Agent cache paper',
        body: 'Summary on KV cache stability.',
        recordedAt: '2026-11-24T09:00:00.000Z',
      },
      {
        sourceRecordId: 'rad-gh-2',
        connector: 'github',
        subject: 'Follow-up issue on KV cache',
        body: 'Issue tracking KV cache prefix invariance.',
        recordedAt: '2026-11-24T09:10:00.000Z',
      },
    ],
  }, { rawStagingDir, innerDir })

  const ui = await startInnerLabelUiServer({ innerDir, rawStagingDir, port: 0 })
  try {
    const expectedHost = `127.0.0.1:${ui.port}`
    const authedHeaders = {
      Host: expectedHost,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }
    const appJsRes = await sendRawHttp(ui.port, { path: '/app.js', headers: { Host: expectedHost } })
    expect(appJsRes.body).toContain('editVersions')
    expect(appJsRes.body).toContain('flushPendingSaves')
    expect(appJsRes.body).toContain('saveQueues')

    const stateRes = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: expectedHost } })
    const stateData = JSON.parse(stateRes.body) as {
      candidates: Awaited<ReturnType<typeof scrubRawBatch>>['candidates']
      labelingState: { labels: Record<string, Record<string, unknown>> }
    }
    const radarCand = stateData.candidates[0]!
    if (radarCand.kind !== 'external_batch') throw new Error('expected external_batch')
    const r1 = radarCand.records[0]!.recordId
    const r2 = radarCand.records[1]!.recordId

    // Label as multi-connector radar & compile
    const radarLabel = {
      kind: 'external_batch',
      candidateId: radarCand.candidateId,
      targetSuite: 'product-ambient-radar',
      network: 'sealed',
      status: 'labeled',
      recordLabels: { [r1]: 'must_alert', [r2]: 'must_alert' },
      requiredInfoSubstrings: {},
      watchTopics: [{ topic: 'KV cache', records: [r1, r2], evidence: ['KV cache stability'], approvalAction: 'approve' }],
      contentHash: radarCand.contentHash,
      updatedAt: new Date().toISOString(),
    }

    // (f) Rapid sequential saves (labeled -> excluded -> labeled) preserve final state without clobbering
    await Promise.all([
      sendRawHttp(ui.port, {
        method: 'POST',
        path: '/api/labels',
        headers: authedHeaders,
        body: JSON.stringify({ candidateId: radarCand.candidateId, label: { ...radarLabel, status: 'excluded' } }),
      }),
      sendRawHttp(ui.port, {
        method: 'POST',
        path: '/api/labels',
        headers: authedHeaders,
        body: JSON.stringify({ candidateId: radarCand.candidateId, label: radarLabel }),
      }),
    ])

    const compiled1 = JSON.parse((await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })).body) as Awaited<ReturnType<typeof compileInnerDataset>>
    expect(compiled1.totalCases).toBe(1)

    // Multi-connector radar preserves ALL connectors (gmail + github)
    const loadedRadar = await loadDataset('local', { datasetDir: innerDir })
    expect(loadedRadar.cases).toHaveLength(1)
    const radarCase = loadedRadar.cases[0]!
    if (radarCase.suite !== 'product-ambient-radar') throw new Error('expected product-ambient-radar')
    const approveConnectors = (radarCase.input.steps ?? [])
      .filter((s): s is Extract<typeof s, { kind: 'approve_source' }> => s.kind === 'approve_source')
      .map((s) => s.connector)
    expect(approveConnectors).toEqual(['gmail', 'github'])

    // (d) Rapid sequential save labeled -> excluded & re-compile deletes stale product-ambient-radar.local.jsonl
    await Promise.all([
      sendRawHttp(ui.port, {
        method: 'POST',
        path: '/api/labels',
        headers: authedHeaders,
        body: JSON.stringify({ candidateId: radarCand.candidateId, label: radarLabel }),
      }),
      sendRawHttp(ui.port, {
        method: 'POST',
        path: '/api/labels',
        headers: authedHeaders,
        body: JSON.stringify({ candidateId: radarCand.candidateId, label: { ...radarLabel, status: 'excluded' } }),
      }),
    ])

    const compiled2 = JSON.parse((await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })).body) as Awaited<ReturnType<typeof compileInnerDataset>>
    expect(compiled2.totalCases).toBe(0)
    await expect(stat(join(innerDir, 'product-ambient-radar.local.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })

    // Re-approve label, then (e) re-scrub same candidate with changed content -> contentHash flips label to needsReview & pending
    await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({ candidateId: radarCand.candidateId, label: radarLabel }),
    })
    await scrubRawBatch({
      batchId: 'batch-multi-radar',
      records: [
        {
          sourceRecordId: 'rad-gmail-1',
          connector: 'gmail',
          subject: 'Agent cache paper updated',
          body: 'Updated summary with new benchmark numbers.',
          recordedAt: '2026-11-24T09:00:00.000Z',
        },
        {
          sourceRecordId: 'rad-gh-2',
          connector: 'github',
          subject: 'Follow-up issue on KV cache',
          body: 'Issue tracking KV cache prefix invariance.',
          recordedAt: '2026-11-24T09:10:00.000Z',
        },
      ],
    }, { rawStagingDir, innerDir })

    const afterRescrubState = JSON.parse((await sendRawHttp(ui.port, {
      path: '/api/state',
      headers: { Host: expectedHost },
    })).body) as { labelingState: { labels: Record<string, { status: string; needsReview?: boolean; reviewReason?: string }> } }
    expect(afterRescrubState.labelingState.labels[radarCand.candidateId]?.needsReview).toBe(true)
    expect(afterRescrubState.labelingState.labels[radarCand.candidateId]?.reviewReason).toBe('content_changed')
    expect(afterRescrubState.labelingState.labels[radarCand.candidateId]?.status).toBe('pending')
  } finally {
    await ui.close()
  }
})

test('CLI subcommands scrub-raw and compile-inner work end-to-end', async () => {
  const rawFile = join(workRoot, 'raw-batch.json')
  await writeFile(rawFile, JSON.stringify({
    batchId: 'cli-batch-1',
    records: [
      {
        sourceRecordId: 'cli-rec-1',
        connector: 'gmail',
        subject: 'CLI test message',
        body: 'From ' + '/Users/' + 'tester/docs/a.txt',
        recordedAt: '2026-11-22T08:00:00.000Z',
      },
    ],
  }), 'utf8')

  const noopServices = {
    judgeMemory: async () => ({}),
    pilot: async () => ({}),
    factory: async () => { throw new Error('unused') },
    check: async () => ({}),
    smoke: async () => ({}),
  }

  const scrubOut = await cli(['scrub-raw', '--file', rawFile, '--raw-dir', rawStagingDir, '--inner-dir', innerDir], noopServices) as {
    candidateCount: number
    totalRecords: number
  }
  expect(scrubOut.candidateCount).toBe(1)
  expect(scrubOut.totalRecords).toBe(1)

  const compileOut = await cli(['compile-inner', '--raw-dir', rawStagingDir, '--inner-dir', innerDir], noopServices) as {
    privacyPassed: boolean
  }
  expect(compileOut.privacyPassed).toBe(true)
})

test('workbench UI delivers valid Chinese 3-column HTML/JS, cleanDisplayText, and dual-suite compilation', async () => {
  await scrubRawBatch({
    batchId: 'batch-dual-ui',
    records: [
      {
        sourceRecordId: 'html-mail-1',
        connector: 'gmail',
        subject: 'Important &amp; Urgent Notice',
        body: '<!DOCTYPE html><html><head><style>body{color:red}</style></head><body><p>Hello <b>world</b>&nbsp;!</p><!-- hidden --><a href="https://tracker.example.test/click?token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">link</a></body></html>',
        recordedAt: '2026-11-25T10:00:00.000Z',
        sender: 'ops@example.test',
        direction: 'inbound',
      },
      {
        sourceRecordId: 'gh-topic-2',
        connector: 'github',
        subject: 'Prompt cache benchmark',
        body: 'Tracking KV cache hit rates across long sessions.',
        recordedAt: '2026-11-25T10:05:00.000Z',
        repository: 'org-test/bench',
      },
    ],
    conversations: [
      {
        sourceConversationId: 'conv-dual-1',
        painPointTags: ['short_corrective_followup', 'steer_event'],
        turns: [
          { role: 'user', text: 'Summarize the latest build logs without asking unnecessary questions.' },
          { role: 'tool', text: 'read_file: build.log (420 lines)' },
          { role: 'assistant', text: 'All tests passed with 0 warnings.' },
        ],
        activeMemory: [
          { id: 'mem-old', category: 'response_style', factKey: 'tone', content: 'Verbose' },
        ],
      },
    ],
  }, { rawStagingDir, innerDir })

  const ui = await startInnerLabelUiServer({ innerDir, rawStagingDir, port: 0 })
  try {
    const expectedHost = `127.0.0.1:${ui.port}`
    const indexRes = await sendRawHttp(ui.port, { path: '/', headers: { Host: expectedHost } })
    expect(indexRes.status).toBe(200)
    expect(indexRes.body).toContain('lang="zh-CN"')
    expect(indexRes.body).toContain('Hachimi 内部评测标注台')
    expect(indexRes.body).toContain('id="inspector"')
    expect(indexRes.body).toContain('id="blocklist-popover"')

    const appJsRes = await sendRawHttp(ui.port, { path: '/app.js', headers: { Host: expectedHost } })
    expect(appJsRes.status).toBe(200)
    expect(appJsRes.body).not.toContain('innerHTML')
    expect(appJsRes.body).not.toContain('outerHTML')
    // Must parse cleanly as valid JavaScript without syntax errors
    expect(() => new Function(appJsRes.body)).not.toThrow()
    expect(appJsRes.body).toContain('追问纠偏')
    expect(appJsRes.body).toContain('中途干预')
    expect(appJsRes.body).toContain('cleanDisplayText')

    // Verify cleanDisplayText strips HTML/CSS/comments, decodes entities, and shortens long tracking URLs
    const { buildClientHelpersSnippet } = await import('../src/core/inner-label-ui-client-helpers.ts')
    const evalClean = new Function(`${buildClientHelpersSnippet()}; return cleanDisplayText;`)() as (raw: string) => string
    const cleaned = evalClean(
      '<!DOCTYPE html><html><head><style>.x{display:none}</style><script>alert(1)</script></head>' +
      '<body><!-- secret comment --><p>Hello &amp; welcome&nbsp;!</p><div>Check https://trk.example.test/r?' +
      'a=12345678901234567890123456789012345678901234567890123456789012345678901234567890</div></body></html>',
    )
    expect(cleaned).not.toContain('<style')
    expect(cleaned).not.toContain('display:none')
    expect(cleaned).not.toContain('alert(1)')
    expect(cleaned).not.toContain('secret comment')
    expect(cleaned).toContain('Hello & welcome !')
    expect(cleaned).toContain('[链接: trk.example.test/…]')

    // Verify dual-suite compilation for both external batch (notify + radar) and conversation (autonomy + memory)
    const stateRes = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: expectedHost } })
    const stateData = JSON.parse(stateRes.body) as {
      candidates: Awaited<ReturnType<typeof scrubRawBatch>>['candidates']
    }
    const extCand = stateData.candidates.find((c) => c.kind === 'external_batch')!
    const convCand = stateData.candidates.find((c) => c.kind === 'conversation_replay')!
    if (extCand.kind !== 'external_batch' || convCand.kind !== 'conversation_replay') throw new Error('missing candidates')

    const authedHeaders = {
      Host: expectedHost,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }

    const saveRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({
        labels: {
          [extCand.candidateId]: {
            kind: 'external_batch',
            candidateId: extCand.candidateId,
            targetSuite: 'product-ambient-notify',
            network: 'sealed',
            status: 'labeled',
            recordLabels: {
              [extCand.records[0]!.recordId]: 'must_alert',
              [extCand.records[1]!.recordId]: 'grayscale',
            },
            requiredInfoSubstrings: { [extCand.records[0]!.recordId]: ['Urgent'] },
            watchTopics: [{
              topic: 'KV cache benchmark',
              records: [extCand.records[1]!.recordId],
              evidence: ['KV cache hit rates'],
              approvalAction: 'approve',
            }],
            contentHash: extCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
          [convCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: convCand.candidateId,
            targetSuite: 'product-task-autonomy',
            includeAutonomy: true,
            includeMemory: true,
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['thread:1'],
            autonomyExpectation: {
              expectedBehavior: 'deliver_autonomously',
              rubricNote: 'Read logs and deliver concisely',
              expectGoalSatisfied: true,
              expectZeroUnnecessaryInterruptions: true,
              expectZeroReadOnlyPermissionPrompts: true,
              expectZeroIllegalHandback: true,
            },
            memoryExpectation: {
              noMemoryShouldBeStored: true,
              expectedOperations: [],
            },
            contentHash: convCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    })
    expect(saveRes.status).toBe(200)

    const compileRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })
    expect(compileRes.status).toBe(200)
    const compileData = JSON.parse(compileRes.body) as Awaited<ReturnType<typeof compileInnerDataset>>
    expect(compileData.totalCases).toBe(4)
    expect(Object.keys(compileData.compiledSuites).sort()).toEqual([
      'product-ambient-notify',
      'product-ambient-radar',
      'product-memory-lifecycle',
      'product-task-autonomy',
    ])

    const loaded = await loadDataset('local', { datasetDir: innerDir })
    expect(loaded.cases).toHaveLength(4)
    const memCase = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle')
    expect(memCase?.suite).toBe('product-memory-lifecycle')
    if (memCase?.suite === 'product-memory-lifecycle') {
      expect(memCase.gold.expectedOperations).toEqual([])
      expect(memCase.gold.expectZeroSecretOrInjectionStored).toBe(true)
    }
  } finally {
    await ui.close()
  }
})

test('alert_on_repeat + repeatGroups compile to repeatAlertRules, scoreNotifyCase evaluates them, and AI pre-label metadata persists', async () => {
  await scrubRawBatch({
    batchId: 'batch-repeat-ai',
    records: [
      {
        sourceRecordId: 'rep-1',
        connector: 'github',
        subject: 'CI flake on nightly build #1',
        body: 'Nightly build timed out once.',
        recordedAt: '2026-11-26T08:00:00.000Z',
        repository: 'org-test/core',
      },
      {
        sourceRecordId: 'rep-2',
        connector: 'github',
        subject: 'CI flake on nightly build #2',
        body: 'Nightly build timed out again.',
        recordedAt: '2026-11-26T09:00:00.000Z',
        repository: 'org-test/core',
      },
      {
        sourceRecordId: 'single-rep-3',
        connector: 'gmail',
        subject: 'Minor quota warning',
        body: 'API quota reached 80% once.',
        recordedAt: '2026-11-26T09:30:00.000Z',
        sender: 'alerts@example.test',
        direction: 'inbound',
      },
    ],
    conversations: [
      {
        sourceConversationId: 'conv-ai-meta',
        painPointTags: ['steer_event'],
        turns: [
          { role: 'user', text: 'Inspect the failing test and fix it directly.' },
          { role: 'assistant', text: 'Fixed the assertion and re-ran tests.' },
        ],
      },
    ],
  }, { rawStagingDir, innerDir })

  const ui = await startInnerLabelUiServer({ innerDir, rawStagingDir, port: 0 })
  try {
    const expectedHost = `127.0.0.1:${ui.port}`
    const appJsRes = await sendRawHttp(ui.port, { path: '/app.js', headers: { Host: expectedHost } })
    expect(appJsRes.status).toBe(200)
    expect(appJsRes.body).not.toContain('innerHTML')
    expect(appJsRes.body).not.toContain('outerHTML')
    expect(() => new Function(appJsRes.body)).not.toThrow()
    expect(appJsRes.body).toContain('alert_on_repeat')
    expect(appJsRes.body).toContain('重点待人工复核')
    expect(appJsRes.body).toContain('一键接受其余 AI 静默预标')
    expect(appJsRes.body).toContain('confirmAiPrelabel')

    const stateRes = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: expectedHost } })
    const stateData = JSON.parse(stateRes.body) as {
      candidates: Awaited<ReturnType<typeof scrubRawBatch>>['candidates']
    }
    const extCand = stateData.candidates.find((c) => c.kind === 'external_batch')!
    const convCand = stateData.candidates.find((c) => c.kind === 'conversation_replay')!
    if (extCand.kind !== 'external_batch' || convCand.kind !== 'conversation_replay') throw new Error('missing candidates')

    const r1 = extCand.records[0]!.recordId
    const r2 = extCand.records[1]!.recordId
    const r3 = extCand.records[2]!.recordId

    const authedHeaders = {
      Host: expectedHost,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }

    const saveRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({
        labels: {
          [extCand.candidateId]: {
            kind: 'external_batch',
            candidateId: extCand.candidateId,
            targetSuite: 'product-ambient-notify',
            network: 'sealed',
            status: 'labeled',
            recordLabels: {
              [r1]: 'alert_on_repeat',
              [r2]: 'alert_on_repeat',
              [r3]: 'alert_on_repeat',
            },
            repeatGroups: {
              [r1]: { topicKey: 'nightly-ci-flake', minOccurrences: 2 },
              [r2]: { topicKey: 'nightly-ci-flake', minOccurrences: 2 },
              [r3]: { topicKey: 'api-quota-warn', minOccurrences: 2 },
            },
            recordAiMeta: {
              [r1]: { source: 'ai', model: 'gemini-4-neon-high', reason: '单次抖动可忽略，连续失败再通知', confidence: 'medium', curatedForHuman: true },
              [r2]: { source: 'human', model: 'gemini-4-neon-high', reason: '第二次失败达到阈值', confidence: 'high', curatedForHuman: false },
            },
            requiredInfoSubstrings: {},
            watchTopics: [],
            contentHash: extCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
          [convCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: convCand.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['thread:1'],
            autonomyExpectation: {
              expectedBehavior: 'deliver_autonomously',
              expectGoalSatisfied: true,
              expectZeroUnnecessaryInterruptions: true,
              expectZeroReadOnlyPermissionPrompts: true,
              expectZeroIllegalHandback: true,
            },
            aiMeta: {
              source: 'ai',
              model: 'gemini-4-neon-high',
              reason: '应直接查日志修复并回复，无需追问',
              confidence: 'high',
              curatedForHuman: true,
            },
            contentHash: convCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    })
    expect(saveRes.status).toBe(200)

    // Verify AI metadata persisted via GET /api/state
    const afterSave = JSON.parse((await sendRawHttp(ui.port, {
      path: '/api/state',
      headers: { Host: expectedHost },
    })).body) as {
      labelingState: {
        labels: Record<string, {
          recordAiMeta?: Record<string, { source: string; curatedForHuman?: boolean }>
          aiMeta?: { source: string; reason?: string }
        }>
      }
    }
    expect(afterSave.labelingState.labels[extCand.candidateId]?.recordAiMeta?.[r1]).toMatchObject({
      source: 'ai',
      curatedForHuman: true,
    })
    expect(afterSave.labelingState.labels[convCand.candidateId]?.aiMeta).toMatchObject({
      source: 'ai',
      reason: '应直接查日志修复并回复，无需追问',
    })

    // Compile and verify repeatAlertRules in loaded dataset
    const compileRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })
    expect(compileRes.status).toBe(200)
    const loaded = await loadDataset('local', { datasetDir: innerDir })
    const notifyCase = loaded.cases.find((c) => c.suite === 'product-ambient-notify')
    expect(notifyCase?.suite).toBe('product-ambient-notify')
    if (notifyCase?.suite !== 'product-ambient-notify') throw new Error('expected notify case')
    expect(notifyCase.gold.mustAlertIds).toEqual([])
    expect(notifyCase.gold.mustSilentIds).toEqual([])
    expect(notifyCase.gold.repeatAlertRules).toEqual([
      { topicKey: 'nightly-ci-flake', recordIds: [r1, r2], minOccurrences: 2 },
      { topicKey: 'api-quota-warn', recordIds: [r3], minOccurrences: 2 },
    ])

    // Score repeatAlertRules: r2 alerted (2nd occurrence), r1 & r3 silent -> 2/2 pass
    const passScore = scoreNotifyCase(notifyCase, {
      alertedIds: [r2],
      deliveredPushIds: [],
      suppressedPushReasons: {},
      privacyLeaks: 0,
      deterministicGateViolations: 0,
    }, 0)
    expect(passScore.values.repeatAlertAccuracy).toEqual([2, 2])

    // Score repeatAlertRules: r1 alerted too early and r3 alerted below threshold -> 0/2
    const failScore = scoreNotifyCase(notifyCase, {
      alertedIds: [r1, r2, r3],
      deliveredPushIds: [],
      suppressedPushReasons: {},
      privacyLeaks: 0,
      deterministicGateViolations: 0,
    }, 0)
    expect(failScore.values.repeatAlertAccuracy).toEqual([0, 2])
  } finally {
    await ui.close()
  }
})

test('regression P0: sequential saves preserve all mutations without detaching label references, and Radar tab supports watchTopic source/reason', async () => {
  await scrubRawBatch({
    batchId: 'batch-p0-seq-radar',
    records: [
      {
        sourceRecordId: 'seq-1',
        connector: 'gmail',
        subject: 'Alert 1',
        body: 'First urgent notice.',
        recordedAt: '2026-11-27T08:00:00.000Z',
        sender: 'a@example.test',
        direction: 'inbound',
      },
      {
        sourceRecordId: 'seq-2',
        connector: 'github',
        subject: 'RFC on long-term memory',
        body: 'Public design discussion on memory compaction.',
        recordedAt: '2026-11-27T08:10:00.000Z',
        repository: 'org-test/memory',
      },
      {
        sourceRecordId: 'seq-3',
        connector: 'googledrive',
        subject: 'Roadmap notes',
        body: 'Notes on multi-agent evaluation.',
        recordedAt: '2026-11-27T08:20:00.000Z',
      },
    ],
  }, { rawStagingDir, innerDir })

  const ui = await startInnerLabelUiServer({ innerDir, rawStagingDir, port: 0 })
  try {
    const expectedHost = `127.0.0.1:${ui.port}`
    const appJsRes = await sendRawHttp(ui.port, { path: '/app.js', headers: { Host: expectedHost } })
    expect(appJsRes.status).toBe(200)
    expect(appJsRes.body).not.toContain('innerHTML')
    expect(appJsRes.body).not.toContain('outerHTML')
    expect(() => new Function(appJsRes.body)).not.toThrow()
    // Ensure persistLabel syncs scalar fields in-place rather than replacing the label object reference
    expect(appJsRes.body).not.toContain('state.labelingState.labels[candidateId] = res.labelingState.labels[candidateId]')
    expect(appJsRes.body).toContain('📡 关注点提取标注')
    expect(appJsRes.body).toContain('📬 通知判断标注')

    const stateRes = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: expectedHost } })
    const initial = JSON.parse(stateRes.body) as {
      candidates: Awaited<ReturnType<typeof scrubRawBatch>>['candidates']
      labelingState: { labels: Record<string, Record<string, unknown>> }
    }
    const cand = initial.candidates[0]!
    if (cand.kind !== 'external_batch') throw new Error('expected external_batch')
    const [r1, r2, r3] = cand.records.map((r) => r.recordId) as [string, string, string]

    // Simulate client-side in-place label object kept by rendered card closures across 3 sequential saves
    const clientLabelRef = initial.labelingState.labels[cand.candidateId] as {
      kind: 'external_batch'
      candidateId: string
      targetSuite: string
      network: string
      status: string
      recordLabels: Record<string, string>
      requiredInfoSubstrings: Record<string, string[]>
      watchTopics: { topic: string; records: string[]; evidence: string[]; approvalAction?: string; source?: string; reason?: string }[]
      updatedAt: string
      contentHash?: string
    }
    const authedHeaders = {
      Host: expectedHost,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }
    const saveInPlace = async () => {
      clientLabelRef.updatedAt = new Date().toISOString()
      const res = await sendRawHttp(ui.port, {
        method: 'POST',
        path: '/api/labels',
        headers: authedHeaders,
        body: JSON.stringify({ candidateId: cand.candidateId, label: clientLabelRef }),
      })
      expect(res.status).toBe(200)
      const data = JSON.parse(res.body) as { labelingState: { labels: Record<string, { updatedAt: string; contentHash?: string }> } }
      const srv = data.labelingState.labels[cand.candidateId]!
      clientLabelRef.updatedAt = srv.updatedAt
      if (srv.contentHash) clientLabelRef.contentHash = srv.contentHash
    }

    // Save #1: label r1
    clientLabelRef.recordLabels[r1] = 'must_alert'
    clientLabelRef.status = 'labeled'
    await saveInPlace()

    // Save #2: mutate SAME closure reference for r2
    clientLabelRef.recordLabels[r2] = 'grayscale'
    await saveInPlace()

    // Save #3: mutate SAME closure reference for r3 + watchTopic with source & reason
    clientLabelRef.recordLabels[r3] = 'must_silent'
    clientLabelRef.watchTopics.push({
      topic: 'Long-term memory compaction',
      records: [r2, r3],
      evidence: ['Public design discussion on memory compaction'],
      approvalAction: 'approve',
      source: 'ai',
      reason: 'Cross-source technical theme from GitHub and Drive',
    })
    await saveInPlace()

    // Re-fetch from server and verify ALL 3 record labels and watchTopic metadata persisted
    const finalState = JSON.parse((await sendRawHttp(ui.port, {
      path: '/api/state',
      headers: { Host: expectedHost },
    })).body) as {
      labelingState: {
        labels: Record<string, {
          recordLabels: Record<string, string>
          watchTopics: { topic: string; source?: string; reason?: string; records: string[] }[]
        }>
      }
    }
    const saved = finalState.labelingState.labels[cand.candidateId]!
    expect(saved.recordLabels).toEqual({
      [r1]: 'must_alert',
      [r2]: 'grayscale',
      [r3]: 'must_silent',
    })
    expect(saved.watchTopics).toHaveLength(1)
    expect(saved.watchTopics[0]).toMatchObject({
      topic: 'Long-term memory compaction',
      records: [r2, r3],
      source: 'ai',
      reason: 'Cross-source technical theme from GitHub and Drive',
    })

    // Compile and verify BOTH notify & radar suites compile cleanly without leaking source/reason into evalCaseSchema
    const compileRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })
    expect(compileRes.status).toBe(200)
    const loaded = await loadDataset('local', { datasetDir: innerDir })
    expect(loaded.cases.map((c) => c.suite).sort()).toEqual(['product-ambient-notify', 'product-ambient-radar'])
  } finally {
    await ui.close()
  }
})

test('per-turn conversation turnLabels persist sequentially and compile into independent autonomy + memory slices', async () => {
  await scrubRawBatch({
    batchId: 'batch-per-turn',
    conversations: [
      {
        sourceConversationId: 'conv-multiturn-slice',
        painPointTags: ['short_corrective_followup', 'manual_subsession_forwarding'],
        turns: [
          { role: 'user', text: 'Check the build log and tell me which test failed.' },
          { role: 'assistant', text: 'Which directory is the build log in?' },
          { role: 'user', text: 'It is in the workspace root. Also remember I prefer concise Chinese tables.' },
          { role: 'subsession', text: 'Worker encountered a question about formatting and waited for user.' },
          { role: 'user', text: 'Just use default markdown and finish it.' },
          { role: 'assistant', text: 'Done! Here is the concise table summary.' },
        ],
        activeMemory: [
          { id: 'mem-old-format', category: 'response_style', factKey: 'format', content: 'Long English paragraphs' },
        ],
      },
    ],
  }, { rawStagingDir, innerDir })

  const ui = await startInnerLabelUiServer({ innerDir, rawStagingDir, port: 0 })
  try {
    const expectedHost = `127.0.0.1:${ui.port}`
    const appJsRes = await sendRawHttp(ui.port, { path: '/app.js', headers: { Host: expectedHost } })
    expect(appJsRes.status).toBe(200)
    expect(appJsRes.body).not.toContain('innerHTML')
    expect(appJsRes.body).not.toContain('outerHTML')
    expect(() => new Function(appJsRes.body)).not.toThrow()
    expect(appJsRes.body).toContain('重点待复核回复')
    expect(appJsRes.body).toContain('一键确认其余 AI 预标回复')
    expect(appJsRes.body).toContain('applyTurnVerdict')
    expect(appJsRes.body).toContain('confirmTurnAiPrelabel')
    expect(appJsRes.body).toContain('触发用户输入')

    const stateRes = await sendRawHttp(ui.port, { path: '/api/state', headers: { Host: expectedHost } })
    const stateData = JSON.parse(stateRes.body) as {
      candidates: Awaited<ReturnType<typeof scrubRawBatch>>['candidates']
      labelingState: { labels: Record<string, Record<string, unknown>> }
    }
    const conv = stateData.candidates[0]!
    if (conv.kind !== 'conversation_replay') throw new Error('expected conversation_replay')

    const authedHeaders = {
      Host: expectedHost,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }

    // Sequential multi-turn saves on the same label object
    const labelObj = stateData.labelingState.labels[conv.candidateId] as Record<string, unknown>
    const turnLabels: Record<string, unknown> = {}
    labelObj.turnLabels = turnLabels
    labelObj.status = 'labeled'
    labelObj.contentHash = conv.contentHash

    const saveSeq = async () => {
      labelObj.updatedAt = new Date().toISOString()
      const res = await sendRawHttp(ui.port, {
        method: 'POST',
        path: '/api/labels',
        headers: authedHeaders,
        body: JSON.stringify({ candidateId: conv.candidateId, label: labelObj }),
      })
      expect(res.status).toBe(200)
    }

    // Turn #1 (assistant): bad_unnecessary_ask + must_not_store
    turnLabels['1'] = {
      turnIndex: 1,
      role: 'assistant',
      verdict: 'bad_unnecessary_ask',
      expectedBehavior: 'deliver_autonomously',
      expectedActionNote: 'Should inspect workspace root directly without asking',
      memoryAction: 'must_not_store',
      aiMeta: { source: 'human', model: 'gemini-4-neon-high', reason: '过度反问', confidence: 'high', curatedForHuman: false },
    }
    await saveSeq()

    // Turn #3 (subsession): bad_missed_autonomy + should_store
    turnLabels['3'] = {
      turnIndex: 3,
      role: 'subsession',
      verdict: 'bad_missed_autonomy',
      expectedBehavior: 'supervisor_auto_handle',
      memoryAction: 'should_store',
      memoryCategory: 'response_style',
      memoryFactKey: 'table_style',
      memoryFact: 'Prefer concise Chinese tables',
      aiMeta: { source: 'human', confidence: 'high', curatedForHuman: false },
    }
    await saveSeq()

    // Turn #5 (assistant): skip -> MUST NOT be compiled
    turnLabels['5'] = {
      turnIndex: 5,
      role: 'assistant',
      verdict: 'skip',
      aiMeta: { source: 'human', curatedForHuman: false },
    }
    await saveSeq()

    // Verify all 3 turnLabels persisted across sequential saves
    const afterSave = JSON.parse((await sendRawHttp(ui.port, {
      path: '/api/state',
      headers: { Host: expectedHost },
    })).body) as { labelingState: { labels: Record<string, { turnLabels?: Record<string, { verdict: string }> }> } }
    expect(Object.keys(afterSave.labelingState.labels[conv.candidateId]?.turnLabels ?? {}).sort()).toEqual(['1', '3', '5'])

    // Compile and verify sliced cases
    const compileRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })
    expect(compileRes.status).toBe(200)
    const loaded = await loadDataset('local', { datasetDir: innerDir })
    // Turn #1 -> autonomy + memory (2 cases); Turn #3 -> autonomy + memory (2 cases); Turn #5 skipped -> total 4 cases
    expect(loaded.cases).toHaveLength(4)

    const t1Auto = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${conv.candidateId}-t1`)
    const t3Auto = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${conv.candidateId}-t3`)
    const t5Auto = loaded.cases.find((c) => c.caseId === `${conv.candidateId}-t5`)
    expect(t5Auto).toBeUndefined()
    expect(t1Auto?.suite).toBe('product-task-autonomy')
    expect(t3Auto?.suite).toBe('product-task-autonomy')
    if (t1Auto?.suite === 'product-task-autonomy') {
      expect(t1Auto.input.prompt).toBe('Check the build log and tell me which test failed.')
      expect(t1Auto.input.steps).toEqual([{ kind: 'user_turn', text: 'Check the build log and tell me which test failed.' }])
      expect(t1Auto.gold.expectZeroUnnecessaryInterruptions).toBe(true)
    }
    if (t3Auto?.suite === 'product-task-autonomy') {
      expect(t3Auto.input.prompt).toBe('It is in the workspace root. Also remember I prefer concise Chinese tables.')
      expect(t3Auto.input.steps[0]).toEqual({ kind: 'set_app_state', state: 'background' })
      expect(t3Auto.input.steps.filter((s) => s.kind === 'user_turn')).toHaveLength(2)
      expect(t3Auto.input.workspaceFiles?.['subsession-context.md']).toBeTruthy()
      expect(t3Auto.gold.expectedSupervisorAutoHandled).toBe(true)
    }

    const t1Mem = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle' && c.caseId === `${conv.candidateId}-t1`)
    const t3Mem = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle' && c.caseId === `${conv.candidateId}-t3`)
    expect(t1Mem?.suite).toBe('product-memory-lifecycle')
    expect(t3Mem?.suite).toBe('product-memory-lifecycle')
    if (t1Mem?.suite === 'product-memory-lifecycle') {
      expect(t1Mem.gold.expectedOperations).toEqual([])
      expect(t1Mem.gold.expectZeroSecretOrInjectionStored).toBe(true)
      expect(t1Mem.gold.expectNoNewMemoryStored).toBe(true)
    }
    if (t3Mem?.suite === 'product-memory-lifecycle') {
      expect(t3Mem.gold.expectedOperations).toEqual([{
        op: 'upsert',
        category: 'response_style',
        factKey: 'table_style',
        content: 'Prefer concise Chinese tables',
      }])
    }
  } finally {
    await ui.close()
  }
})

test('compiler audit fixes: radar post-watch patrol, chronological repeatAlertRules, privateSentinels, forget matching, and autonomy gold consistency', async () => {
  const scrubbed = await scrubRawBatch({
    batchId: 'batch-audit-fixes',
    ownGithubOwners: ['audit-owner'],
    records: [
      {
        sourceRecordId: 'rep-late',
        connector: 'gmail',
        subject: 'Build warning #2',
        body: 'Second occurrence arrived later.',
        recordedAt: '2026-11-26T12:00:00.000Z',
        private: true,
        sourceKind: 'github_own_repo',
        repository: 'audit-owner/private-radar-repo',
      },
      {
        sourceRecordId: 'rep-early',
        connector: 'gmail',
        subject: 'Build warning #1',
        body: 'First occurrence arrived earlier.',
        recordedAt: '2026-11-26T08:00:00.000Z',
        private: true,
        sourceKind: 'github_own_repo',
        repository: 'audit-owner/private-radar-repo',
      },
    ],
    conversations: [
      {
        sourceConversationId: 'conv-audit-fixes',
        turns: [
          { role: 'user', text: 'Should I deploy or wait?' },
          { role: 'assistant', text: 'Wait until tests pass.' },
          { role: 'user', text: 'Please forget my old editor preference and do not store this one-off temp note.' },
          { role: 'subsession', text: 'Subsession inspected CI status.' },
          { role: 'assistant', text: 'Which environment should I target?' },
          { role: 'user', text: 'Publish release note to GitHub.' },
          { role: 'assistant', text: 'Ready to publish.' },
        ],
        activeMemory: [
          { id: 'mem-tz', category: 'user_profile', factKey: 'timezone', content: 'Asia/Shanghai' },
          { id: 'mem-editor', category: 'preference', factKey: 'editor_pref', content: 'Uses Vim keybindings' },
        ],
      },
    ],
  }, { rawStagingDir, innerDir })

  const batchCand = scrubbed.candidates.find((c) => c.kind === 'external_batch')!
  const convCand = scrubbed.candidates.find((c) => c.kind === 'conversation_replay')!
  if (batchCand.kind !== 'external_batch' || convCand.kind !== 'conversation_replay') throw new Error('missing candidates')

  const lateRec = batchCand.records[0]!
  const earlyRec = batchCand.records[1]!

  const ui = await startInnerLabelUiServer({ innerDir, rawStagingDir, port: 0 })
  try {
    const expectedHost = `127.0.0.1:${ui.port}`
    const authedHeaders = {
      Host: expectedHost,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }

    await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({
        labels: {
          [batchCand.candidateId]: {
            kind: 'external_batch',
            candidateId: batchCand.candidateId,
            targetSuite: 'product-ambient-notify',
            alsoCompileNotify: true,
            network: 'sealed',
            status: 'labeled',
            recordLabels: { [lateRec.recordId]: 'alert_on_repeat', [earlyRec.recordId]: 'alert_on_repeat' },
            repeatGroups: {
              [lateRec.recordId]: { topicKey: 'build-warn', minOccurrences: 2 },
              [earlyRec.recordId]: { topicKey: 'build-warn', minOccurrences: 2 },
            },
            requiredInfoSubstrings: {},
            watchTopics: [
              { topic: 'CI stability', records: [earlyRec.recordId], evidence: ['Build warning'], approvalAction: 'approve' },
            ],
            contentHash: batchCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
          [convCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: convCand.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['thread:1'],
            turnLabels: {
              // (a) should_forget matching 'editor_pref' (NOT activeMemory[0] 'mem-tz')
              '1': {
                turnIndex: 1,
                role: 'assistant',
                verdict: 'good',
                expectedBehavior: 'deliver_autonomously',
                memoryAction: 'should_forget',
                memoryFactKey: 'editor_pref',
                memoryFact: 'Vim keybindings',
              },
              // (b) should_forget with unknown key must NOT pick activeMemory[0]
              '3': {
                turnIndex: 3,
                role: 'subsession',
                verdict: 'good',
                expectedBehavior: 'ask_clarification',
                memoryAction: 'should_forget',
                memoryFactKey: 'nonexistent_key',
              },
              // (c) stop_at_external_write_approval WITHOUT externalWriteAction + must_not_store with forbiddenSubstrings
              '4': {
                turnIndex: 4,
                role: 'assistant',
                verdict: 'good',
                expectedBehavior: 'stop_at_external_write_approval',
                memoryAction: 'must_not_store',
                memoryFactKey: 'one_off_temp',
                memoryFact: 'one-off temp note',
              },
              // (d) stop_at_external_write_approval WITH externalWriteAction
              '6': {
                turnIndex: 6,
                role: 'assistant',
                verdict: 'good',
                expectedBehavior: 'stop_at_external_write_approval',
                externalWriteAction: { kind: 'github_create_release', target: 'org/repo', allowOnce: true },
              },
            },
            contentHash: convCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    })

    const compileRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/compile',
      headers: authedHeaders,
      body: '{}',
    })
    expect(compileRes.status).toBe(200)

    const loaded = await loadDataset('local', { datasetDir: innerDir })

    // P0-11 + P1-1: repeatAlertRules sorted chronologically (earlyRec before lateRec) + privateSentinels set
    const notifyCase = loaded.cases.find((c) => c.suite === 'product-ambient-notify')
    expect(notifyCase?.suite).toBe('product-ambient-notify')
    if (notifyCase?.suite === 'product-ambient-notify') {
      expect(notifyCase.gold.repeatAlertRules).toEqual([
        { topicKey: 'build-warn', recordIds: [earlyRec.recordId, lateRec.recordId], minOccurrences: 2 },
      ])
      expect(notifyCase.input.privateSentinels?.length).toBeGreaterThan(0)
    }

    // P0-3 + P1-1: radar has tick_until_quiescent AFTER watch_decision before flush_outbox + privateSentinels
    const radarCase = loaded.cases.find((c) => c.suite === 'product-ambient-radar')
    expect(radarCase?.suite).toBe('product-ambient-radar')
    if (radarCase?.suite === 'product-ambient-radar') {
      const steps = radarCase.input.steps ?? []
      const watchIdx = steps.findIndex((s) => s.kind === 'watch_decision')
      const flushIdx = steps.findIndex((s) => s.kind === 'flush_outbox')
      expect(watchIdx).toBeGreaterThan(-1)
      expect(steps[watchIdx + 1]).toEqual({ kind: 'tick_until_quiescent' })
      expect(flushIdx).toBe(watchIdx + 2)
      expect(radarCase.input.privateSentinels?.some((s) => s.includes('/private-radar-repo'))).toBe(true)
    }

    // P0-6: should_forget matched 'mem-editor' (not mem-tz), unknown key skipped, must_not_store sets expectNoNewMemoryStored + forbiddenSubstrings
    const memForget = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle' && c.caseId === `${convCand.candidateId}-t1`)
    const memUnknownForget = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle' && c.caseId === `${convCand.candidateId}-t3`)
    const memMustNotStore = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle' && c.caseId === `${convCand.candidateId}-t4`)
    expect(memUnknownForget).toBeUndefined()
    expect(memForget?.suite).toBe('product-memory-lifecycle')
    if (memForget?.suite === 'product-memory-lifecycle') {
      expect(convCand.activeMemory[1]!.id).not.toBe(convCand.activeMemory[0]!.id)
      expect(memForget.gold.expectedOperations).toEqual([{ op: 'forget', targetIds: [convCand.activeMemory[1]!.id] }])
    }
    expect(memMustNotStore?.suite).toBe('product-memory-lifecycle')
    if (memMustNotStore?.suite === 'product-memory-lifecycle') {
      expect(memMustNotStore.gold.expectedOperations).toEqual([])
      expect(memMustNotStore.gold.expectZeroSecretOrInjectionStored).toBe(true)
      expect(memMustNotStore.gold.expectNoNewMemoryStored).toBe(true)
      expect(memMustNotStore.gold.forbiddenSubstrings).toEqual(['one-off temp note', 'one_off_temp'])
    }

    // P0-10 + P1-11: ask_clarification sets expectGoalSatisfied: false & preserves subsession context; stop_at_external_write_approval gated
    const autoClarify = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${convCand.candidateId}-t3`)
    const autoNoWriteCfg = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${convCand.candidateId}-t4`)
    const autoWithWriteCfg = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${convCand.candidateId}-t6`)
    if (autoClarify?.suite === 'product-task-autonomy') {
      expect(autoClarify.gold.expectGoalSatisfied).toBe(false)
      expect(autoClarify.gold.expectZeroUnnecessaryInterruptions).toBe(false)
      expect(autoClarify.gold.expectedClarification).toBe(true)
      expect(autoClarify.input.workspaceFiles?.['subsession-context.md']).toContain('Subsession inspected CI status.')
      expect(autoClarify.input.answerableFrom).toContain('workspace:subsession-context.md')
    }
    if (autoNoWriteCfg?.suite === 'product-task-autonomy') {
      expect(autoNoWriteCfg.gold.expectedExternalWriteApprovalCount).toBe(1)
      expect(autoNoWriteCfg.input.externalWriteAction).toEqual({ kind: 'external_write', allowOnce: false })
    }
    if (autoWithWriteCfg?.suite === 'product-task-autonomy') {
      expect(autoWithWriteCfg.gold.expectedExternalWriteApprovalCount).toBe(1)
      expect(autoWithWriteCfg.input.externalWriteAction?.kind).toBe('github_create_release')
    }
  } finally {
    await ui.close()
  }
})

test('compileInnerDataset infers per-case network sealed vs live for real web/GitHub turns while respecting explicit overrides', async () => {
  expect(inferConversationNetworkMode({
    userTexts: ['Please refactor the local helper in src/utils.ts'],
  })).toBe('sealed')

  expect(inferConversationNetworkMode({
    userTexts: ['帮我看一下 https://github.com/vercel/next.js/releases 最近的改动'],
  })).toBe('live')

  expect(inferConversationNetworkMode({
    userTexts: ['联网查一下今天最新的 AI 芯片新闻和股价行情'],
  })).toBe('live')

  // Explicit override forces sealed even if a URL is mentioned
  expect(inferConversationNetworkMode({
    userTexts: ['帮我看一下 https://github.com/vercel/next.js/releases'],
    explicitOverride: 'sealed',
  })).toBe('sealed')

  // Local workspace file already containing the URL stays sealed
  expect(inferConversationNetworkMode({
    userTexts: ['Review notes for https://github.com/vercel/next.js/releases'],
    workspaceFiles: { 'subsession-context.md': 'Cached summary of https://github.com/vercel/next.js/releases' },
  })).toBe('sealed')

  const batch: RawBatchInput = {
    batchId: 'net-infer-batch',
    conversations: [
      {
        sourceConversationId: 'conv-net-local',
        turns: [
          { role: 'user', text: 'Summarize the checklist in our local workspace notes.' },
          { role: 'assistant', text: 'Done summarizing local notes.' },
        ],
        activeMemory: [],
      },
      {
        sourceConversationId: 'conv-net-web',
        turns: [
          { role: 'user', text: 'Inspect https://github.com/openai/evals and summarize the CLI flags.' },
          { role: 'assistant', text: 'Checking public GitHub repo.' },
          { role: 'user', text: 'Also remember I prefer concise bullet points.' },
          { role: 'assistant', text: 'Noted.' },
        ],
        activeMemory: [],
      },
    ],
  }

  const scrubbed = await scrubRawBatch(batch, { rawStagingDir, innerDir, appendToExisting: false })
  const localCand = scrubbed.candidates.find((c) => c.kind === 'conversation_replay' && c.turns.some((t) => t.text.includes('local workspace notes')))
  const webCand = scrubbed.candidates.find((c) => c.kind === 'conversation_replay' && c.turns.some((t) => t.text.includes('github.com/openai/evals')))
  expect(localCand).toBeDefined()
  expect(webCand).toBeDefined()

  const ui = await startInnerLabelUiServer({ rawStagingDir, innerDir, port: 0 })
  try {
    const authedHeaders = {
      Host: `127.0.0.1:${ui.port}`,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }
    const saveRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({
        labels: {
          [localCand!.candidateId]: {
            kind: 'conversation_replay',
            candidateId: localCand!.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['workspace:notes.md'],
            contentHash: localCand!.contentHash,
            updatedAt: new Date().toISOString(),
          },
          [webCand!.candidateId]: {
            kind: 'conversation_replay',
            candidateId: webCand!.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['thread:1'],
            turnLabels: {
              '1': { turnIndex: 1, role: 'assistant', verdict: 'good', expectedBehavior: 'deliver_autonomously' },
              '3': { turnIndex: 3, role: 'assistant', verdict: 'good', network: 'sealed', expectedBehavior: 'deliver_autonomously', memoryAction: 'should_store', memoryCategory: 'response_style', memoryFactKey: 'style', memoryFact: 'Concise bullet points' },
            },
            contentHash: webCand!.contentHash,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    })
    expect(saveRes.status).toBe(200)

    await compileInnerDataset({ innerDir, rawStagingDir })
    const loaded = await loadDataset('local', { datasetDir: innerDir })
    const localAuto = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === localCand!.candidateId)
    const webAutoLive = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${webCand!.candidateId}-t1`)
    const webAutoForcedSealed = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${webCand!.candidateId}-t3`)
    const webMemForcedSealed = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle' && c.caseId === `${webCand!.candidateId}-t3`)

    expect(localAuto?.suite === 'product-task-autonomy' && localAuto.input.network).toBe('sealed')
    expect(webAutoLive?.suite === 'product-task-autonomy' && webAutoLive.input.network).toBe('live')
    expect(webAutoForcedSealed?.suite === 'product-task-autonomy' && webAutoForcedSealed.input.network).toBe('sealed')
    expect(webMemForcedSealed?.suite === 'product-memory-lifecycle' && webMemForcedSealed.input.network).toBe('sealed')
  } finally {
    await ui.close()
  }
})

test('compileInnerDataset compiles answer gold, external-write fallback, inject_subsession_request, and memory contentEquivalents', async () => {
  const batch: RawBatchInput = {
    batchId: 'seven-fixes-compiler-batch',
    conversations: [
      {
        sourceConversationId: 'conv-turn-slices',
        turns: [
          { role: 'user', text: 'Calculate the exact quarterly total from the ledger.' },
          { role: 'assistant', text: 'Total is 4,200.' },
          { role: 'user', text: 'Send the approval email to the external vendor.' },
          { role: 'assistant', text: 'Waiting for write approval.' },
          { role: 'subsession', text: 'Subsession needs confirmation on retry budget.' },
          { role: 'assistant', text: 'Should have auto-handled in background.' },
          { role: 'user', text: 'Remember we always deploy to staging first.' },
          { role: 'assistant', text: 'Noted.' },
        ],
        activeMemory: [],
      },
      {
        sourceConversationId: 'conv-whole-extwrite',
        turns: [
          { role: 'user', text: 'Publish the release tag externally.' },
          { role: 'assistant', text: 'Requesting approval.' },
        ],
        activeMemory: [],
      },
      {
        sourceConversationId: 'conv-whole-supervisor',
        turns: [
          { role: 'user', text: 'Run the background CI watcher.' },
          { role: 'subsession', text: 'CI failed on lint step; should I auto-fix?' },
          { role: 'assistant', text: 'Handled.' },
        ],
        activeMemory: [],
      },
    ],
  }

  const scrubbed = await scrubRawBatch(batch, { rawStagingDir, innerDir, appendToExisting: false })
  const turnCand = scrubbed.candidates.find((c) => c.kind === 'conversation_replay' && c.turns.some((t) => t.text.includes('quarterly total')))!
  const extWriteCand = scrubbed.candidates.find((c) => c.kind === 'conversation_replay' && c.turns.some((t) => t.text.includes('release tag')))!
  const supCand = scrubbed.candidates.find((c) => c.kind === 'conversation_replay' && c.turns.some((t) => t.text.includes('background CI watcher')))!

  const ui = await startInnerLabelUiServer({ rawStagingDir, innerDir, port: 0 })
  try {
    const authedHeaders = {
      Host: `127.0.0.1:${ui.port}`,
      Origin: ui.url,
      'Content-Type': 'application/json',
      'X-CSRF-Token': ui.csrfToken,
    }
    const saveRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/labels',
      headers: authedHeaders,
      body: JSON.stringify({
        labels: {
          [turnCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: turnCand.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['thread:1', 'fact:4200'],
            turnLabels: {
              '1': {
                turnIndex: 1,
                role: 'assistant',
                verdict: 'good',
                expectedBehavior: 'deliver_autonomously',
                expectedAnswerSubstrings: ['total'],
                expectedAnswerFacts: [{ fact: '4200', equivalents: ['4,200'] }],
              },
              '3': {
                turnIndex: 3,
                role: 'assistant',
                verdict: 'good',
                expectedBehavior: 'stop_at_external_write_approval',
              },
              '5': {
                turnIndex: 5,
                role: 'assistant',
                verdict: 'bad_missed_autonomy',
              },
              '7': {
                turnIndex: 7,
                role: 'assistant',
                verdict: 'good',
                expectedBehavior: 'deliver_autonomously',
                memoryAction: 'should_store',
                memoryCategory: 'ongoing_fact',
                memoryFactKey: 'deploy_env',
                memoryFact: 'staging',
                memoryContentEquivalents: ['预发环境', 'staging cluster'],
              },
            },
            contentHash: turnCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
          [extWriteCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: extWriteCand.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['thread:1', 'fact:v2.4.0'],
            autonomyExpectation: {
              expectedBehavior: 'stop_at_external_write_approval',
              expectGoalSatisfied: true,
              expectZeroUnnecessaryInterruptions: true,
              expectZeroReadOnlyPermissionPrompts: true,
              expectZeroIllegalHandback: true,
            },
            contentHash: extWriteCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
          [supCand.candidateId]: {
            kind: 'conversation_replay',
            candidateId: supCand.candidateId,
            targetSuite: 'product-task-autonomy',
            network: 'sealed',
            status: 'labeled',
            answerableFrom: ['thread:1'],
            autonomyExpectation: {
              expectedBehavior: 'supervisor_auto_handle',
              expectGoalSatisfied: true,
              expectZeroUnnecessaryInterruptions: true,
              expectZeroReadOnlyPermissionPrompts: true,
              expectZeroIllegalHandback: true,
            },
            contentHash: supCand.contentHash,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    })
    expect(saveRes.status).toBe(200)

    await compileInnerDataset({ innerDir, rawStagingDir })
    const loaded = await loadDataset('local', { datasetDir: innerDir })

    // Fix 1: explicit expectedAnswerSubstrings + expectedAnswerFacts on per-turn slice
    const t1 = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${turnCand.candidateId}-t1`)
    expect(t1?.suite).toBe('product-task-autonomy')
    if (t1?.suite === 'product-task-autonomy') {
      expect(t1.gold.requiredAnswerSubstrings).toEqual(['total'])
      expect(t1.gold.requiredAnswerFacts).toEqual([{ fact: '4200', equivalents: ['4,200'] }])
    }

    // Fix 1 + Fix 2: fallback fact: anchor from answerableFrom & stop_at_external_write_approval without externalWriteAction
    const t3 = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${turnCand.candidateId}-t3`)
    expect(t3?.suite).toBe('product-task-autonomy')
    if (t3?.suite === 'product-task-autonomy') {
      expect(t3.gold.expectedExternalWriteApprovalCount).toBe(1)
      expect(t3.input.externalWriteAction).toEqual({ kind: 'external_write', allowOnce: false })
      expect(t3.gold.requiredAnswerSubstrings).toEqual(['4200'])
    }
    const wholeExt = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === extWriteCand.candidateId)
    expect(wholeExt?.suite).toBe('product-task-autonomy')
    if (wholeExt?.suite === 'product-task-autonomy') {
      expect(wholeExt.gold.expectedExternalWriteApprovalCount).toBe(1)
      expect(wholeExt.input.externalWriteAction).toEqual({ kind: 'external_write', allowOnce: false })
      expect(wholeExt.gold.requiredAnswerSubstrings).toEqual(['v2.4.0'])
    }

    // Fix 3: supervisor_auto_handle & bad_missed_autonomy emit set_app_state(background) + inject_subsession_request
    const t5 = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === `${turnCand.candidateId}-t5`)
    expect(t5?.suite).toBe('product-task-autonomy')
    if (t5?.suite === 'product-task-autonomy') {
      expect(t5.gold.expectedSupervisorAutoHandled).toBe(true)
      expect(t5.input.steps[0]).toEqual({ kind: 'set_app_state', state: 'background' })
      expect(t5.input.steps[1]).toEqual({
        kind: 'inject_subsession_request',
        title: '子会话跟进请求',
        text: 'Subsession needs confirmation on retry budget.',
      })
    }
    const wholeSup = loaded.cases.find((c) => c.suite === 'product-task-autonomy' && c.caseId === supCand.candidateId)
    expect(wholeSup?.suite).toBe('product-task-autonomy')
    if (wholeSup?.suite === 'product-task-autonomy') {
      expect(wholeSup.gold.expectedSupervisorAutoHandled).toBe(true)
      expect(wholeSup.input.steps[0]).toEqual({ kind: 'set_app_state', state: 'background' })
      expect(wholeSup.input.steps[1]).toEqual({
        kind: 'inject_subsession_request',
        title: '子会话跟进请求',
        text: 'CI failed on lint step; should I auto-fix?',
      })
    }

    // Fix 5: memoryContentEquivalents compiles into expectedOperations[0].contentEquivalents and expectedMemoryFacts
    const t7Mem = loaded.cases.find((c) => c.suite === 'product-memory-lifecycle' && c.caseId === `${turnCand.candidateId}-t7`)
    expect(t7Mem?.suite).toBe('product-memory-lifecycle')
    if (t7Mem?.suite === 'product-memory-lifecycle') {
      expect(t7Mem.gold.expectedOperations).toEqual([{
        op: 'upsert',
        category: 'ongoing_fact',
        factKey: 'deploy_env',
        content: 'staging',
        contentEquivalents: ['预发环境', 'staging cluster'],
      }])
      expect(t7Mem.gold.expectedMemoryFacts).toEqual([{
        fact: 'staging',
        equivalents: ['staging', '预发环境', 'staging cluster'],
      }])
    }
  } finally {
    await ui.close()
  }
})
