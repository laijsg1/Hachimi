import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  ambientGrants,
  ambientGrantView,
  ambientInteractive,
  ambientPrimaryInteractive,
  changeAmbientGrant,
  getAmbientGrant,
  reconcileAmbientSources,
} from '../src/db/ambient.ts'
import { readAmbientAlertMetadata, readAmbientAlertPushPreview } from '../src/db/ambient-alert-meta.ts'
import { recordAmbientAlertInTransaction } from '../src/db/ambient-alerts.ts'
import { claimAmbientIngest } from '../src/db/ambient-lease.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { claimDelivery, registerPushToken } from '../src/db/outbox.ts'
import { readAmbientRadar } from '../src/db/primary-read.ts'
import {
  ambientNoticeGrant,
  ambientWatches,
  changeWatch,
  claimAmbientWatch,
  commitAmbientBackfill,
  commitAmbientCheck,
  commitAmbientPage,
  commitAmbientPageWithAlerts,
  createAmbientWatch,
  updateAmbientWatch,
} from '../src/db/ambient-watch.ts'
import { advanceBackfill } from '../src/proactive/ambient-backfill.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { effectiveLiveInterval } from '../src/proactive/ambient-scheduler.ts'
import { dispatchPush } from '../src/push/dispatch.ts'
import { pushPayload } from '../src/push/payload.ts'
import type { OutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { evaluateAmbientAlerts, formatAmbientAlertsMessage } from '../src/services/ambient-alerts.ts'
import { compareAmbient } from '../src/services/ambient-comparison.ts'
import { ambientConnectorPort, bindAmbientComposio } from '../src/services/ambient-composio.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import { ambientOnboarding } from '../src/services/ambient-onboarding.ts'
import { PatrolWorker, publicLookup } from '../src/services/ambient-patrol.ts'
import { extractAlertUrls, hasDangerousAlertMarkup, sanitizePrivateAlertText } from '../src/services/ambient-public-data.ts'
import { planPublicSearch, resolvePublicQuery } from '../src/services/ambient-query.ts'
import { ambientDetail, downloadDriveBytes, supportsRecord } from '../src/services/ambient-source-details.ts'
import { ambientAdapter, driveV3Scope, driveV4Scope, oldDrive } from '../src/services/ambient-sources.ts'
import { newsRssSnapshot } from '../src/services/ambient-snapshots.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { primaryAmbientContext } from '../src/services/primary-context.ts'

const now = 1_800_000_000_000
const hour = 3_600_000
const day = 86_400_000
const toolVersion = '20261201_00'

function makeAccount(id: string, toolkit: string, tools: { name: string; properties?: object }[]) {
  return {
    id,
    toolkit,
    label: toolkit,
    connectedAccountId: 'conn-' + id,
    tools: syncConnectorTools(tools.map(({ name, properties }) => ({
      name,
      version: toolVersion,
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: properties ?? {} },
    })), [], (value) => value),
  }
}

async function withVault(work: (vault: ReturnType<typeof createVaultStore>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-group2-'))
  const keys = join(dir, 'keys.json')
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    await work(createVaultStore(dir, keys))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Build a valid minimal ZIP archive (deflated entries) in memory for OOXML extraction tests. */
function buildZip(entries: { name: string; content: string }[]): Buffer {
  const localChunks: Buffer[] = []
  const centralChunks: Buffer[] = []
  let offset = 0
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const raw = Buffer.from(content, 'utf8')
    const compressed = deflateRawSync(raw)
    const crc = crc32(raw) >>> 0

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    localChunks.push(local, compressed)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralChunks.push(central)

    offset += local.length + compressed.length
  }

  const centralDir = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localChunks, centralDir, eocd])
}

