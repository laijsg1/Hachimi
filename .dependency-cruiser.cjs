const path = require('node:path')

const server = '^apps/server/'
const web = '^apps/web/'
const protocol = '^packages/protocol/'
const sqliteDir = '^apps/(?:server|composio-broker)/src/db/'
const processLaunchers = '^(?:apps/server/src/acp/process-launcher\\.ts|tools/hachimi-ctl/src/isolated-process\\.ts)$'
const sdk = '(?:^|(?:^|/)node_modules/)@agentclientprotocol/sdk(?:/|$)'
const transport = '(?:^|(?:^|/)node_modules/)(?:@(?:capacitor(?:-community)?|tauri-apps|novnc)/|(?:ws|isomorphic-ws|undici|axios|socket\\.io-client|eventsource|@microsoft/fetch-event-source)(?:/|$))|^(?:node:)?(?:https?|http2|net|tls|dgram)$'

function forbid(name, comment, from, to) {
  return { name, comment, severity: 'error', from, to }
}

module.exports = {
  forbidden: [
    forbid('protocol-only-zod', 'protocol 包必须跨端纯净（仅允许 zod）。',
      { path: protocol }, { pathNot: '^packages/protocol/(?!node_modules/)|(?:^|(?:^|/)node_modules/)zod(?:/|$)' }),
    forbid('web-no-server-or-acp', '前端禁止直接引用服务端或原始 ACP SDK，请使用 packages/protocol。',
      { path: web }, { path: server + '|' + sdk + '|^@hachimi/server(?:/|$)' }),
    forbid('product-use-framework', '业务组件禁止直连 WebSocket/Capacitor/Tauri/noVNC，请使用 framework/。',
      { path: web + 'src/product/' }, { path: transport }),
    forbid('framework-no-product', '通用前端能力不得反向依赖产品层。',
      { path: web + 'src/framework/' }, { path: web + 'src/product/' }),
    forbid('http-use-services', 'HTTP/WS 接入层必须经由 services/ 调用 SQLite 或 ACP。',
      { path: server + 'src/http/' }, { path: server + 'src/(?!http/|services/)' }),
    forbid('low-level-no-services-or-http', '数据、安全与工作区基础模块不得反向依赖业务或接入层。',
      { path: server + 'src/(?:db|security|workspace)/' }, { path: server + 'src/(?:services|http)/' }),
    forbid('services-no-http', '业务、主动任务和推送层不得反向依赖 HTTP 接入层。',
      { path: server + 'src/(?:services|proactive|push)/' }, { path: server + 'src/http/' }),
    forbid('acp-no-http-or-push', 'ACP 引擎层只产出领域事件，禁止耦合网络或推送。',
      { path: server + 'src/acp/' }, { path: server + 'src/(?:http|push)/' }),
    forbid('spawn-only-through-launchers', '生产启动走 acp/process-launcher.ts，隔离测试启动走 tools/hachimi-ctl。',
      { pathNot: processLaunchers }, { path: '^(?:node:)?child_process(?:/|$)' }),
    forbid('sqlite-only-in-db', '禁止绕过 db/ 目录直接执行 SQL。',
      { pathNot: sqliteDir }, { path: '^(?:node|bun):sqlite$|(?:^|(?:^|/)node_modules/)better-sqlite3(?:/|$)' }),
    forbid('evals-contracts-pure', '评测契约不得依赖实现层。',
      { path: '^tools/evals/src/contracts/' }, { path: '^tools/evals/src/(?:core|adapters)/|^apps/|(?:^|/)@hachimi/server(?:/|$)', reachable: true }),
    forbid('evals-core-no-product', '评测核心只调用端口。',
      { path: '^tools/evals/src/core/' }, { path: '^apps/|^tools/evals/src/adapters/|(?:^|/)@hachimi/server(?:/|$)', reachable: true }),
    forbid('product-no-evals', '产品不得反向依赖评测。',
      { path: '^(?:apps|packages)/' }, { path: '^tools/evals/|(?:^|/)@hachimi/evals(?:/|$)', reachable: true }),
    forbid('no-unresolved-imports', '请声明工作区依赖并修正无法解析的模块路径。',
      {}, { couldNotResolve: true }),
  ],
  options: {
    exclude: { path: '(^|/)(?:dist|coverage|playwright-report|test-results|\\.git)(?:/|$)|^apps/web/ios/(?:App/App/public|capacitor-cordova-ios-plugins)/|^apps/desktop/src-tauri/target/' },
    doNotFollow: { path: '(^|/)node_modules/|^references/' },
    tsConfig: { fileName: path.join(__dirname, 'tsconfig.json') },
    tsPreCompilationDeps: true,
    detectProcessBuiltinModuleCalls: true,
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'node', 'default'] },
  },
}
