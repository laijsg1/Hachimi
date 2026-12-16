import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  chatDreamCalibrationQueueFileSchema,
  chatDreamCategorySchema,
  chatDreamMemoryEntrySchema,
  chatDreamRadarEntrySchema,
} from './chat-dream-inner-slicer.ts'
import type { ChatDreamCalibrationItem, ChatDreamCategory } from './chat-dream-inner-slicer.ts'
import { defaultInnerDir, ensureOutsideRepoDir } from './inner-scrub-privacy.ts'
import { putJSON } from './storage.ts'

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ')

const MAX_BODY_BYTES = 2 * 1024 * 1024

export const chatDreamVerdictSchema = z.enum([
  'accept_opus',
  'accept_neon',
  'accept_consensus',
  'reject_ignore',
  'edited',
])

export const chatDreamJudgmentSchema = z.strictObject({
  category: chatDreamCategorySchema,
  memories: z.array(chatDreamMemoryEntrySchema).default([]),
  radars: z.array(chatDreamRadarEntrySchema).default([]),
  interruptNotes: z.string().trim().max(1000).optional(),
  acceptableAlternatives: z.array(chatDreamCategorySchema).optional(),
  notes: z.string().trim().max(2000).optional(),
  adoptedFrom: z.enum(['self', 'neon', 'opus', 'mixed']).optional(),
})

export const chatDreamItemLabelSchema = z.strictObject({
  itemId: z.string().min(1),
  status: z.enum(['labeled', 'uncertain']),
  verdict: chatDreamVerdictSchema.optional(),
  initialJudgment: chatDreamJudgmentSchema,
  finalJudgment: chatDreamJudgmentSchema,
  revealedModelsAtMs: z.number().int().nonnegative().optional(),
  updatedAtMs: z.number().int().nonnegative(),
})

export const chatDreamLabelingStateFileSchema = z.strictObject({
  version: z.literal(1),
  updatedAtMs: z.number().int().nonnegative(),
  rubricNotes: z.string().default(''),
  revealed: z.record(z.string(), z.number().int().nonnegative()).default({}),
  labels: z.record(z.string(), chatDreamItemLabelSchema).default({}),
})

const saveLabelBodySchema = z.strictObject({
  verdict: chatDreamVerdictSchema.optional(),
  initialJudgment: chatDreamJudgmentSchema.optional(),
  finalJudgment: chatDreamJudgmentSchema.optional(),
  revealModels: z.boolean().optional(),
  revealedModelsAtMs: z.number().int().nonnegative().optional(),
})

const rubricBodySchema = z.strictObject({
  rubricNotes: z.string().max(8000),
})

export type ChatDreamVerdict = z.infer<typeof chatDreamVerdictSchema>
export type ChatDreamJudgment = z.infer<typeof chatDreamJudgmentSchema>
export type ChatDreamItemLabel = z.infer<typeof chatDreamItemLabelSchema>
export type ChatDreamLabelingStateFile = z.infer<typeof chatDreamLabelingStateFileSchema>

export type ChatDreamClientItem = ChatDreamCalibrationItem & {
  revealed: boolean
  hasModelPrelabels: boolean
}

export type ChatDreamLabelProgress = {
  total: number
  labeled: number
  uncertain: number
  pending: number
  revealed: number
}

export type ChatDreamLabelServer = {
  server: Server; url: string; port: number; csrfToken: string; queuePath: string; statePath: string; close: () => Promise<void>
}

function setSecurityHeaders(res: ServerResponse) {
  res.setHeader('Content-Security-Policy', CSP_HEADER); res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store')
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  setSecurityHeaders(res); res.statusCode = status; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(payload))
}

function sendText(res: ServerResponse, status: number, contentType: string, body: string) {
  setSecurityHeaders(res); res.statusCode = status; res.setHeader('Content-Type', contentType); res.end(body)
}

function constantTimeMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8'); const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length; if (size > MAX_BODY_BYTES) throw new Error('Request body too large'); chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : {}
}

