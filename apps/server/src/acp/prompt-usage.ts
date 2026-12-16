import { randomUUID } from 'node:crypto'
import { RequestError } from '@agentclientprotocol/sdk'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import { generationStorage } from '../db/agy-usage-counts.ts'
import type { GenerationWindow } from '../db/agy-usage-counts.ts'
import type { ModelUsageSink, PromptOutcome, UsageAttempt, UsageCapture, UsageContext } from '../model-usage-types.ts'
import { usageIdentifier } from '../model-usage-values.ts'
import type { connectAcpClient, SessionPath } from './acp-client.ts'
import { agyInputBasis, projectTokenCounts, reconcileUsage } from './usage-reconciliation.ts'

export type PromptUsageSource = {
  processId: string
  begin(attemptId: string, sessionId: string, path: SessionPath): {
    collect(drained: boolean): GenerationWindow | Promise<GenerationWindow>
    acknowledge?(): void
  }
}

export function localPromptUsage(home: string | undefined): PromptUsageSource {
  const storage = generationStorage(home)
  return {
    processId: randomUUID(),
    begin(_attemptId, sessionId, path) {
      const counter = storage?.(sessionId)
      if (!counter) return { collect: () => ({ capture: 'unavailable', rows: [] }) }
      const baseline = counter.baseline(path === 'new')
      return { collect: () => counter.window(baseline) }
    },
  }
}

export function processPromptUsage(
  transport: { closed: Promise<unknown>; usageSource?: PromptUsageSource },
  generation: number,
  sink?: ModelUsageSink,
) {
  const source = transport.usageSource ?? localPromptUsage(undefined)
  const pending = new Set<Promise<unknown>>()

  return {
    processId: source.processId,
    prompt(client: ReturnType<typeof connectAcpClient>, sessionId: string, blocks: ContentBlock[], info: {
      context: UsageContext; beforePrompt?: () => void; homeScope?: string; onCaptured?: (capture: UsageCapture) => void; beforeCollect?: () => unknown; version: string | null; model: string | null; signal: AbortSignal
    }) {
      if (!sink) {
        info.beforePrompt?.()
        return { run: client.prompt(sessionId, blocks), recording: Promise.resolve() }
      }
      const attempt: UsageAttempt = {
        id: randomUUID(), context: info.context, processId: source.processId, processGeneration: generation,
        acpSessionId: usageIdentifier(sessionId) ?? 'unreported', providerVersion: usageIdentifier(info.version),
        negotiatedModel: usageIdentifier(info.model), startedAtMs: Date.now(), homeScope: info.homeScope,
      }
      let sampling: ReturnType<PromptUsageSource['begin']> | undefined
      try { sampling = source.begin(attempt.id, sessionId, client.promptPath(sessionId)) }
      catch { process.stderr.write('模型用量基线不可用\n') }
      info.beforePrompt?.()
      try { sink.begin(attempt) }
      catch {
        process.stderr.write('模型用量登记失败\n')
        sampling?.acknowledge?.()
        return { run: client.prompt(sessionId, blocks), recording: Promise.resolve() }
      }
      let notifications = projectTokenCounts(null)
      const run = client.prompt(sessionId, blocks, (usage) => { notifications = usage })
      async function finish(outcome: PromptOutcome, drained: boolean, response?: { usage: unknown }) {
        if (!drained) await transport.closed.catch(() => undefined)
        await Promise.resolve().then(() => info.beforeCollect?.()).catch(() => undefined)
        const window = await Promise.resolve().then(() => sampling?.collect(drained)).catch(unavailableWindow)
        const final = response ? projectTokenCounts(response.usage) : null
        const capture = reconcileUsage({
          window: window ?? unavailableWindow(), notifications, final, drained, outcome,
          basis: agyInputBasis(attempt.providerVersion, response?.usage),
        })
        sink!.finish(attempt, capture)
        info.onCaptured?.(capture)
        sampling?.acknowledge?.()
      }
      const recording = run.then(
        (result) => finish(info.signal.aborted || result.stopReason === 'cancelled' ? 'cancelled'
          : result.stopReason === 'end_turn' ? 'completed' : 'failed', true, { usage: Reflect.get(result, 'usage') }),
        (error: unknown) => finish(error instanceof RequestError ? info.signal.aborted ? 'cancelled' : 'failed'
          : info.signal.aborted ? 'cancelled' : 'interrupted_unknown', error instanceof RequestError),
      ).catch(() => { process.stderr.write('模型用量提交失败\n') })
      pending.add(recording)
      void recording.then(() => pending.delete(recording))
      // Transport failures must reach the executor so it can terminate the process before collection.
      return {
        run: run.then(async (response) => { await recording; return response }, async (error: unknown) => {
          if (error instanceof RequestError) await recording
          throw error
        }),
        recording,
      }
    },
    async drain() { await Promise.allSettled(pending) },
  }
}

function unavailableWindow(): GenerationWindow {
  return { capture: 'unavailable', rows: [] }
}
