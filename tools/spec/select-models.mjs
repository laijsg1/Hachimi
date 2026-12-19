export const ALL_MODELS = [
  'router-resident',
  'cloud-desktop',
  'cdp-direct',
  'worker-session-cache',
]

const SHARED_HARNESS_PATHS = new Set([
  '.github/workflows/router-resident-spec.yml',
  'tools/spec/check-models.sh',
  'tools/spec/LocalTLC.java',
  'tools/spec/select-models.mjs',
  'tools/spec/select-models.test.mjs',
])

const EXACT_PATH_MODELS = new Map([
  ['tools/spec/check-router-resident.sh', ['router-resident']],
  ['tools/spec/check-cloud-desktop.sh', ['cloud-desktop']],
  ['tools/spec/check-cdp-direct.sh', ['cdp-direct']],
  ['tools/spec/check-worker-session-cache.sh', ['worker-session-cache']],

  ['apps/server/src/http/browser-stream-proxy.ts', ['cloud-desktop', 'cdp-direct']],
  ['apps/server/src/http/desktop.ts', ['cloud-desktop', 'cdp-direct']],
  ['apps/server/src/db/desktop-takeover.ts', ['cloud-desktop', 'cdp-direct']],
  ['apps/server/src/services/desktop-lease.ts', ['cloud-desktop', 'cdp-direct']],
  ['apps/server/src/services/desktop-control-client.ts', ['cloud-desktop', 'cdp-direct']],
  ['apps/server/src/services/broker-desktop.ts', ['cloud-desktop', 'cdp-direct']],
  ['apps/web/src/framework/sync/use-desktop-screen.ts', ['cloud-desktop', 'cdp-direct']],

  ['apps/server/src/services/vault-browser-fill.ts', ['cloud-desktop']],
  ['apps/server/src/http/rfb-input-gate.ts', ['cloud-desktop']],
  ['apps/server/src/http/vnc-proxy.ts', ['cloud-desktop']],

  ['apps/server/src/db/primary-tasks.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/db/subsession-supervisor.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/services/primary-scheduler.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/db/memory-items.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/db/memory-privacy.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/db/steering.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/db/task-cancellation.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/services/gateway-session-cache.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/acp/agy-acp-executor.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/acp/process-launcher.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/services/memory-budget.ts', ['router-resident', 'worker-session-cache']],
  ['apps/server/src/acp/model-tier-channel.ts', ['router-resident', 'worker-session-cache']],

  ['apps/server/src/services/thread-auto-compact.ts', ['worker-session-cache']],
  ['apps/server/src/services/primary-worker.ts', ['worker-session-cache']],

  ['apps/server/src/services/router-continuation.ts', ['router-resident']],
  ['apps/server/src/services/primary-router.ts', ['router-resident']],
  ['apps/server/src/services/router-coord-server.ts', ['router-resident']],
])

function classifyResultFile(name) {
  if (/^cloud_desktop_[a-z0-9_]+\.out$/u.test(name)) return ['cloud-desktop']
  if (/^cdp_direct_[a-z0-9_]+\.out$/u.test(name)) return ['cdp-direct']
  if (/^worker_session_cache_[a-z0-9_]+\.out$/u.test(name)) return ['worker-session-cache']
  if (name === 'current.out' || name === 'fixed.out' || /^naive_[a-z0-9_]+\.out$/u.test(name)) {
    return ['router-resident']
  }
  return ALL_MODELS
}

function classifyPath(rawPath) {
  const path = rawPath.replace(/^\.\//u, '')
  if (!path) return []

  if (SHARED_HARNESS_PATHS.has(path)) return ALL_MODELS
  const exact = EXACT_PATH_MODELS.get(path)
  if (exact) return exact

  if (/^docs\/spec\/RouterResident(?:\.tla|_[A-Za-z0-9_]+\.cfg)$/u.test(path)) return ['router-resident']
  if (/^docs\/spec\/CloudDesktopControl(?:\.tla|_[A-Za-z0-9_]+\.cfg)$/u.test(path)) return ['cloud-desktop']
  if (/^docs\/spec\/CdpDirectFence(?:\.tla|_[A-Za-z0-9_]+\.cfg)$/u.test(path)) return ['cdp-direct']
  if (/^docs\/spec\/WorkerSessionCache(?:\.tla|_[A-Za-z0-9_]+\.cfg)$/u.test(path)) return ['worker-session-cache']
  if (path.startsWith('docs/spec/results/')) {
    return classifyResultFile(path.slice('docs/spec/results/'.length))
  }
  if (path.startsWith('docs/spec/') || path.startsWith('tools/spec/')) return ALL_MODELS

  if (path.startsWith('apps/server/src/desktop-daemon/')) return ['cloud-desktop', 'cdp-direct']
  if (
    path.startsWith('apps/server/src/db/session-')
    || path.startsWith('apps/server/src/services/worker-')
    || path.startsWith('apps/server/src/acp/router-')
    || path.startsWith('apps/server/src/acp/session-cache-')
    || path.startsWith('apps/server/src/acp/worker-')
    || path.startsWith('apps/server/src/db/router-')
  ) {
    return ['router-resident', 'worker-session-cache']
  }

  return []
}

export function selectModelsForPaths(paths) {
  const selected = new Set()
  for (const path of paths) {
    for (const model of classifyPath(path)) selected.add(model)
  }
  if (selected.size === 0) return [...ALL_MODELS]
  return ALL_MODELS.filter((model) => selected.has(model))
}

async function readStdinUtf8() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

if (import.meta.main) {
  if (process.argv.includes('--all')) {
    process.stdout.write(ALL_MODELS.join(' ') + '\n')
  } else {
    const input = await readStdinUtf8()
    const separator = process.argv.includes('--null') ? '\0' : /\r?\n/u
    const paths = input.split(separator).filter(Boolean)
    process.stdout.write(selectModelsForPaths(paths).join(' ') + '\n')
  }
}
