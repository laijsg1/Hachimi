#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { startFuzzProxy } from './fuzz-proxy.mjs'

const BASE_DIR = join(tmpdir(), 'ui-fuzz')

function splitCsv(value) {
  if (!value) return []
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}

async function loadState(runId) {
  if (!runId || !/^[a-zA-Z0-9_-]+$/u.test(runId)) throw new Error('Expected a valid --run-id')
  return JSON.parse(await readFile(join(BASE_DIR, runId, 'state.json'), 'utf8'))
}

async function callControl(state, method, path, body) {
  const res = await fetch(`${state.controlUrl}${path}`, {
    method,
    headers: {
      'x-fuzz-token': state.controlToken,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  })
  const text = await res.text()
  const parsed = text ? JSON.parse(text) : {}
  if (!res.ok) {
    throw new Error(`Control API ${path} failed (${res.status}): ${parsed.error || text}`)
  }
  return parsed
}

const [, , subcmd, ...rawArgs] = process.argv

if (!subcmd || subcmd === '--help' || subcmd === '-h') {
  console.log(`Usage: fuzz-ctl.mjs <command> [options]

Commands:
  start       Start foreground local fuzz proxy
  status      Inspect active proxy status
  hold        Arm ordered SSE/WS hold barrier (--stream ws|sse --match first|<regex>)
  release     Release held SSE/WS frames (--stream all|ws|sse)
  disconnect  Force-close active SSE/WS streams (--stream all|ws|sse)
  step        Pull incremental hardErrors, holds, streamSummary, recentActions, coverageNudge
  export      Export redacted trace JSON (--out <path>)
  stop        Stop active proxy`)
  process.exit(0)
}

if (subcmd === 'start') {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      target: { type: 'string' },
      port: { type: 'string' },
      'static-dir': { type: 'string' },
      'api-prefix': { type: 'string' },
      'ws-mitm-path': { type: 'string' },
      'pass-heartbeat': { type: 'string' },
      'stream-types': { type: 'string' },
      'rewrite-host': { type: 'boolean', default: false },
      'target-steps': { type: 'string' },
      'race-completed': { type: 'boolean', default: false },
    },
  })
  if (!values.target) {
    console.error('Missing required --target <url>')
    process.exit(1)
  }
  const server = await startFuzzProxy({
    target: values.target,
    port: values.port ? Number(values.port) : 0,
    staticDir: values['static-dir'],
    apiPrefixes: splitCsv(values['api-prefix']),
    wsMitmPaths: splitCsv(values['ws-mitm-path']),
    passHeartbeats: splitCsv(values['pass-heartbeat']),
    streamContentTypes: values['stream-types'] ? splitCsv(values['stream-types']) : undefined,
    rewriteHost: values['rewrite-host'],
    targetSteps: values['target-steps'] ? Number(values['target-steps']) : undefined,
    raceCompleted: values['race-completed'],
  })

  console.log(JSON.stringify({
    ready: true,
    seededDraws: true,
    runId: server.runId,
    proxyUrl: server.proxyUrl,
    proxyPort: server.proxyPort,
    runDir: server.runDir,
    tracePath: server.tracePath,
  }))

  const shutdown = async () => {
    await server.close()
    process.exit(0)
  }
  process.once('SIGINT', () => { void shutdown() })
  process.once('SIGTERM', () => { void shutdown() })
} else if (subcmd === 'status') {
  const { values } = parseArgs({ args: rawArgs, options: { 'run-id': { type: 'string' } } })
  const state = await loadState(values['run-id'])
  console.log(JSON.stringify(await callControl(state, 'GET', '/status'), null, 2))
} else if (subcmd === 'hold') {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      'run-id': { type: 'string' },
      stream: { type: 'string', default: 'ws' },
      match: { type: 'string', default: 'first' },
      when: { type: 'string', default: 'before' },
      'timeout-ms': { type: 'string', default: '25000' },
      'arm-ttl-ms': { type: 'string', default: '120000' },
    },
  })
  const state = await loadState(values['run-id'])
  const out = await callControl(state, 'POST', '/hold', {
    stream: values.stream,
    match: values.match,
    when: values.when,
    timeoutMs: Number(values['timeout-ms']),
    armTtlMs: Number(values['arm-ttl-ms']),
  })
  console.log(JSON.stringify(out, null, 2))
} else if (subcmd === 'release') {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      'run-id': { type: 'string' },
      stream: { type: 'string', default: 'all' },
    },
  })
  const state = await loadState(values['run-id'])
  console.log(JSON.stringify(await callControl(state, 'POST', '/release', { stream: values.stream }), null, 2))
} else if (subcmd === 'disconnect') {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      'run-id': { type: 'string' },
      stream: { type: 'string', default: 'all' },
    },
  })
  const state = await loadState(values['run-id'])
  console.log(JSON.stringify(await callControl(state, 'POST', '/disconnect', { stream: values.stream }), null, 2))
} else if (subcmd === 'step') {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      'run-id': { type: 'string' },
      note: { type: 'string', default: '' },
      bug: { type: 'string', default: '' },
      'settle-ms': { type: 'string', default: '300' },
      'strict-console': { type: 'boolean', default: false },
    },
  })
  const state = await loadState(values['run-id'])
  const out = await callControl(state, 'POST', '/step', {
    note: values.note,
    bug: values.bug,
    settleMs: Number(values['settle-ms']),
    strictConsole: values['strict-console'],
  })
  console.log(JSON.stringify(out, null, 2))
} else if (subcmd === 'export') {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      'run-id': { type: 'string' },
      out: { type: 'string' },
    },
  })
  const state = await loadState(values['run-id'])
  const data = await callControl(state, 'GET', '/export')
  if (values.out) {
    await writeFile(values.out, JSON.stringify(data, null, 2), { mode: 0o600 })
    const actionsByKind = {}
    const viewports = {}
    for (const a of data.actions || []) {
      const k = a.action || 'unknown'
      actionsByKind[k] = (actionsByKind[k] || 0) + 1
      if (a.viewport?.width && a.viewport?.height) {
        const vp = `${a.viewport.width}x${a.viewport.height}`
        viewports[vp] = (viewports[vp] || 0) + 1
      }
    }
    const manualHolds = (data.holdOutcomes || []).filter((h) => h.valid && h.releasedBy === 'manual').length
    console.log(JSON.stringify({
      exported: true,
      out: values.out,
      actions: data.actions.length,
      actionsByKind,
      seed: data.sampling.seed,
      matchedDraws: data.matchedDraws,
      totalDraws: data.totalDraws,
      mobileActions: data.mobileActions,
      assistantReplies: data.assistantReplies,
      completedTurns: data.completedTurns,
      viewports,
      manualHolds,
      totalHolds: (data.holdOutcomes || []).length,
      hardErrors: data.hardErrors.length,
    }))
  } else {
    console.log(JSON.stringify(data, null, 2))
  }
} else if (subcmd === 'stop') {
  const { values } = parseArgs({ args: rawArgs, options: { 'run-id': { type: 'string' } } })
  const state = await loadState(values['run-id'])
  await callControl(state, 'POST', '/stop')
  console.log(JSON.stringify({ stopped: true, runId: state.runId }))
} else {
  console.error(`Unknown subcommand: ${subcmd}`)
  process.exit(1)
}