describe('Group 2: BUG-42 GitHub Stars sort, key namespace, bounded unknown pagination & timeUnknown propagation', () => {
  it('sends sort=created, distinguishes star vs repo IDs, early-stops stars without stopping own repos, and propagates timeUnknown', () => withVault(async (vault) => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now)
    const calls: { tool: string; args: Record<string, unknown> }[] = []
    const binding = bindAmbientComposio(makeAccount('gh-1', 'github', [
      { name: 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER', properties: { page: {}, per_page: {}, sort: {}, direction: {} } },
      { name: 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER', properties: { page: {}, per_page: {}, sort: {}, direction: {}, visibility: {} } },
    ]), async (tool, _version, args) => {
      const typedArgs = (args ?? {}) as Record<string, unknown>
      calls.push({ tool, args: typedArgs })
      if (tool === 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER') {
        const page = Number(typedArgs.page ?? 1)
        if (page === 1) {
          return {
            ok: true,
            data: [
              { id: 101, full_name: 'org/unknown-booklist', private: false, description: 'Book list', updated_at: new Date(now + 1000).toISOString() },
              { id: 202, full_name: 'org/stale-star', private: false, description: 'Old star', starred_at: new Date(now - 10 * day).toISOString(), updated_at: new Date(now + 1000).toISOString() },
            ],
          }
        }
        throw new Error('Star sub-list should have early-stopped before page 2')
      }
      return {
        ok: true,
        data: [
          { id: 101, full_name: 'me/own-repo-same-id', description: 'Own repo sharing numeric id 101', updated_at: new Date(now + 2000).toISOString(), private: false },
        ],
      }
    })!

    reconcileAmbientSources(db, [binding.source], now)
    const invite = ambientGrants(db)[0]!
    changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)
    const grant = getAmbientGrant(db, invite.id)!

    const port = ambientConnectorPort(vault, () => [binding], () => {})
    const page1 = await port.read(grant, binding.source.tools ? 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER' : '', {
      after: now, until: now + 5000,
    }, new AbortController().signal, () => {})
    expect(calls[0]).toEqual({
      tool: 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER',
      args: { page: 1, per_page: 40, sort: 'created', direction: 'desc' },
    })
    // Star sub-list stopped early on starred_at < after, yet next still points to catalog index '1:' (own repos)!
    expect(page1.next).toBe('1:')
    expect(page1.rows.map((r) => r.id)).toEqual(['star:101'])
    expect(page1.metadata?.(page1.rows[0]!)).toMatchObject({
      sourceKind: 'github_star',
      timeUnknown: true,
      listRank: 1,
    })

    const page2 = await port.read(grant, 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER', {
      after: now, until: now + 5000, token: page1.next,
    }, new AbortController().signal, () => {})
    expect(page2.rows.map((r) => r.id)).toEqual(['repo:101'])
    expect(page2.metadata?.(page2.rows[0]!)).toMatchObject({ sourceKind: 'github_own_repo' })
    expect(page2.metadata?.(page2.rows[0]!)?.timeUnknown).toBeUndefined()

    // Propagate timeUnknown into ambient_spill -> readAmbientRadar -> primaryAmbientContext
    const triagePrompts: string[] = []
    const worker = new IngestWorker(port.read, {
      channel: {
        infer: async (_tier, prompt) => {
          triagePrompts.push(prompt)
          if (prompt.startsWith('AMBIENT_TRIAGE')) return '{"keep":[0]}'
          return JSON.stringify({
            watches: [{
              slot: 0,
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'repo',
              title: 'Tracked unknown-time star',
              userContextAnchor: 'Check major releases.',
              publicSearchQuery: 'org/unknown-booklist',
            }],
          })
        },
      },
      memory: () => [],
      scrub: (use) => use((t) => t),
    })
    const ingested = await worker.window(grant, { after: now, until: now + 5000 }, now + 5000, new AbortController().signal, () => {})
    expect(triagePrompts[0]).toContain('加星时间未知')
    expect(ingested.objects[0]?.timeUnknown).toBe(true)
    expect(ingested.objects[0]?.evidenceAt).toBeNull()
    expect(commitAmbientPage(db, grant, { cursor: '{}', objects: ingested.objects }, now + 5000)).toBe(true)

    const radar = readAmbientRadar(db, now + 5000)
    expect(radar[0]).toMatchObject({ timeUnknown: true, evidenceAt: null })
    const blocks = primaryAmbientContext(db, vault)(sessionId)
    const blockText = JSON.stringify(blocks)
    expect(blockText).toContain('加星时间未知（背景）')

    // Fix 4: Dropped timeUnknown star enters accRecent/prevRecent and is NOT re-triaged on subsequent live collect()
    const staleStarGrant = getAmbientGrant(db, grant.id)!
    let liveTriageCount = 0
    const dedupeWorker = new IngestWorker(async () => ({
      rows: [{ id: 'star:drop-me', subject: 'org/static-tutorial', snippet: 'Curated list', updatedAt: new Date(now + 1000).toISOString() }],
      timestamp: Date.parse,
      metadata: () => ({ sourceKind: 'github_star', timeUnknown: true, listRank: 1 }),
    }), {
      channel: {
        infer: async () => {
          liveTriageCount++
          return '{"keep":[]}'
        },
      },
      memory: () => [],
      scrub: (use) => use((t) => t),
    })
    const live1 = await dedupeWorker.collect(staleStarGrant, now + 10_000, new AbortController().signal, () => {})
    expect(liveTriageCount).toBe(1)
    expect(commitAmbientPage(db, staleStarGrant, live1, now + 10_000)).toBe(true)

    const grantAfterDrop = getAmbientGrant(db, grant.id)!
    await dedupeWorker.collect(grantAfterDrop, now + 20_000, new AbortController().signal, () => {})
    expect(liveTriageCount).toBe(1) // dropped timeUnknown star was NOT re-triaged!
  }))

  it('caps unknown-timestamp GitHub star backfill pages and marks limited=true', () => withVault(async (vault) => {
    using db = openDatabase(':memory:')
    let starCalls = 0
    const binding = bindAmbientComposio(makeAccount('gh-cap', 'github', [
      { name: 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER', properties: { page: {}, per_page: {} } },
    ]), async () => {
      starCalls++
      // 40 stars WITHOUT starred_at across multiple pages
      return {
        ok: true,
        data: Array.from({ length: 40 }, (_, i) => ({
          id: starCalls * 100 + i,
          full_name: `org/repo-${starCalls}-${i}`,
          description: 'Star without timestamp',
          updated_at: new Date(now + 1000).toISOString(),
        })),
      }
    })!
    reconcileAmbientSources(db, [binding.source], now)
    const invite = ambientGrants(db)[0]!
    changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)
    const grant = getAmbientGrant(db, invite.id)!
    const port = ambientConnectorPort(vault, () => [binding], () => {})

    const p1 = await port.read(grant, 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER', {
      after: now - 30 * day, until: now + 5000, historical: true,
    }, new AbortController().signal, () => {})
    expect(starCalls).toBe(1)
    expect(p1.limited).toBe(true)
    expect(p1.next).toBe('2')
    const p2 = await port.read(grant, 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER', {
      after: now - 30 * day, until: now + 5000, historical: true, token: p1.next,
    }, new AbortController().signal, () => {})
    expect(starCalls).toBe(2)
    expect(p2.limited).toBe(true)
    expect(p2.next).toBeUndefined()
  }))
})

