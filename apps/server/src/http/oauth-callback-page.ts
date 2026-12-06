import { createHash } from 'node:crypto'

const callbackStyles = `:root {
  color-scheme: light dark;
  --bg: #f6f6f8;
  --bg-glow-ok: rgba(29, 108, 245, 0.08);
  --bg-glow-err: rgba(172, 48, 57, 0.08);
  --card: #ffffff;
  --secondary: #f3f3f5;
  --stage-ok: linear-gradient(180deg, #f5f9ff 0%, #eef4fc 100%);
  --stage-err: linear-gradient(180deg, #fdf6f6 0%, #f8eeee 100%);
  --fg: #111113;
  --muted: #626268;
  --subtle: #707076;
  --border: rgba(0, 0, 0, 0.075);
  --divider: rgba(0, 0, 0, 0.055);
  --ok: #2f8a3e;
  --ok-bg: rgba(54, 150, 69, 0.11);
  --err: #ac3039;
  --err-bg: rgba(172, 48, 57, 0.1);
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 14px 36px rgba(17, 17, 19, 0.075);
  --pixel-ink: #152031;
  --pixel-edge: #152031;
  --pixel-fur: #fffaf0;
  --pixel-shade: #c5daf5;
  --pixel-accent: #1d6cf5;
  --pixel-night: #254878;
  --pixel-rim: 0;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111113;
    --bg-glow-ok: rgba(115, 170, 255, 0.11);
    --bg-glow-err: rgba(255, 153, 158, 0.1);
    --card: #1b1b1e;
    --secondary: #222226;
    --stage-ok: linear-gradient(180deg, #1d2533 0%, #171d28 100%);
    --stage-err: linear-gradient(180deg, #2a1f22 0%, #22191c 100%);
    --fg: #f4f4f5;
    --muted: #ababb2;
    --subtle: #99999f;
    --border: rgba(255, 255, 255, 0.09);
    --divider: rgba(255, 255, 255, 0.065);
    --ok: #65bd72;
    --ok-bg: rgba(101, 189, 114, 0.14);
    --err: #ff999e;
    --err-bg: rgba(255, 153, 158, 0.14);
    --shadow: 0 2px 6px rgba(0, 0, 0, 0.28), 0 20px 48px rgba(0, 0, 0, 0.48);
    --pixel-ink: #162236;
    --pixel-edge: #94a8c5;
    --pixel-fur: #fff6e5;
    --pixel-shade: #a9c8ee;
    --pixel-accent: #73aaff;
    --pixel-night: #254776;
    --pixel-rim: 2;
  }
}

* {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  min-height: 100%;
}

body {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: max(20px, env(safe-area-inset-top)) max(18px, env(safe-area-inset-right))
    max(20px, env(safe-area-inset-bottom)) max(18px, env(safe-area-inset-left));
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

body[data-state="success"] {
  background-image: radial-gradient(circle at 50% 0%, var(--bg-glow-ok), transparent 58%);
}

body[data-state="error"] {
  background-image: radial-gradient(circle at 50% 0%, var(--bg-glow-err), transparent 58%);
}

.card {
  width: 100%;
  max-width: 420px;
  border-radius: 24px;
  border: 1px solid var(--border);
  background: var(--card);
  box-shadow: var(--shadow);
  padding: 20px 22px 22px;
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--fg);
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.brand-mark {
  display: block;
  width: 22px;
  height: 22px;
  flex: none;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 560;
  line-height: 1.25;
}

.pill-dot {
  width: 7px;
  height: 7px;
  border-radius: 9999px;
  flex: none;
}

body[data-state="success"] .pill {
  background: var(--ok-bg);
  color: var(--ok);
}

body[data-state="success"] .pill-dot {
  background: var(--ok);
}

body[data-state="error"] .pill {
  background: var(--err-bg);
  color: var(--err);
}

body[data-state="error"] .pill-dot {
  background: var(--err);
}

.stage {
  position: relative;
  display: grid;
  place-items: center;
  height: 164px;
  border-radius: 18px;
  border: 1px solid var(--divider);
  overflow: hidden;
  margin-bottom: 20px;
}

body[data-state="success"] .stage {
  background: var(--stage-ok);
}

body[data-state="error"] .stage {
  background: var(--stage-err);
}

.mascot {
  display: block;
  position: relative;
  z-index: 1;
}

.mascot-success {
  width: 112px;
  height: 119px;
}

.mascot-error {
  width: 112px;
  height: 91px;
}

.paw-accent {
  position: absolute;
  width: 28px;
  height: 25px;
  opacity: 0.22;
}

.paw-left {
  left: 16px;
  bottom: 14px;
  transform: rotate(-16deg);
}

.paw-right {
  right: 16px;
  top: 14px;
  transform: rotate(18deg);
}

.p-ink {
  fill: var(--pixel-ink);
  stroke: var(--pixel-edge);
  stroke-width: var(--pixel-rim);
  paint-order: stroke fill;
}

.p-night {
  fill: var(--pixel-night);
}

.p-shade {
  fill: var(--pixel-shade);
}

.p-fur {
  fill: var(--pixel-fur);
}

.p-accent {
  fill: var(--pixel-accent);
}

.copy {
  text-align: center;
  padding-inline: 4px;
}

h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 640;
  line-height: 1.3;
  letter-spacing: -0.02em;
  color: var(--fg);
}

.desc {
  margin: 10px 0 0;
  font-size: 14.5px;
  line-height: 1.6;
  color: var(--muted);
}

.hint {
  margin-top: 20px;
  padding: 12px 14px;
  border-radius: 14px;
  border: 1px solid var(--divider);
  background: var(--secondary);
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--subtle);
}

.hint-icon {
  width: 16px;
  height: 16px;
  margin-top: 2px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.85;
  stroke-linecap: round;
  stroke-linejoin: round;
}

body[data-state="success"] .hint-icon {
  color: var(--ok);
}

body[data-state="error"] .hint-icon {
  color: var(--err);
}

@media (prefers-reduced-motion: no-preference) {
  .card {
    animation: card-enter 220ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }

  .mascot {
    animation: mascot-float 3.6s ease-in-out infinite;
  }
}

@keyframes card-enter {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.99);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes mascot-float {
  0%,
  100% {
    transform: translateY(0);
  }
  50% {
    transform: translateY(-4px);
  }
}

@media (max-width: 440px) {
  .card {
    border-radius: 22px;
    padding: 18px 18px 20px;
  }

  .stage {
    height: 152px;
  }

  h1 {
    font-size: 20px;
  }
}`

