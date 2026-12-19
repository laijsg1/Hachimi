import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  computePrelabelDisagreementScore,
  loadScrubbedAndBuildCalibrationQueue,
  sliceConversationReplayIntoEpisodes,
  sliceScrubbedConversations,
} from '../src/core/chat-dream-inner-slicer.ts'
import type { ChatDreamCalibrationItem, PrelabelProposal } from '../src/core/chat-dream-inner-slicer.ts'
import { createChatDreamLabelServer } from '../src/core/chat-dream-label-ui.ts'
import type { CandidatesScrubbedFile, ScrubbedCandidate } from '../src/core/inner-scrub-privacy.ts'

let workRoot = ''

beforeEach(async () => {
  workRoot = await mkdtemp(join(tmpdir(), 'hachimi-chat-dream-test-'))
})

afterEach(async () => {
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

function makeProposal(
  model: string,
  category: PrelabelProposal['category'],
  overrides: Partial<PrelabelProposal> = {},
): PrelabelProposal {
  return {
    model,
    category,
    memories: overrides.memories ?? (category === 'both' || category === 'memory_only'
      ? [{ interest: '关注端侧本地推理引擎演进' }]
      : []),
    radars: overrides.radars ?? (category === 'both' || category === 'radar_only'
      ? [{ title: 'MLX 推理更新', queries: ['mlx-lm release'], interruptCriteria: '发布重要版本' }]
      : []),
    reason: overrides.reason ?? `${model} reasoning for ${category}`,
    confidence: overrides.confidence ?? 'high',
  }
}

test('slices conversation_replay by >=6h gap, day change, and session change while ignoring external_batch', async () => {
  const replay: ScrubbedCandidate = {
    candidateId: 'conv-multi-1',
    kind: 'conversation_replay',
    batchId: 'sess-alpha',
    createdAt: '2026-04-01T08:00:00Z',
    contentHash: 'a'.repeat(64),
    pseudonyms: ['Alex Lin'],
    painPointTags: [],
    activeMemory: [
      { id: 'mem-1', category: 'preference', factKey: 'summary_style', content: 'Prefer concise bullets' },
    ],
    turns: [
      { role: 'user', timestamp: '2026-04-01T08:00:00Z', text: '今天看看 mlx-lm 的量化推理性能' },
      { role: 'tool', timestamp: '2026-04-01T08:00:10Z', text: 'RAW_TOOL_STDOUT_SHOULD_NOT_APPEAR' },
      { role: 'assistant', timestamp: '2026-04-01T08:00:20Z', text: '当前 MLX 4-bit 在 M4 Max 上表现稳定。' },
      // 3 hours later same day -> same episode
      { role: 'user', timestamp: '2026-04-01T11:00:00Z', text: '顺便对比一下 llama.cpp Metal 后端' },
      // 7 hours later same day (>=6h) -> new episode
      { role: 'user', timestamp: '2026-04-01T18:30:00Z', text: '晚上又测了一下 GGUF 量化精度损失' },
      { role: 'assistant', timestamp: '2026-04-01T18:31:00Z', text: 'Q4_K_M 在代码补全场景下损失较小。' },
      // Next day only 4 hours later -> calendar day changed -> new episode
      { role: 'user', timestamp: '2026-04-02T01:00:00Z', text: '第二天凌晨再看下发布节奏' },
    ],
  }

  const externalBatch: ScrubbedCandidate = {
    candidateId: 'ext-ignored-1',
    kind: 'external_batch',
    batchId: 'ext-batch',
    createdAt: '2026-04-01T09:00:00Z',
    contentHash: 'b'.repeat(64),
    pseudonyms: [],
    records: [],
    promoRecordIds: [],
  }

  const episodes = sliceConversationReplayIntoEpisodes({
    candidateId: 'sess-split',
    batchId: 'sess-alpha',
    createdAt: '2026-04-01T08:00:00Z',
    turns: [
      { role: 'user', timestamp: '2026-04-01T08:00:00Z', sessionLabel: 'session-1', text: '第一段会话' },
      { role: 'user', timestamp: '2026-04-01T08:10:00Z', sessionLabel: 'session-2', text: '第二段不同会话' },
    ],
  })
  expect(episodes).toHaveLength(2)
  expect(episodes[0]!.sessionLabel).toBe('session-1')
  expect(episodes[1]!.sessionLabel).toBe('session-2')

  const scrubbedPath = join(workRoot, 'candidates.scrubbed.json')
  const queuePath = join(workRoot, 'chat-dream-calibration-queue.json')
  const scrubbedFile: CandidatesScrubbedFile = {
    version: 1,
    updatedAt: '2026-04-02T02:00:00Z',
    candidates: [replay, externalBatch],
  }
  await writeFile(scrubbedPath, JSON.stringify(scrubbedFile, null, 2), 'utf8')

  const syntheticCases: ChatDreamCalibrationItem[] = Array.from({ length: 6 }, (_, i) => ({
    itemId: `dev-syn-${i + 1}`,
    source: 'dev_synthetic',
    title: `边界对照样本 ${i + 1}`,
    scenarioTag: i % 2 === 0 ? 'ephemeral_vs_durable' : 'memory_vs_radar',
    episodes: [
      {
        episodeKey: `dev-syn-${i + 1}-ep1`,
        sessionLabel: 'synthetic',
        date: '2026-04-03',
        turns: [{ messageRef: `dev-${i + 1}#t0`, timestamp: '2026-04-03T10:00:00Z', user: `测试问题 ${i + 1}` }],
      },
    ],
    modelPrelabels: {
      neon: makeProposal('neon', i === 0 ? 'both' : 'memory_only'),
      opus: makeProposal('opus', i === 0 ? 'ignore' : 'memory_only'),
    },
  }))

  const queue = await loadScrubbedAndBuildCalibrationQueue({
    scrubbedPath,
    outputPath: queuePath,
    syntheticDevCases: syntheticCases,
    prelabelsByItemId: {
      'conv-multi-1': {
        neon: makeProposal('neon', 'both'),
        opus: makeProposal('opus', 'memory_only'),
      },
    },
  })

  expect((await stat(queuePath)).mode & 0o777).toBe(0o600)
  // external_batch was ignored; 1 replay + 6 synthetic = 7 items
  expect(queue.items).toHaveLength(7)

  const innerItem = queue.items.find((it) => it.itemId === 'conv-multi-1')!
  expect(innerItem.source).toBe('inner')
  expect(innerItem.episodes).toHaveLength(3)
  expect(innerItem.episodes[0]!.turns).toHaveLength(2)
  expect(innerItem.episodes[0]!.turns[0]!.assistantExcerpt).toContain('MLX 4-bit')
  expect(innerItem.episodes[0]!.turns[0]!.assistantExcerpt).not.toContain('RAW_TOOL_STDOUT_SHOULD_NOT_APPEAR')
  expect(innerItem.episodes[1]!.date).toBe('2026-04-01')
  expect(innerItem.episodes[2]!.date).toBe('2026-04-02')
  expect(innerItem.existingContext?.activeMemories?.[0]?.factKey).toBe('summary_style')

  // Highest disagreement item (both vs ignore = higher than both vs memory_only) ranks first
  expect(queue.items[0]!.itemId).toBe('dev-syn-1')
  expect(queue.items[1]!.itemId).toBe('conv-multi-1')
  expect(computePrelabelDisagreementScore({
    neon: makeProposal('neon', 'both'),
    opus: makeProposal('opus', 'ignore'),
  })).toBeGreaterThan(computePrelabelDisagreementScore({
    neon: makeProposal('neon', 'both'),
    opus: makeProposal('opus', 'memory_only'),
  }))

  // Balanced 12-16 selection test
  const extraReplays: ScrubbedCandidate[] = Array.from({ length: 14 }, (_, idx) => ({
    candidateId: `conv-extra-${idx + 1}`,
    kind: 'conversation_replay',
    batchId: `sess-${idx + 1}`,
    createdAt: '2026-04-04T09:00:00Z',
    contentHash: 'c'.repeat(64),
    pseudonyms: [],
    painPointTags: [],
    activeMemory: [],
    turns: [{ role: 'user', timestamp: '2026-04-04T09:00:00Z', text: `日常话题 ${idx + 1}` }],
  }))
  const curated14 = sliceScrubbedConversations({
    candidates: [replay, ...extraReplays],
    syntheticDevCases: syntheticCases,
    targetCount: 14,
    minSyntheticCount: 4,
  })
  expect(curated14).toHaveLength(14)
  expect(curated14.filter((item) => item.source === 'dev_synthetic').length).toBeGreaterThanOrEqual(4)
})

test('createChatDreamLabelServer shows modelPrelabels immediately, supports 1-click verdicts, atomic save, reload recovery, and export', async () => {
  const queuePath = join(workRoot, 'queue.json')
  const statePath = join(workRoot, 'state.json')

  const items: ChatDreamCalibrationItem[] = [
    {
      itemId: 'item-cal-1',
      source: 'inner',
      title: '端侧模型与 MLX 持续跟踪',
      episodes: [
        {
          episodeKey: 'item-cal-1-ep1',
          sessionLabel: 'sess-1',
          date: '2026-04-01',
          turns: [
            { messageRef: 'item-cal-1#t0', timestamp: '2026-04-01T10:00:00Z', user: '帮我关注 mlx-lm 和 llama.cpp 最近的变化', assistantExcerpt: '好的，最近 MLX 更新了量化内核。' },
          ],
        },
      ],
      modelPrelabels: {
        neon: makeProposal('neon', 'memory_only', { reason: 'Neon thinks durable memory only' }),
        opus: makeProposal('opus', 'both', { reason: 'Opus thinks both memory and radar' }),
      },
      disagreementScore: 52,
    },
    {
      itemId: 'item-cal-2',
      source: 'dev_synthetic',
      title: '一次性故障排查噪音',
      episodes: [
        {
          episodeKey: 'item-cal-2-ep1',
          sessionLabel: 'synthetic',
          date: '2026-04-02',
          turns: [
            { messageRef: 'item-cal-2#t0', timestamp: '2026-04-02T14:00:00Z', user: '顺手问下 docker compose 报错 137 是什么' },
          ],
        },
      ],
      modelPrelabels: {
        neon: makeProposal('neon', 'ignore'),
        opus: makeProposal('opus', 'ignore'),
      },
      disagreementScore: 0,
    },
    {
      itemId: 'item-cal-3',
      source: 'dev_synthetic',
      title: '微调自定义样本',
      episodes: [
        {
          episodeKey: 'item-cal-3-ep1',
          sessionLabel: 'synthetic',
          date: '2026-04-03',
          turns: [
            { messageRef: 'item-cal-3#t0', timestamp: '2026-04-03T09:00:00Z', user: '我在做 Rust 异步运行时研究' },
          ],
        },
      ],
      modelPrelabels: {
        neon: makeProposal('neon', 'memory_only'),
        opus: makeProposal('opus', 'memory_only'),
      },
      disagreementScore: 0,
    },
  ]

  await writeFile(queuePath, JSON.stringify({ version: 1, createdAt: '2026-04-03T00:00:00Z', items }, null, 2))

  const ui = await createChatDreamLabelServer({ queuePath, statePath, port: 0 })
  try {
    const hostHeader = `127.0.0.1:${ui.port}`
    const authedHeaders = {
      host: hostHeader,
      'content-type': 'application/json',
      'x-csrf-token': ui.csrfToken,
    }

    // Security checks: bad Host & missing CSRF
    const badHost = await sendRawHttp(ui.port, { path: '/api/state', headers: { host: 'evil.example:80' } })
    expect(badHost.status).toBe(403)
    const noCsrf = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/rubric',
      headers: { host: hostHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ rubricNotes: 'blocked' }),
    })
    expect(noCsrf.status).toBe(403)

    // GET / and /app.js
    const htmlRes = await sendRawHttp(ui.port, { path: '/', headers: { host: hostHeader } })
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.body).toContain('Chat Dream')
    expect(htmlRes.body).toContain(ui.csrfToken)
    expect(htmlRes.body).toContain('id="sidebarBackdrop"')
    expect(htmlRes.body).toContain('id="closeSidebarBtn"')
    expect(htmlRes.body).toContain('id="themeBtn"')
    expect(htmlRes.body).toContain('--accent-solid: #2563eb')
    const jsRes = await sendRawHttp(ui.port, { path: '/app.js', headers: { host: hostHeader } })
    expect(jsRes.status).toBe(200)
    expect(jsRes.body).toContain('accept_opus')
    expect(jsRes.body).toContain('data-theme')
    expect(() => new Script(jsRes.body)).not.toThrow()

    // Initial GET /api/state MUST return modelPrelabels & disagreementScore immediately (no blind gating)
    const initialStateRes = await sendRawHttp(ui.port, { path: '/api/state', headers: { host: hostHeader } })
    expect(initialStateRes.status).toBe(200)
    const initialState = JSON.parse(initialStateRes.body) as {
      items: (ChatDreamCalibrationItem & { revealed: boolean; hasModelPrelabels: boolean })[]
      progress: { total: number; labeled: number; pending: number; revealed: number }
    }
    expect(initialState.items).toHaveLength(3)
    expect(initialState.items[0]!.revealed).toBe(true)
    expect(initialState.items[0]!.hasModelPrelabels).toBe(true)
    expect(initialState.items[0]!.modelPrelabels?.opus?.category).toBe('both')
    expect(initialState.items[0]!.modelPrelabels?.neon?.category).toBe('memory_only')
    expect(initialState.items[0]!.disagreementScore).toBe(52)
    expect(initialState.progress).toEqual({ total: 3, labeled: 0, uncertain: 0, pending: 3, revealed: 3 })

    // 1-click verdict: accept_opus (server derives finalJudgment cleanly or accepts client judgment)
    const opusRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/label/item-cal-1',
      headers: authedHeaders,
      body: JSON.stringify({ verdict: 'accept_opus' }),
    })
    expect(opusRes.status).toBe(200)
    const opusData = JSON.parse(opusRes.body) as {
      ok: boolean
      label: { verdict?: string; finalJudgment: { category: string; adoptedFrom?: string } }
      progress: { labeled: number }
    }
    expect(opusData.ok).toBe(true)
    expect(opusData.label.verdict).toBe('accept_opus')
    expect(opusData.label.finalJudgment.category).toBe('both')
    expect(opusData.label.finalJudgment.adoptedFrom).toBe('opus')
    expect(opusData.progress.labeled).toBe(1)

    // Switch verdict on item-cal-1 to accept_neon
    const neonRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/label/item-cal-1',
      headers: authedHeaders,
      body: JSON.stringify({ verdict: 'accept_neon' }),
    })
    expect(neonRes.status).toBe(200)
    const neonData = JSON.parse(neonRes.body) as {
      label: { verdict?: string; finalJudgment: { category: string; adoptedFrom?: string } }
    }
    expect(neonData.label.verdict).toBe('accept_neon')
    expect(neonData.label.finalJudgment.category).toBe('memory_only')
    expect(neonData.label.finalJudgment.adoptedFrom).toBe('neon')

    // 1-click reject_ignore on item-cal-2
    const rejectRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/label/item-cal-2',
      headers: authedHeaders,
      body: JSON.stringify({ verdict: 'reject_ignore' }),
    })
    expect(rejectRes.status).toBe(200)
    const rejectData = JSON.parse(rejectRes.body) as {
      label: { verdict?: string; finalJudgment: { category: string; memories: unknown[]; radars: unknown[] } }
    }
    expect(rejectData.label.verdict).toBe('reject_ignore')
    expect(rejectData.label.finalJudgment.category).toBe('ignore')
    expect(rejectData.label.finalJudgment.memories).toEqual([])
    expect(rejectData.label.finalJudgment.radars).toEqual([])

    // Edited verdict on item-cal-3
    const editedRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/label/item-cal-3',
      headers: authedHeaders,
      body: JSON.stringify({
        verdict: 'edited',
        finalJudgment: {
          category: 'both',
          memories: [{ interest: '深入研究 Rust 异步运行时（Tokio/smol）' }],
          radars: [{ title: 'Tokio 重大版本更新', queries: ['tokio release'], interruptCriteria: '新版本发布' }],
          adoptedFrom: 'mixed',
        },
      }),
    })
    expect(editedRes.status).toBe(200)

    // Backward-compat /api/reveal still responds cleanly
    const reveal2Res = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/reveal/item-cal-2',
      headers: authedHeaders,
      body: '{}',
    })
    expect(reveal2Res.status).toBe(200)

    const rubricRes = await sendRawHttp(ui.port, {
      method: 'POST',
      path: '/api/rubric',
      headers: authedHeaders,
      body: JSON.stringify({ rubricNotes: '一次性排错一律不存记忆也不建雷达' }),
    })
    expect(rubricRes.status).toBe(200)

    // File permissions 0600
    expect((await stat(statePath)).mode & 0o777).toBe(0o600)

    // Export check
    const exportRes = await sendRawHttp(ui.port, { path: '/api/export', headers: { host: hostHeader } })
    expect(exportRes.status).toBe(200)
    const exportData = JSON.parse(exportRes.body) as {
      rubricNotes: string
      categoryBreakdown: Record<string, number>
      verdictBreakdown: Record<string, number>
    }
    expect(exportData.rubricNotes).toBe('一次性排错一律不存记忆也不建雷达')
    expect(exportData.categoryBreakdown.memory_only).toBe(1)
    expect(exportData.categoryBreakdown.ignore).toBe(1)
    expect(exportData.categoryBreakdown.both).toBe(1)
    expect(exportData.verdictBreakdown).toEqual({ accept_neon: 1, reject_ignore: 1, edited: 1 })
  } finally {
    await ui.close()
  }

  // Reload recovery on fresh server instance
  const uiReloaded = await createChatDreamLabelServer({ queuePath, statePath, port: 0 })
  try {
    const stateRes = await sendRawHttp(uiReloaded.port, {
      path: '/api/state',
      headers: { host: `127.0.0.1:${uiReloaded.port}` },
    })
    const reloaded = JSON.parse(stateRes.body) as {
      items: (ChatDreamCalibrationItem & { revealed: boolean })[]
      rubricNotes: string
      labels: Record<string, { verdict?: string; finalJudgment: { category: string } }>
    }
    expect(reloaded.rubricNotes).toBe('一次性排错一律不存记忆也不建雷达')
    expect(reloaded.labels['item-cal-1']?.verdict).toBe('accept_neon')
    expect(reloaded.labels['item-cal-1']?.finalJudgment.category).toBe('memory_only')
    expect(reloaded.labels['item-cal-2']?.verdict).toBe('reject_ignore')
    expect(reloaded.labels['item-cal-3']?.verdict).toBe('edited')
    expect(reloaded.items.every((it) => it.revealed)).toBe(true)
  } finally {
    await uiReloaded.close()
  }
})

test('static isolation: slicer, label UI, and CLI never reference forbidden staging or holdout paths', async () => {
  const files = [
    fileURLToPath(new URL('../src/core/chat-dream-inner-slicer.ts', import.meta.url)),
    fileURLToPath(new URL('../src/core/chat-dream-label-ui.ts', import.meta.url)),
    fileURLToPath(new URL('../src/chat-dream-label-server.ts', import.meta.url)),
  ]
  const forbiddenPatterns = [
    ['raw', 'staging'].join('-'),
    ['inner', 'holdout'].join('-'),
    ['datasets', 'holdout'].join('/'),
  ]

  for (const filePath of files) {
    const content = await readFile(filePath, 'utf8')
    for (const pattern of forbiddenPatterns) {
      expect(content).not.toContain(pattern)
    }
  }
})
