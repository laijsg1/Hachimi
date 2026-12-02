export const rootIgnores = [
  'references/**', '**/node_modules/**', '**/dist/**', '**/coverage/**',
  '**/playwright-report/**', '**/test-results/**', '**/generated/**', '**/__generated__/**',
  'apps/web/ios/App/App/public/**', 'apps/web/ios/capacitor-cordova-ios-plugins/**', 'apps/desktop/src-tauri/target/**',
  '**/*.generated.*', '**/framework/vendor/**',
]

export const sourceFiles = '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'
export const launcher = 'apps/server/src/acp/process-launcher.ts'
export const testLauncher = 'tools/hachimi-ctl/src/isolated-process.ts'
export const sqliteDirectories = ['apps/server/src/db', 'apps/composio-broker/src/db']

export const childProcess = '^(?:node:)?child_process(?:/|$)'
export const sqlite = '^(?:better-sqlite3(?:/|$)|(?:node|bun):sqlite$)'
export const acpSdk = '^@agentclientprotocol/sdk(?:/|$)'
export const productTransport = '^(?:@(?:capacitor(?:-community)?|tauri-apps|novnc)/|(?:ws|isomorphic-ws|undici|axios|socket\\.io-client|eventsource|@microsoft/fetch-event-source|https?|https?2|net|tls|dgram)(?:/|$)|node:(?:https?|http2|net|tls|dgram)$)'

export const maxSourceLines = 1000
export const spawnMessage = '禁止私自 spawn 子进程。生产启动走 acp/process-launcher.ts 最小 env 白名单，隔离测试启动走 tools/hachimi-ctl。'
export const sqliteMessage = '禁止绕过 db/ 目录直接执行 SQL。'
export const webBoundaryMessage = '前端禁止引用服务端或原始 ACP SDK。请通过 packages/protocol 传输折叠后的事件。'
export const transportMessage = '业务组件禁止直连 WebSocket/Capacitor/Tauri/noVNC 或网络，请使用 framework/ 封装接口。'
export const holdoutDetailOutputMessage = '留出集（holdout）运行严禁输出逐题明细、原始输出、遥测或未脱敏指标；明细落盘必须显式排除 holdout，且 summary/aggregate 必须对 holdout 脱敏。'
export const exemptionHint = ' 若确属合理例外，请用带明确理由的 eslint-disable-next-line 豁免，不要编写绕弯代码。'

const redLines = new Set([
  'hachimi/no-redline-directives', 'hachimi/no-holdout-detail-output', 'hachimi/no-spawn',
  'hachimi/no-sqlite', 'hachimi/no-web-server', 'hachimi/no-product-transport',
  '@typescript-eslint/no-explicit-any', '@typescript-eslint/ban-ts-comment',
  '@eslint-community/eslint-comments/require-description',
])

export function classifyDirective(value) {
  const body = value.trim()
  if (/(?:^|\s)@ts-(?:ignore|nocheck)\b/u.test(body)) {
    return { error: '禁止 @ts-ignore 与 @ts-nocheck。请修正类型，或为必要的 @ts-expect-error 写明理由。' }
  }

  if (/^@ts-expect-error\b/u.test(body)) {
    return {
      allowed: /^@ts-expect-error(?:\s+|\s*:\s*)(?:--\s*)?[\p{L}\p{N}]/u.test(body),
      reasonRequired: true,
    }
  }

  const disable = /^eslint-disable(?:-next-line|-line)?(?=\s|$)([\s\S]*)$/u.exec(body)
  if (disable) {
    const [ruleList = '', reason] = disable[1].split(/\s--+\s/u, 2)
    const rules = ruleList.trim().split(/\s*,\s*|\s+/u).filter(Boolean)
    if (!rules.length || rules.some((rule) => redLines.has(rule))) {
      return { error: '禁止禁用红线规则或使用覆盖全部规则的 eslint-disable。' }
    }
    return { allowed: Boolean(reason?.trim()), reasonRequired: true, ...(reason?.trim() ? { rules } : {}) }
  }

  if (/^eslint(?:-env)?(?:\s|$)/u.test(body)) {
    return { error: '禁止在源码中覆盖 ESLint 配置。请在 ESLint Flat Config 中维护规则。' }
  }

  return { allowed: false }
}
