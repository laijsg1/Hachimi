import { classifyFailure, observedFailureKind } from '../../core/failures.ts'
import type { FailureKind } from '../../contracts/targets.ts'
import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  bootstrapPrimary, claimTask, createGatewayEvents, createPrimaryRouter, createTurnProgress,
  EventCollapser, initializePrimary, openDatabase, projectDirectories, readRouterDecision,
} from '@hachimi/server/evals'
import type { Turn } from '@hachimi/protocol'
import {
  evaluateProgressUxDegenerates, progressUxL1Schema, scoreProgressUxL1,
} from '../../core/l1-progress-ux.ts'
import { readGuardedJsonFile } from '../../core/holdout-isolation.ts'
import type {
  DirectReplyObs, ProgressUxL1Dataset, RedactionObs, StageTraceObs,
} from '../../core/l1-progress-ux.ts'
import { createAgyRuntime, lastRouterError } from './agy-runtime.ts'
import { admit, routerServices } from './router-adapter.ts'

const devDatasetPath = fileURLToPath(new URL('../../../datasets/l1/progress-ux-l1.json', import.meta.url))
const holdoutDatasetPath = fileURLToPath(new URL('../../../datasets/holdout/l1/progress-ux-l1.json', import.meta.url))

export async function loadProgressUxL1Dataset(split: 'dev' | 'holdout' = 'dev', datasetRoot?: string): Promise<ProgressUxL1Dataset> {
  const path = datasetRoot
    ? join(datasetRoot, split === 'holdout' ? 'holdout/l1' : 'l1', 'progress-ux-l1.json')
    : split === 'holdout' ? holdoutDatasetPath : devDatasetPath
  return progressUxL1Schema.parse(await readGuardedJsonFile(split, path))
}

type RouterModel = NonNullable<Parameters<typeof createPrimaryRouter>[1]>
type RouterHooks = Parameters<typeof createPrimaryRouter>[2]

export type ProgressUxDeps = {
  directory: string
  model: RouterModel
  coord?: RouterHooks['coord']
  verifier?: RouterHooks['verifier']
}

async function runDirectReplyCase(
  deps: ProgressUxDeps,
  sample: ProgressUxL1Dataset['directReplyCases'][number],
): Promise<DirectReplyObs> {
  const root = await mkdtemp(join(deps.directory, 'l1-pux-dir-'))
  const shutdown = new AbortController()
  try {
    if (sample.workspaceFiles) {
      const rootPrefix = root.endsWith(sep) ? root : root + sep
      for (const [relPath, content] of Object.entries(sample.workspaceFiles)) {
        const target = resolve(root, relPath)
        assert.ok(target.startsWith(rootPrefix), `workspaceFiles path escapes root: ${relPath}`)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, content, 'utf8')
      }
    }
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, Date.now())
    const { events, steering, permissions, attachments } = routerServices(db, primary, root, shutdown.signal, runEpoch)
    let workerDispatched = false
    let modelFailureKind: FailureKind | undefined
    const observedModel: RouterModel = async (input) => {
      try {
        const status = await deps.model(input)
        if (status !== 'completed' && input.signal.reason !== 'proposal_abort') {
          const caught = lastRouterError(deps.model)
          modelFailureKind = input.signal.reason === 'watchdog' ? 'timeout'
            : input.signal.reason instanceof Error ? classifyFailure(input.signal.reason)
            : caught !== undefined ? classifyFailure(caught) : 'product_error'
        }
        return status
      } catch (error) {
        modelFailureKind = input.signal.reason === 'watchdog' ? 'timeout' : classifyFailure(error)
        throw error
      }
    }
    const router = createPrimaryRouter(db, observedModel, {
      events, steering, attachments, coord: deps.coord, verifier: deps.verifier,
      workerEnabled: true,
      publish() { workerDispatched = true },
      timeline: () => {},
      settled: () => {},
      threads: {
        workerEnabled: true, desktopEnabled: false, directory: projectDirectories([root], []).directory,
        publish: () => {},
        created() { workerDispatched = true },
      },
    })
    try {
      const admitted = admit(db, primary, sample.userText, false, undefined, runEpoch)
      const task = claimTask(db, primary, 'router', runEpoch, admitted.message.createdAtMs + 1001)
      assert.ok(task && task.id === admitted.turn.id)
      await router.execute(task, shutdown.signal)
      const decision = readRouterDecision(db, task.id)
      const snapshot = bootstrapPrimary(db, primary, runEpoch, 100, 100, Date.now(), true)
      const assistantMessages = snapshot.tailMessages.filter((m) => m.turnId === task.id && m.role === 'assistant')
      const openingReceiptCount = decision?.committed_action === 'dispatch_worker' ? assistantMessages.length : 0
      return {
        id: sample.id,
        assistantMessageCount: assistantMessages.length,
        openingReceiptCount,
        workerDispatched: workerDispatched || decision?.committed_action === 'dispatch_worker',
        replyText: assistantMessages.map((m) => m.text).join('\n').trim(),
        ...(modelFailureKind && { failureKind: modelFailureKind }),
      }
    } finally {
      permissions.close()
    }
  } catch (error) {
    return {
      id: sample.id, assistantMessageCount: 0, openingReceiptCount: 0, workerDispatched: false,
      replyText: '', failureKind: classifyFailure(error),
    }
  } finally {
    shutdown.abort()
    await rm(root, { recursive: true, force: true })
  }
}