const styleHash = createHash('sha256').update(callbackStyles).digest('base64')

export const oauthCallbackCsp =
  `default-src 'none'; style-src 'sha256-${styleHash}'; frame-ancestors 'none'; base-uri 'none'`

const brandMoonSvg = `<svg class="brand-mark" viewBox="0 0 24 24" shape-rendering="crispEdges" aria-hidden="true" focusable="false">`
  + `<path class="p-ink" d="M1 10H2V8H3V6H4V5H5V4H6V3H7V2H9V1H16V2H17V3H19V4H20V5H21V6H22V17H21V19H20V20H21V22H3V20H4V18H3V16H2V15H1Z"/>`
  + `<path class="p-night" d="M19 17H20V16H21V17H20V18H19Z"/>`
  + `<path class="p-shade" d="M2 10H3V11H4V13H5V14H6V15H7V16H8V17H6V18H4V16H3V14H2Z M4 21H5V20H10V21H9V22H4Z M7 7H8V6H9V5H10V4H11V5H10V6H9V7H8V14H7Z M8 14H9V15H8Z M12 3H13V4H12Z M14 21H16V20H20V22H14Z M15 2H16V3H15Z"/>`
  + `<path class="p-fur" d="M2 14H3V15H2Z M3 8H4V6H5V5H6V4H7V3H9V2H15V3H12V4H10V5H9V6H8V7H7V14H8V15H9V16H7V15H6V14H5V13H4V11H3Z M4 20H5V21H4Z M6 18H8V19H10V18H9V17H10V15H15V17H16V19H15V20H14V21H10V20H6Z M10 10H11V11H13V10H14V12H15V13H14V14H10Z M10 19V20H13V19Z M13 7H14V8H13Z M16 19H19V20H16Z M17 14H18V15H17Z M20 11H21V12H20Z"/>`
  + `<path class="p-accent" d="M10 14H14V15H10Z M18 5h1v1h1v1h1v1h-1v1h-1v1h-1V9h-1V8h-1V7h1V6h1Z"/>`
  + `<path class="p-fur" d="M18 6h1v1h1v1h-1v1h-1V8h-1V7h1Z"/>`
  + `</svg>`

