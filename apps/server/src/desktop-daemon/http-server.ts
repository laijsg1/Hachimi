import crypto from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { z } from 'zod'
import { humanInputActionSchema } from '@hachimi/protocol'
import { DesktopDaemonError, type DaemonControlEvent, type DesktopScopeController } from './scope-controller.ts'
import { sanitizeDesktopErrorMessage } from './scope-types.ts'
import { DesktopScreencastHub, type ScreencastEvent } from './screencast.ts'
import { DesktopToolsAdapter } from './tools-adapter.ts'
import { DesktopVaultTransactionManager } from './vault-tx.ts'

const supportedProtocolVersion = '2025-03-26'
const maxJsonBodyBytes = 2 * 1024 * 1024
const maxUploadBodyBytes = 50 * 1024 * 1024

type McpSessionRecord = {
  id: string
  scopeId: string | null
  grantGen: number | null
  createdAtMs: number
}

const jsonRpcSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
})

const reconcileSchema = z.object({
  controllerEpoch: z.number().int().min(1),
  allowEqualEpoch: z.boolean().optional(),
  expectedTakeoverGen: z.number().int().nonnegative().optional(),
  retireThroughSeq: z.number().int().nonnegative().optional(),
})

const fenceSchema = z.object({
  controllerEpoch: z.number().int().min(1),
  controlSeq: z.number().int().min(1),
  browserEpoch: z.number().int().min(1),
  leaseId: z.number().int().min(1),
  targetScopeId: z.string().min(1),
  expectedOwnerId: z.string().optional(),
  expectedIncarnation: z.number().int().min(0).optional(),
  drainTimeoutMs: z.number().int().min(100).max(30_000).optional(),
})

const focusSchema = z.object({
  controllerEpoch: z.number().int().min(1),
  controlSeq: z.number().int().min(1),
  browserEpoch: z.number().int().min(1),
  leaseId: z.number().int().min(1),
  targetScopeId: z.string().min(1),
  expectedOwnerId: z.string().optional(),
  expectedIncarnation: z.number().int().min(0).optional(),
})

const viewFocusSchema = z.object({
  controllerEpoch: z.number().int().min(1),
  controlSeq: z.number().int().min(1),
  browserEpoch: z.number().int().min(1),
  targetScopeId: z.string().min(1),
  expectedOwnerId: z.string().optional(),
  expectedIncarnation: z.number().int().min(0).optional(),
})

const unfenceSchema = z.object({
  controllerEpoch: z.number().int().min(1),
  controlSeq: z.number().int().min(0),
  browserEpoch: z.number().int().min(1),
  leaseId: z.number().int().min(1),
  restoreMain: z.boolean().optional(),
})

const activateScopeSchema = z.object({
  scopeId: z.string().min(1).max(128),
  label: z.string().min(1).max(128),
  ownerId: z.string().min(1).max(128),
  grantGen: z.number().int().min(1),
})

const revokeScopeSchema = z.object({
  scopeId: z.string().min(1).max(128),
  grantGen: z.number().int().min(1),
  closeWindows: z.boolean().optional(),
})

const vaultInspectSchema = z.object({
  scopeId: z.string().min(1),
  grantGen: z.number().int().min(1),
})

const takeoverVerifySchema = z.object({
  scopeId: z.string().min(1),
  grantGen: z.number().int().min(1),
})

const vaultFillSchema = z.object({
  tokenId: z.string().min(1),
  scopeId: z.string().min(1),
  grantGen: z.number().int().min(1),
  expectedOrigin: z.string().min(1),
  fields: z.union([
    z.object({
      username: z.string(),
      password: z.string(),
      usernameSelector: z.string().optional(),
      passwordSelector: z.string().optional(),
      submitSelector: z.string().optional(),
    }),
    z.object({
      code: z.string(),
      codeSelector: z.string().optional(),
    }),
  ]),
})

const securityPolicySchema = z.object({
  deniedPorts: z.array(z.number().int().min(1).max(65535)),
  deniedHosts: z.array(z.string().min(1)).optional(),
})

const humanInputRequestSchema = z.strictObject({
  leaseId: z.number().int().min(1),
  scopeId: z.string().min(1).max(128),
  targetId: z.string().min(1),
  browserEpoch: z.number().int().min(1),
  action: humanInputActionSchema,
})

function parseOptionalIntParam(value: string | null): number | undefined {
  if (value === null || !value.trim()) return undefined
  if (!/^\d+$/u.test(value.trim())) throw new DesktopDaemonError('invalid_query_param', 400)
  return Number.parseInt(value.trim(), 10)
}

async function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new DesktopDaemonError('payload_too_large', 413)
    chunks.push(buf)
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const buf = await readBodyBuffer(req, maxJsonBodyBytes)
  if (buf.length === 0) return {}
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw new DesktopDaemonError('invalid_json', 400)
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  })
  res.end(body)
}

