(function installUiFuzzProbe() {
  if (window.__uiFuzzProbeInstalled) return;
  window.__uiFuzzProbeInstalled = true;

  const currentScript =
    document.currentScript ||
    Array.from(document.scripts).find((s) => s.src && s.src.includes("/__fuzz/probe.js"));
  let token = "";
  try {
    if (currentScript && currentScript.src) {
      token = new URL(currentScript.src, window.location.href).searchParams.get("t") || "";
    }
  } catch {
    token = "";
  }
  if (!token) return;

  const endpoint = "/__fuzz/events?t=" + encodeURIComponent(token);
  const SENSITIVE_ATTR = /(pass|secret|token|bearer|key|pair|code|otp|totp|auth|cred|cookie)/i;
  const SENSITIVE_VALUE = /(hachimi-pair-v\d+:|bearer\s+[a-z0-9._~+/-]{8,}|(?:sk|ghp|github_pat|xox[baprs]|AIza|AKIA)[A-Za-z0-9._-]{12,})/i;
  const MAX_BATCH_BYTES = 44 * 1024;
  const MAX_QUEUE = 200;

  const queue = [];
  const pendingSends = new Set();
  let flushTimer = null;

  function redactText(raw, isSensitiveField) {
    if (raw == null) return "";
    const str = String(raw);
    if (isSensitiveField) return "[REDACTED]";
    if (SENSITIVE_VALUE.test(str)) return "[REDACTED]";
    if (str.length >= 28 && !/\s/.test(str) && /[A-Za-z]/.test(str) && /\d/.test(str)) {
      return "[REDACTED]";
    }
    return str.length > 120 ? str.slice(0, 120) + "…" : str;
  }

  function isSensitiveElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    const hints = [
      el.getAttribute("name"),
      el.getAttribute("id"),
      el.getAttribute("aria-label"),
      el.getAttribute("placeholder"),
      el.getAttribute("autocomplete"),
    ]
      .filter(Boolean)
      .join(" ");
    return SENSITIVE_ATTR.test(hints);
  }

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || undefined;
    const ariaLabel = el.getAttribute("aria-label") || undefined;
    const dataStatus = el.getAttribute("data-status") || undefined;
    const sensitive = isSensitiveElement(el);
    const rawText = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    const text = rawText ? redactText(rawText.slice(0, 80), false) : undefined;
    const val = "value" in el && typeof el.value === "string" ? redactText(el.value, sensitive) : undefined;
    return {
      tag,
      ...(role ? { role } : {}),
      ...(ariaLabel ? { ariaLabel: redactText(ariaLabel, false) } : {}),
      ...(dataStatus ? { dataStatus } : {}),
      ...(text ? { text } : {}),
      ...(val !== undefined ? { value: val } : {}),
    };
  }

  function currentPageContext() {
    return {
      url: window.location.pathname + window.location.hash,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      dialogs: document.querySelectorAll('[role="dialog"], dialog[open]').length,
    };
  }

  function enqueue(event) {
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push({
      ts: Date.now(),
      ...currentPageContext(),
      ...event,
    });
    if (!flushTimer) {
      flushTimer = setTimeout(flush, 250);
    }
  }

  function flush(unloading) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    while (queue.length > 0) {
      const batch = [];
      let bytes = 2;
      while (queue.length > 0) {
        const next = queue[0];
        const serialized = JSON.stringify(next);
        if (batch.length > 0 && bytes + serialized.length + 1 > MAX_BATCH_BYTES) break;
        queue.shift();
        batch.push(next);
        bytes += serialized.length + 1;
      }
      if (batch.length === 0) break;
      try {
        const send = fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ events: batch }),
          ...(unloading ? { keepalive: true } : {}),
          credentials: "omit",
        }).catch(() => {});
        pendingSends.add(send);
        send.finally(() => pendingSends.delete(send));
      } catch {
        // Ignore transport errors during teardown.
      }
    }
    return Promise.all([...pendingSends]).then(() => undefined);
  }
  window.__uiFuzzFlush = () => flush(false);

  // 1. Capture JS runtime errors and resource load failures (capture phase catches chunk/img 404s).
  window.addEventListener(
    "error",
    (e) => {
      if (e instanceof ErrorEvent) {
        enqueue({
          kind: "pageerror",
          message: redactText(e.message || "Script error", false),
          source: e.filename ? String(e.filename).slice(0, 120) : undefined,
          line: e.lineno || undefined,
        });
      } else if (e.target && e.target !== window && e.target.nodeType === 1) {
        const t = e.target;
        const src = t.src || t.href || "";
        enqueue({
          kind: "resource_error",
          tag: t.tagName ? t.tagName.toLowerCase() : "unknown",
          src: src ? redactText(String(src), false) : undefined,
        });
      }
    },
    true
  );

  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason instanceof Error ? e.reason.message : String(e.reason);
    enqueue({
      kind: "unhandledrejection",
      message: redactText(reason, false),
    });
  });

  const rawConsoleError = console.error;
  console.error = function (...args) {
    try {
      const msg = args
        .map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : JSON.stringify(a)))
        .join(" ");
      enqueue({
        kind: "console_error",
        message: redactText(msg.slice(0, 240), false),
      });
    } catch {
      enqueue({ kind: "console_error", message: "[unserializable console.error]" });
    }
    return rawConsoleError.apply(this, args);
  };

  // Offer a direction, never activate a control from page script. Only the next
  // trusted click on this exact DOM element can consume a draw as a match.
  const INTERACTIVE_SELECTOR =
    'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="switch"], [role="option"], [role="checkbox"], [role="radio"], summary, input, select, textarea';
  let pendingDraw = null;
  window.__uiFuzzDraw = async () => {
    pendingDraw = null;
    const candidates = [];
    for (const el of document.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (el.matches(':disabled, input[type="password"], input[type="file"], input[type="hidden"]') ||
          el.closest('[inert], [aria-disabled="true"], [aria-hidden="true"]') ||
          (el instanceof HTMLAnchorElement && el.origin !== location.origin) ||
          !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const rect = el.getBoundingClientRect();
      const x = Math.floor(rect.left + rect.width / 2);
      const y = Math.floor(rect.top + rect.height / 2);
      if (!rect.width || !rect.height || !el.contains(document.elementFromPoint(x, y))) continue;
      candidates.push({ el, x, y });
    }
    if (candidates.length < 2) return { count: candidates.length, reason: "Find more visible controls first" };
    const res = await fetch("/__fuzz/draw?t=" + encodeURIComponent(token) + "&count=" + candidates.length,
      { method: "POST", credentials: "omit" });
    if (!res.ok) throw new Error("Could not draw a control");
    const { draw, index, count } = await res.json();
    const { el, x, y } = candidates[index];
    if (!el.isConnected || !el.contains(document.elementFromPoint(x, y))) return { draw, stale: true };
    pendingDraw = { el, draw };
    const { tag, ariaLabel, text } = describeElement(el);
    return { draw, index, count, x, y, tag, label: ariaLabel || text };
  };

  // 2. Lightweight redacted user-action recording (capture phase).
  document.addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted) return;
      const draw = pendingDraw && e.composedPath().includes(pendingDraw.el) ? pendingDraw.draw : undefined;
      pendingDraw = null;
      const target = e.target && e.target.closest ? e.target.closest(INTERACTIVE_SELECTOR) || e.target : e.target;
      enqueue({
        kind: "action",
        action: "click",
        doubleClick: e.detail === 2,
        draw,
        target: describeElement(target),
      });
    },
    true
  );

  document.addEventListener(
    "change",
    (e) => {
      enqueue({
        kind: "action",
        action: "change",
        target: describeElement(e.target),
      });
    },
    true
  );

  document.addEventListener(
    "submit",
    (e) => {
      enqueue({
        kind: "action",
        action: "submit",
        target: describeElement(e.target),
      });
    },
    true
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        enqueue({
          kind: "action",
          action: "keydown",
          key: e.key === "Enter" && e.shiftKey ? "Shift+Enter" : e.key,
          target: describeElement(e.target),
        });
      }
    },
    true
  );

  window.addEventListener("pagehide", () => flush(true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush(true);
  });

  enqueue({ kind: "probe_ready" });
})();