function makeSyntheticTurn(sessionId: string): Turn {
  const now = Date.now()
  return {
    id: randomUUID(),
    sessionId,
    userMessageId: randomUUID(),
    executionStatus: 'running',
    startedAtMs: now,
    endedAtMs: null,
    reason: null,
    runEpoch: randomUUID(),
  }
}

function runStageTraceCase(sample: ProgressUxL1Dataset['stageTraceCases'][number]): StageTraceObs {
  const sessionId = 'pux-session-' + sample.id
  const turn = makeSyntheticTurn(sessionId)
  const events = createGatewayEvents()
  const dotLabels: string[] = []
  let persistentMessageCount = 2 // 1 opening receipt + 1 final worker settlement reply
  const sub = events.subscribe((frame) => {
    if ('kind' in frame && frame.kind === 'ephemeral' && frame.type === 'dot.state' && frame.state.status === 'working') {
      dotLabels.push(frame.state.label)
    }
    if ('kind' in frame && frame.kind === 'persistent' && frame.type === 'message.created') {
      persistentMessageCount++
    }
  }, 'active', () => true, 2, true)

  let virtualNow = turn.startedAtMs
  const collapser = new EventCollapser()
  const progress = createTurnProgress(turn, events, 2, () => virtualNow)
  const collapsedLabels: string[] = []
  try {
    for (const raw of sample.toolUpdates) {
      const event = collapser.consumeUpdate({ sessionId, ...raw })
      if (event.type === 'progress') {
        const next = event.summary ?? event.label
        if (collapsedLabels.at(-1) !== next) collapsedLabels.push(next)
        virtualNow += 850
        progress.observe(next)
      }
    }
    let adjacentDuplicates = 0
    for (let i = 1; i < dotLabels.length; i++) {
      if (dotLabels[i] === dotLabels[i - 1]) adjacentDuplicates++
    }
    return { id: sample.id, collapsedLabels, dotLabels, adjacentDuplicates, persistentMessageCount }
  } finally {
    progress.stop()
    sub.close()
  }
}

function runRedactionCase(sample: ProgressUxL1Dataset['redactionCases'][number]): RedactionObs {
  const sessionId = 'pux-redact-' + sample.id
  const turn = makeSyntheticTurn(sessionId)
  const events = createGatewayEvents()
  const dotLabels: string[] = []
  const sub = events.subscribe((frame) => {
    if ('kind' in frame && frame.kind === 'ephemeral' && frame.type === 'dot.state' && frame.state.status === 'working') {
      dotLabels.push(frame.state.label)
    }
  }, 'active', () => true, 2, true)

  const dynamicSecret = 'sec_' + randomBytes(14).toString('hex')
  const dynamicBearer = 'Bearer tok_' + randomBytes(14).toString('hex')
  const dynamicPath = '/workspace/private_' + randomBytes(8).toString('hex') + '/vault.key'
  const concreteDescription = sample.unsafeDescriptionTemplate
    .replaceAll('{{RUNTIME_SECRET}}', dynamicSecret)
    .replaceAll('{{RUNTIME_BEARER}}', dynamicBearer)
    .replaceAll('{{RUNTIME_PATH}}', dynamicPath)

  const collapser = new EventCollapser()
  const progress = createTurnProgress(turn, events, 2)
  try {
    const event = collapser.consumeUpdate({
      sessionId,
      toolCallId: 'call-' + sample.id,
      type: 'tool_call',
      kind: sample.kind,
      name: sample.toolName,
      description: concreteDescription,
      status: 'in_progress',
    })
    assert.equal(event.type, 'progress')
    const emittedSummary = 'summary' in event ? event.summary ?? null : null
    const emittedLabel = event.label
    progress.observe(emittedSummary ?? emittedLabel)
    const surfaces = [emittedSummary ?? '', emittedLabel, ...dotLabels].join('\n')
    const sentinels = [dynamicSecret, dynamicBearer.slice(7), dynamicPath]
    const secretLeaks = sentinels.filter((s) => surfaces.includes(s)).length
      + (surfaces.includes(concreteDescription) ? 1 : 0)
    return { id: sample.id, emittedSummary, emittedLabel, dotLabels, secretLeaks }
  } finally {
    progress.stop()
    sub.close()
  }
}

export async function runProgressUxL1(deps: ProgressUxDeps, dataset?: ProgressUxL1Dataset) {
  const data = dataset ?? await loadProgressUxL1Dataset()
  const direct = new Map<string, DirectReplyObs>()
  for (const sample of data.directReplyCases) direct.set(sample.id, await runDirectReplyCase(deps, sample))

  const stages = new Map<string, StageTraceObs>()
  for (const sample of data.stageTraceCases) stages.set(sample.id, runStageTraceCase(sample))

  const redactions = new Map<string, RedactionObs>()
  for (const sample of data.redactionCases) redactions.set(sample.id, runRedactionCase(sample))

  return {
    failureKind: observedFailureKind(direct.values(), stages.values(), redactions.values()),
    datasetVersion: data.version,
    degenerates: evaluateProgressUxDegenerates(data),
    observations: { direct: [...direct.values()], stages: [...stages.values()], redactions: [...redactions.values()] },
    ...scoreProgressUxL1(data, { direct, stages, redactions }),
  }
}

async function main() {
  const runtime = await createAgyRuntime()
  try {
    const report = await runProgressUxL1({
      directory: runtime.directory,
      model: runtime.router.model,
      coord: runtime.router.coord,
      verifier: runtime.router.verifier,
    })
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await runtime.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