function parseScopeHeaders(req: IncomingMessage): { scopeId: string | null; grantGen: number | null } {
  const rawScope = req.headers['x-hachimi-scope-id']
  const rawGrant = req.headers['x-hachimi-scope-grant-gen']
  const scopeId = typeof rawScope === 'string' && rawScope.trim() ? rawScope.trim() : null
  const grantGen = typeof rawGrant === 'string' && /^\d+$/u.test(rawGrant.trim())
    ? Number.parseInt(rawGrant.trim(), 10)
    : null
  return { scopeId, grantGen }
}

export function createDesktopDaemonServer(options: {
  controller: DesktopScopeController
  tools?: DesktopToolsAdapter
  vault?: DesktopVaultTransactionManager
  screencast?: DesktopScreencastHub
}) {
  const controller = options.controller
  const tools = options.tools ?? new DesktopToolsAdapter(controller)
  const vault = options.vault ?? new DesktopVaultTransactionManager(controller)
  const screencast = options.screencast ?? new DesktopScreencastHub(controller)
  const sessions = new Map<string, McpSessionRecord>()
  const sseClients = new Set<ServerResponse>()
  let unixSocketPath: string | null = null

  const onControlEvent = (event: DaemonControlEvent) => {
    const line = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
    for (const client of sseClients) {
      if (client.writableEnded) {
        sseClients.delete(client)
        continue
      }
      client.write(line)
    }
  }
  controller.events.on('event', onControlEvent)

  const server: Server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      if (res.headersSent) {
        res.end()
        return
      }
      if (error instanceof DesktopDaemonError) {
        sendJson(res, error.status, {
          error: error.code,
          message: sanitizeDesktopErrorMessage(error.message, error.code),
          retryable: error.retryable,
        })
        return
      }
      if (error instanceof z.ZodError) {
        sendJson(res, 400, { error: 'invalid_request', message: error.issues[0]?.message ?? 'Validation error' })
        return
      }
      process.stderr.write(`[desktop-daemon] unhandled error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      sendJson(res, 500, { error: 'internal_error', message: sanitizeDesktopErrorMessage(error, 'Internal desktop daemon error') })
    })
  })

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    const abort = new AbortController()
    res.on('close', () => abort.abort())

    // --- Streamable HTTP MCP Endpoint ---
    if (pathname === '/mcp') {
      const headerScope = parseScopeHeaders(req)
      if ((headerScope.scopeId === null) !== (headerScope.grantGen === null)) throw new DesktopDaemonError('missing_scope_headers', 403)
      if (headerScope.scopeId !== null && headerScope.grantGen !== null) controller.assertScopeGrant(headerScope.scopeId, headerScope.grantGen)
      if (method === 'DELETE') {
        const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : ''
        const session = sessions.get(sid)
        if (session && (session.scopeId !== headerScope.scopeId || session.grantGen !== headerScope.grantGen)) throw new DesktopDaemonError('scope_session_mismatch', 403)
        sessions.delete(sid)
        res.writeHead(204)
        res.end()
        return
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' })
        return
      }

      const raw = await readJson(req)
      const parsed = jsonRpcSchema.parse(raw)

      if (parsed.method === 'initialize') {
        const sessionId = crypto.randomUUID()
        sessions.set(sessionId, {
          id: sessionId,
          scopeId: headerScope.scopeId,
          grantGen: headerScope.grantGen,
          createdAtMs: Date.now(),
        })
        sendJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: parsed.id ?? null,
            result: {
              protocolVersion: supportedProtocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'hachimi-desktop-daemon', version: '1.0.0' },
            },
          },
          { 'mcp-session-id': sessionId },
        )
        return
      }

      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : ''
      const session = sid ? sessions.get(sid) : undefined
      if (!session) {
        sendJson(res, 404, { error: 'mcp_session_not_found' })
        return
      }

      // If headers are supplied on subsequent calls, enforce exact binding to the session's scope/grant!
      if (headerScope.scopeId !== session.scopeId) {
        sendJson(res, 403, { error: 'scope_session_mismatch' })
        return
      }
      if (headerScope.grantGen !== session.grantGen) {
        sendJson(res, 403, { error: 'grant_session_mismatch' })
        return
      }

      if (parsed.method === 'notifications/initialized') {
        res.writeHead(202)
        res.end()
        return
      }

      if (parsed.method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: parsed.id ?? null,
          result: { tools: tools.listTools() },
        })
        return
      }

      if (parsed.method === 'tools/call') {
        const effectiveScopeId = session.scopeId ?? headerScope.scopeId
        const effectiveGrantGen = session.grantGen ?? headerScope.grantGen
        if (!effectiveScopeId || effectiveGrantGen === null) {
          sendJson(res, 403, {
            jsonrpc: '2.0',
            id: parsed.id ?? null,
            error: { code: -32001, message: 'tools/call requires X-Hachimi-Scope-Id and X-Hachimi-Scope-Grant-Gen' },
          })
          return
        }
        const callParams = z.object({
          name: z.string().min(1),
          arguments: z.record(z.string(), z.unknown()).optional(),
        }).parse(parsed.params ?? {})

        try {
          const result = await tools.callTool({
            scopeId: effectiveScopeId,
            grantGen: effectiveGrantGen,
            name: callParams.name,
            args: callParams.arguments,
            signal: abort.signal,
          })
          sendJson(res, 200, { jsonrpc: '2.0', id: parsed.id ?? null, result })
        } catch (error) {
          if (error instanceof DesktopDaemonError) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: parsed.id ?? null,
              error: { code: -32000, message: `${error.code}: ${error.message}` },
            })
            return
          }
          if (error instanceof z.ZodError) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: parsed.id ?? null,
              error: { code: -32602, message: error.issues[0]?.message ?? 'Invalid tool arguments' },
            })
            return
          }
          const message = error instanceof Error ? error.message : String(error)
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: parsed.id ?? null,
            error: { code: -32000, message },
          })
          return
        }
        return
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: parsed.id ?? null,
        error: { code: -32601, message: `Method not found: ${parsed.method}` },
      })
      return
    }

    // --- Control Plane Endpoints ---
    if (pathname === '/control/status' && method === 'GET') {
      sendJson(res, 200, await controller.getVerifiedStatus())
      return
    }

    if (pathname === '/control/views' && method === 'GET') {
      sendJson(res, 200, await controller.getVerifiedViewsStatus())
      return
    }

    if (pathname === '/control/events' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(`event: status\ndata: ${JSON.stringify(controller.getStatus())}\n\n`)
      sseClients.add(res)
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n')
      }, 15_000)
      heartbeat.unref()
      res.on('close', () => {
        clearInterval(heartbeat)
        sseClients.delete(res)
      })
      return
    }

    if (pathname === '/control/reconcile' && method === 'POST') {
      const body = reconcileSchema.parse(await readJson(req))
      sendJson(res, 200, await controller.controlReconcile(body))
      return
    }

    if (pathname === '/control/fence' && method === 'POST') {
      const body = fenceSchema.parse(await readJson(req))
      sendJson(res, 200, await controller.controlFence(body))
      return
    }

    if (pathname === '/control/focus' && method === 'POST') {
      const body = focusSchema.parse(await readJson(req))
      sendJson(res, 200, await controller.controlFocus(body))
      return
    }

    if (pathname === '/control/view-focus' && method === 'POST') {
      const body = viewFocusSchema.parse(await readJson(req))
      sendJson(res, 200, await controller.controlViewFocus(body))
      return
    }

    if (pathname === '/control/unfence' && method === 'POST') {
      const body = unfenceSchema.parse(await readJson(req))
      sendJson(res, 200, await controller.controlUnfence(body))
      return
    }

    if (pathname === '/control/scopes/activate' && method === 'POST') {
      const body = activateScopeSchema.parse(await readJson(req))
      const scope = await controller.activateScope(body)
      for (const [id, session] of sessions) {
        if (session.scopeId === scope.scopeId && session.grantGen !== scope.grantGen) sessions.delete(id)
      }
      sendJson(res, 200, {
        scopeId: scope.scopeId,
        label: scope.label,
        ownerId: scope.ownerId,
        incarnation: scope.incarnation,
        grantGen: scope.grantGen,
      })
      return
    }

    if (pathname === '/control/scopes/revoke' && method === 'POST') {
      const body = revokeScopeSchema.parse(await readJson(req))
      const result = await controller.revokeScope(body)
      for (const [id, session] of sessions) {
        if (session.scopeId === body.scopeId && session.grantGen === body.grantGen) sessions.delete(id)
      }
      sendJson(res, 200, result)
      return
    }

    if (pathname === '/control/vault/inspect' && method === 'POST') {
      const body = vaultInspectSchema.parse(await readJson(req))
      sendJson(res, 200, await vault.inspect({ ...body, signal: abort.signal }))
      return
    }

    if (pathname === '/control/takeover/verify' && method === 'POST') {
      const body = takeoverVerifySchema.parse(await readJson(req))
      sendJson(res, 200, await tools.verifyTakeoverState({ ...body, signal: abort.signal }))
      return
    }

    if (pathname === '/control/vault/fill' && method === 'POST') {
      const body = vaultFillSchema.parse(await readJson(req))
      sendJson(res, 200, await vault.fill({ ...body, signal: abort.signal }))
      return
    }

    if (pathname === '/control/security' && method === 'POST') {
      const body = securityPolicySchema.parse(await readJson(req))
      controller.setSecurityPolicy(body)
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/control/screencast' && method === 'GET') {
      const scopeId = url.searchParams.get('scopeId')?.trim() || 'main'
      const maxWidth = parseOptionalIntParam(url.searchParams.get('maxWidth'))
      const maxHeight = parseOptionalIntParam(url.searchParams.get('maxHeight'))
      const quality = parseOptionalIntParam(url.searchParams.get('quality'))
      if (controller.localBrowser) {
        await controller.ensureBrowserReady()
      }
      if (abort.signal.aborted || res.writableEnded) return
      const pending: ScreencastEvent[] = []
      let streamStarted = false
      const writeEvent = (event: ScreencastEvent) => {
        if (res.writableEnded) return
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      }
      const unsubscribe = await screencast.subscribe({ scopeId, maxWidth, maxHeight, quality }, (event) => {
        if (!streamStarted) {
          pending.push(event)
          return
        }
        writeEvent(event)
      })
      if (abort.signal.aborted || res.writableEnded) {
        unsubscribe()
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      streamStarted = true
      for (const event of pending) writeEvent(event)
      pending.length = 0
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n')
      }, 15_000)
      heartbeat.unref()
      res.on('close', () => {
        clearInterval(heartbeat)
        unsubscribe()
      })
      return
    }

    if (pathname === '/control/input' && method === 'POST') {
      const body = humanInputRequestSchema.parse(await readJson(req))
      const data = await screencast.dispatchHumanInput(body)
      sendJson(res, 200, data === undefined ? { ok: true } : { ok: true, data })
      return
    }

    // --- Cross-UID File Handoff ---
    if (pathname === '/control/files/stage' && method === 'POST') {
      const { scopeId, grantGen } = parseScopeHeaders(req)
      if (!scopeId || grantGen === null) throw new DesktopDaemonError('missing_scope_headers', 403)
      controller.assertScopeGrant(scopeId, grantGen)
      const filenameHeader = req.headers['x-hachimi-filename']
      const filename = typeof filenameHeader === 'string' && filenameHeader.trim()
        ? decodeURIComponent(filenameHeader.trim())
        : 'upload.bin'
      const content = await readBodyBuffer(req, maxUploadBodyBytes)
      controller.assertScopeGrant(scopeId, grantGen)
      const staged = await controller.files.stageUpload({ scopeId, grantGen, filename, content })
      try {
        controller.assertScopeGrant(scopeId, grantGen)
      } catch (error) {
        await controller.files.cleanupScope(scopeId, grantGen)
        throw error
      }
      sendJson(res, 200, {
        id: staged.id,
        filename: staged.filename,
        sizeBytes: staged.sizeBytes,
        filePath: staged.filePath,
      })
      return
    }

    if (pathname === '/control/files/downloads' && method === 'GET') {
      const { scopeId, grantGen } = parseScopeHeaders(req)
      if (!scopeId || grantGen === null) throw new DesktopDaemonError('missing_scope_headers', 403)
      controller.assertScopeGrant(scopeId, grantGen)
      sendJson(res, 200, { downloads: controller.files.listScopeDownloads(scopeId, grantGen) })
      return
    }

    const downloadMatch = /^\/control\/files\/downloads\/([^/]+)$/u.exec(pathname)
    if (downloadMatch?.[1] && method === 'GET') {
      const { scopeId, grantGen } = parseScopeHeaders(req)
      if (!scopeId || grantGen === null) throw new DesktopDaemonError('missing_scope_headers', 403)
      controller.assertScopeGrant(scopeId, grantGen)
      const result = await controller.files.readScopedDownload(downloadMatch[1], scopeId, grantGen)
      if (!result) {
        sendJson(res, 404, { error: 'download_not_found' })
        return
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(result.content.length),
        'x-hachimi-filename': encodeURIComponent(result.record.suggestedFilename),
      })
      res.end(result.content)
      return
    }

    sendJson(res, 404, { error: 'not_found' })
  }

  return {
    server,
    async listen(host: string, port: number): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          const addr = server.address()
          const resolvedPort = typeof addr === 'object' && addr ? addr.port : port
          resolve({ host, port: resolvedPort })
        })
      })
    },
    async listenUnix(socketPath: string): Promise<{ socketPath: string }> {
      const dir = dirname(socketPath)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700).catch(() => undefined)
      await rm(socketPath, { force: true })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      await chmod(socketPath, 0o600)
      unixSocketPath = socketPath
      return { socketPath }
    },
    async close(): Promise<void> {
      controller.events.off('event', onControlEvent)
      screencast.close()
      for (const client of sseClients) client.end()
      sseClients.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (unixSocketPath) {
        const sock = unixSocketPath
        unixSocketPath = null
        await rm(sock, { force: true }).catch(() => undefined)
      }
    },
  }
}
