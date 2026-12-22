import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { WebSocket } from 'ws'
import { minimumAssistantReplies, minimumNarrowActions } from './sampling.ts'

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.json', 'application/json; charset=utf-8'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.wasm', 'application/wasm'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
])

const SENSITIVE_QUERY_KEYS = new Set(['ticket', 'token', 'access_token', 'auth', 'code', 'key', 'secret', 'pairing'])

export function redactUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1')
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]')
      }
    }
    return parsed.pathname + parsed.search
  } catch {
    return String(rawUrl || '/')
  }
}

export function matchesExactPrefix(pathname, prefix) {
  const clean = prefix.length > 1 && prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  return pathname === clean || pathname.startsWith(clean + '/')
}

export function decodeHtmlBody(buffer, contentEncoding) {
  const enc = (contentEncoding || '').toLowerCase().trim()
  if (!enc || enc === 'identity') return buffer.toString('utf8')
  if (enc === 'gzip') return gunzipSync(buffer).toString('utf8')
  if (enc === 'deflate') return inflateSync(buffer).toString('utf8')
  if (enc === 'br') return brotliDecompressSync(buffer).toString('utf8')
  return buffer.toString('utf8')
}

export function injectProbeIntoHtml(html, runToken) {
  const stripped = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '')
  const tag = `<script src="/__fuzz/probe.js?t=${encodeURIComponent(runToken)}"></script>`
  if (/<\/head>/i.test(stripped)) {
    return stripped.replace(/<\/head>/i, `${tag}</head>`)
  }
  if (/<\/body>/i.test(stripped)) {
    return stripped.replace(/<\/body>/i, `${tag}</body>`)
  }
  return tag + stripped
}

export function forwardWsClose(target, code, reason) {
  if (target.readyState === WebSocket.CLOSED || target.readyState === WebSocket.CLOSING) return
  if (code === 1006) {
    target.terminate()
    return
  }
  if (code === 1005 || code === undefined) {
    target.close()
    return
  }
  const validCode = code === 1000 || (code >= 3000 && code <= 4999)
  if (validCode) {
    target.close(code, reason)
  } else {
    target.close()
  }
}

export function compileMatcher(pattern) {
  if (!pattern || pattern === 'first') return { kind: 'first', raw: 'first', test: () => true }
  const regex = new RegExp(pattern, 'u')
  return { kind: 'regex', raw: pattern, test: (text) => regex.test(text) }
}

export function readRequestBody(req, limitBytes) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limitBytes) {
        rejectBody(new Error('Body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', rejectBody)
  })
}

export function rewriteSetCookie(values) {
  const list = Array.isArray(values) ? values : [values]
  return list.map((cookie) =>
    String(cookie)
      .replace(/;\s*domain=[^;]+/gi, '')
      .replace(/;\s*secure\b/gi, '')
  )
}

export function parseJsonType(text) {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const obj = JSON.parse(trimmed)
    if (obj && typeof obj === 'object' && typeof obj.type === 'string') return obj.type
  } catch {
    // Non-JSON text frame.
  }
  return null
}

export function buildUpstreamHeaders(incoming, isDocumentHint, { rewriteHost, targetUrl }) {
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

export function buildCoverageNudge({
  routeVisits, streamEventCounts, holdOutcomes, raceCompleted, targetSteps, actionsCount, progress,
}) {
  const routes = [...routeVisits.entries()].sort((a, b) => b[1] - a[1])
  const topRoute = routes[0]
  const nudges = []
  if (topRoute && topRoute[1] >= 12 && routes.length <= 2) {
    nudges.push(`High concentration on ${topRoute[0]} (${topRoute[1]} events); try other panels, drawers, viewport widths, or streaming races.`)
  }
  if (!raceCompleted && holdOutcomes.length === 0) {
    nudges.push('No slow-motion hold/release race attempted yet; consider testing a streaming interruption.')
  }
  const minNarrow = minimumNarrowActions(targetSteps)
  if (minNarrow > 0 && actionsCount >= Math.floor(targetSteps / 2) && progress.mobileActions < minNarrow) {
    nudges.push(`Narrow-viewport coverage is ${progress.mobileActions}/${minNarrow} required actions; switch to 390x844 (or <= 430px) to explore mobile layouts.`)
  }
  const minReplies = minimumAssistantReplies(targetSteps)
  if (minReplies > 1 && actionsCount >= Math.floor(targetSteps / 2) && progress.assistantReplies < minReplies) {
    nudges.push(`Completed assistant replies are ${progress.assistantReplies}/${minReplies} required; send another real prompt in chat or a sub-session.`)
  }
  return {
    visitedRoutes: Object.fromEntries(routes.slice(0, 10)),
    observedStreamEvents: Object.fromEntries([...streamEventCounts.entries()].slice(0, 20)),
    nudges,
  }
}

export async function serveStatic(pathname, res, staticDir, runToken) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    res.writeHead(400).end()
    return
  }
  const candidate = resolve(staticDir, '.' + decoded)
  if (candidate !== staticDir && !candidate.startsWith(staticDir + sep)) {
    res.writeHead(404).end()
    return
  }
  const ext = extname(candidate)
  const filePath = ext ? candidate : resolve(staticDir, 'index.html')
  let bytes
  try {
    bytes = await readFile(filePath)
  } catch {
    if (ext) {
      res.writeHead(404).end()
      return
    }
    try {
      bytes = await readFile(resolve(staticDir, 'index.html'))
    } catch {
      res.writeHead(404).end()
      return
    }
  }
  const effectiveExt = ext || '.html'
  const contentType = MIME_TYPES.get(effectiveExt.toLowerCase()) || 'application/octet-stream'
  if (contentType.startsWith('text/html')) {
    const injected = Buffer.from(injectProbeIntoHtml(bytes.toString('utf8'), runToken), 'utf8')
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': String(injected.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    }).end(injected)
    return
  }
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(bytes.length),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  }).end(bytes)
}
