import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { redactSensitiveText, redactUrlQuery } from './fuzz-trace.ts'
import type { FuzzHardError } from './fuzz-trace.ts'

export const MAX_PROBE_PAYLOAD_BYTES = 64 * 1024
export const MAX_BROWSER_ACTIONS = 500
export const MAX_PROBE_HARD_ERRORS = 500
export const MAX_VISITED_ROUTES = 100
export const MAX_PROBE_BATCH_EVENTS = 200

const ALLOWED_PROBE_KINDS = new Set([
  'probe_ready',
  'pageerror',
  'unhandledrejection',
  'resource_error',
  'console_error',
  'action',
  'telemetry_drop',
])

export const FUZZ_PROBE_SCRIPT = `(function installUiFuzzProbe() {
  if (window.__uiFuzzProbeInstalled) return;
  window.__uiFuzzProbeInstalled = true;

  var currentScript =
    document.currentScript ||
    Array.from(document.scripts).find(function (s) { return s.src && s.src.indexOf("/__fuzz/probe.js") !== -1; });
  var token = "";
  try {
    if (currentScript && currentScript.src) {
      token = new URL(currentScript.src, window.location.href).searchParams.get("t") || "";
    }
  } catch (err) {
    token = "";
  }
  if (!token) return;

  var endpoint = "/__fuzz/events?t=" + encodeURIComponent(token);
  var SENSITIVE_ATTR = /(pass|secret|token|bearer|key|pair|code|otp|totp|auth|cred|cookie|密码|密钥|令牌|验证码|授权|口令)/i;
  var SENSITIVE_VALUE = /(hachimi-pair-v\\d+:[A-Za-z0-9._~+/-]+|bearer\\s+[a-z0-9._~+/-]{6,}|(?:cookie|set-cookie)\\s*:[^\\r\\n]+|(?:sk-|ghp_|github_pat_|xox[baprs]-|AIza|AKIA|hch_dev_)[A-Za-z0-9._-]{8,})/gi;
  var MAX_BATCH_BYTES = 40 * 1024;
  var MAX_ACTION_QUEUE = 200;
  var MAX_ERROR_QUEUE = 500;
  var encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

  var errorQueue = [];
  var actionQueue = [];
  var flushTimer = null;
  var flushing = false;
  var clientFailedBatches = 0;
  var clientDroppedEvents = 0;
  var retryCount = 0;
  var resizeTimer = null;

  function utf8Bytes(str) {
    if (encoder) return encoder.encode(str).length;
    return unescape(encodeURIComponent(str)).length;
  }

  function safeStr(v) {
    if (v == null) return "";
    if (typeof v === "string") return v;
    if (typeof v === "symbol") return String(v);
    try {
      if (v instanceof Error) return typeof v.message === "string" ? v.message : "Error";
      if (typeof v === "object") {
        try { return JSON.stringify(v); } catch (jsonErr) { /* fallback */ }
      }
      return "" + v;
    } catch (err) {
      try {
        return Object.prototype.toString.call(v);
      } catch (err2) {
        return "[unstringifiable]";
      }
    }
  }

  function redactText(raw, isSensitiveField) {
    if (raw == null) return "";
    if (isSensitiveField) return "[REDACTED]";
    var str = safeStr(raw).replace(SENSITIVE_VALUE, "[REDACTED]");
    if (str.length >= 28 && !/\\s/.test(str) && /[A-Za-z]/.test(str) && /\\d/.test(str)) {
      return "[REDACTED]";
    }
    return str.length > 240 ? str.slice(0, 240) + "…" : str;
  }

  function isSensitiveElement(el) {
    if (!el || el.nodeType !== 1) return false;
    var type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    var hints = [
      el.getAttribute("name"),
      el.getAttribute("id"),
      el.getAttribute("aria-label"),
      el.getAttribute("placeholder"),
      el.getAttribute("autocomplete")
    ].filter(Boolean).join(" ");
    return SENSITIVE_ATTR.test(hints);
  }

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return null;
    var tag = el.tagName ? el.tagName.toLowerCase() : "unknown";
    var role = el.getAttribute("role") || undefined;
    var ariaLabel = el.getAttribute("aria-label") || undefined;
    var dataStatus = el.getAttribute("data-status") || undefined;
    var sensitive = isSensitiveElement(el);
    var rawText = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
    var text = rawText ? redactText(rawText.slice(0, 80), sensitive) : undefined;
    var out = { tag: tag };
    if (role) out.role = role;
    if (ariaLabel) out.ariaLabel = redactText(ariaLabel, sensitive);
    if (dataStatus) out.dataStatus = dataStatus;
    if (text) out.text = text;
    return out;
  }

  function currentPageContext() {
    return {
      url: window.location.pathname,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      dialogs: document.querySelectorAll('[role="dialog"], dialog[open]').length
    };
  }

  function clampEventSize(ev) {
    var wrapperOverhead = 14;
    var s = JSON.stringify(ev);
    if (utf8Bytes(s) + wrapperOverhead <= MAX_BATCH_BYTES) return ev;
    var copy = Object.assign({}, ev);
    if (typeof copy.message === "string") copy.message = copy.message.slice(0, 512) + "…";
    if (typeof copy.detail === "string") copy.detail = copy.detail.slice(0, 256) + "…";
    if (copy.target && typeof copy.target === "object") copy.target = { tag: copy.target.tag || "el" };
    return copy;
  }

  function scheduleFlush(delayMs) {
    if (flushTimer) {
      if (delayMs >= 25) return;
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    flushTimer = setTimeout(function () {
      flushTimer = null;
      void flush(false);
    }, delayMs);
  }

  function enqueueError(event) {
    if (errorQueue.length >= MAX_ERROR_QUEUE) {
      clientDroppedEvents += 1;
      errorQueue.shift();
    }
    var ctx = currentPageContext();
    errorQueue.push(clampEventSize(Object.assign({ ts: Date.now(), url: ctx.url, viewport: ctx.viewport, dialogs: ctx.dialogs, _q: "err" }, event)));
    scheduleFlush(25);
  }

  function enqueueAction(event) {
    if (!event.target) return;
    if (actionQueue.length >= MAX_ACTION_QUEUE) {
      clientDroppedEvents += 1;
      actionQueue.shift();
    }
    var ctx = currentPageContext();
    actionQueue.push(clampEventSize(Object.assign({ ts: Date.now(), url: ctx.url, viewport: ctx.viewport, dialogs: ctx.dialogs, _q: "act" }, event)));
    scheduleFlush(250);
  }

  function takeNextBatch() {
    var batch = [];
    var totalBytes = utf8Bytes('{"events":[],"clientTelemetry":{"droppedEvents":999999,"failedBatches":999999}}');
    function pullFrom(q) {
      while (q.length > 0) {
        var item = q[0];
        var clean = Object.assign({}, item);
        delete clean._q;
        var itemBytes = utf8Bytes(JSON.stringify(clean)) + (batch.length > 0 ? 1 : 0);
        if (batch.length > 0 && totalBytes + itemBytes > MAX_BATCH_BYTES) return false;
        q.shift();
        batch.push({ raw: item, clean: clean });
        totalBytes += itemBytes;
        if (batch.length >= 200) return false;
      }
      return true;
    }
    if (pullFrom(errorQueue)) {
      pullFrom(actionQueue);
    }
    return batch;
  }

  function requeueFront(batch) {
    for (var i = batch.length - 1; i >= 0; i -= 1) {
      var item = batch[i].raw;
      if (item._q === "err") errorQueue.unshift(item);
      else actionQueue.unshift(item);
    }
  }

  function recordDrop(count, status) {
    clientFailedBatches += 1;
    clientDroppedEvents += count;
    if (errorQueue.length < MAX_ERROR_QUEUE) {
      var ctx = currentPageContext();
      errorQueue.push({
        ts: Date.now(),
        url: ctx.url,
        viewport: ctx.viewport,
        dialogs: ctx.dialogs,
        _q: "err",
        kind: "telemetry_drop",
        failedBatches: clientFailedBatches,
        droppedEvents: clientDroppedEvents,
        status: status || 0
      });
    }
  }

  function sendBatch(batch, unloading) {
    var payload = JSON.stringify({
      events: batch.map(function (b) { return b.clean; }),
      clientTelemetry: { droppedEvents: clientDroppedEvents, failedBatches: clientFailedBatches }
    });
    return fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      keepalive: Boolean(unloading),
      credentials: "omit"
    }).then(function (res) {
      if (res.ok) {
        retryCount = 0;
        return true;
      }
      if (res.status === 413 && batch.length > 1) {
        var mid = Math.ceil(batch.length / 2);
        requeueFront(batch.slice(mid));
        return sendBatch(batch.slice(0, mid), unloading);
      }
      if (!unloading) {
        recordDrop(batch.length, res.status);
        retryCount += 1;
        if (retryCount <= 5) scheduleFlush(Math.min(2000, 200 * retryCount));
      }
      return false;
    }).catch(function () {
      if (!unloading) {
        recordDrop(batch.length, 0);
        retryCount += 1;
        if (retryCount <= 5) scheduleFlush(Math.min(2000, 200 * retryCount));
      }
      return false;
    });
  }

  function flush(unloading) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (unloading) {
      while (errorQueue.length > 0 || actionQueue.length > 0) {
        var unloadBatch = takeNextBatch();
        if (unloadBatch.length === 0) break;
        try { void sendBatch(unloadBatch, true); } catch (err) {}
      }
      return Promise.resolve();
    }
    if (flushing) return Promise.resolve();
    flushing = true;
    function step() {
      if (errorQueue.length === 0 && actionQueue.length === 0) {
        flushing = false;
        return Promise.resolve();
      }
      var batch = takeNextBatch();
      if (batch.length === 0) {
        flushing = false;
        return Promise.resolve();
      }
      return sendBatch(batch, false).then(function (ok) {
        if (!ok) {
          flushing = false;
          return;
        }
        return step();
      });
    }
    return step();
  }

  window.addEventListener("error", function (e) {
    if (e instanceof ErrorEvent) {
      enqueueError({
        kind: "pageerror",
        message: redactText(e.message || "Script error", false),
        source: e.filename ? safeStr(e.filename).slice(0, 120) : undefined,
        line: e.lineno || undefined
      });
    } else if (e.target && e.target !== window && e.target.nodeType === 1) {
      var t = e.target;
      var src = t.src || t.href || "";
      enqueueError({
        kind: "resource_error",
        tag: t.tagName ? t.tagName.toLowerCase() : "unknown",
        src: src ? redactText(safeStr(src), false) : undefined
      });
    }
  }, true);

  window.addEventListener("unhandledrejection", function (e) {
    var reason = e.reason instanceof Error ? safeStr(e.reason.message) : safeStr(e.reason);
    enqueueError({
      kind: "unhandledrejection",
      message: redactText(reason, false)
    });
  });

  var rawConsoleError = console.error;
  console.error = function () {
    var args = Array.prototype.slice.call(arguments);
    try {
      var msg = args.map(function (a) { return safeStr(a); }).join(" ");
      enqueueError({
        kind: "console_error",
        message: redactText(msg, false)
      });
    } catch (err) {
      enqueueError({ kind: "console_error", message: "[unserializable console.error]" });
    }
    return rawConsoleError.apply(this, args);
  };

  document.addEventListener("click", function (e) {
    if (e.isTrusted === false) return;
    var rawTarget = e.target && e.target.nodeType === 1 ? e.target : null;
    if (!rawTarget) return;
    var target = rawTarget.closest
      ? (rawTarget.closest("button, a, [role='button'], [role='tab'], [role='menuitem'], input, select, textarea") || rawTarget)
      : rawTarget;
    enqueueAction({ kind: "action", action: "click", target: describeElement(target) });
  }, true);

  document.addEventListener("change", function (e) {
    if (e.isTrusted === false) return;
    if (!e.target || e.target.nodeType !== 1) return;
    enqueueAction({ kind: "action", action: "change", target: describeElement(e.target) });
  }, true);

  document.addEventListener("submit", function (e) {
    if (e.isTrusted === false) return;
    if (!e.target || e.target.nodeType !== 1) return;
    enqueueAction({ kind: "action", action: "submit", target: describeElement(e.target) });
  }, true);

  document.addEventListener("keydown", function (e) {
    if (e.isTrusted === false) return;
    if ((e.key === "Enter" || e.key === "Escape") && e.target && e.target.nodeType === 1) {
      enqueueAction({ kind: "action", action: "keydown", key: e.key, target: describeElement(e.target) });
    }
  }, true);

  window.addEventListener("resize", function () {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      enqueueAction({ kind: "action", action: "resize", target: { tag: "window" } });
    }, 300);
  });

  window.addEventListener("popstate", function () {
    enqueueAction({ kind: "action", action: "navigate", target: { tag: "window" } });
  });

  window.addEventListener("pagehide", function () { void flush(true); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") void flush(true);
  });

  enqueueError({ kind: "probe_ready" });
})();
`