const successCatSvg = `<svg class="mascot mascot-success" viewBox="0 0 32 34" shape-rendering="crispEdges" aria-hidden="true" focusable="false">`
  + `<path class="p-ink" d="M1 13H2V10H3V8H4V7H5V6H6V5H7V4H8V3H10V2H13V1H22V2H23V4H22V5H18V6H15V7H14V8H13V9H12V10H11V12H10V18H12V19H11V20H12V21H13V20H14V18H15V16H14V13H15V10H18V11H19V12H20V10H23V13H24V16H23V18H24V20H25V24H26V23H27V22H28V20H31V24H30V26H29V28H28V29H26V30H24V31H20V32H14V31H10V30H7V29H6V28H4V26H3V24H2V22H1Z M23 7H24V6H26V4H28V6H30V7H31V8H30V9H29V10H28V12H26V10H25V9H23Z"/>`
  + `<path class="p-night" d="M26 5H28V6H26Z"/>`
  + `<path class="p-shade" d="M1 21H2V13H3V16H5V19H6V20H7V21H8V23H9V24H10V25H12V26H14V27H17V26H18V28H16V29H15V31H13V30H10V29H7V28H6V26H4V24H3V21H2V22H1Z M18 11H19V12H18Z M21 29H22V27H24V26H26V25H29V26H28V27H27V28H26V29H24V30H21Z M26 8H27V9H26Z M27 6H28V7H27Z M27 9H28V10H27Z"/>`
  + `<path class="p-fur" d="M3 11H4V9H5V8H6V7H7V6H8V4H10V3H13V2H21V3H18V4H15V6H13V7H12V8H11V9H10V12H9V18H10V21H11V23H13V24H14V25H16V24H15V23H14V20H15V19H16V18H22V19H23V21H24V24H23V25H20V26H21V29H20V30H19V31H16V29H18V28H19V26H18V25H16V26H17V27H14V26H12V25H10V24H9V23H8V21H7V20H6V19H5V16H3Z M15 14H16V11H17V12H18V13H20V12H21V11H22V14H23V16H22V17H16V16H15Z M22 26H24V25H26V24H28V23H29V21H30V24H29V25H26V26H24V27H22Z M25 7H26V6H27V7H29V8H28V9H27V8H25Z"/>`
  + `<path class="p-accent" d="M16 17H22V18H16Z M24 7H25V6H26V7H25V8H24Z M25 8H26V9H25Z M26 9H27V10H26Z M28 6H29V7H28Z M28 8H29V7H30V8H29V9H28Z"/>`
  + `</svg>`

const errorCatSvg = `<svg class="mascot mascot-error" viewBox="0 0 26 21" shape-rendering="crispEdges" aria-hidden="true" focusable="false">`
  + `<path class="p-ink" d="M1 11H2V8H3V7H6V2H7V1H10V2H11V4H14V2H15V1H18V2H19V6H20V7H22V8H23V9H24V11H25V13H22V20H4V19H3V13H1Z"/>`
  + `<path class="p-shade" d="M2 11H3V9H4V8H6V11H5V12H2Z M4 14H5V13H21V19H5V17H4Z M20 8H22V10H23V12H21V11H20Z"/>`
  + `<path class="p-fur" d="M4 12H21V13H4Z M7 3H8V2H10V4H11V5H14V4H15V2H17V3H18V6H19V9H18V11H8V10H7V6H8V5H7Z M10 7V9H11V7Z M14 7V9H15V7Z"/>`
  + `<path class="p-accent" d="M10 7H11V9H10Z M14 7H15V9H14Z"/>`
  + `</svg>`