async function loadQueueOrEmpty(queuePath: string): Promise<ChatDreamCalibrationItem[]> {
  try {
    const raw = JSON.parse(await readFile(queuePath, 'utf8'))
    return Array.isArray(raw)
      ? z.array(chatDreamCalibrationQueueFileSchema.shape.items.element).parse(raw)
      : chatDreamCalibrationQueueFileSchema.parse(raw).items
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

async function loadStateOrDefault(statePath: string): Promise<ChatDreamLabelingStateFile> {
  try {
    return chatDreamLabelingStateFileSchema.parse(JSON.parse(await readFile(statePath, 'utf8')))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { version: 1, updatedAtMs: Date.now(), rubricNotes: '', revealed: {}, labels: {} }
    }
    throw error
  }
}

function projectClientItem(item: ChatDreamCalibrationItem): ChatDreamClientItem {
  const hasModelPrelabels = Boolean(item.modelPrelabels?.neon || item.modelPrelabels?.opus)
  return { ...item, revealed: true, hasModelPrelabels }
}

function deriveJudgmentFromVerdict(
  verdict: ChatDreamVerdict | undefined,
  item: ChatDreamCalibrationItem,
): ChatDreamJudgment | undefined {
  if (!verdict || verdict === 'edited') return undefined
  if (verdict === 'reject_ignore') return { category: 'ignore', memories: [], radars: [], adoptedFrom: 'self' }
  const prop = verdict === 'accept_neon'
    ? (item.modelPrelabels?.neon ?? item.modelPrelabels?.opus)
    : (item.modelPrelabels?.opus ?? item.modelPrelabels?.neon)
  if (!prop) return undefined
  return {
    category: prop.category,
    memories: prop.memories.map((m) => ({ ...m })),
    radars: prop.radars.map((r) => ({ ...r, queries: [...r.queries] })),
    adoptedFrom: verdict === 'accept_neon' ? 'neon' : 'opus',
  }
}

function computeProgress(
  items: readonly ChatDreamCalibrationItem[],
  state: ChatDreamLabelingStateFile,
): ChatDreamLabelProgress {
  let labeled = 0
  let uncertain = 0
  for (const item of items) {
    const label = state.labels[item.itemId]
    if (label?.status === 'labeled') labeled++
    else if (label?.status === 'uncertain') uncertain++
  }
  return {
    total: items.length,
    labeled,
    uncertain,
    pending: Math.max(0, items.length - labeled - uncertain),
    revealed: items.length,
  }
}

function buildExportPayload(items: readonly ChatDreamCalibrationItem[], state: ChatDreamLabelingStateFile) {
  const progress = computeProgress(items, state)
  const categoryBreakdown: Record<ChatDreamCategory, number> = { both: 0, memory_only: 0, radar_only: 0, ignore: 0, uncertain: 0 }
  const adoptedFromBreakdown: Record<string, number> = {}
  const verdictBreakdown: Record<string, number> = {}
  let anchorShiftCount = 0
  for (const label of Object.values(state.labels)) {
    categoryBreakdown[label.finalJudgment.category]++
    const adopted = label.finalJudgment.adoptedFrom ?? 'self'
    adoptedFromBreakdown[adopted] = (adoptedFromBreakdown[adopted] ?? 0) + 1
    const v = label.verdict ?? 'edited'
    verdictBreakdown[v] = (verdictBreakdown[v] ?? 0) + 1
    if (label.initialJudgment.category !== label.finalJudgment.category) anchorShiftCount++
  }
  return {
    exportedAt: new Date().toISOString(),
    progress,
    anchorShiftCount,
    categoryBreakdown,
    adoptedFromBreakdown,
    verdictBreakdown,
    rubricNotes: state.rubricNotes,
    labels: state.labels,
    itemsSummary: items.map((item) => {
      const label = state.labels[item.itemId]
      return {
        itemId: item.itemId, source: item.source, title: item.title, episodeCount: item.episodes.length,
        disagreementScore: item.disagreementScore ?? 0, status: label?.status ?? 'pending',
        verdict: label?.verdict ?? null,
        initialCategory: label?.initialJudgment.category ?? null, finalCategory: label?.finalJudgment.category ?? null,
      }
    }),
  }
}

export async function createChatDreamLabelServer(options: {
  queuePath?: string
  statePath?: string
  port?: number
} = {}): Promise<ChatDreamLabelServer> {
  const defaultDir = defaultInnerDir()
  const queuePath = options.queuePath ?? join(defaultDir, 'chat-dream-calibration-queue.json')
  const statePath = options.statePath ?? join(defaultDir, 'chat-dream-labeling-state.json')
  await ensureOutsideRepoDir(dirname(queuePath))
  await ensureOutsideRepoDir(dirname(statePath))

  const requestedPort = options.port ?? 0
  const csrfToken = randomBytes(24).toString('hex')
  let actualPort = requestedPort
  let mutationChain: Promise<void> = Promise.resolve()

  const enqueueMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = mutationChain.then(fn, fn)
    mutationChain = run.then(() => undefined, () => undefined)
    return run
  }

  const htmlShell = buildHtmlShell(csrfToken)
  const clientScript = buildClientScript()

  const server = createServer(async (req, res) => {
    try {
      const expectedHost = `127.0.0.1:${actualPort}`
      if (req.headers.host !== expectedHost) {
        sendJson(res, 403, { error: 'Forbidden: invalid Host header' })
        return
      }
      const expectedOrigin = `http://${expectedHost}`
      if (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) {
        sendJson(res, 403, { error: 'Forbidden: invalid Origin header' })
        return
      }
      if (
        req.headers.referer !== undefined
        && req.headers.referer !== expectedOrigin
        && !req.headers.referer.startsWith(expectedOrigin + '/')
      ) {
        sendJson(res, 403, { error: 'Forbidden: invalid Referer header' })
        return
      }

      const urlPath = new URL(req.url ?? '/', expectedOrigin).pathname
      const method = (req.method ?? 'GET').toUpperCase()

      if (method === 'POST' || method === 'PUT') {
        const provided = req.headers['x-csrf-token']
        if (typeof provided !== 'string' || !constantTimeMatch(provided, csrfToken)) {
          sendJson(res, 403, { error: 'Forbidden: invalid CSRF token' })
          return
        }
      }

      if (method === 'GET' && urlPath === '/') { sendText(res, 200, 'text/html; charset=utf-8', htmlShell); return }
      if (method === 'GET' && urlPath === '/app.js') { sendText(res, 200, 'application/javascript; charset=utf-8', clientScript); return }
      if (method === 'GET' && urlPath === '/api/state') {
        const [items, state] = await Promise.all([loadQueueOrEmpty(queuePath), loadStateOrDefault(statePath)])
        sendJson(res, 200, {
          items: items.map((item) => projectClientItem(item)),
          labels: state.labels, rubricNotes: state.rubricNotes, progress: computeProgress(items, state),
        })
        return
      }
      if (method === 'GET' && urlPath === '/api/export') {
        const [items, state] = await Promise.all([loadQueueOrEmpty(queuePath), loadStateOrDefault(statePath)])
        sendJson(res, 200, buildExportPayload(items, state)); return
      }
      if (method === 'POST' && urlPath === '/api/rubric') {
        const body = rubricBodySchema.parse(await readJsonBody(req))
        const updatedAtMs = await enqueueMutation(async () => {
          const state = await loadStateOrDefault(statePath)
          state.rubricNotes = body.rubricNotes; state.updatedAtMs = Date.now()
          await putJSON(statePath, state); return state.updatedAtMs
        })
        sendJson(res, 200, { ok: true, rubricNotes: body.rubricNotes, updatedAtMs }); return
      }

      const revealMatch = /^\/api\/reveal\/([^/]+)$/u.exec(urlPath)
      if (method === 'POST' && revealMatch?.[1]) {
        const itemId = decodeURIComponent(revealMatch[1])
        const result = await enqueueMutation(async () => {
          const [items, state] = await Promise.all([loadQueueOrEmpty(queuePath), loadStateOrDefault(statePath)])
          const item = items.find((entry) => entry.itemId === itemId)
          if (!item) return null
          const now = Date.now()
          const revealedAt = state.revealed[itemId] ?? state.labels[itemId]?.revealedModelsAtMs ?? now
          state.revealed[itemId] = revealedAt
          if (state.labels[itemId] && state.labels[itemId].revealedModelsAtMs === undefined) state.labels[itemId].revealedModelsAtMs = revealedAt
          state.updatedAtMs = now
          await putJSON(statePath, state)
          return { ok: true, itemId, revealedModelsAtMs: revealedAt, modelPrelabels: item.modelPrelabels ?? null, disagreementScore: item.disagreementScore ?? 0, progress: computeProgress(items, state) }
        })
        if (!result) { sendJson(res, 404, { error: `Unknown itemId: ${itemId}` }); return }
        sendJson(res, 200, result); return
      }

      const labelMatch = /^\/api\/label\/([^/]+)$/u.exec(urlPath)
      if (method === 'POST' && labelMatch?.[1]) {
        const itemId = decodeURIComponent(labelMatch[1])
        const body = saveLabelBodySchema.parse(await readJsonBody(req))
        const result = await enqueueMutation(async () => {
          const [items, state] = await Promise.all([loadQueueOrEmpty(queuePath), loadStateOrDefault(statePath)])
          const item = items.find((entry) => entry.itemId === itemId)
          if (!item) return null
          const derivedJudgment = deriveJudgmentFromVerdict(body.verdict, item)
          const fallbackJudgment = body.finalJudgment ?? body.initialJudgment ?? derivedJudgment
          if (!fallbackJudgment) return { badRequest: 'finalJudgment or valid verdict is required' as const }
          const existing = state.labels[itemId]
          const now = Date.now()
          const initialJudgment = body.initialJudgment ?? existing?.initialJudgment ?? fallbackJudgment
          const finalJudgment = body.finalJudgment ?? derivedJudgment ?? body.initialJudgment ?? existing?.finalJudgment ?? fallbackJudgment
          const revealedModelsAtMs = body.revealedModelsAtMs ?? existing?.revealedModelsAtMs ?? state.revealed[itemId] ?? now
          state.revealed[itemId] = revealedModelsAtMs
          const savedLabel: ChatDreamItemLabel = {
            itemId, status: finalJudgment.category === 'uncertain' ? 'uncertain' : 'labeled',
            ...(body.verdict ? { verdict: body.verdict } : {}),
            initialJudgment, finalJudgment, revealedModelsAtMs, updatedAtMs: now,
          }
          state.labels[itemId] = savedLabel; state.updatedAtMs = now
          await putJSON(statePath, state)
          return { ok: true, label: savedLabel, item: projectClientItem(item), progress: computeProgress(items, state) }
        })
        if (!result) { sendJson(res, 404, { error: `Unknown itemId: ${itemId}` }); return }
        if ('badRequest' in result) { sendJson(res, 400, { error: result.badRequest }); return }
        sendJson(res, 200, result); return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error'
      sendJson(res, 400, { error: message })
    }
  })

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady)
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', rejectReady)
      const addr = server.address() as AddressInfo | null
      if (!addr) { rejectReady(new Error('Failed to bind chat-dream label server')); return }
      actualPort = addr.port; resolveReady()
    })
  })

  return {
    server, url: `http://127.0.0.1:${actualPort}`, port: actualPort, csrfToken, queuePath, statePath,
    close: () => new Promise<void>((resolveClose, rejectClose) => { server.close((err) => (err ? rejectClose(err) : resolveClose())) }),
  }
}

