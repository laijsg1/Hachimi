import { createWalkSampler } from './sampling.ts'
import { randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  compileMatcher, decodeHtmlBody, forwardWsClose, injectProbeIntoHtml, matchesExactPrefix,
  parseJsonType, readRequestBody, redactUrl, rewriteSetCookie, serveStatic,
} from './proxy-helpers.mjs'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'

export { matchesExactPrefix, redactUrl }

const PROBE_PATH = fileURLToPath(new URL('./probe.js', import.meta.url))
const MAX_HOLD_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_EVENT_BODY_BYTES = 128 * 1024
const DEFAULT_STREAM_CONTENT_TYPES = ['text/event-stream', 'application/x-ndjson']

/**
 * Starts a generic local fuzz proxy with separate control server and ordered SSE/WS hold-release barriers.
 */
export async function startFuzzProxy(options) {
  if (!options?.target) throw new Error('startFuzzProxy requires options.target')
  const targetUrl = new URL(options.target)
  const isHttpsTarget = targetUrl.protocol === 'https:'
  const requestFn = isHttpsTarget ? httpsRequest : httpRequest
  const staticDir = options.staticDir ? resolve(options.staticDir) : null
  const apiPrefixes = (options.apiPrefixes || []).filter(Boolean)
  const wsMitmPathSet = new Set((options.wsMitmPaths || []).filter(Boolean))
  const wsMitmAll = wsMitmPathSet.size === 0 || wsMitmPathSet.has('*')
  const passHeartbeats = (options.passHeartbeats || []).filter(Boolean)
  const streamContentTypes = (options.streamContentTypes || DEFAULT_STREAM_CONTENT_TYPES).map((s) => s.toLowerCase())
  const rewriteHost = Boolean(options.rewriteHost)
  const requestedPort = options.port ?? 0

  const probeSource = await readFile(PROBE_PATH, 'utf8')
  const runId = `fuzz-${Date.now()}-${randomBytes(4).toString('hex')}`
  const baseDir = options.baseDir || join(tmpdir(), 'ui-fuzz')
  const runDir = join(baseDir, runId)
  await mkdir(runDir, { recursive: true, mode: 0o700 })

  const runToken = randomBytes(16).toString('hex')
  const controlToken = randomBytes(24).toString('base64url')
  const tracePath = join(runDir, 'trace.jsonl')
  const statePath = join(runDir, 'state.json')

  let traceWriteChain = Promise.resolve()
  function appendTrace(entry) {
    const line = JSON.stringify({ ts: Date.now(), ...entry }) + '\n'
    traceWriteChain = traceWriteChain.then(() => appendFile(tracePath, line, { mode: 0o600 })).catch(() => {})
  }

  let lastActivityMs = Date.now()
  let inflightRequests = 0
  let stepNumber = 0
  let baselineConsoleCount = null

  const hardErrors = []
  const actions = []
  const sampler = createWalkSampler(options.seed ?? randomBytes(4).readUInt32LE())
  const holdOutcomes = []
  const streamEventCounts = new Map()
  const recentStreamEvents = []
  const routeVisits = new Map()
  let lastStepErrorIdx = 0
  let lastStepActionIdx = 0
  let lastStepHoldIdx = 0
  let lastStepStreamEventIdx = 0

  // Active ordered hold barriers (at most one armed/held barrier per stream type).
  const holds = { ws: null, sse: null }
  const activeWsSessions = new Set()
  const activeSseStreams = new Set()
  const rawSockets = new Set()
  const negotiatedProtocols = new WeakMap()

  function touchActivity() {
    lastActivityMs = Date.now()
  }

  function recordHardError(entry) {
    touchActivity()
    const item = { ts: Date.now(), ...entry }
    hardErrors.push(item)
    appendTrace({ kind: 'hard_error', ...item })
  }

  function recordStreamEvent(stream, label) {
    touchActivity()
    const key = `${stream}:${label}`
    streamEventCounts.set(key, (streamEventCounts.get(key) ?? 0) + 1)
    recentStreamEvents.push({ ts: Date.now(), stream, event: label })
    if (recentStreamEvents.length > 500) recentStreamEvents.shift()
    appendTrace({ kind: 'stream_event', stream, event: label })
  }

  // Only count metadata from the upstream gateway. Never store reply contents.
  const assistantTurns = new Set()
  const completedTurns = new Set()
  function observeGatewayFrame(text, label) {
    if (label !== 'message.created' && label !== 'task.updated') return
    const frame = JSON.parse(text)
    const message = frame.message
    if (label === 'message.created' && message?.role === 'assistant' && message.turnId &&
        typeof message.text === 'string' && message.text.trim() &&
        (!message.kind || message.kind === 'worker_result')) assistantTurns.add(message.turnId)
    if (label === 'task.updated' && frame.task?.executionStatus === 'completed' && frame.task.id) completedTurns.add(frame.task.id)
  }

  function isPassHeartbeat(text) {
    return passHeartbeats.some((needle) => text.includes(needle))
  }

  function armHold({ stream, match = 'first', when = 'before', timeoutMs = 25000, armTtlMs = 120000 }) {
    if (stream !== 'ws' && stream !== 'sse') {
      throw new Error('stream must be "ws" or "sse"')
    }
    if (when !== 'before' && when !== 'after') {
      throw new Error('when must be "before" or "after"')
    }
    if (holds[stream]) {
      releaseHold(stream, 'replaced')
    }
    const matcher = compileMatcher(match)
    const hold = {
      id: randomBytes(6).toString('hex'),
      stream,
      match: matcher.raw,
      matcher,
      when,
      timeoutMs: Math.max(1000, Number(timeoutMs) || 25000),
      armTtlMs: Math.max(1000, Number(armTtlMs) || 120000),
      status: 'armed',
      armedAtMs: Date.now(),
      heldAtMs: null,
      bufferedCount: 0,
      bufferedBytes: 0,
      queue: [],
      flushTarget: null,
      holdTimer: null,
      armTimer: null,
    }
    hold.armTimer = setTimeout(() => {
      if (hold.status === 'armed' && holds[stream] === hold) {
        holds[stream] = null
        const outcome = {
          id: hold.id,
          stream,
          match: hold.match,
          when: hold.when,
          status: 'expired_unmatched',
          armedAtMs: hold.armedAtMs,
          endedAtMs: Date.now(),
        }
        holdOutcomes.push(outcome)
        appendTrace({ kind: 'hold_outcome', ...outcome })
      }
    }, hold.armTtlMs)
    hold.armTimer.unref()
    holds[stream] = hold
    appendTrace({ kind: 'hold_armed', id: hold.id, stream, match: hold.match, when, timeoutMs: hold.timeoutMs })
    return summarizeHold(hold)
  }

  function activateHold(hold, flushTarget) {
    if (hold.armTimer) {
      clearTimeout(hold.armTimer)
      hold.armTimer = null
    }
    hold.status = 'held'
    hold.heldAtMs = Date.now()
    hold.flushTarget = flushTarget
    hold.holdTimer = setTimeout(() => {
      if (holds[hold.stream] === hold && hold.status === 'held') {
        releaseHold(hold.stream, 'timeout')
      }
    }, hold.timeoutMs)
    hold.holdTimer.unref()
    appendTrace({ kind: 'hold_triggered', id: hold.id, stream: hold.stream, match: hold.match, when: hold.when })
  }

  function releaseHold(streamFilter = 'all', releasedBy = 'manual') {
    const targets = streamFilter === 'all' ? ['ws', 'sse'] : [streamFilter]
    const outcomes = []
    for (const s of targets) {
      const hold = holds[s]
      if (!hold) continue
      holds[s] = null
      if (hold.armTimer) clearTimeout(hold.armTimer)
      if (hold.holdTimer) clearTimeout(hold.holdTimer)
      const bufferedCount = hold.queue.length
      const bufferedBytes = hold.bufferedBytes
      const items = hold.queue.splice(0)
      hold.bufferedBytes = 0
      if (hold.flushTarget) {
        try {
          hold.flushTarget(items)
        } catch {
          // Target stream may have closed while held.
        }
      }
      const outcome = {
        id: hold.id,
        stream: hold.stream,
        match: hold.match,
        when: hold.when,
        wasHeld: hold.status === 'held',
        releasedBy,
        valid: hold.status === 'held' && releasedBy === 'manual',
        bufferedCount,
        bufferedBytes,
        heldDurationMs: hold.heldAtMs ? Date.now() - hold.heldAtMs : 0,
        endedAtMs: Date.now(),
      }
      holdOutcomes.push(outcome)
      outcomes.push(outcome)
      appendTrace({ kind: 'hold_outcome', ...outcome })
    }
    return outcomes
  }

  function summarizeHold(hold) {
    if (!hold) return null
    return {
      id: hold.id,
      stream: hold.stream,
      match: hold.match,
      when: hold.when,
      status: hold.status,
      armedAtMs: hold.armedAtMs,
      heldAtMs: hold.heldAtMs,
      bufferedCount: hold.queue.length,
      bufferedBytes: hold.bufferedBytes,
      timeoutMs: hold.timeoutMs,
    }
  }

  function activeHoldsSummary() {
    return [summarizeHold(holds.ws), summarizeHold(holds.sse)].filter(Boolean)
  }

  function disconnectStreams(streamFilter = 'all') {
    let closedWs = 0
    let closedSse = 0
    if (streamFilter === 'all' || streamFilter === 'ws') {
      releaseHold('ws', 'disconnect')
      for (const session of [...activeWsSessions]) {
        session.intentionalClose = true
        session.client.terminate()
        session.upstream.terminate()
        closedWs += 1
      }
    }
    if (streamFilter === 'all' || streamFilter === 'sse') {
      releaseHold('sse', 'disconnect')
      for (const stream of [...activeSseStreams]) {
        stream.abort()
        closedSse += 1
      }
    }
    appendTrace({ kind: 'disconnect', stream: streamFilter, closedWs, closedSse })
    return { closedWs, closedSse }
  }

  function isAllowedProxyHost(hostHeader) {
    if (!hostHeader) return false
    return hostHeader === `127.0.0.1:${proxyPort}` || hostHeader === `localhost:${proxyPort}`
  }

  function shouldProxyPath(pathname) {
    if (!staticDir) return true
    return apiPrefixes.some((prefix) => matchesExactPrefix(pathname, prefix))
  }

  function buildUpstreamHeaders(incoming, isDocumentHint) {
    const headers = { ...incoming.headers }
    delete headers['connection']
    delete headers['keep-alive']
    delete headers['proxy-authenticate']
    delete headers['proxy-authorization']
    delete headers['te']
    delete headers['trailer']
    delete headers['transfer-encoding']
    if (isDocumentHint) {
      headers['accept-encoding'] = 'identity'
    }
    if (rewriteHost) {
      headers['host'] = targetUrl.host
      if (headers['origin']) headers['origin'] = targetUrl.origin
      if (headers['referer']) {
        try {
          const ref = new URL(headers['referer'])
          headers['referer'] = targetUrl.origin + ref.pathname + ref.search
        } catch {
          delete headers['referer']
        }
      }
    }
    return headers
  }

  function handleSseOrStreamProxy(upstreamRes, clientRes, contentType) {
    const isSse = contentType.includes('text/event-stream')
    const headers = { ...upstreamRes.headers }
    delete headers['content-length']
    clientRes.writeHead(upstreamRes.statusCode ?? 200, headers)

    const streamHandle = {
      ended: false,
      abort() {
        if (this.ended) return
        this.ended = true
        upstreamRes.destroy()
        clientRes.destroy()
        activeSseStreams.delete(this)
      },
    }
    activeSseStreams.add(streamHandle)

    let pendingBuffer = ''
    let heldByThisStream = null

    function flushHeld(items) {
      heldByThisStream = null
      for (const item of items) {
        if (item.eof) {
          if (!clientRes.writableEnded) clientRes.end()
        } else if (!clientRes.writableEnded) {
          clientRes.write(item.chunk)
        }
      }
    }

    function pushOrWriteChunk(chunk, eventTextForMatch) {
      touchActivity()
      const currentHold = holds.sse
      if (heldByThisStream && currentHold === heldByThisStream && currentHold.status === 'held') {
        if (currentHold.bufferedBytes + chunk.length > MAX_HOLD_BUFFER_BYTES) {
          releaseHold('sse', 'buffer_overflow')
          if (!clientRes.writableEnded) clientRes.write(chunk)
          return
        }
        currentHold.queue.push({ chunk })
        currentHold.bufferedBytes += chunk.length
        return
      }
      if (currentHold && currentHold.status === 'armed' && currentHold.matcher.test(eventTextForMatch)) {
        heldByThisStream = currentHold
        if (currentHold.when === 'before') {
          activateHold(currentHold, flushHeld)
          currentHold.queue.push({ chunk })
          currentHold.bufferedBytes += chunk.length
        } else {
          if (!clientRes.writableEnded) clientRes.write(chunk)
          activateHold(currentHold, flushHeld)
        }
        return
      }
      if (!clientRes.writableEnded) clientRes.write(chunk)
    }

    upstreamRes.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      pendingBuffer += text
      const delimiter = isSse ? /\r?\n\r?\n/u : /\n/u
      let match
      while ((match = delimiter.exec(pendingBuffer)) !== null) {
        const endIdx = match.index + match[0].length
        const rawEvent = pendingBuffer.slice(0, endIdx)
        pendingBuffer = pendingBuffer.slice(endIdx)
        const eventType = isSse
          ? (/^event:\s*(.+)$/im.exec(rawEvent)?.[1]?.trim() || 'message')
          : (parseJsonType(rawEvent) || 'chunk')
        recordStreamEvent('sse', eventType)
        pushOrWriteChunk(Buffer.from(rawEvent, 'utf8'), rawEvent)
      }
    })

    upstreamRes.on('end', () => {
      streamHandle.ended = true
      activeSseStreams.delete(streamHandle)
      if (pendingBuffer.length > 0) {
        const tail = Buffer.from(pendingBuffer, 'utf8')
        const raw = pendingBuffer
        pendingBuffer = ''
        pushOrWriteChunk(tail, raw)
      }
      if (heldByThisStream && holds.sse === heldByThisStream && heldByThisStream.status === 'held') {
        heldByThisStream.queue.push({ eof: true })
      } else if (!clientRes.writableEnded) {
        clientRes.end()
      }
    })

    upstreamRes.on('error', () => {
      streamHandle.abort()
    })
    clientRes.on('close', () => {
      if (!streamHandle.ended) streamHandle.abort()
    })
  }

  function proxyHttpRequest(incoming, res) {
    inflightRequests += 1
    touchActivity()
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      inflightRequests = Math.max(0, inflightRequests - 1)
    }
    res.once('close', done)
    res.once('finish', done)

    const accept = String(incoming.headers['accept'] || '')
    const isDocumentHint = incoming.headers['sec-fetch-dest'] === 'document' || accept.includes('text/html')
    const outbound = requestFn({
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttpsTarget ? 443 : 80),
      method: incoming.method,
      path: incoming.url || '/',
      headers: buildUpstreamHeaders(incoming, isDocumentHint),
      agent: false,
    })

    outbound.on('response', (reply) => {
      touchActivity()
      const status = reply.statusCode ?? 502
      const safePath = redactUrl(incoming.url || '/')
      if (status >= 500) {
        recordHardError({ kind: 'http_5xx', method: incoming.method, path: safePath, status })
      }
      appendTrace({ kind: 'http', method: incoming.method, path: safePath, status })

      const contentType = String(reply.headers['content-type'] || '').toLowerCase()
      const outHeaders = { ...reply.headers }
      if (rewriteHost) {
        if (typeof outHeaders['location'] === 'string' && outHeaders['location'].startsWith(targetUrl.origin)) {
          outHeaders['location'] = proxyOrigin + outHeaders['location'].slice(targetUrl.origin.length)
        }
        if (outHeaders['set-cookie']) {
          outHeaders['set-cookie'] = rewriteSetCookie(outHeaders['set-cookie'])
        }
        delete outHeaders['strict-transport-security']
      }

      if (contentType.includes('text/html') && incoming.method !== 'HEAD') {
        const chunks = []
        reply.on('data', (c) => chunks.push(c))
        reply.on('end', () => {
          try {
            const rawBuf = Buffer.concat(chunks)
            const html = decodeHtmlBody(rawBuf, reply.headers['content-encoding'])
            const injected = Buffer.from(injectProbeIntoHtml(html, runToken), 'utf8')
            delete outHeaders['content-encoding']
            delete outHeaders['transfer-encoding']
            delete outHeaders['etag']
            delete outHeaders['content-security-policy']
            delete outHeaders['content-security-policy-report-only']
            outHeaders['content-length'] = String(injected.length)
            outHeaders['cache-control'] = 'no-store'
            res.writeHead(status, outHeaders).end(injected)
          } catch (err) {
            recordHardError({ kind: 'proxy_html_error', message: err instanceof Error ? err.message : String(err) })
            if (!res.headersSent) res.writeHead(502).end('Bad Gateway')
          }
        })
        reply.on('error', () => res.destroy())
        return
      }

      if (incoming.method !== 'HEAD' && streamContentTypes.some((t) => contentType.includes(t))) {
        handleSseOrStreamProxy(reply, res, contentType)
        return
      }

      res.writeHead(status, outHeaders)
      reply.on('error', () => res.destroy())
      reply.pipe(res)
    })

    outbound.on('error', (err) => {
      recordHardError({ kind: 'upstream_error', path: redactUrl(incoming.url || '/'), message: err.message })
      if (!res.headersSent) {
        res.writeHead(502).end('Bad Gateway')
      } else {
        res.destroy()
      }
    })
    incoming.on('close', () => {
      if (!incoming.complete) outbound.destroy()
    })
    incoming.pipe(outbound)
  }

  function proxyRawUpgrade(incoming, socket, head) {
    const outbound = requestFn({
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttpsTarget ? 443 : 80),
      method: incoming.method,
      path: incoming.url || '/',
      headers: rewriteHost ? { ...incoming.headers, host: targetUrl.host } : incoming.headers,
      agent: false,
    })
    socket.on('error', () => socket.destroy())
    socket.once('close', () => outbound.destroy())
    outbound.on('error', () => socket.destroy())
    outbound.on('response', (reply) => {
      reply.resume()
      socket.end(`HTTP/1.1 ${reply.statusCode ?? 502} ${reply.statusMessage ?? 'Bad Gateway'}\r\nConnection: close\r\n\r\n`)
    })
    outbound.on('upgrade', (reply, peer, upstreamHead) => {
      const headerLines = Object.entries(reply.headers).flatMap(([name, values]) =>
        [values].flat().filter((v) => v !== undefined).map((v) => `${name}: ${v}`)
      )
      socket.write(['HTTP/1.1 101 Switching Protocols', ...headerLines, '', ''].join('\r\n'))
      if (upstreamHead.length) socket.write(upstreamHead)
      if (head.length) peer.write(head)
      peer.on('error', () => socket.destroy())
      peer.once('close', () => socket.destroy())
      socket.once('close', () => peer.destroy())
      socket.pipe(peer)
      peer.pipe(socket)
    })
    outbound.end()
  }

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    autoPong: false,
    handleProtocols(protocols, req) {
      const chosen = negotiatedProtocols.get(req)
      if (chosen) return chosen
      return false
    },
  })

  function proxyMitmWebSocket(incoming, socket, head) {
    touchActivity()
    const wsProtocol = isHttpsTarget ? 'wss:' : 'ws:'
    const upstreamUrl = `${wsProtocol}//${targetUrl.host}${incoming.url || '/'}`
    const requestedProtocols = String(incoming.headers['sec-websocket-protocol'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    const upstreamHeaders = {}
    for (const key of ['origin', 'cookie', 'user-agent', 'accept-language', 'authorization', 'host']) {
      if (incoming.headers[key]) upstreamHeaders[key] = incoming.headers[key]
    }
    if (rewriteHost) {
      upstreamHeaders['host'] = targetUrl.host
      if (upstreamHeaders['origin']) upstreamHeaders['origin'] = targetUrl.origin
    }

    const upstream = new WebSocket(upstreamUrl, requestedProtocols, {
      headers: upstreamHeaders,
      perMessageDeflate: false,
      autoPong: false,
    })

    let upgraded = false
    const safeWsPath = redactUrl(incoming.url || '/ws')

    upstream.once('unexpected-response', (_req, reply) => {
      if (upgraded) return
      const status = reply.statusCode ?? 502
      const statusMsg = reply.statusMessage ?? ''
      if (status >= 500) {
        recordHardError({ kind: 'ws_handshake_5xx', path: safeWsPath, status })
      }
      const headerLines = Object.entries(reply.headers).flatMap(([name, values]) =>
        [values].flat().filter((v) => v !== undefined).map((v) => `${name}: ${v}`)
      )
      reply.resume()
      socket.end([`HTTP/1.1 ${status} ${statusMsg}`, ...headerLines, 'Connection: close', '', ''].join('\r\n'))
    })

    upstream.once('error', (err) => {
      if (!upgraded) {
        recordHardError({ kind: 'ws_upstream_error', path: safeWsPath, message: err.message })
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      }
    })

    upstream.once('open', () => {
      upgraded = true
      if (upstream.protocol) negotiatedProtocols.set(incoming, upstream.protocol)
      wss.handleUpgrade(incoming, socket, head, (client) => {
        const session = { client, upstream, intentionalClose: false, heldByThisSession: null }
        activeWsSessions.add(session)
        appendTrace({ kind: 'ws_open', path: safeWsPath, protocol: upstream.protocol || null })

        // End-to-end WS control frames bypass hold queue so liveness checks stay authentic.
        client.on('ping', (data) => {
          if (upstream.readyState === WebSocket.OPEN) upstream.ping(data)
        })
        client.on('pong', (data) => {
          if (upstream.readyState === WebSocket.OPEN) upstream.pong(data)
        })
        upstream.on('ping', (data) => {
          if (client.readyState === WebSocket.OPEN) client.ping(data)
        })
        upstream.on('pong', (data) => {
          if (client.readyState === WebSocket.OPEN) client.pong(data)
        })

        client.on('message', (data, isBinary) => {
          touchActivity()
          if (upstream.readyState === WebSocket.OPEN) {
            upstream.send(data, { binary: isBinary })
          }
        })

        function flushHeldFrames(items) {
          session.heldByThisSession = null
          for (const item of items) {
            if (item.close) {
              forwardWsClose(client, item.code, item.reason)
            } else if (client.readyState === WebSocket.OPEN) {
              client.send(item.data, { binary: item.isBinary })
            }
          }
        }

        upstream.on('message', (data, isBinary) => {
          touchActivity()
          const text = isBinary ? null : (typeof data === 'string' ? data : Buffer.from(data).toString('utf8'))
          const eventLabel = isBinary ? 'binary' : (parseJsonType(text) || 'text')
          observeGatewayFrame(text, eventLabel)
          recordStreamEvent('ws', eventLabel)

          const currentHold = holds.ws
          if (session.heldByThisSession && currentHold === session.heldByThisSession && currentHold.status === 'held') {
            if (text !== null && isPassHeartbeat(text)) {
              if (client.readyState === WebSocket.OPEN) client.send(data, { binary: false })
              return
            }
            const size = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data))
            if (currentHold.bufferedBytes + size > MAX_HOLD_BUFFER_BYTES) {
              releaseHold('ws', 'buffer_overflow')
              if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary })
              return
            }
            currentHold.queue.push({ data, isBinary })
            currentHold.bufferedBytes += size
            return
          }

          if (currentHold && currentHold.status === 'armed' && text !== null && currentHold.matcher.test(text)) {
            session.heldByThisSession = currentHold
            if (currentHold.when === 'before') {
              activateHold(currentHold, flushHeldFrames)
              const size = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(text)
              currentHold.queue.push({ data, isBinary: false })
              currentHold.bufferedBytes += size
            } else {
              if (client.readyState === WebSocket.OPEN) client.send(data, { binary: false })
              activateHold(currentHold, flushHeldFrames)
            }
            return
          }

          if (client.readyState === WebSocket.OPEN) {
            client.send(data, { binary: isBinary })
          }
        })

        upstream.on('close', (code, reason) => {
          activeWsSessions.delete(session)
          if (!session.intentionalClose && (code === 1006 || code >= 4000)) {
            recordHardError({
              kind: 'ws_abnormal_close',
              path: safeWsPath,
              code,
              reason: reason ? reason.toString('utf8').slice(0, 120) : '',
            })
          }
          appendTrace({ kind: 'ws_close', side: 'upstream', path: safeWsPath, code })
          if (session.heldByThisSession && holds.ws === session.heldByThisSession && session.heldByThisSession.status === 'held') {
            session.heldByThisSession.queue.push({ close: true, code, reason })
          } else {
            forwardWsClose(client, code, reason)
          }
        })

        client.on('close', (code, reason) => {
          activeWsSessions.delete(session)
          appendTrace({ kind: 'ws_close', side: 'client', path: safeWsPath, code })
          forwardWsClose(upstream, code, reason)
        })

        client.on('error', () => upstream.terminate())
        upstream.on('error', () => client.terminate())
      })
    })
  }

  const proxyServer = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    if (['/__fuzz/probe.js', '/__fuzz/draw', '/__fuzz/events'].includes(pathname)) {
      if (!isAllowedProxyHost(req.headers.host) || parsedUrl.searchParams.get('t') !== runToken) {
        res.writeHead(403).end('Forbidden')
        return
      }
    }

    if (pathname === '/__fuzz/probe.js') {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      }).end(probeSource)
      return
    }

    if (pathname === '/__fuzz/draw' && req.method === 'POST') {
      const sample = sampler.sample(Number(parsedUrl.searchParams.get('count')))
      if (!sample) {
        res.writeHead(400).end('Invalid sample')
        return
      }
      appendTrace({ kind: 'draw', seed: sampler.trace.seed, ...sample })
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify(sample))
      return
    }

    if (pathname === '/__fuzz/events' && req.method === 'POST') {
      try {
        const raw = await readRequestBody(req, MAX_EVENT_BODY_BYTES)
        const parsed = JSON.parse(raw.toString('utf8'))
        const batch = Array.isArray(parsed?.events) ? parsed.events : []
        for (const ev of batch) {
          if (!ev || typeof ev !== 'object') continue
          touchActivity()
          if (ev.url) {
            const routeKey = `${ev.url}::dialogs=${Number(ev.dialogs || 0) > 0 ? 'open' : 'none'}`
            routeVisits.set(routeKey, (routeVisits.get(routeKey) ?? 0) + 1)
          }
          if (ev.kind === 'pageerror' || ev.kind === 'unhandledrejection' || ev.kind === 'resource_error') {
            recordHardError(ev)
          } else if (ev.kind === 'console_error') {
            recordHardError(ev)
          } else if (ev.kind === 'action') {
            sampler.observe(ev)
            actions.push(ev)
            if (actions.length > 2000) actions.shift()
            appendTrace(ev)
          } else if (ev.kind === 'probe_ready') {
            appendTrace(ev)
          }
        }
        res.writeHead(204).end()
      } catch {
        res.writeHead(400).end()
      }
      return
    }

    if (shouldProxyPath(pathname)) {
      proxyHttpRequest(req, res)
      return
    }
    try {
      await serveStatic(pathname, res, staticDir, runToken)
    } catch {
      if (!res.headersSent) res.writeHead(500).end()
    }
  })

  proxyServer.on('connection', (socket) => {
    rawSockets.add(socket)
    socket.once('close', () => rawSockets.delete(socket))
  })

  proxyServer.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (wsMitmAll || wsMitmPathSet.has(pathname)) {
      proxyMitmWebSocket(req, socket, head)
    } else {
      proxyRawUpgrade(req, socket, head)
    }
  })

  async function waitForSettle(settleMs) {
    const quietTarget = Math.min(2000, Math.max(0, Number(settleMs) || 0))
    if (quietTarget === 0) return
    const deadline = Date.now() + Math.max(quietTarget * 3, 1500)
    while (Date.now() < deadline) {
      if (inflightRequests === 0 && Date.now() - lastActivityMs >= quietTarget) return
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  function buildCoverageNudge() {
    const routes = [...routeVisits.entries()].sort((a, b) => b[1] - a[1])
    const topRoute = routes[0]
    const nudges = []
    if (topRoute && topRoute[1] >= 12 && routes.length <= 2) {
      nudges.push(`High concentration on ${topRoute[0]} (${topRoute[1]} events); try other panels, drawers, viewport widths, or streaming races.`)
    }
    if (holdOutcomes.length === 0) {
      nudges.push('No slow-motion hold/release race attempted yet; consider testing a streaming interruption.')
    }
    return {
      visitedRoutes: Object.fromEntries(routes.slice(0, 10)),
      observedStreamEvents: Object.fromEntries([...streamEventCounts.entries()].slice(0, 20)),
      nudges,
    }
  }

  const controlServer = createServer(async (req, res) => {
    if (req.headers['x-fuzz-token'] !== controlToken) {
      res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body))
    }

    try {
      if (req.method === 'GET' && url.pathname === '/status') {
        json(200, {
          runId,
          pid: process.pid,
          proxyUrl: proxyOrigin,
          target: targetUrl.origin,
          activeWsCount: activeWsSessions.size,
          activeSseCount: activeSseStreams.size,
          activeHolds: activeHoldsSummary(),
          totalHardErrors: hardErrors.length,
          totalActions: actions.length,
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/hold') {
        const body = JSON.parse((await readRequestBody(req, 16 * 1024)).toString('utf8') || '{}')
        const armed = armHold(body)
        json(200, { armed })
        return
      }

      if (req.method === 'POST' && url.pathname === '/release') {
        const body = JSON.parse((await readRequestBody(req, 16 * 1024)).toString('utf8') || '{}')
        const outcomes = releaseHold(body.stream || 'all', 'manual')
        json(200, { released: outcomes })
        return
      }

      if (req.method === 'POST' && url.pathname === '/disconnect') {
        const body = JSON.parse((await readRequestBody(req, 16 * 1024)).toString('utf8') || '{}')
        const result = disconnectStreams(body.stream || 'all')
        json(200, result)
        return
      }

      if (req.method === 'POST' && url.pathname === '/step') {
        const body = JSON.parse((await readRequestBody(req, 16 * 1024)).toString('utf8') || '{}')
        await waitForSettle(body.settleMs ?? 300)
        stepNumber += 1
        sampler.trace.checkpoints.push(actions.length)

        let newErrors = hardErrors.slice(lastStepErrorIdx)
        lastStepErrorIdx = hardErrors.length
        if (baselineConsoleCount === null && !body.strictConsole) {
          baselineConsoleCount = newErrors.filter((e) => e.kind === 'console_error').length
        }

        const newActions = actions.slice(lastStepActionIdx)
        lastStepActionIdx = actions.length
        const newHoldOutcomes = holdOutcomes.slice(lastStepHoldIdx)
        lastStepHoldIdx = holdOutcomes.length
        const newStreamEvents = recentStreamEvents.slice(lastStepStreamEventIdx)
        lastStepStreamEventIdx = recentStreamEvents.length

        if (body.note || body.bug) {
          appendTrace({ kind: 'step_note', step: stepNumber, note: body.note || '', bug: body.bug || 'none' })
        }

        json(200, {
          step: stepNumber,
          ...sampler.progress(actions),
          runId,
          hardErrors: newErrors,
          totalHardErrors: hardErrors.length,
          activeHolds: activeHoldsSummary(),
          recentHoldOutcomes: newHoldOutcomes,
          streamSummary: {
            newEventCount: newStreamEvents.length,
            recentEvents: newStreamEvents.slice(-15),
            totalsByType: Object.fromEntries(streamEventCounts.entries()),
          },
          recentActions: newActions.slice(-20),
          coverageNudge: buildCoverageNudge(),
        })
        return
      }

      if (req.method === 'GET' && url.pathname === '/export') {
        await traceWriteChain
        json(200, {
          runId,
          proxyUrl: proxyOrigin,
          target: targetUrl.origin,
          exportedAt: new Date().toISOString(),
          hardErrors,
          holdOutcomes,
          actions,
          sampling: sampler.trace,
          ...sampler.progress(actions),
          assistantReplies: [...assistantTurns].filter(id => completedTurns.has(id)).length,
          completedTurns: completedTurns.size,
          streamTotals: Object.fromEntries(streamEventCounts.entries()),
          tracePath,
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/stop') {
        json(200, { stopping: true, runId })
        setImmediate(() => { void close() })
        return
      }

      json(404, { error: 'not_found' })
    } catch (err) {
      json(400, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    proxyServer.once('error', rejectListen)
    proxyServer.listen(requestedPort, '127.0.0.1', resolveListen)
  })
  const proxyAddress = proxyServer.address()
  if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('Proxy listen address unavailable')
  const proxyPort = proxyAddress.port
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`

  await new Promise((resolveListen, rejectListen) => {
    controlServer.once('error', rejectListen)
    controlServer.listen(0, '127.0.0.1', resolveListen)
  })
  const controlAddress = controlServer.address()
  if (!controlAddress || typeof controlAddress === 'string') throw new Error('Control listen address unavailable')
  const controlOrigin = `http://127.0.0.1:${controlAddress.port}`

  const statePayload = {
    runId,
    pid: process.pid,
    startedAtMs: Date.now(),
    proxyUrl: proxyOrigin,
    proxyPort,
    controlUrl: controlOrigin,
    controlToken,
    target: targetUrl.origin,
    runDir,
    tracePath,
  }
  await writeFile(statePath, JSON.stringify(statePayload, null, 2), { mode: 0o600 })
  await chmod(statePath, 0o600).catch(() => {})

  let closed = false
  async function close() {
    if (closed) return
    closed = true
    disconnectStreams('all')
    for (const sock of rawSockets) sock.destroy()
    wss.close()
    await Promise.all([
      new Promise((r) => proxyServer.close(() => r())),
      new Promise((r) => controlServer.close(() => r())),
    ])
    await traceWriteChain
  }

  return {
    runId,
    runDir,
    statePath,
    tracePath,
    proxyPort,
    proxyUrl: proxyOrigin,
    controlUrl: controlOrigin,
    controlToken,
    close,
  }
}