function pawSvg(side: 'paw-left' | 'paw-right') {
  return `<svg class="paw-accent ${side}" viewBox="0 0 24 21" shape-rendering="crispEdges" aria-hidden="true" focusable="false">`
    + `<path class="p-ink" d="M1 7H2V6H4V5H5V2H6V1H10V2H11V3H12V2H13V1H17V2H18V3H19V6H22V12H21V13H20V17H19V18H18V19H17V20H6V19H5V17H4V13H3V12H2V11H1Z"/>`
    + `<path class="p-fur" d="M2 8H3V7H5V8H6V11H5V12H4V11H3V10H2Z M5 13H6V12H7V9H10V8H14V7H13V4H14V3H15V2H16V3H17V7H16V8H14V9H15V10H16V11H17V12H18V17H17V18H13V17H10V18H7V17H6V16H5Z M6 3H7V2H9V3H10V7H9V8H7V7H6Z M17 8H18V7H21V11H20V12H19V11H18V10H17Z"/>`
    + `<path class="p-accent" d="M8 12H10V10H13V11H14V12H15V13H16V15H15V16H13V15H10V16H8Z"/>`
    + `</svg>`
}

const successIconSvg = `<svg class="hint-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><circle cx="10" cy="10" r="8"/><path d="M6.7 10.2l2.1 2.1 4.6-4.7"/></svg>`

const errorIconSvg = `<svg class="hint-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><circle cx="10" cy="10" r="8"/><path d="M10 6.5v4.2"/><path d="M10 13.6h.01"/></svg>`

export function oauthCallbackHeaders(): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': oauthCallbackCsp,
    'x-content-type-options': 'nosniff',
  }
}

export function renderOauthCallbackPage(success: boolean, locale: 'zh-CN' | 'en' = 'zh-CN'): string {
  const state = success ? 'success' : 'error'
  const copy = locale === 'zh-CN'
    ? {
      lang: 'zh-CN',
      title: success ? '应用授权已完成' : '应用授权无效或已过期',
      badge: success ? '已完成' : '已失效',
      description: success ? '可关闭此页并返回 Hachimi。' : '可关闭此页并返回 Hachimi 重新发起授权。',
      hint: success
        ? '连接状态会自动同步到当前会话，无须在此页面停留。'
        : '出于安全保护，授权链接仅单次有效且限时生效；如已超时或重复打开，请重新连接。',
    }
    : {
      lang: 'en',
      title: success ? 'App Authorization Complete' : 'App Authorization Invalid or Expired',
      badge: success ? 'Connected' : 'Expired',
      description: success
        ? 'You can close this page and return to Hachimi.'
        : 'You can close this page and return to Hachimi to reconnect.',
      hint: success
        ? 'Your connection status syncs automatically to the active conversation.'
        : 'For security, authorization links are single-use and time-limited. Start a new connection if needed.',
    }
  const mascot = success ? successCatSvg : errorCatSvg
  const hintIcon = success ? successIconSvg : errorIconSvg

  return `<!doctype html><html lang="${copy.lang}"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`
    + `<title>${copy.title}</title>`
    + `<style>${callbackStyles}</style>`
    + `</head><body data-state="${state}">`
    + `<main class="card" aria-labelledby="callback-title">`
    + `<header class="topbar">`
    + `<div class="brand">${brandMoonSvg}<span>Hachimi</span></div>`
    + `<span class="pill" aria-live="polite"><span class="pill-dot" aria-hidden="true"></span>${copy.badge}</span>`
    + `</header>`
    + `<div class="stage" aria-hidden="true">${pawSvg('paw-left')}${mascot}${pawSvg('paw-right')}</div>`
    + `<section class="copy">`
    + `<h1 id="callback-title">${copy.title}</h1>`
    + `<p class="desc">${copy.description}</p>`
    + `</section>`
    + `<div class="hint" role="note">${hintIcon}<span>${copy.hint}</span></div>`
    + `</main></body></html>`
}