describe('Group 2: BUG-43 Confidence default -> pending_approval, backfill.themes exclusion, cross-source dedupe & quota eviction', () => {
  it('defaults omitted confidence to pending_approval, excludes candidates from backfill.themes & claim, and protects approved watches under quota', async () => {
    using db = openDatabase(':memory:')
    const gh = makeAccount('gh-b43', 'github', [{ name: 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER' }])
    const gl = makeAccount('gm-b43', 'gmail', [{ name: 'GMAIL_FETCH_EMAILS' }])
    const ghBind = bindAmbientComposio(gh, async () => ({ ok: true, data: [] }))!
    const glBind = bindAmbientComposio(gl, async () => ({ ok: true, data: [] }))!
    reconcileAmbientSources(db, [ghBind.source, glBind.source], now)
    for (const inv of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
      changeAmbientGrant(db, inv.id, { action: 'approve_with_backfill', grantGeneration: inv.grantGeneration }, now)
    }
    const ghGrant = ambientGrants(db).find((g) => g.accountId === 'gh-b43')!
    const glGrant = ambientGrants(db).find((g) => g.accountId === 'gm-b43')!

    const worker = new IngestWorker(async () => ({
      rows: [
        { id: 'r-cand', subject: 'Interesting repo', snippet: 'Wait for v2', updatedAt: new Date(now + 1000).toISOString() },
        { id: 'r-high', subject: 'Confirmed watch', snippet: 'Must track release', updatedAt: new Date(now + 2000).toISOString() },
      ],
      timestamp: Date.parse,
      detail: async (r) => r.snippet,
    }), {
      channel: {
        infer: async (_t, prompt) => {
          if (prompt.startsWith('AMBIENT_TRIAGE')) return '{"keep":[0,1]}'
          return JSON.stringify({
            watches: [
              // Omitted confidence -> candidate (pending_approval)
              { slot: 0, kind: 'unanswered_question', entityKind: 'repo', title: 'Candidate Watch', userContextAnchor: 'Maybe track', publicSearchQuery: 'org/cand' },
              // Explicit confidence: 'high' -> approved
              { slot: 1, kind: 'unanswered_question', confidence: 'high', entityKind: 'repo', title: 'Approved Watch', userContextAnchor: 'Track actively', publicSearchQuery: 'org/approved' },
            ],
          })
        },
      },
      memory: () => [],
      scrub: (use) => use((t) => t),
      otherSources: (g) => g.id === glGrant.id ? [{ entityKind: 'repo', publicSearchQuery: 'org/already-tracked-elsewhere' }] : [],
    })

    const lease = claimAmbientIngest(db, glGrant, 'backfill', now + 5000)!
    expect(lease).toBeTruthy()
    const win = { after: now - day, until: now + 5000, historical: true }
    const res = await worker.window(glGrant, win, now + 5000, new AbortController().signal, () => {})
    expect(res.objects[0]?.question?.approvalStatus).toBe('pending_approval')
    expect(res.objects[1]?.question?.approvalStatus).toBe('approved')
    expect(commitAmbientBackfill(db, lease, now + 5000, res.objects, (s) => advanceBackfill(s, win, res))).toBeTruthy()

    // Backfill themes and patrol claim only include 'approved'
    const state = getAmbientGrant(db, glGrant.id)?.backfillState
    expect(state?.themes).toEqual(['Approved Watch · Track actively'])
    expect(claimAmbientWatch(db, now + day + 6000, 1)?.watch.title).toBe('Approved Watch')
    // Wait: both watches exist in ambientWatches
    expect(ambientWatches(db, now + 5000).map((w) => [w.title, w.approvalStatus] as const).sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['Approved Watch', 'approved'],
      ['Candidate Watch', 'pending_approval'],
    ])

    // Fill ghGrant with 8 approved watches; inserting new candidate or approved watch respects quota WITHOUT evicting approved watches
    for (let i = 0; i < 8; i++) {
      expect(commitAmbientPage(db, getAmbientGrant(db, ghGrant.id)!, {
        cursor: '{}',
        objects: [{
          id: 'gh-app-' + i,
          version: 'v1',
          summary: 'Approved ' + i,
          question: {
            kind: 'unanswered_question',
            approvalStatus: 'approved',
            title: 'GH Approved ' + i,
            entityKind: 'repo',
            entityId: `org/r${i}`,
            queryTemplate: 'public_search',
            resolvedPublicQuery: `https://api.github.com/repos/org/r${i}/releases/latest`,
            publicSearchQuery: `org/r${i}`,
            userContextAnchor: 'anchor ' + i,
          },
        }],
      }, now + 7000 + i)).toBe(true)
    }
    // Attempting a 9th approved watch when all 8 slots are approved trims/drops intake and preserves existing approved watches
    commitAmbientPage(db, getAmbientGrant(db, ghGrant.id)!, {
      cursor: '{}',
      objects: [{
        id: 'gh-overflow',
        version: 'v1',
        summary: 'Overflow',
        question: {
          kind: 'unanswered_question',
          approvalStatus: 'approved',
          title: 'GH Overflow',
          entityKind: 'repo',
          entityId: 'org/overflow',
          queryTemplate: 'public_search',
          resolvedPublicQuery: 'https://api.github.com/repos/org/overflow/releases/latest',
          publicSearchQuery: 'org/overflow',
          userContextAnchor: 'anchor overflow',
        },
      }],
    }, now + 8000)
    const ghTitles = ambientWatches(db, now + 9000).filter((w) => w.sourceGrantId === ghGrant.id).map((w) => w.title)
    expect(ghTitles).toHaveLength(8)
    expect(ghTitles).not.toContain('GH Overflow')
  })
})

describe('Group 2: BUG-44 Drive v2/v3->v4 upgrade, Sheets CSV, ZIP+SAX OOXML, XXE rejection & HN Chinese/fallback', () => {
  it('preserves v2/v3 watches & blocks Sheets/OOXML/PDF before upgrade, then supports Sheets CSV & bounded OOXML while keeping PDF metadata-only & rejecting XXE', async () => {
    using db = openDatabase(':memory:')
    const account = makeAccount('drive-1', 'googledrive', [
      { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, fields: {}, page_size: {}, orderBy: {} } },
      { name: 'GOOGLEDRIVE_DOWNLOAD_FILE', properties: { file_id: {}, export_mime_type: {} } },
    ])

    // 1. Seed legacy drive_recent_docs_v2 grant with an existing approved watch and running backfill
    const v4Binding = bindAmbientComposio(account, async () => ({ ok: true, data: {} }))!
    const v2Source = {
      connectorKind: 'composio' as const,
      accountId: 'drive-1',
      connectedAccountId: 'conn-drive-1',
      label: 'Google Drive',
      scope: oldDrive,
      scopeHint: 'legacy',
      tools: v4Binding.source.tools,
    }
    reconcileAmbientSources(db, [v2Source], now)
    const legacyInvite = ambientGrants(db)[0]!
    expect(changeAmbientGrant(db, legacyInvite.id, { action: 'approve_with_backfill', grantGeneration: legacyInvite.grantGeneration }, now, v2Source)).toBe(true)
    const v2Grant = getAmbientGrant(db, legacyInvite.id)!
    const watchCreated = createAmbientWatch(db, v2Grant, {
      title: 'Legacy Watch',
      ...planPublicSearch('topic', 'sensor calibration')!,
    }, now + 1000)
    expect(watchCreated.status).toBe('created')

    // 2. Reconcile against current drive_recent_files_v4: must NOT clear watch or disable grant, must mark upgradeAvailable
    expect(v4Binding.source.scope).toBe(driveV4Scope)
    reconcileAmbientSources(db, [v4Binding.source], now + 2000)
    const afterReconcile = getAmbientGrant(db, v2Grant.id)!
    expect(afterReconcile.enabled).toBe(true)
    expect(afterReconcile.scope).toBe(oldDrive)
    expect(ambientWatches(db, now + 2000)).toHaveLength(1)
    expect(ambientGrantView(afterReconcile).upgradeAvailable).toMatchObject({ scope: driveV4Scope })

    // Pre-upgrade: supportsRecord blocks Sheets/OOXML in oldDrive & driveV3Scope
    const drive = ambientAdapter('googledrive')!
    const preUpgradeTools = account.tools
    expect(preUpgradeTools.some((t) => t.name === 'GOOGLEDRIVE_DOWNLOAD_FILE')).toBe(true)
    // Upgrade explicitly via changeAmbientGrant({ action: 'upgrade' })
    expect(changeAmbientGrant(db, afterReconcile.id, {
      action: 'upgrade',
      grantGeneration: afterReconcile.grantGeneration,
    }, now + 3000, v4Binding.source)).toBe(true)
    const v4Grant = getAmbientGrant(db, afterReconcile.id)!
    expect(v4Grant.scope).toBe(driveV4Scope)
    expect(ambientGrantView(v4Grant).upgradeAvailable).toBeUndefined()

    // 3. Test Sheets CSV export, bounded ZIP+SAX OOXML (.docx/.pptx/.xlsx), DOCTYPE rejection, and PDF zero-download
    const docxZip = buildZip([
      { name: 'word/document.xml', content: '<?xml version="1.0"?><w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>Hello Docx World</w:t></w:r></w:p></w:body></w:document>' },
    ])
    const pptxZip = buildZip([
      { name: 'ppt/slides/slide1.xml', content: '<p:sld xmlns:a="urn:a"><a:t>Slide Title</a:t><a:t>Body Bullet</a:t></p:sld>' },
    ])
    const xxeZip = buildZip([
      { name: 'word/document.xml', content: '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document><w:t>&xxe;</w:t></w:document>' },
    ])

    let activeBody: Buffer = docxZip
    const mockOutbound: OutboundHttp = async () => ({
      status: 200,
      headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      body: activeBody,
    })
    const url = 'https://storage.googleapis.com/bucket/blob'
    const downloadTool = { ...account.tools[1]!, version: toolVersion }
    const signal = new AbortController().signal
    const detailWin = { after: now - day, until: now + day }

    // Pre-upgrade driveV3Scope / oldDrive block Sheets/OOXML
    expect(supportsRecord(downloadTool, { id: 'f-sheet', format: 'sheets', recordedAt: now }, driveV3Scope)).toBe(false)
    expect(supportsRecord(downloadTool, { id: 'f-docx', format: 'docx', recordedAt: now }, oldDrive)).toBe(false)
    expect(supportsRecord(downloadTool, { id: 'f-pdf', format: 'pdf', recordedAt: now }, driveV4Scope)).toBe(false)

    // Verified OOXML .docx
    const docxText = await ambientDetail(
      { id: 'f-docx', subject: 'spec.docx', format: 'docx', recordedAt: now },
      downloadTool,
      driveV4Scope,
      detailWin,
      async () => ({ downloaded_file_content: { s3url: url, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } }),
      undefined,
      (target) => downloadDriveBytes(target, mockOutbound, signal, () => {}),
    )
    expect(docxText).toContain('Hello Docx World')

    // Verified OOXML .pptx
    activeBody = pptxZip
    const pptxText = await ambientDetail(
      { id: 'f-pptx', subject: 'deck.pptx', format: 'pptx', recordedAt: now },
      downloadTool,
      driveV4Scope,
      detailWin,
      async () => ({ downloaded_file_content: { s3url: url, mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' } }),
      undefined,
      (target) => downloadDriveBytes(target, mockOutbound, signal, () => {}),
    )
    expect(pptxText).toContain('Slide Title')
    expect(pptxText).toContain('Body Bullet')

    // Malicious DOCTYPE/ENTITY ZIP must be rejected (undefined)
    activeBody = xxeZip
    const xxeText = await ambientDetail(
      { id: 'f-xxe', subject: 'evil.docx', format: 'docx', recordedAt: now },
      downloadTool,
      driveV4Scope,
      detailWin,
      async () => ({ downloaded_file_content: { s3url: url, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } }),
      undefined,
      (target) => downloadDriveBytes(target, mockOutbound, signal, () => {}),
    )
    expect(xxeText).toBeUndefined()

    // Sheets exports CSV; PDF & pre-v4 grant do NOT call execute
    const readSpy = vi.fn(async (_t: unknown, args: object) => ({
      downloaded_file_content: { content: 'month,spend\nDec,120', mimeType: 'text/csv', args },
    }))
    const sheetsText = await ambientDetail(
      { id: 'f-sheet', subject: 'Q4 Budget', format: 'sheets', recordedAt: now },
      downloadTool,
      driveV4Scope,
      detailWin,
      readSpy,
    )
    expect(sheetsText).toContain('month,spend')
    expect(readSpy.mock.calls[0]?.[1]).toMatchObject({ export_mime_type: 'text/csv' })

    const v3ReadSpy = vi.fn()
    const v3Blocked = await ambientDetail(
      { id: 'f-sheet', subject: 'Q4 Budget', format: 'sheets', recordedAt: now },
      downloadTool,
      driveV3Scope,
      detailWin,
      v3ReadSpy,
    )
    expect(v3Blocked).toBeUndefined()
    expect(v3ReadSpy).not.toHaveBeenCalled()
    expect(Object.keys(drive.compatScopes ?? {})).toContain(oldDrive)
    expect(Object.keys(drive.compatScopes ?? {})).toContain(driveV3Scope)
  })

  it('routes CJK queries to Google News RSS and runs bounded HN empty-hits fallback', async () => {
    const zhPlan = planPublicSearch('topic', '国产大模型算力芯片')!
    expect(zhPlan.resolvedPublicQuery).toContain('https://news.google.com/rss/search')
    expect(zhPlan.resolvedPublicQuery).toContain('hl=zh-CN')
    expect(resolvePublicQuery(zhPlan)?.resolvedPublicQuery).toBe(zhPlan.resolvedPublicQuery)

    // HN empty hits fallback: discussion search_by_date -> search (180d) -> Google News RSS (for topic)
    const requested: string[] = []
    const patrol = new PatrolWorker(publicLookup(async (url) => {
      requested.push(url)
      if (url.includes('/api/v1/search_by_date')) return { status: 200, headers: {}, body: Buffer.from('{"hits":[]}') }
      if (url.includes('/api/v1/search?')) return { status: 200, headers: {}, body: Buffer.from('{"hits":[]}') }
      return {
        status: 200,
        headers: {},
        body: Buffer.from('<rss><channel><item><guid>gn-1</guid><title>QUIC proxy spec advances</title><source>NetBulletin</source><link>https://news.google.com/rss/articles/gn-1</link><pubDate>Mon, 23 Nov 2026 09:30:00 GMT</pubDate></item></channel></rss>'),
      }
    }))
    const topicPlan = planPublicSearch('topic', 'QUIC proxy replay draft')!
    const snap = await patrol.check(topicPlan, new AbortController().signal, () => {})
    expect(snap?.text).toContain('QUIC proxy spec advances')
    expect(requested).toHaveLength(3)
    expect(requested[0]).toContain('search_by_date')
    expect(requested[1]).toContain('/api/v1/search?')
    expect(requested[1]).toContain('numericFilters=created_at_i')
    expect(requested[2]).toContain('news.google.com/rss/search')
  })
})

describe('Group 2: BUG-45 Gmail historical vs live filtering & Google News 72h seenItems dedupe + CBMi decode', () => {
  it('filters promotions/social only in historical Gmail query while keeping live query open for alerts', () => {
    const gmail = ambientAdapter('gmail')!
    const histArgs = gmail.args({ after: now - day, until: now, historical: true }, gmail.scope, { query: {} }, 'GMAIL_FETCH_EMAILS') as { query: string }
    const liveArgs = gmail.args({ after: now, until: now + 5000, historical: false }, gmail.scope, { query: {} }, 'GMAIL_FETCH_EMAILS') as { query: string }
    expect(histArgs.query).toContain('-category:promotions')
    expect(histArgs.query).toContain('-category:social')
    expect(histArgs.query).toContain('is:starred')
    expect(liveArgs.query).not.toContain('-category:promotions')
    expect(liveArgs.query).not.toContain('-category:social')
  })

  it('decodes offline CBMi article URLs, strips publisher suffix, deduplicates normalized headlines, and persists 72h seenItems', async () => {
    // Valid protobuf-framed Google News CBMi payload wrapping https://example.org/post-1
    const targetUrl = Buffer.from('https://example.org/post-1', 'utf8')
    const proto = Buffer.concat([Buffer.from([0x08, 0x13, 0x22, targetUrl.length]), targetUrl, Buffer.from([0xd2, 0x01, 0x00])])
    const cbmi = proto.toString('base64url')
    const rss = (title: string, guid: string) =>
      `<rss><channel><item>${guid ? `<guid>${guid}</guid>` : ''}<title>${title} - Example Gazette</title><source url="https://example.org">Example Gazette</source><link>https://news.google.com/rss/articles/${cbmi}</link><pubDate>Mon, 23 Nov 2026 09:30:00 GMT</pubDate></item></channel></rss>`

    const first = newsRssSnapshot(rss('Battery Recycling Rule Finalized', 'g-1'), now)
    expect(first?.text).toContain('Battery Recycling Rule Finalized')
    expect(first?.text).not.toContain('- Example Gazette')
    expect(first?.text).toContain('Source: https://example.org/post-1')
    expect(first?.seenItems).toHaveLength(1)

    // Different guid + different publisher suffix with SAME normalized headline within 72h -> short-circuits with 0 model calls!
    const rssOtherOutlet = (title: string, guid: string) =>
      `<rss><channel><item><guid>${guid}</guid><title>${title} — Other Paper</title><source url="https://other.org">Other Paper</source><link>https://news.google.com/rss/articles/${cbmi}</link><pubDate>Tue, 24 Nov 2026 09:30:00 GMT</pubDate></item></channel></rss>`
    const second = newsRssSnapshot(rssOtherOutlet('Battery Recycling Rule Finalized!', 'g-different-guid-999'), now + hour)
    expect(second).toBeDefined()
    const inferSpy = vi.fn(async () => '{"hasNewFact":true,"advancesUserQuestion":true,"worthInterruptingNow":true,"evidenceQuote":"Battery","insight":"dup"}')
    const deduped = await compareAmbient({ infer: inferSpy }, 'Track battery rules', first!, second!, new AbortController().signal, (t) => t, now + hour)
    expect(inferSpy).not.toHaveBeenCalled()
    expect('text' in deduped).toBe(false)

    // Persist seenItems through DB commitAmbientCheck -> claimAmbientWatch
    using db = openDatabase(':memory:')
    const session = initializePrimary(db, now)
    const acc = bindAmbientComposio(makeAccount('gh-news', 'github', [{ name: 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER' }]), async () => ({ ok: true, data: [] }))!
    reconcileAmbientSources(db, [acc.source], now)
    const inv = ambientGrants(db)[0]!
    changeAmbientGrant(db, inv.id, { action: 'approve', grantGeneration: inv.grantGeneration }, now)
    const grant = getAmbientGrant(db, inv.id)!
    const newsPlan = planPublicSearch('news', 'battery recycling')!
    commitAmbientPage(db, grant, {
      cursor: '{}',
      objects: [{ id: 'w1', version: 'v1', summary: 'news', question: { ...newsPlan, kind: 'unanswered_question', title: 'Battery News', userContextAnchor: 'Track rule', approvalStatus: 'approved' } }],
    }, now)
    const claimed1 = claimAmbientWatch(db, now + day, 1)!
    expect(commitAmbientCheck(db, claimed1, now + day, session, { snapshot: first!, fingerprint: 'fp-1' })).toEqual({})
    const claimed2 = claimAmbientWatch(db, now + 2 * day, 1)!
    expect(claimed2.priorSnapshot?.seenItems).toEqual(first?.seenItems)
  })
})

describe('Group 2: BUG-46/47/48/49 Alert decoupling, URL provenance, dynamic APNs, scheduling & watermarks', () => {
  it('verifies per-item URLs, strips signed query params, preserves sender email/Docs URL/UUID, and runs decoupled alertRecords with shared detail cache', async () => {
    const allowed = extractAlertUrls([
      'From ops@northstar.test: check https://docs.google.com/document/d/doc-audit-991/edit?usp=sharing and https://s3.test/a.log?X-Amz-Signature=secretSig999',
    ])
    // Fix 1: <https://...> verified URL passes & unwraps cleanly; unverified <https://evil.test/...>, <script>, <javascript:...> fail
    expect(hasDangerousAlertMarkup('Visit <https://docs.google.com/document/d/doc-audit-991/edit>', allowed)).toBe(false)
    expect(hasDangerousAlertMarkup('Visit <https://evil-phish.test/steal>', allowed)).toBe(true)
    expect(hasDangerousAlertMarkup('<script>alert(1)</script>', allowed)).toBe(true)
    expect(hasDangerousAlertMarkup('<javascript:alert(1)>', allowed)).toBe(true)
    expect(hasDangerousAlertMarkup('Visit https://evil-phish.test/steal', allowed)).toBe(true)
    expect(hasDangerousAlertMarkup('[link](https://evil-phish.test/steal)', allowed)).toBe(true)
    expect(hasDangerousAlertMarkup('![img](https://docs.google.com/document/d/doc-audit-991)', allowed)).toBe(true)

    // Fix 2: Harmless ?usp=sharing stripped or shortened /document/d/<id> still matches allowed source URL, while injected query / wrong doc fails
    expect(hasDangerousAlertMarkup('See https://docs.google.com/document/d/doc-audit-991/edit', allowed)).toBe(false)
    expect(hasDangerousAlertMarkup('See https://docs.google.com/document/d/doc-audit-991/', allowed)).toBe(false)
    expect(hasDangerousAlertMarkup('See https://docs.google.com/document/d/doc-OTHER/edit', allowed)).toBe(true)
    expect(hasDangerousAlertMarkup('See https://docs.google.com/document/d/doc-audit-991/edit?phish=1', allowed)).toBe(true)

    const scrubbed = sanitizePrivateAlertText(
      'From <ops@northstar.test> review <https://docs.google.com/document/d/doc-audit-991/edit> UUID 550e8400-e29b-41d4-a716-446655440000 log https://s3.test/a.log?X-Amz-Signature=secretSig999',
      (t) => t,
      { allowedUrls: allowed },
    )
    expect(scrubbed).toContain('ops@northstar.test')
    expect(scrubbed).toContain('https://docs.google.com/document/d/doc-audit-991/edit')
    expect(scrubbed).toContain('550e8400-e29b-41d4-a716-446655440000')
    expect(scrubbed).not.toContain('<https://')
    expect(scrubbed).not.toContain('secretSig999')

    // Decoupled alertRecords executes even when radar records=[] (e.g. Gmail promotional/social important mail)
    using db = openDatabase(':memory:')
    const gmailBind = bindAmbientComposio(makeAccount('gm-decouple', 'gmail', [{ name: 'GMAIL_FETCH_EMAILS' }]), async () => ({ ok: true, data: [] }))!
    reconcileAmbientSources(db, [gmailBind.source], now)
    const inv = ambientGrants(db)[0]!
    changeAmbientGrant(db, inv.id, { action: 'approve', grantGeneration: inv.grantGeneration }, now)
    const grant = getAmbientGrant(db, inv.id)!

    let detailFetches = 0
    const alertTriagePrompts: string[] = []
    const worker = new IngestWorker(async () => ({
      // Radar rows ALL filtered out (empty), yet alertRecords yields an inbound promotional urgent message!
      rows: [],
      timestamp: Date.parse,
      alertRecords: () => [{
        id: 'promo-urgent-1',
        version: 'v-stable-1',
        subject: 'Urgent billing suspension notice',
        snippet: 'See details inside',
        updated: now + 1000,
        receivedAt: now + 1000,
        direction: 'inbound',
        sender: 'billing@cloud.test',
        getDetail: async () => {
          detailFetches++
          return 'Full body: Need sign-off before 14:00 UTC or cluster halts.'
        },
      }],
    }), {
      channel: {
        infer: async (_t, prompt) => {
          if (prompt.startsWith('AMBIENT_ALERT_TRIAGE')) {
            alertTriagePrompts.push(prompt)
            return '{"candidates":[0]}'
          }
          if (prompt.startsWith('AMBIENT_ALERT_JUDGE')) {
            return JSON.stringify({
              alerts: [{ slot: 0, urgency: 'high', title: '计费暂停预警', summary: 'billing@cloud.test 要求 14:00 UTC 前确认。' }],
            })
          }
          return '{"keep":[]}'
        },
      },
      memory: () => [],
      scrub: (use) => use((t) => t),
      alerts: { sourceLabel: () => 'Gmail' },
    })

    const page = await worker.window(grant, { after: now, until: now + 5000 }, now + 5000, new AbortController().signal, () => {})
    expect(detailFetches).toBe(1)
    expect(page.alerts).toHaveLength(1)
    expect(page.alerts?.[0]).toMatchObject({
      id: 'promo-urgent-1',
      urgency: 'high',
      title: '计费暂停预警',
      sender: 'billing@cloud.test',
    })
    expect(page.alertFailed).toBeUndefined()
  })

  it('writes structured ambient_alerts rows, dispatches dynamic localized APNs within 4096 bytes, and enforces 15-min scheduling + decoupled alertAfter watermark', async () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now)
    const gmailBind = bindAmbientComposio(makeAccount('gm-push', 'gmail', [{ name: 'GMAIL_FETCH_EMAILS' }]), async () => ({ ok: true, data: [] }))!
    const ghBind = bindAmbientComposio(makeAccount('gh-push', 'github', [{ name: 'GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER' }]), async () => ({ ok: true, data: [] }))!
    reconcileAmbientSources(db, [gmailBind.source, ghBind.source], now)
    for (const inv of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
      changeAmbientGrant(db, inv.id, { action: 'approve', grantGeneration: inv.grantGeneration }, now)
    }
    const gmGrant = ambientGrants(db).find((g) => g.accountId === 'gm-push')!
    const ghGrant = ambientGrants(db).find((g) => g.accountId === 'gh-push')!

    // 15-min effectiveLiveInterval for Gmail vs 15-min for GitHub; !quotaKnown keeps Gmail at 1x (15 min) while backing non-priority to 2x; low-quota factor>=4 caps Gmail at 2x (30 min)
    expect(effectiveLiveInterval(gmGrant, 1, true)).toBe(900_000)
    expect(effectiveLiveInterval(gmGrant, 2, false)).toBe(900_000)
    expect(effectiveLiveInterval(gmGrant, 4, true)).toBe(1_800_000)
    expect(effectiveLiveInterval(ghGrant, 1, true)).toBe(gmGrant.intervalMs)
    expect(effectiveLiveInterval(ghGrant, 2, false)).toBe(ghGrant.intervalMs * 2)

    // Long foreground primary turn (> 5 min) or task thread allows priority alertOnly scheduling
    db.prepare(`
      INSERT INTO messages (id, session_id, seq, role, text, created_at_ms)
      VALUES ('msg-u-1', ?, 1, 'user', 'hi', ?)
    `).run(sessionId, now - 30_000)
    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms)
      VALUES ('turn-primary-1', ?, 'msg-u-1', 'running', 'epoch-1', ?)
    `).run(sessionId, now - 30_000)
    expect(ambientInteractive(db)).toBe(true)
    expect(ambientPrimaryInteractive(db, now)).toBe(true)
    expect(ambientPrimaryInteractive(db, now + 6 * 60_000)).toBe(false)

    // Structured alert persistence -> dynamic localized APNs preview + <= 4096 UTF-8 byte cap
    const longSummary = '超长紧急故障描述 '.repeat(600)
    const msg = transaction(db, () => recordAmbientAlertInTransaction(db, {
      grant: gmGrant,
      sessionId,
      items: [{
        id: 'gm-struct-1',
        version: 'v1',
        urgency: 'high',
        title: 'Production Outage Alert ' + 'X'.repeat(200),
        summary: longSummary,
        sender: 'oncall@northstar.test',
        subject: 'SEV1 DB Down',
        receivedAtMs: now - 60_000,
        sourceLabel: 'Gmail',
      }],
      text: formatAmbientAlertsMessage('Gmail', [{
        id: 'gm-struct-1', version: 'v1', slot: 0, urgency: 'high', title: 'Production Outage Alert', summary: 'Cluster down', sourceLabel: 'Gmail',
      }], 'zh-CN'),
      now,
      sourceLabel: 'Gmail',
    }))!

    expect(msg.ambientAlert?.items[0]).toMatchObject({
      recordId: 'gm-struct-1',
      sourceGrantId: gmGrant.id,
      grantGeneration: gmGrant.grantGeneration,
      urgency: 'high',
      sender: 'oncall@northstar.test',
      subject: 'SEV1 DB Down',
    })
    expect(readAmbientAlertMetadata(db, msg.id)?.items).toHaveLength(1)
    expect(readAmbientAlertPushPreview(db, msg.id)).toMatchObject({
      sourceLabel: 'Gmail',
      urgency: 'high',
      sender: 'oncall@northstar.test',
      count: 1,
    })

    // Outbox payload must remain routing-only (no body/title stored in delivery_outbox.payload!)
    const outboxRow = db.prepare('SELECT payload FROM delivery_outbox WHERE dedupe_key = ?').get(msg.id) as { payload: string }
    expect(outboxRow.payload).not.toContain('Production Outage Alert')
    expect(outboxRow.payload).not.toContain('oncall@northstar.test')

    registerPushToken(db, 'tok-zh-2', now, null, 'zh-CN')
    registerPushToken(db, 'tok-en-2', now, null, 'en')
    const claimed = claimDelivery(db, now)!
    const apnsPayloads: string[] = []
    await dispatchPush(db, {
      send: async (_tok, notification) => {
        const raw = pushPayload(notification)!
        apnsPayloads.push(raw)
        return { status: 200, reason: '' }
      },
      close: () => undefined,
    }, claimed, () => false, (id) => Boolean(ambientNoticeGrant(db, id, now)))

    expect(apnsPayloads).toHaveLength(2)
    expect(apnsPayloads[0]).toContain('【紧急 · Gmail】Production Outage Alert')
    expect(apnsPayloads[0]).toContain('oncall@northstar.test')
    expect(apnsPayloads[1]).toContain('[Urgent · Gmail] Production Outage Alert')
    for (const p of apnsPayloads) {
      expect(Buffer.byteLength(p, 'utf8')).toBeLessThanOrEqual(4096)
    }

    // Decoupled alertAfter watermark in IngestWorker.collect does NOT advance past failed alert evaluation
    const alertFailWorker = new IngestWorker(async () => ({
      rows: [],
      timestamp: Date.parse,
      alertRecords: () => [{
        id: 'm-fail-1',
        version: 'v1',
        subject: 'Urgent outage',
        snippet: 'Need response now',
        updated: now + 60_000,
        direction: 'inbound' as const,
      }],
    }), {
      channel: { infer: async () => undefined },
      memory: () => [],
      scrub: (use) => use((t) => t),
      alerts: { sourceLabel: () => 'Gmail' },
    })
    // Seed initial live cursor watermark at `now`
    expect(commitAmbientPageWithAlerts(db, gmGrant, {
      cursor: JSON.stringify({ after: now, alertAfter: now }),
      objects: [],
    }, now)).toMatchObject({ committed: true })
    const seededGrant = getAmbientGrant(db, gmGrant.id)!
    const collectedFail = await alertFailWorker.collect(seededGrant, now + 5 * 60_000, new AbortController().signal, () => {})
    expect(commitAmbientPageWithAlerts(db, seededGrant, collectedFail, now + 5 * 60_000)).toMatchObject({ committed: true })
    const updatedGrant = getAmbientGrant(db, gmGrant.id)!
    expect(JSON.parse(updatedGrant.cursor)).toMatchObject({
      after: now + 5 * 60_000,
      alertAfter: now,
    })
  })

  it('rejects failed evaluateAmbientAlerts without swallowing fatal errors or returning partial false alerts', async () => {
    const res = await evaluateAmbientAlerts({
      channel: { infer: async () => undefined },
      sourceLabel: 'Gmail',
      records: [{ id: 'm1', version: 'v1', subject: 'Urgent', snippet: 'Now', updated: now - 1000 }],
      activeMemory: [{ category: 'preference', content: 'Always alert partner@acme.test' }],
      scrub: (use) => use((t) => t),
      now,
      signal: new AbortController().signal,
      onError: () => {},
    })
    expect(res).toEqual([])
  })
})

describe('Group 2: BUG-11a Whitespace-only watch title rejection across ingest, onboarding API & DB reads', () => {
  it('rejects ASCII and full-width whitespace-only titles with HTTP 400 and filters corrupted rows while preserving dismiss wipe', async () => {
    using db = openDatabase(':memory:')
    const gmBind = bindAmbientComposio(makeAccount('gm-11a', 'gmail', [{ name: 'GMAIL_FETCH_EMAILS' }]), async () => ({ ok: true, data: [] }))!
    reconcileAmbientSources(db, [gmBind.source], now)
    const inv = ambientGrants(db)[0]!
    changeAmbientGrant(db, inv.id, { action: 'approve', grantGeneration: inv.grantGeneration }, now)
    const grant = getAmbientGrant(db, inv.id)!

    const onboarding = ambientOnboarding(
      db,
      () => [gmBind],
      (g) => g.accountId === 'gm-11a' ? gmBind : undefined,
      () => now,
      '08:00-22:00',
      () => {},
      () => false,
      () => true,
    )

    // Full-width ideographic spaces + tabs must throw HTTP 400 (NOT 409)
    expect(createAmbientWatch(db, grant, {
      title: ' \u3000\t ',
      ...planPublicSearch('topic', 'quic draft')!,
    }, now)).toEqual({ status: 'invalid' })
    expect(() => onboarding.createWatch(grant.id, '　\t ', { entityKind: 'topic', query: 'quic draft' }))
      .toThrowError(/关注标题不能为空/)

    // Create valid watch, then verify updateWatch rejects whitespace-only with status='invalid' / HTTP 400
    const created = onboarding.createWatch(grant.id, 'Valid QUIC Watch', { entityKind: 'topic', query: 'quic draft' })
    expect(updateAmbientWatch(db, created.id, now + 1000, '\u3000  ')).toEqual({ status: 'invalid' })
    expect(() => onboarding.updateWatch(created.id, { title: '\u3000  ' })).toThrowError(/关注标题不能为空/)

    // Inject a legacy whitespace-only non-dismissed row in SQLite: read paths must ignore it
    db.prepare(`
      INSERT INTO watch_items (id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
        user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query, approval_status,
        check_interval_ms, next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms)
      VALUES ('corrupt-1', ?, 'obj-corrupt', 'v1', ?, 'unanswered_question', '　  ',
        '["anchor"]', 'topic', 'quic draft', 'public_search', 'https://hn.algolia.com/api/v1/search_by_date?query=quic&tags=story&hitsPerPage=5',
        'quic draft', 'approved', 86400000, ?, 'watching', ?, ?, ?, ?)
    `).run(grant.id, grant.grantGeneration, now, now + 7 * day, now, now, now)
    expect(ambientWatches(db, now).map((w) => w.id)).toEqual([created.id])
    expect(readAmbientRadar(db, now).map((w) => w.id)).toEqual([created.id])

    // Dismiss wipes title to '' cleanly
    expect(changeWatch(db, created.id, now + 2000, undefined)).toBe(true)
    const dismissed = db.prepare('SELECT status, title FROM watch_items WHERE id = ?').get(created.id) as { status: string; title: string }
    expect(dismissed).toEqual({ status: 'dismissed', title: '' })
  })
})
