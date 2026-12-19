import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runIsolatedCommand } from '../hachimi-ctl/src/isolated-process.ts'
import { ALL_MODELS, selectModelsForPaths } from './select-models.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const workflowPath = join(root, '.github/workflows/router-resident-spec.yml')

function parseRouterSpecWorkflow(yamlText) {
  const lines = yamlText.split(/\r?\n/u)
  const result = { pushBranches: [], pushPaths: [], pullRequestPaths: [] }
  let inOn = false
  let eventName = null
  let listTarget = null

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length

    if (indent === 0) {
      inOn = trimmed === 'on:'
      eventName = null
      listTarget = null
      continue
    }
    if (!inOn) continue

    if (indent === 2 && trimmed.endsWith(':')) {
      eventName = trimmed.slice(0, -1)
      listTarget = null
      continue
    }
    if (indent === 4 && eventName === 'push' && trimmed.startsWith('branches:')) {
      const inline = trimmed.slice('branches:'.length).trim()
      if (inline.startsWith('[') && inline.endsWith(']')) {
        result.pushBranches.push(
          ...inline.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/gu, '')).filter(Boolean),
        )
        listTarget = null
      } else {
        listTarget = 'pushBranches'
      }
      continue
    }
    if (indent === 4 && trimmed === 'paths:') {
      listTarget = eventName === 'push' ? 'pushPaths' : eventName === 'pull_request' ? 'pullRequestPaths' : null
      continue
    }
    if (indent >= 6 && listTarget && trimmed.startsWith('- ')) {
      result[listTarget].push(trimmed.slice(2).trim().replace(/^['"]|['"]$/gu, ''))
    }
  }
  return result
}

const EXPECTED_TRIGGER_EXAMPLES = new Map([
  ['docs/spec/**', [
    ['docs/spec/RouterResident.tla', ['router-resident']],
    ['docs/spec/CloudDesktopControl_Fixed_Core.cfg', ['cloud-desktop']],
    ['docs/spec/CdpDirectFence.tla', ['cdp-direct']],
    ['docs/spec/WorkerSessionCache_Fixed.cfg', ['worker-session-cache']],
    ['docs/spec/results/fixed.out', ['router-resident']],
    ['docs/spec/results/cloud_desktop_fixed_core.out', ['cloud-desktop']],
    ['docs/spec/results/cdp_direct_fixed.out', ['cdp-direct']],
    ['docs/spec/results/worker_session_cache_fixed.out', ['worker-session-cache']],
  ]],
  ['tools/spec/**', [
    ['tools/spec/check-models.sh', ALL_MODELS],
    ['tools/spec/LocalTLC.java', ALL_MODELS],
    ['tools/spec/select-models.mjs', ALL_MODELS],
    ['tools/spec/select-models.test.mjs', ALL_MODELS],
    ['tools/spec/check-router-resident.sh', ['router-resident']],
    ['tools/spec/check-cloud-desktop.sh', ['cloud-desktop']],
    ['tools/spec/check-cdp-direct.sh', ['cdp-direct']],
    ['tools/spec/check-worker-session-cache.sh', ['worker-session-cache']],
  ]],
  ['.github/workflows/router-resident-spec.yml', [['.github/workflows/router-resident-spec.yml', ALL_MODELS]]],
  ['apps/server/src/desktop-daemon/**', [['apps/server/src/desktop-daemon/local-browser.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/http/browser-stream-proxy.ts', [['apps/server/src/http/browser-stream-proxy.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/http/desktop.ts', [['apps/server/src/http/desktop.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/db/desktop-takeover.ts', [['apps/server/src/db/desktop-takeover.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/db/primary-tasks.ts', [['apps/server/src/db/primary-tasks.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/db/subsession-supervisor.ts', [['apps/server/src/db/subsession-supervisor.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/services/thread-auto-compact.ts', [['apps/server/src/services/thread-auto-compact.ts', ['worker-session-cache']]]],
  ['apps/server/src/services/primary-scheduler.ts', [['apps/server/src/services/primary-scheduler.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/services/desktop-lease.ts', [['apps/server/src/services/desktop-lease.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/services/desktop-control-client.ts', [['apps/server/src/services/desktop-control-client.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/services/broker-desktop.ts', [['apps/server/src/services/broker-desktop.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/services/vault-browser-fill.ts', [['apps/server/src/services/vault-browser-fill.ts', ['cloud-desktop']]]],
  ['apps/server/src/http/rfb-input-gate.ts', [['apps/server/src/http/rfb-input-gate.ts', ['cloud-desktop']]]],
  ['apps/server/src/http/vnc-proxy.ts', [['apps/server/src/http/vnc-proxy.ts', ['cloud-desktop']]]],
  ['apps/web/src/framework/sync/use-desktop-screen.ts', [['apps/web/src/framework/sync/use-desktop-screen.ts', ['cloud-desktop', 'cdp-direct']]]],
  ['apps/server/src/db/session-*', [
    ['apps/server/src/db/session-bindings.ts', ['router-resident', 'worker-session-cache']],
    ['apps/server/src/db/session-recovery.ts', ['router-resident', 'worker-session-cache']],
  ]],
  ['apps/server/src/db/memory-items.ts', [['apps/server/src/db/memory-items.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/db/memory-privacy.ts', [['apps/server/src/db/memory-privacy.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/db/steering.ts', [['apps/server/src/db/steering.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/db/task-cancellation.ts', [['apps/server/src/db/task-cancellation.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/services/primary-worker.ts', [['apps/server/src/services/primary-worker.ts', ['worker-session-cache']]]],
  ['apps/server/src/services/worker-*', [['apps/server/src/services/worker-restart-recovery.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/services/gateway-session-cache.ts', [['apps/server/src/services/gateway-session-cache.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/acp/agy-acp-executor.ts', [['apps/server/src/acp/agy-acp-executor.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/acp/router-*', [['apps/server/src/acp/router-acp-executor.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/acp/process-launcher.ts', [['apps/server/src/acp/process-launcher.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/acp/session-cache-*', [
    ['apps/server/src/acp/session-cache-home.ts', ['router-resident', 'worker-session-cache']],
    ['apps/server/src/acp/session-cache-anchor.ts', ['router-resident', 'worker-session-cache']],
  ]],
  ['apps/server/src/acp/worker-*', [
    ['apps/server/src/acp/worker-session-setup.ts', ['router-resident', 'worker-session-cache']],
    ['apps/server/src/acp/worker-home-profile.ts', ['router-resident', 'worker-session-cache']],
  ]],
  ['apps/server/src/db/router-*', [['apps/server/src/db/router-state.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/services/router-continuation.ts', [['apps/server/src/services/router-continuation.ts', ['router-resident']]]],
  ['apps/server/src/services/primary-router.ts', [['apps/server/src/services/primary-router.ts', ['router-resident']]]],
  ['apps/server/src/services/router-coord-server.ts', [['apps/server/src/services/router-coord-server.ts', ['router-resident']]]],
  ['apps/server/src/services/memory-budget.ts', [['apps/server/src/services/memory-budget.ts', ['router-resident', 'worker-session-cache']]]],
  ['apps/server/src/acp/model-tier-channel.ts', [['apps/server/src/acp/model-tier-channel.ts', ['router-resident', 'worker-session-cache']]]],
])

describe('selectModelsForPaths', () => {
  it('stays in sync with router-resident-spec.yml triggers and maps every trigger pattern', () => {
    const workflow = parseRouterSpecWorkflow(readFileSync(workflowPath, 'utf8'))
    expect(workflow.pushBranches).toEqual(['main'])
    expect(workflow.pushPaths.length).toBeGreaterThan(0)
    expect(workflow.pushPaths).toEqual(workflow.pullRequestPaths)
    expect(workflow.pushPaths).toEqual([...EXPECTED_TRIGGER_EXAMPLES.keys()])

    for (const pattern of workflow.pushPaths) {
      const examples = EXPECTED_TRIGGER_EXAMPLES.get(pattern)
      expect(examples, `missing trigger expectations for ${pattern}`).toBeDefined()
      for (const [samplePath, expected] of examples) {
        expect(selectModelsForPaths([samplePath]), samplePath).toEqual(expected)
      }
    }
  })

  it('selects required models for cross-model production files', () => {
    expect(selectModelsForPaths(['apps/server/src/http/browser-stream-proxy.ts'])).toEqual(['cloud-desktop', 'cdp-direct'])
    for (const path of [
      'apps/server/src/services/worker-restart-recovery.ts',
      'apps/server/src/services/primary-scheduler.ts',
      'apps/server/src/services/gateway-session-cache.ts',
      'apps/server/src/db/session-recovery.ts',
      'apps/server/src/db/memory-privacy.ts',
      'apps/server/src/acp/session-cache-home.ts',
      'apps/server/src/acp/session-cache-anchor.ts',
      'apps/server/src/acp/worker-session-setup.ts',
      'apps/server/src/acp/worker-home-profile.ts',
    ]) {
      expect(selectModelsForPaths([path]), path).toEqual(['router-resident', 'worker-session-cache'])
    }
    expect(selectModelsForPaths(['apps/server/src/services/router-coord-server.ts'])).toEqual(['router-resident'])
  })

  it('keeps acp/worker-* and acp/session-cache-* cross-model in mixed-path diffs', () => {
    for (const acpPath of [
      'apps/server/src/acp/worker-session-setup.ts',
      'apps/server/src/acp/worker-home-profile.ts',
      'apps/server/src/acp/session-cache-anchor.ts',
    ]) {
      expect(selectModelsForPaths([acpPath, 'apps/server/src/services/primary-router.ts'])).toEqual([
        'router-resident',
        'worker-session-cache',
      ])
      expect(selectModelsForPaths([acpPath, 'apps/server/src/services/thread-auto-compact.ts'])).toEqual([
        'router-resident',
        'worker-session-cache',
      ])
    }
  })

  it('computes canonical multi-model unions and ignores unrelated companions when matched files exist', () => {
    expect(selectModelsForPaths([
      'apps/server/src/services/thread-auto-compact.ts',
      'apps/server/tests/thread-auto-compact.test.ts',
      'README.md',
    ])).toEqual(['worker-session-cache'])

    expect(selectModelsForPaths([
      'apps/server/src/http/vnc-proxy.ts',
      'apps/server/src/services/primary-router.ts',
      'apps/server/src/services/primary-worker.ts',
    ])).toEqual(['router-resident', 'cloud-desktop', 'worker-session-cache'])
  })

  it('fails closed to all 4 models on empty, unknown spec/harness, or solely unrelated paths', () => {
    expect(selectModelsForPaths([])).toEqual(ALL_MODELS)
    expect(selectModelsForPaths(['README.md'])).toEqual(ALL_MODELS)
    expect(selectModelsForPaths(['docs/spec/UnknownSpec.tla'])).toEqual(ALL_MODELS)
    expect(selectModelsForPaths(['docs/spec/RouterResidentWorkerSessionCache.tla'])).toEqual(ALL_MODELS)
    expect(selectModelsForPaths([
      'docs/spec/RouterResidentWorkerSessionCache.tla',
      'apps/server/src/services/primary-router.ts',
    ])).toEqual(ALL_MODELS)
    expect(selectModelsForPaths(['docs/spec/results/unknown_result.out'])).toEqual(ALL_MODELS)
    expect(selectModelsForPaths(['docs/spec/results/cloud_desktop_shared.md'])).toEqual(ALL_MODELS)
    expect(selectModelsForPaths(['tools/spec/new-helper.sh'])).toEqual(ALL_MODELS)
  })

  it('scopes every existing spec, config, and result artifact to a single model', () => {
    const specDir = join(root, 'docs/spec')
    for (const entry of readdirSync(specDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      expect(selectModelsForPaths([`docs/spec/${entry.name}`]), entry.name).toHaveLength(1)
    }
    const resultsDir = join(specDir, 'results')
    for (const entry of readdirSync(resultsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      expect(selectModelsForPaths([`docs/spec/results/${entry.name}`]), entry.name).toHaveLength(1)
    }
  })

  it('supports --all and --null stdin invocation via CLI', async () => {
    const script = join(root, 'tools/spec/select-models.mjs')
    const allRes = await runIsolatedCommand(process.execPath, [script, '--all'], { cwd: root })
    expect(allRes.exitCode).toBe(0)
    expect(allRes.output).toBe(ALL_MODELS.join(' '))

    const nullRes = await runIsolatedCommand(process.execPath, [script, '--null'], {
      cwd: root,
      input: 'apps/server/src/services/thread-auto-compact.ts\0README.md\0',
    })
    expect(nullRes.exitCode).toBe(0)
    expect(nullRes.output).toBe('worker-session-cache')

    const emptyRes = await runIsolatedCommand(process.execPath, [script, '--null'], {
      cwd: root,
      input: '',
    })
    expect(emptyRes.exitCode).toBe(0)
    expect(emptyRes.output).toBe(ALL_MODELS.join(' '))
  })
})