function buildHtmlShell(csrfToken: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="csrf-token" content="${csrfToken}"><title>Chat Dream &amp; Radar 校准台</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f8fb; --panel: #ffffff; --panel-soft: #f0f4f9; --border: #dfe6ef; --border-strong: #c6d2e1;
      --text: #15202e; --text-soft: #435368; --muted: #6f7f94; --accent: #2563eb; --accent-solid: #2563eb; --accent-soft: rgba(37, 99, 235, 0.1);
      --green: #059669; --green-soft: rgba(5, 150, 105, 0.11); --amber: #d97706; --amber-soft: rgba(217, 119, 6, 0.12);
      --purple: #7c3aed; --purple-soft: rgba(124, 58, 237, 0.1); --user-bg: #eef4ff; --user-border: #c9dcff;
      --shadow: 0 8px 28px rgba(15, 23, 42, 0.08); --radius: 12px; --radius-sm: 8px;
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #0b1017; --panel: #121924; --panel-soft: #182230; --border: #253244; --border-strong: #374961;
        --text: #e7eef7; --text-soft: #bcc9d8; --muted: #8b9cb2; --accent: #60a5fa; --accent-solid: #2563eb; --accent-soft: rgba(59, 130, 246, 0.16);
        --green: #34d399; --green-soft: rgba(16, 185, 129, 0.16); --amber: #fbbf24; --amber-soft: rgba(245, 158, 11, 0.16);
        --purple: #a78bfa; --purple-soft: rgba(167, 139, 250, 0.15); --user-bg: #15243b; --user-border: #26426b;
        --shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
      }
    }
    :root[data-theme="dark"] {
      color-scheme: dark; --bg: #0b1017; --panel: #121924; --panel-soft: #182230; --border: #253244; --border-strong: #374961;
      --text: #e7eef7; --text-soft: #bcc9d8; --muted: #8b9cb2; --accent: #60a5fa; --accent-solid: #2563eb; --accent-soft: rgba(59, 130, 246, 0.16);
      --green: #34d399; --green-soft: rgba(16, 185, 129, 0.16); --amber: #fbbf24; --amber-soft: rgba(245, 158, 11, 0.16);
      --purple: #a78bfa; --purple-soft: rgba(167, 139, 250, 0.15); --user-bg: #15243b; --user-border: #26426b;
      --shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
    }
    :root[data-theme="light"] { color-scheme: light; }
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; }
    body { display: flex; flex-direction: column; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; font-size: 14px; line-height: 1.55; }
    header.topbar { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 18px; background: var(--panel); border-bottom: 1px solid var(--border); }
    .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .topbar h1 { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
    .pill { display: inline-flex; align-items: center; gap: 5px; padding: 3px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--border); background: var(--panel-soft); color: var(--text-soft); white-space: nowrap; }
    .pill.ok { border-color: var(--green); color: var(--green); background: var(--green-soft); }
    .pill.warn { border-color: var(--amber); color: var(--amber); background: var(--amber-soft); }
    .pill.accent { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
    .pill.purple { border-color: var(--purple); color: var(--purple); background: var(--purple-soft); }
    button, input, textarea { font: inherit; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 6px 12px; }
    button { cursor: pointer; transition: border-color 0.14s, background 0.14s; background: var(--panel-soft); }
    button:hover:not(:disabled) { border-color: var(--border-strong); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary { background: var(--accent-solid); border-color: var(--accent-solid); color: #fff; font-weight: 600; }
    button.secondary-primary { background: var(--panel); border: 1.5px solid var(--accent); color: var(--accent); font-weight: 600; }
    button.ghost { background: transparent; }
    button.sm { padding: 4px 9px; font-size: 12px; }
    input:focus, textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
    .layout { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: 300px minmax(0, 1fr); overflow: hidden; }
    aside.sidebar { display: flex; flex-direction: column; min-height: 0; background: var(--panel); border-right: 1px solid var(--border); }
    aside.sidebar.collapsed { display: none; }
    .layout.sidebar-hidden { grid-template-columns: minmax(0, 1fr); }
    .sidebar-head { padding: 12px 14px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
    .progress-track { height: 6px; border-radius: 999px; background: var(--panel-soft); overflow: hidden; }
    .progress-fill { height: 100%; background: linear-gradient(90deg, var(--accent), var(--green)); transition: width 0.2s; }
    .sidebar-list { flex: 1 1 auto; overflow-y: auto; padding: 10px 12px 24px; display: flex; flex-direction: column; gap: 8px; }
    .nav-card { padding: 10px 12px; border-radius: var(--radius); border: 1px solid var(--border); background: var(--panel); cursor: pointer; display: flex; flex-direction: column; gap: 6px; }
    .nav-card:hover { border-color: var(--border-strong); }
    .nav-card.active { border-color: var(--accent); background: var(--accent-soft); box-shadow: inset 3px 0 0 var(--accent); }
    .nav-title { font-weight: 600; font-size: 13px; line-height: 1.4; word-break: break-word; }
    main.workspace { min-height: 0; overflow-y: auto; padding: 20px 24px 48px; }
    .container { max-width: 920px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px 18px; box-shadow: var(--shadow); }
    .episode-card { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
    .episode-summary { list-style: none; cursor: pointer; padding: 11px 16px; background: var(--panel-soft); display: flex; align-items: center; justify-content: space-between; gap: 10px; font-weight: 600; }
    .episode-turns { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
    .turn-block { display: flex; flex-direction: column; gap: 6px; }
    .turn-meta { font-size: 12px; color: var(--muted); display: flex; gap: 8px; flex-wrap: wrap; }
    .user-bubble { padding: 11px 14px; border-radius: var(--radius-sm); background: var(--user-bg); border: 1px solid var(--user-border); white-space: pre-wrap; word-break: break-word; font-size: 14.5px; line-height: 1.6; }
    .assistant-excerpt { padding: 8px 12px; border-left: 3px solid var(--border-strong); color: var(--muted); font-size: 12.5px; white-space: pre-wrap; word-break: break-word; }
    .cat-grid { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 14px; }
    .cat-pill { padding: 8px 13px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel-soft); font-size: 13px; font-weight: 500; }
    .cat-pill.selected { border-color: var(--accent-solid); background: var(--accent-solid); color: #fff; font-weight: 600; }
    .sub-group { display: flex; flex-direction: column; gap: 10px; padding: 12px; border-radius: var(--radius-sm); background: var(--panel-soft); border: 1px solid var(--border); margin-bottom: 12px; }
    .entry-row { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: var(--radius-sm); background: var(--panel); border: 1px solid var(--border); }
    .compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin-top: 12px; }
    .model-card { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 14px 16px; background: var(--panel-soft); display: flex; flex-direction: column; gap: 8px; }
    .prop-list { margin: 4px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
    .q-badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11.5px; background: var(--panel); border: 1px solid var(--border); margin: 2px 4px 0 0; }
    .saved-banner { padding: 10px 14px; border-radius: var(--radius-sm); border: 1px solid var(--green); background: var(--green-soft); font-weight: 600; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .saved-banner.uncertain { border-color: var(--amber); background: var(--amber-soft); }
    .verdict-bar { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; align-items: center; }
    .verdict-btn { padding: 10px 16px; font-size: 14px; font-weight: 600; border-radius: var(--radius-sm); }
    .toast { position: fixed; right: 18px; bottom: 18px; z-index: 50; padding: 10px 14px; border-radius: var(--radius-sm); background: var(--panel); border: 1px solid var(--border-strong); box-shadow: var(--shadow); }
    .toast[hidden], [hidden] { display: none !important; }
    .muted { color: var(--muted); font-size: 12.5px; }
    .drawer-title-row, .backdrop { display: none; }
    @media (max-width: 860px) {
      .layout { grid-template-columns: minmax(0, 1fr); }
      .drawer-title-row { display: flex; align-items: center; justify-content: space-between; }
      .backdrop { display: block; position: fixed; inset: 0; background: rgba(0, 0, 0, 0.48); z-index: 55; }
      aside.sidebar { position: fixed; top: 0; left: 0; bottom: 0; width: min(320px, 86vw); z-index: 60; box-shadow: var(--shadow); }
      main.workspace { padding: 14px 14px 40px; }
      .compare-grid { grid-template-columns: minmax(0, 1fr); }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="row"><button id="toggleSidebarBtn" class="sm" type="button">目录</button><h1>Chat Dream &amp; Radar 校准台</h1><span id="progressPill" class="pill">加载中…</span></div>
    <div class="row"><button id="themeBtn" class="sm ghost" type="button">深色/浅色</button><button id="rubricBtn" class="sm ghost" type="button">个人偏好说明</button><button id="exportBtn" class="sm ghost" type="button">导出汇总</button></div>
  </header>
  <div id="rubricPanel" class="card" style="margin:10px 18px 0;" hidden>
    <div class="row" style="justify-content:space-between;margin-bottom:8px;"><strong>全局校准标准备注（Taste Bar）</strong><button id="closeRubricBtn" class="sm ghost" type="button">收起</button></div>
    <textarea id="rubricInput" rows="3" style="width:100%;" placeholder="记录你判断长期兴趣 vs 雷达巡航 vs 值得打扰的整体原则…"></textarea>
    <div class="row" style="justify-content:flex-end;margin-top:8px;"><button id="saveRubricBtn" class="sm primary" type="button">保存全局备注</button></div>
  </div>
  <div id="layoutRoot" class="layout">
    <div id="sidebarBackdrop" class="backdrop" hidden></div>
    <aside id="sidebarPane" class="sidebar">
      <div class="sidebar-head"><div class="drawer-title-row"><strong>样本目录</strong><button id="closeSidebarBtn" class="sm ghost" type="button" aria-label="关闭目录">✕</button></div><div class="row" id="filterRow"></div><div class="progress-track"><div id="progressBar" class="progress-fill" style="width:0%;"></div></div></div>
      <div id="sidebarList" class="sidebar-list"></div>
    </aside>
    <main id="workspacePane" class="workspace"><div id="mainContainer" class="container"></div></main>
  </div>
  <div id="toast" class="toast" hidden></div><script src="/app.js"></script>
</body></html>`
}

function buildClientScript(): string {
  return String.raw`(() => {
  const CATEGORY_META = [
    { id: 'both', label: '同时记兴趣 + 建雷达巡航' },
    { id: 'memory_only', label: '仅存长期记忆' },
    { id: 'radar_only', label: '仅建雷达巡航' },
    { id: 'ignore', label: '噪音，应忽略' },
    { id: 'uncertain', label: '不确定' },
  ];
  const CAT_LABEL = Object.fromEntries(CATEGORY_META.map((c) => [c.id, c.label]));
  const VERDICT_LABEL = {
    accept_opus: '采纳 Opus',
    accept_neon: '采纳 Neon',
    accept_consensus: '模型一致 OK',
    reject_ignore: '忽略（噪音）',
    edited: '微调自定义',
  };
  const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';

  const state = {
    items: [], labels: {}, rubricNotes: '',
    progress: { total: 0, labeled: 0, uncertain: 0, pending: 0, revealed: 0 },
    filter: 'all', selectedId: null, draft: null, editing: false,
    sidebarCollapsed: window.innerWidth <= 860,
  };

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'value') node.value = v;
        else if (k === 'open') node.open = Boolean(v);
        else if (k === 'hidden') node.hidden = Boolean(v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
    }
    if (children !== undefined && children !== null) {
      for (const child of (Array.isArray(children) ? children : [children])) {
        if (child !== null && child !== undefined && child !== false) {
          node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
        }
      }
    }
    return node;
  }

  let toastTimer = null;
  function showToast(msg) {
    const node = document.getElementById('toast');
    node.textContent = msg; node.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, 2600);
  }

  async function apiFetch(url, options) {
    const res = await fetch(url, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf, ...(options && options.headers) },
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function ensureDraftFields(j) {
    if ((j.category === 'both' || j.category === 'memory_only') && j.memories.length === 0) j.memories.push({ interest: '' });
    if ((j.category === 'both' || j.category === 'radar_only') && j.radars.length === 0) j.radars.push({ title: '', queries: [], interruptCriteria: '' });
    return j;
  }

  function emptyJudgment(category) {
    return ensureDraftFields({ category: category || 'ignore', memories: [], radars: [], acceptableAlternatives: [], notes: '', adoptedFrom: 'self' });
  }

  function cloneJudgment(j) {
    return ensureDraftFields({
      category: j?.category || 'ignore',
      memories: (j?.memories || []).map((m) => ({ ...m })),
      radars: (j?.radars || []).map((r) => ({ ...r, queries: [...(r.queries || [])] })),
      acceptableAlternatives: [...(j?.acceptableAlternatives || [])],
      notes: j?.notes || '',
      adoptedFrom: j?.adoptedFrom || 'self',
    });
  }

  function proposalToJudgment(prop, adoptedFrom) {
    if (!prop) return emptyJudgment('ignore');
    return ensureDraftFields({
      category: prop.category,
      memories: (prop.memories || []).map((m) => ({ interest: m.interest, ...(m.category ? { category: m.category } : {}) })),
      radars: (prop.radars || []).map((r) => ({ title: r.title, queries: [...(r.queries || [])], ...(r.interruptCriteria ? { interruptCriteria: r.interruptCriteria } : {}) })),
      acceptableAlternatives: [], notes: '', adoptedFrom,
    });
  }

  function defaultDraftForItem(item) {
    const saved = state.labels[item.itemId];
    if (saved) return cloneJudgment(saved.finalJudgment);
    const opus = item.modelPrelabels?.opus;
    const neon = item.modelPrelabels?.neon;
    if (opus) return proposalToJudgment(opus, 'opus');
    if (neon) return proposalToJudgment(neon, 'neon');
    return emptyJudgment('ignore');
  }

  function sanitizeJudgment(j) {
    const needsMem = j.category === 'both' || j.category === 'memory_only' || j.category === 'uncertain';
    const needsRad = j.category === 'both' || j.category === 'radar_only' || j.category === 'uncertain';
    const memories = needsMem ? j.memories.map((m) => ({ interest: (m.interest || '').trim() })).filter((m) => m.interest) : [];
    const radars = needsRad ? j.radars.map((r) => ({
      title: (r.title || '').trim(),
      queries: (r.queries || []).map((q) => q.trim()).filter(Boolean),
      ...((r.interruptCriteria || '').trim() ? { interruptCriteria: r.interruptCriteria.trim() } : {}),
    })).filter((r) => r.title) : [];
    return {
      category: j.category, memories, radars,
      ...(j.acceptableAlternatives?.length ? { acceptableAlternatives: [...new Set(j.acceptableAlternatives)] } : {}),
      ...(j.notes?.trim() ? { notes: j.notes.trim() } : {}),
      ...(j.adoptedFrom ? { adoptedFrom: j.adoptedFrom } : {}),
    };
  }

  function modelsConflict(item) {
    const opus = item.modelPrelabels?.opus;
    const neon = item.modelPrelabels?.neon;
    if ((item.disagreementScore ?? 0) > 20) return true;
    return Boolean(opus && neon && opus.category !== neon.category);
  }

  function modelWordingDiffers(opus, neon) {
    if (!opus || !neon) return false;
    return JSON.stringify({ m: opus.memories || [], r: opus.radars || [] }) !== JSON.stringify({ m: neon.memories || [], r: neon.radars || [] });
  }

  function filteredItems() {
    return state.items.filter((item) => {
      const label = state.labels[item.itemId];
      if (state.filter === 'pending') return !label;
      if (state.filter === 'labeled') return label?.status === 'labeled';
      if (state.filter === 'uncertain') return label?.status === 'uncertain';
      return true;
    });
  }

  function selectItem(itemId) {
    state.selectedId = itemId;
    const item = state.items.find((it) => it.itemId === itemId);
    state.editing = false;
    state.draft = item ? defaultDraftForItem(item) : emptyJudgment('ignore');
    if (window.innerWidth <= 860) state.sidebarCollapsed = true;
    render(true);
  }

  function moveSelection(delta) {
    const list = filteredItems();
    if (!list.length) return;
    const idx = Math.max(0, list.findIndex((it) => it.itemId === state.selectedId));
    const next = list[Math.min(list.length - 1, Math.max(0, idx + delta))];
    if (next) selectItem(next.itemId);
  }

  function goNextUnlabeledOrNext() {
    const idx = state.items.findIndex((it) => it.itemId === state.selectedId);
    const nextPending = state.items.slice(idx + 1).find((it) => !state.labels[it.itemId]) || state.items[idx + 1];
    if (nextPending) selectItem(nextPending.itemId);
    else render(false);
  }

  function renderJudgmentEditor(judgment, onChange) {
    const box = el('div', {});
    box.appendChild(el('div', { className: 'cat-grid' }, CATEGORY_META.map((cat) =>
      el('button', {
        type: 'button', className: 'cat-pill' + (judgment.category === cat.id ? ' selected' : ''), textContent: cat.label,
        onClick: () => { judgment.category = cat.id; ensureDraftFields(judgment); onChange(); },
      })
    )));
    if (judgment.category === 'both' || judgment.category === 'memory_only' || judgment.category === 'uncertain') {
      box.appendChild(el('div', { className: 'sub-group' }, [
        el('div', { className: 'row', style: 'justify-content:space-between;' }, [
          el('strong', { textContent: '长期兴趣记忆描述' }),
          el('button', { type: 'button', className: 'sm', textContent: '+ 添加兴趣', onClick: () => { judgment.memories.push({ interest: '' }); onChange(); } }),
        ]),
        ...(judgment.memories.length === 0 ? [el('div', { className: 'muted', textContent: '可点击右上角添加一条或多条长期兴趣描述。' })] : []),
        ...judgment.memories.map((m, idx) => el('div', { className: 'row' }, [
          el('input', { type: 'text', style: 'flex:1;', placeholder: '例如：持续关注端侧大模型量化推理方案', value: m.interest || '', onInput: (e) => { m.interest = e.target.value; } }),
          el('button', { type: 'button', className: 'sm ghost', textContent: '删除', onClick: () => { judgment.memories.splice(idx, 1); onChange(); } }),
        ])),
      ]));
    }
    if (judgment.category === 'both' || judgment.category === 'radar_only' || judgment.category === 'uncertain') {
      box.appendChild(el('div', { className: 'sub-group' }, [
        el('div', { className: 'row', style: 'justify-content:space-between;' }, [
          el('strong', { textContent: '公网雷达关注项' }),
          el('button', { type: 'button', className: 'sm', textContent: '+ 添加雷达关注', onClick: () => { judgment.radars.push({ title: '', queries: [], interruptCriteria: '' }); onChange(); } }),
        ]),
        ...(judgment.radars.length === 0 ? [el('div', { className: 'muted', textContent: '填写值得自动公网巡航的关注主题与搜索词。' })] : []),
        ...judgment.radars.map((r, idx) => el('div', { className: 'entry-row' }, [
          el('div', { className: 'row' }, [
            el('input', { type: 'text', style: 'flex:1;', placeholder: '关注标题，例如：MLX / llama.cpp 推理进展', value: r.title || '', onInput: (e) => { r.title = e.target.value; } }),
            el('button', { type: 'button', className: 'sm ghost', textContent: '删除', onClick: () => { judgment.radars.splice(idx, 1); onChange(); } }),
          ]),
          el('input', { type: 'text', placeholder: '公开搜索词（逗号分隔）', value: (r.queries || []).join(', '), onInput: (e) => { r.queries = e.target.value.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean); } }),
          el('input', { type: 'text', placeholder: '什么新进展值得打扰我（可选）', value: r.interruptCriteria || '', onInput: (e) => { r.interruptCriteria = e.target.value; } }),
        ])),
      ]));
    }
    box.appendChild(el('div', { style: 'margin-bottom:10px;' }, [
      el('div', { className: 'muted', style: 'margin-bottom:6px;', textContent: '可接受替代归类（可选）：' }),
      el('div', { className: 'row' }, CATEGORY_META.filter((c) => c.id !== judgment.category).map((c) => {
        const active = (judgment.acceptableAlternatives || []).includes(c.id);
        return el('button', {
          type: 'button', className: 'sm' + (active ? ' primary' : ' ghost'), textContent: c.label,
          onClick: () => {
            const set = new Set(judgment.acceptableAlternatives || []);
            if (set.has(c.id)) set.delete(c.id); else set.add(c.id);
            judgment.acceptableAlternatives = [...set]; onChange();
          },
        });
      })),
    ]));
    box.appendChild(el('textarea', { rows: 2, style: 'width:100%;', placeholder: '备注判断依据或微调说明（可选）…', value: judgment.notes || '', onInput: (e) => { judgment.notes = e.target.value; } }));
    return box;
  }

  function renderPrelabelCard(title, prop) {
    if (!prop) {
      return el('div', { className: 'model-card' }, [el('strong', { textContent: title }), el('div', { className: 'muted', textContent: '暂无该模型预标' })]);
    }
    return el('div', { className: 'model-card' }, [
      el('div', { className: 'row', style: 'justify-content:space-between;' }, [
        el('strong', { textContent: title }),
        el('span', { className: 'pill accent', textContent: CAT_LABEL[prop.category] || prop.category }),
      ]),
      el('div', { style: 'font-size:13px;', textContent: prop.reason }),
      el('div', {}, [
        el('div', { className: 'muted', textContent: '长期兴趣记忆：' }),
        prop.memories?.length
          ? el('ul', { className: 'prop-list' }, prop.memories.map((m) => el('li', { textContent: m.interest })))
          : el('div', { className: 'muted', textContent: '无' }),
      ]),
      el('div', {}, [
        el('div', { className: 'muted', textContent: '公网雷达关注项：' }),
        prop.radars?.length
          ? el('ul', { className: 'prop-list' }, prop.radars.map((r) => el('li', {}, [
            el('div', { style: 'font-weight:600;', textContent: r.title }),
            r.queries?.length ? el('div', {}, r.queries.map((q) => el('span', { className: 'q-badge', textContent: q }))) : null,
            r.interruptCriteria ? el('div', { className: 'muted', textContent: '打扰条件：' + r.interruptCriteria }) : null,
          ])))
          : el('div', { className: 'muted', textContent: '无' }),
      ]),
    ]);
  }

  async function submitVerdict(verdict, judgmentObj) {
    const item = state.items.find((it) => it.itemId === state.selectedId);
    if (!item) return;
    const finalJ = sanitizeJudgment(judgmentObj);
    const res = await apiFetch('/api/label/' + encodeURIComponent(item.itemId), {
      method: 'POST',
      body: JSON.stringify({ verdict, initialJudgment: finalJ, finalJudgment: finalJ }),
    });
    state.labels[item.itemId] = res.label;
    state.progress = res.progress;
    const idx = state.items.findIndex((it) => it.itemId === item.itemId);
    if (idx !== -1) state.items[idx] = res.item;
    state.editing = false;
    showToast('已保存：' + (VERDICT_LABEL[verdict] || verdict));
    goNextUnlabeledOrNext();
  }

  function currentTheme() {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') return attr;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') document.documentElement.setAttribute('data-theme', theme);
    const btn = document.getElementById('themeBtn');
    if (btn) btn.textContent = currentTheme() === 'dark' ? '浅色模式' : '深色模式';
  }
  try { const savedTheme = localStorage.getItem('chat-dream-theme'); if (savedTheme) applyTheme(savedTheme); else applyTheme(); } catch { applyTheme(); }

  function render(resetScroll) {
    const workspace = document.getElementById('workspacePane');
    const prevScroll = workspace ? workspace.scrollTop : 0;
    const isMobile = window.innerWidth <= 860;
    document.getElementById('sidebarPane').classList.toggle('collapsed', state.sidebarCollapsed);
    document.getElementById('sidebarBackdrop').hidden = !(isMobile && !state.sidebarCollapsed);
    document.getElementById('layoutRoot').classList.toggle('sidebar-hidden', state.sidebarCollapsed);

    const p = state.progress;
    const doneCount = p.labeled + p.uncertain;
    document.getElementById('progressPill').textContent = '已评定 ' + doneCount + ' / ' + p.total + (p.uncertain ? '（不确定 ' + p.uncertain + '）' : '');
    document.getElementById('progressBar').style.width = (p.total ? Math.round((doneCount / p.total) * 100) : 0) + '%';

    const filters = [
      { id: 'all', label: '全部(' + p.total + ')' },
      { id: 'pending', label: '待评定(' + p.pending + ')' },
      { id: 'labeled', label: '已评定(' + p.labeled + ')' },
      { id: 'uncertain', label: '不确定(' + p.uncertain + ')' },
    ];
    document.getElementById('filterRow').replaceChildren(...filters.map((f) =>
      el('button', { type: 'button', className: 'sm' + (state.filter === f.id ? ' primary' : ' ghost'), textContent: f.label, onClick: () => { state.filter = f.id; render(false); } })
    ));

    const list = filteredItems();
    document.getElementById('sidebarList').replaceChildren(...list.map((item) => {
      const label = state.labels[item.itemId];
      const statusPill = !label ? el('span', { className: 'pill', textContent: '待评' })
        : label.status === 'uncertain' ? el('span', { className: 'pill warn', textContent: '不确定' })
        : el('span', { className: 'pill ok', textContent: '已评' });
      const srcPill = el('span', { className: 'pill ' + (item.source === 'inner' ? 'accent' : 'purple'), textContent: item.source === 'inner' ? '真实对话' : '边界对照' });
      return el('div', { className: 'nav-card' + (item.itemId === state.selectedId ? ' active' : ''), onClick: () => selectItem(item.itemId) }, [
        el('div', { className: 'row' }, [statusPill, srcPill, modelsConflict(item) ? el('span', { className: 'pill warn', textContent: '分歧 ' + (item.disagreementScore ?? 0) }) : null]),
        el('div', { className: 'nav-title', textContent: item.title }),
        el('div', { className: 'muted', textContent: item.episodes.length + ' 个片段 · ' + item.itemId }),
      ]);
    }));

    const main = document.getElementById('mainContainer');
    const current = state.items.find((it) => it.itemId === state.selectedId) || list[0];
    if (!current) { main.replaceChildren(el('div', { className: 'card', textContent: '当前筛选下没有可评定样本。' })); return; }
    if (state.selectedId !== current.itemId) { selectItem(current.itemId); return; }

    const headerCard = el('div', { className: 'card' }, [
      el('div', { className: 'row', style: 'justify-content:space-between;' }, [
        el('div', { className: 'row' }, [
          el('span', { className: 'pill ' + (current.source === 'inner' ? 'accent' : 'purple'), textContent: current.source === 'inner' ? '真实对话' : '边界对照' }),
          el('span', { className: 'pill', textContent: current.episodes.length + ' 段上下文窗口' }),
          current.scenarioTag ? el('span', { className: 'pill', textContent: current.scenarioTag }) : null,
        ]),
        el('div', { className: 'row' }, [
          el('button', { type: 'button', className: 'sm', textContent: '← 上一题', onClick: () => moveSelection(-1) }),
          el('button', { type: 'button', className: 'sm', textContent: '下一题 →', onClick: () => moveSelection(1) }),
        ]),
      ]),
      el('h2', { style: 'margin:10px 0 4px;font-size:18px;', textContent: current.title }),
      el('div', { className: 'muted', textContent: '样本 ID: ' + current.itemId + ' · 快捷键 ←/→ 切题，Cmd/Ctrl+Enter 快速采纳/保存' }),
      current.existingContext?.activeMemories?.length || current.existingContext?.existingWatches?.length
        ? el('details', { style: 'margin-top:10px;' }, [
          el('summary', { className: 'muted', style: 'cursor:pointer;', textContent: '已有长期记忆 / 现有雷达上下文' }),
          el('div', { className: 'sub-group', style: 'margin-top:8px;' }, [
            ...(current.existingContext.activeMemories || []).map((m) => el('div', { className: 'muted', textContent: '• [记忆/' + m.factKey + '] ' + m.content })),
            ...(current.existingContext.existingWatches || []).map((w) => el('div', { className: 'muted', textContent: '• [雷达] ' + w.title })),
          ]),
        ])
        : null,
    ]);

    const timelineNodes = current.episodes.map((ep, idx) =>
      el('details', { className: 'episode-card', open: true }, [
        el('summary', { className: 'episode-summary' }, [
          el('span', { textContent: '片段 ' + (idx + 1) + ' · ' + ep.date + ' · ' + ep.sessionLabel }),
          el('span', { className: 'muted', textContent: ep.turns.length + ' 轮对话' }),
        ]),
        el('div', { className: 'episode-turns' }, ep.turns.map((turn) =>
          el('div', { className: 'turn-block' }, [
            el('div', { className: 'turn-meta' }, [el('span', { textContent: '用户 · ' + turn.timestamp }), el('span', { textContent: turn.messageRef })]),
            el('div', { className: 'user-bubble', textContent: turn.user }),
            turn.assistantExcerpt ? el('div', { className: 'assistant-excerpt', textContent: '助手上下文：' + turn.assistantExcerpt }) : null,
          ])
        )),
      ])
    );

    const saved = state.labels[current.itemId];
    const opus = current.modelPrelabels?.opus;
    const neon = current.modelPrelabels?.neon;
    const conflict = modelsConflict(current);
    const diffBadge = !opus && !neon
      ? el('span', { className: 'pill', textContent: '暂无模型预标' })
      : conflict
        ? el('span', { className: 'pill warn', textContent: '存在分歧（差异度 ' + (current.disagreementScore ?? 0) + '）' })
        : el('span', { className: 'pill ok', textContent: '两模型观点一致' });

    const verdictButtons = [];
    if (conflict) {
      if (opus) verdictButtons.push(el('button', { type: 'button', className: 'primary verdict-btn', textContent: '✓ 采纳 Opus 并下一题', onClick: () => { submitVerdict('accept_opus', proposalToJudgment(opus, 'opus')).catch((e) => showToast(e.message)); } }));
      if (neon) verdictButtons.push(el('button', { type: 'button', className: 'secondary-primary verdict-btn', textContent: '✓ 采纳 Neon 并下一题', onClick: () => { submitVerdict('accept_neon', proposalToJudgment(neon, 'neon')).catch((e) => showToast(e.message)); } }));
    } else if (opus || neon) {
      const consensusProp = opus || neon;
      verdictButtons.push(el('button', { type: 'button', className: 'primary verdict-btn', textContent: '✓ 标注 OK（采纳并下一题）', onClick: () => { submitVerdict('accept_consensus', proposalToJudgment(consensusProp, opus ? 'opus' : 'neon')).catch((e) => showToast(e.message)); } }));
      if (opus && neon && modelWordingDiffers(opus, neon)) {
        verdictButtons.push(el('button', { type: 'button', className: 'secondary-primary verdict-btn', textContent: '采纳 Neon 措辞并下一题', onClick: () => { submitVerdict('accept_neon', proposalToJudgment(neon, 'neon')).catch((e) => showToast(e.message)); } }));
      }
    }
    verdictButtons.push(
      el('button', { type: 'button', className: 'verdict-btn', textContent: '✕ 不对，应忽略（噪音）并下一题', onClick: () => { submitVerdict('reject_ignore', emptyJudgment('ignore')).catch((e) => showToast(e.message)); } }),
      el('button', {
        type: 'button', className: 'verdict-btn' + (state.editing ? ' secondary-primary' : ''), textContent: '✎ 需要微调 / 自定义',
        onClick: () => {
          state.editing = !state.editing;
          if (state.editing) state.draft = defaultDraftForItem(current);
          render(false);
        },
      }),
      el('button', { type: 'button', className: 'sm ghost', textContent: '? 不确定', onClick: () => { submitVerdict('edited', emptyJudgment('uncertain')).catch((e) => showToast(e.message)); } }),
    );

    const reviewCard = el('div', { className: 'card' }, [
      el('div', { className: 'row', style: 'justify-content:space-between;' }, [
        el('strong', { textContent: '模型预标注参考（快速评定是否 OK）' }),
        diffBadge,
      ]),
      el('div', { className: 'compare-grid' }, [
        renderPrelabelCard('Opus 预标', opus),
        renderPrelabelCard('Neon 预标', neon),
      ]),
      el('div', { className: 'verdict-bar' }, verdictButtons),
      state.editing ? el('div', { style: 'margin-top:16px;padding-top:14px;border-top:1px solid var(--border);' }, [
        el('strong', { style: 'display:block;margin-bottom:6px;', textContent: '微调 / 自定义最终标注（已预填参考内容）' }),
        renderJudgmentEditor(state.draft, () => render(false)),
        el('div', { className: 'row', style: 'justify-content:flex-end;margin-top:12px;' }, [
          el('button', { type: 'button', className: 'sm ghost', textContent: '取消', onClick: () => { state.editing = false; render(false); } }),
          el('button', { type: 'button', className: 'primary', textContent: '保存微调并下一题', onClick: () => { const d = cloneJudgment(state.draft); d.adoptedFrom = 'mixed'; submitVerdict('edited', d).catch((e) => showToast(e.message)); } }),
        ]),
      ]) : null,
    ]);

    const nodes = [headerCard, ...timelineNodes];
    if (saved) {
      nodes.push(el('div', { className: 'saved-banner' + (saved.status === 'uncertain' ? ' uncertain' : '') }, [
        el('span', { textContent: '已评定：' + (VERDICT_LABEL[saved.verdict || 'edited'] || '已保存') + ' — ' + (CAT_LABEL[saved.finalJudgment.category] || saved.finalJudgment.category) }),
        el('span', { className: 'muted', textContent: '记忆 ' + (saved.finalJudgment.memories?.length || 0) + ' 条 · 雷达 ' + (saved.finalJudgment.radars?.length || 0) + ' 条' }),
      ]));
    }
    nodes.push(reviewCard);

    main.replaceChildren(...nodes);
    if (workspace) workspace.scrollTop = resetScroll ? 0 : prevScroll;
  }

  const onClick = (id, fn) => document.getElementById(id).addEventListener('click', fn);
  onClick('toggleSidebarBtn', () => { state.sidebarCollapsed = !state.sidebarCollapsed; render(false); });
  onClick('closeSidebarBtn', () => { state.sidebarCollapsed = true; render(false); });
  onClick('sidebarBackdrop', () => { state.sidebarCollapsed = true; render(false); });
  onClick('themeBtn', () => { const next = currentTheme() === 'dark' ? 'light' : 'dark'; applyTheme(next); try { localStorage.setItem('chat-dream-theme', next); } catch {} });
  onClick('rubricBtn', () => { const p = document.getElementById('rubricPanel'); p.hidden = !p.hidden; });
  onClick('closeRubricBtn', () => { document.getElementById('rubricPanel').hidden = true; });
  onClick('saveRubricBtn', async () => {
    const val = document.getElementById('rubricInput').value;
    try { await apiFetch('/api/rubric', { method: 'POST', body: JSON.stringify({ rubricNotes: val }) }); state.rubricNotes = val; showToast('已保存全局偏好说明'); }
    catch (e) { showToast(e.message); }
  });
  onClick('exportBtn', async () => {
    try {
      const data = await fetch('/api/export').then((r) => r.json());
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = 'chat-dream-calibration-export.json'; a.click(); URL.revokeObjectURL(url);
      showToast('已导出 ' + data.progress.labeled + ' 条标注汇总');
    } catch (e) { showToast(e.message); }
  });
  document.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    const editingInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (!editingInput && e.key === 'ArrowLeft') { e.preventDefault(); moveSelection(-1); }
    else if (!editingInput && e.key === 'ArrowRight') { e.preventDefault(); moveSelection(1); }
    else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      const cur = state.items.find((it) => it.itemId === state.selectedId);
      if (!cur) return;
      if (state.editing) { const d = cloneJudgment(state.draft); d.adoptedFrom = 'mixed'; submitVerdict('edited', d).catch((err) => showToast(err.message)); }
      else {
        const opus = cur.modelPrelabels?.opus; const neon = cur.modelPrelabels?.neon;
        if (modelsConflict(cur) && opus) submitVerdict('accept_opus', proposalToJudgment(opus, 'opus')).catch((err) => showToast(err.message));
        else if (opus || neon) submitVerdict('accept_consensus', proposalToJudgment(opus || neon, opus ? 'opus' : 'neon')).catch((err) => showToast(err.message));
      }
    }
  });

  fetch('/api/state').then((r) => r.json()).then((data) => {
    state.items = data.items || []; state.labels = data.labels || {};
    state.rubricNotes = data.rubricNotes || ''; state.progress = data.progress || state.progress;
    document.getElementById('rubricInput').value = state.rubricNotes;
    if (state.items.length > 0) selectItem(state.items[0].itemId); else render(true);
  }).catch((e) => showToast('加载失败: ' + e.message));
})();`
}
