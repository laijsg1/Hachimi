import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import {
  candidateLabelSchema,
  compileInnerDataset,
  loadOrCreateLabelingState,
} from './inner-compiler.ts'
import type { LabelingStateFile } from './inner-compiler.ts'
import { buildClientScript } from './inner-label-ui-client.ts'
import { buildHtmlShell } from './inner-label-ui-html.ts'
import {
  applyBlocklistRescrub,
  computeCandidateContentHash,
  defaultInnerDir,
  defaultRawStagingDir,
  ensureOutsideRepoDir,
  loadPersonalBlocklist,
  parseScrubbedCandidatesFile,
} from './inner-scrub.ts'
import type { ScrubbedCandidate } from './inner-scrub.ts'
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

const labelUpdateBodySchema = z.union([
  z.strictObject({
    candidateId: z.string().min(1),
    label: candidateLabelSchema,
  }),
  z.strictObject({
    labels: z.record(z.string(), candidateLabelSchema),
  }),
])

const blocklistAddBodySchema = z.strictObject({
  term: z.string().trim().min(1).max(200),
  replacement: z.string().trim().min(1).max(120).optional(),
})

const compileBodySchema = z.strictObject({
  rejectNeedsReview: z.boolean().optional(),
}).optional()

function setSecurityHeaders(res: ServerResponse) {
  res.setHeader('Content-Security-Policy', CSP_HEADER)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cache-Control', 'no-store')
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  setSecurityHeaders(res)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

function sendText(res: ServerResponse, status: number, contentType: string, body: string) {
  setSecurityHeaders(res)
  res.statusCode = status
  res.setHeader('Content-Type', contentType)
  res.end(body)
}

function constantTimeMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new Error('Request body too large')
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

async function readCandidatesOrEmpty(innerDir: string): Promise<ScrubbedCandidate[]> {
  try {
    const raw = JSON.parse(await readFile(join(innerDir, 'candidates.scrubbed.json'), 'utf8'))
    return parseScrubbedCandidatesFile(raw).candidates
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

export type InnerLabelUiServer = {
  server: Server
  url: string
  port: number
  csrfToken: string
  close: () => Promise<void>
}

export async function startInnerLabelUiServer(options: {
  innerDir?: string
  rawStagingDir?: string
  port?: number
} = {}): Promise<InnerLabelUiServer> {
  const innerDir = await ensureOutsideRepoDir(options.innerDir ?? defaultInnerDir())
  const rawStagingDir = await ensureOutsideRepoDir(options.rawStagingDir ?? defaultRawStagingDir())
  const requestedPort = options.port ?? 0
  const csrfToken = randomBytes(32).toString('hex')

  const initialCandidates = await readCandidatesOrEmpty(innerDir)
  await loadOrCreateLabelingState(innerDir, initialCandidates)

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
      if (req.headers.referer !== undefined &&
        req.headers.referer !== expectedOrigin &&
        !req.headers.referer.startsWith(expectedOrigin + '/')) {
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

      if (method === 'GET' && urlPath === '/') {
        sendText(res, 200, 'text/html; charset=utf-8', htmlShell)
        return
      }
      if (method === 'GET' && urlPath === '/app.js') {
        sendText(res, 200, 'application/javascript; charset=utf-8', clientScript)
        return
      }
      if (method === 'GET' && urlPath === '/api/state') {
        const candidates = await readCandidatesOrEmpty(innerDir)
        const labelingState = await loadOrCreateLabelingState(innerDir, candidates)
        const blocklist = await loadPersonalBlocklist(rawStagingDir)
        sendJson(res, 200, {
          candidates,
          labelingState,
          blocklistCount: blocklist.entries.length,
        })
        return
      }
      if ((method === 'POST' || method === 'PUT') && urlPath === '/api/labels') {
        const body = labelUpdateBodySchema.parse(await readJsonBody(req))
        const result = await enqueueMutation(async () => {
          const candidates = await readCandidatesOrEmpty(innerDir)
          const candById = new Map(candidates.map((cand) => [cand.candidateId, cand]))
          const labelingState: LabelingStateFile = await loadOrCreateLabelingState(innerDir, candidates)
          const applyLabel = (key: string, incoming: z.infer<typeof candidateLabelSchema>) => {
            const cand = candById.get(key)
            const candHash = cand ? (cand.contentHash ?? computeCandidateContentHash(cand)) : undefined
            const next = { ...incoming }
            if (!next.needsReview && next.status === 'labeled' && candHash && !next.contentHash) {
              next.contentHash = candHash
            }
            labelingState.labels[key] = next
          }
          if ('candidateId' in body) {
            if (body.label.candidateId !== body.candidateId) {
              return { error: 'candidateId mismatch' as const }
            }
            applyLabel(body.candidateId, body.label)
          } else {
            for (const [key, label] of Object.entries(body.labels)) {
              if (label.candidateId !== key) {
                return { error: 'candidateId mismatch for ' + key }
              }
              applyLabel(key, label)
            }
          }
          labelingState.updatedAt = new Date().toISOString()
          await putJSON(join(innerDir, 'labeling-state.json'), labelingState)
          return { labelingState }
        })
        if ('error' in result) {
          sendJson(res, 400, { error: result.error })
          return
        }
        sendJson(res, 200, { ok: true, labelingState: result.labelingState })
        return
      }
      if (method === 'POST' && urlPath === '/api/blocklist') {
        const body = blocklistAddBodySchema.parse(await readJsonBody(req))
        const payload = await enqueueMutation(async () => {
          const rescrub = await applyBlocklistRescrub({
            rawStagingDir,
            innerDir,
            newTerms: [{ term: body.term, ...(body.replacement ? { replacement: body.replacement } : {}) }],
          })
          const labelingState = await loadOrCreateLabelingState(innerDir, rescrub.candidates)
          return {
            ok: true,
            affectedCandidateIds: rescrub.affectedCandidateIds,
            affectedRecordIds: rescrub.affectedRecordIds,
            markedNeedsReviewIds: rescrub.markedNeedsReviewIds,
            candidates: rescrub.candidates,
            labelingState,
            blocklistCount: rescrub.blocklist.entries.length,
          }
        })
        sendJson(res, 200, payload)
        return
      }
      if (method === 'POST' && urlPath === '/api/compile') {
        const body = compileBodySchema.parse(await readJsonBody(req))
        const compiled = await enqueueMutation(() => compileInnerDataset({
          innerDir,
          rawStagingDir,
          rejectNeedsReview: body?.rejectNeedsReview,
        }))
        sendJson(res, 200, { ok: true, ...compiled })
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error'
      const status = message.startsWith('PRIVACY_SCAN_FAILED') || message.startsWith('LABELS_NEED_REVIEW') ? 422 : 400
      sendJson(res, status, { error: message })
    }
  })

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady)
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', rejectReady)
      const addr = server.address() as AddressInfo | null
      if (!addr) {
        rejectReady(new Error('Failed to bind inner label UI server'))
        return
      }
      actualPort = addr.port
      resolveReady()
    })
  })

  return {
    server,
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    csrfToken,
    close: () => new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()))
    }),
  }
}