export type ViewportBucket = 'desktop' | 'mobile'

export type BrowserProbeTarget = {
  tag: string
  role?: string
  ariaLabel?: string
  dataStatus?: string
  text?: string
}

export type BrowserProbeAction = {
  atMs: number
  action: 'click' | 'change' | 'submit' | 'keydown' | 'resize' | 'navigate'
  key?: string
  url?: string
  viewport?: { width: number; height: number }
  dialogs?: number
  target: BrowserProbeTarget | null
}

export type BrowserProbeSnapshot = {
  probeReady: boolean
  telemetryHealthy: boolean
  rejectedRequests: number
  droppedEvents: number
  failedBatches: number
  browserActionCount: number
  browserActions: BrowserProbeAction[]
  hardErrors: FuzzHardError[]
  visitedRoutes: string[]
  visitedViewports: ViewportBucket[]
  coverageNudge: string
}

export type BrowserProbeCollector = {
  token: string
  validateToken: (candidate: string | null | undefined) => boolean
  recordRejectedRequest: () => void
  ingestPayload: (rawBody: string) => { ok: true; accepted: number } | { ok: false; status: 400 | 413; error: string }
  snapshot: () => BrowserProbeSnapshot
}

export function injectProbeIntoHtml(html: string, probeToken: string): string {
  if (!probeToken || /<script\b[^>]*src="\/__fuzz\/probe\.js/iu.test(html)) return html
  const scriptTag = `<script src="/__fuzz/probe.js?t=${encodeURIComponent(probeToken)}"></script>`
  if (/<head\b[^>]*>/iu.test(html)) {
    return html.replace(/<head\b[^>]*>/iu, (match) => `${match}${scriptTag}`)
  }
  if (/<\/head>/iu.test(html)) {
    return html.replace(/<\/head>/iu, (match) => `${scriptTag}${match}`)
  }
  if (/<\/body>/iu.test(html)) {
    return html.replace(/<\/body>/iu, (match) => `${scriptTag}${match}`)
  }
  return `${html}${scriptTag}`
}

export async function readBoundedRequestBody(
  incoming: IncomingMessage,
  maxBytes = MAX_PROBE_PAYLOAD_BYTES,
): Promise<{ ok: true; body: string } | { ok: false; status: 413; error: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let done = false

    incoming.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      totalBytes += buf.byteLength
      if (totalBytes > maxBytes) {
        done = true
        incoming.resume()
        resolve({ ok: false, status: 413, error: 'payload_too_large' })
        return
      }
      chunks.push(buf)
    })

    incoming.once('end', () => {
      if (done) return
      done = true
      resolve({ ok: true, body: Buffer.concat(chunks).toString('utf8') })
    })

    incoming.once('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function optNum(rec: Record<string, unknown>, key: string): number | undefined {
  const val = rec[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function optStr(rec: Record<string, unknown>, key: string): string | undefined {
  const val = rec[key]
  return typeof val === 'string' ? val : undefined
}

export function createBrowserProbeCollector(options?: { secretScrubber?: (text: string) => string }): BrowserProbeCollector {
  const token = randomBytes(24).toString('base64url')
  const tokenBytes = Buffer.from(token, 'utf8')
  let probeReady = false
  let rejectedRequests = 0
  let droppedEvents = 0
  let failedBatches = 0
  let browserActionCount = 0
  const browserActions: BrowserProbeAction[] = []
  const hardErrors: FuzzHardError[] = []
  const visitedRoutes = new Set<string>()
  const visitedViewports = new Set<ViewportBucket>()

  const scrubStr = (raw: string): string => {
    const first = redactSensitiveText(redactUrlQuery(raw))
    return options?.secretScrubber ? options.secretScrubber(first) : first
  }

  const scrubOptional = (raw: string | undefined, maxLen = 240): string | undefined => {
    if (!raw) return undefined
    const cleaned = scrubStr(raw).trim()
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned
  }

  const scrubTarget = (raw: unknown): BrowserProbeTarget | null => {
    const rec = asRecord(raw)
    if (!rec) return null
    const tag = scrubOptional(optStr(rec, 'tag'), 40) ?? 'unknown'
    const role = scrubOptional(optStr(rec, 'role'), 40)
    const ariaLabel = scrubOptional(optStr(rec, 'ariaLabel'), 100)
    const dataStatus = scrubOptional(optStr(rec, 'dataStatus'), 40)
    const text = scrubOptional(optStr(rec, 'text'), 100)
    return {
      tag,
      ...(role ? { role } : {}),
      ...(ariaLabel ? { ariaLabel } : {}),
      ...(dataStatus ? { dataStatus } : {}),
      ...(text ? { text } : {}),
    }
  }

  function validateToken(candidate: string | null | undefined): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0) return false
    const candidateBytes = Buffer.from(candidate, 'utf8')
    if (candidateBytes.byteLength !== tokenBytes.byteLength) return false
    return timingSafeEqual(candidateBytes, tokenBytes)
  }

  function recordRejectedRequest() {
    rejectedRequests += 1
  }

  function recordViewportAndRoute(ev: Record<string, unknown>): {
    url?: string
    viewport?: { width: number; height: number }
    dialogs?: number
  } {
    const rawUrl = optStr(ev, 'url')
    const pathnameOnly = rawUrl ? rawUrl.split('#', 1)[0]?.split('?', 1)[0] : undefined
    const url = scrubOptional(pathnameOnly, 160)
    if (url && visitedRoutes.size < MAX_VISITED_ROUTES) visitedRoutes.add(url)
    const vpRec = asRecord(ev.viewport)
    let viewport: { width: number; height: number } | undefined
    if (vpRec) {
      const width = optNum(vpRec, 'width')
      const height = optNum(vpRec, 'height')
      if (width !== undefined && height !== undefined && width > 0 && height > 0) {
        viewport = { width: Math.trunc(width), height: Math.trunc(height) }
        visitedViewports.add(viewport.width >= 900 ? 'desktop' : 'mobile')
      }
    }
    const dialogs = optNum(ev, 'dialogs')
    return { url, viewport, dialogs: dialogs !== undefined ? Math.max(0, Math.trunc(dialogs)) : undefined }
  }

  function pushHardError(err: FuzzHardError) {
    if (hardErrors.length >= MAX_PROBE_HARD_ERRORS) {
      droppedEvents += 1
      return
    }
    hardErrors.push(err)
  }

  function ingestPayload(rawBody: string): { ok: true; accepted: number } | { ok: false; status: 400 | 413; error: string } {
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_PROBE_PAYLOAD_BYTES) {
      rejectedRequests += 1
      return { ok: false, status: 413, error: 'payload_too_large' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      rejectedRequests += 1
      return { ok: false, status: 400, error: 'invalid_json' }
    }
    const root = asRecord(parsed)
    if (!root || !Array.isArray(root.events)) {
      rejectedRequests += 1
      return { ok: false, status: 400, error: 'invalid_events_payload' }
    }

    const clientTelemetry = asRecord(root.clientTelemetry)
    if (clientTelemetry) {
      const cDropped = optNum(clientTelemetry, 'droppedEvents')
      const cFailed = optNum(clientTelemetry, 'failedBatches')
      if (cDropped !== undefined && cDropped > 0) droppedEvents = Math.max(droppedEvents, Math.trunc(cDropped))
      if (cFailed !== undefined && cFailed > 0) failedBatches = Math.max(failedBatches, Math.trunc(cFailed))
    }

    const events = root.events.slice(0, MAX_PROBE_BATCH_EVENTS)
    if (root.events.length > MAX_PROBE_BATCH_EVENTS) {
      droppedEvents += root.events.length - MAX_PROBE_BATCH_EVENTS
    }

    let accepted = 0
    for (const item of events) {
      const ev = asRecord(item)
      if (!ev) continue
      const kind = optStr(ev, 'kind')
      if (!kind || !ALLOWED_PROBE_KINDS.has(kind)) continue

      const ts = optNum(ev, 'ts')
      const atMs = ts !== undefined && ts > 0 ? Math.trunc(ts) : Date.now()
      const ctx = recordViewportAndRoute(ev)

      if (kind === 'probe_ready') {
        probeReady = true
        accepted += 1
        continue
      }

      if (kind === 'telemetry_drop') {
        const deltaFailed = Math.max(1, Math.trunc(optNum(ev, 'failedBatches') ?? 1))
        const deltaDropped = Math.max(0, Math.trunc(optNum(ev, 'droppedEvents') ?? 0))
        failedBatches = Math.max(failedBatches, deltaFailed)
        droppedEvents = Math.max(droppedEvents, deltaDropped)
        accepted += 1
        continue
      }

      if (kind === 'pageerror') {
        const message = scrubOptional(optStr(ev, 'message'), 300) ?? 'Script error'
        const source = scrubOptional(optStr(ev, 'source'), 160)
        const line = optNum(ev, 'line')
        const detail = source ? `${source}${line !== undefined ? `:${Math.trunc(line)}` : ''}` : undefined
        pushHardError({ atMs, source: 'pageerror', kind: 'pageerror', message, path: ctx.url, detail })
        accepted += 1
        continue
      }

      if (kind === 'unhandledrejection') {
        const message = scrubOptional(optStr(ev, 'message'), 300) ?? 'Unhandled promise rejection'
        pushHardError({ atMs, source: 'unhandledrejection', kind: 'unhandledrejection', message, path: ctx.url })
        accepted += 1
        continue
      }

      if (kind === 'resource_error') {
        const tag = scrubOptional(optStr(ev, 'tag'), 32) ?? 'resource'
        const src = scrubOptional(optStr(ev, 'src'), 200)
        const message = src ? `Resource load failed (${tag}): ${src}` : `Resource load failed (${tag})`
        pushHardError({ atMs, source: 'resource_error', kind: 'resource_error', message, path: src ?? ctx.url, detail: tag })
        accepted += 1
        continue
      }

      if (kind === 'console_error') {
        const message = scrubOptional(optStr(ev, 'message'), 300) ?? 'console.error'
        pushHardError({ atMs, source: 'console', kind: 'console_error', message, path: ctx.url })
        accepted += 1
        continue
      }

      if (kind === 'action') {
        const action = optStr(ev, 'action')
        if (action !== 'click' && action !== 'change' && action !== 'submit' && action !== 'keydown' && action !== 'resize' && action !== 'navigate') continue
        const key = action === 'keydown' ? scrubOptional(optStr(ev, 'key'), 24) : undefined
        if (action === 'keydown' && key !== 'Enter' && key !== 'Escape') continue
        const target = scrubTarget(ev.target)
        if (!target && action !== 'resize' && action !== 'navigate') continue
        if (action !== 'resize' && action !== 'navigate') browserActionCount += 1
        const entry: BrowserProbeAction = {
          atMs,
          action,
          ...(key ? { key } : {}),
          ...(ctx.url ? { url: ctx.url } : {}),
          ...(ctx.viewport ? { viewport: ctx.viewport } : {}),
          ...(ctx.dialogs !== undefined ? { dialogs: ctx.dialogs } : {}),
          target: target ?? { tag: 'window' },
        }
        if (browserActions.length >= MAX_BROWSER_ACTIONS) browserActions.shift()
        browserActions.push(entry)
        accepted += 1
      }
    }

    return { ok: true, accepted }
  }

  function buildCoverageNudge(): string {
    const viewports = Array.from(visitedViewports)
    const routes = Array.from(visitedRoutes).slice(0, 6)
    const nudges: string[] = []
    if (!visitedViewports.has('desktop')) nudges.push('Desktop viewport (1280x800) not yet visited.')
    if (!visitedViewports.has('mobile')) nudges.push('Mobile viewport (390x844) not yet visited.')
    if (browserActions.length >= 6) {
      const tail = browserActions.slice(-6)
      const sigs = tail.map((a) => `${a.action}:${a.target?.tag ?? ''}:${a.target?.text ?? ''}:${a.url ?? ''}`)
      if (new Set(sigs).size <= 2) {
        nudges.push('Recent actions appear repetitive; vary route, panel, theme, or locale.')
      }
    }
    if (visitedRoutes.size <= 1 && browserActionCount >= 10) {
      nudges.push('Only 1 route visited so far; exercise Settings, Tasks, or secondary panels.')
    }
    const base = `viewports=[${viewports.join(',') || 'none'}] routes=[${routes.join(',') || 'none'}] actions=${browserActionCount}`
    return nudges.length > 0 ? `${base} | ${nudges.join(' ')}` : base
  }

  function snapshot(): BrowserProbeSnapshot {
    const telemetryHealthy = rejectedRequests === 0 && droppedEvents === 0 && failedBatches === 0
    return {
      probeReady,
      telemetryHealthy,
      rejectedRequests,
      droppedEvents,
      failedBatches,
      browserActionCount,
      browserActions: [...browserActions],
      hardErrors: [...hardErrors],
      visitedRoutes: Array.from(visitedRoutes),
      visitedViewports: Array.from(visitedViewports),
      coverageNudge: buildCoverageNudge(),
    }
  }

  return { token, validateToken, recordRejectedRequest, ingestPayload, snapshot }
}

export function mergeHardErrors(proxyErrors: readonly FuzzHardError[], probeErrors: readonly FuzzHardError[]): FuzzHardError[] {
  const keyOf = (err: FuzzHardError) =>
    `${err.atMs}|${err.source}|${err.kind ?? ''}|${err.path ?? ''}|${err.detail ?? ''}|${err.status ?? ''}|${err.code ?? ''}|${err.message}`
  const proxyKeys = new Set(proxyErrors.map(keyOf))
  return [...proxyErrors, ...probeErrors.filter((err) => !proxyKeys.has(keyOf(err)))].sort((a, b) => a.atMs - b.atMs)
}
