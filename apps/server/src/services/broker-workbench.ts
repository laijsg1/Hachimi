import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { projectTurnV1 } from '@hachimi/protocol'
import { z } from 'zod'
import type { BrokerGrant, WorkbenchBinding } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import { recordWebTool } from './web-tool-trace.ts'
import { WorkbenchError } from './workbench-error.ts'

export type WorkbenchTurnScope = Readonly<{
  turnId: string
  runEpoch: string
  executionGeneration: number
}>

const workbenchTurnScopeStorage = new AsyncLocalStorage<WorkbenchTurnScope>()

export function currentWorkbenchTurnScope(): WorkbenchTurnScope | undefined {
  return workbenchTurnScopeStorage.getStore()
}

const call = z.strictObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
  _meta: z.record(z.string(), z.unknown()).optional(),
})
const options = [
  { optionId: 'allow_once', kind: 'allow_once' },
  { optionId: 'reject_once', kind: 'reject_once' },
] as const

export async function dispatchWorkbench(grant: BrokerGrant, { tools }: WorkbenchBinding, { method, params }: BrokerRpc,
  valid: (grant: BrokerGrant) => boolean, permissions: PermissionCoordinator): Promise<
  | { tools: Array<WorkbenchBinding['tools'] extends ReadonlyMap<string, infer E> ? E extends { definition: infer D } ? D : never : never>; content?: undefined; isError?: undefined }
  | { tools?: undefined; content: Array<{ type: string; text: string }>; isError?: boolean }
> {
  if (method === 'tools/list') return { tools: [...tools.values()].map(({ definition }) => definition) }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const parsed = call.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  const tool = tools.get(parsed.data.name)
  if (!tool) throw new BrokerError(403, 'broker_tool_denied')
  return workbenchTurnScopeStorage.run({
    turnId: grant.binding?.turnId ?? grant.task.id,
    runEpoch: grant.binding?.runEpoch ?? grant.task.runEpoch,
    executionGeneration: grant.binding?.executionGeneration ?? grant.task.generation,
  }, async () => {
    let prepared: ReturnType<typeof tool.prepare>
    try {
      prepared = tool.prepareAsync
        ? await tool.prepareAsync(parsed.data.arguments, {
          sessionId: grant.task.sessionId,
          turnId: grant.task.id,
          signal: grant.signal,
        })
        : tool.prepare(parsed.data.arguments)
    } catch (error) {
      if (error instanceof WorkbenchError) return { content: [{ type: 'text', text: error.message }], isError: true }
      throw error
    }
    const { input, describeApproval, run, onDenied } = prepared
    const described = describeApproval?.()
    const requiresApproval = Boolean(tool.access === 'approval' || described)
    if (requiresApproval) {
      let decision
      try {
        decision = await permissions.request(projectTurnV1(grant.task), randomUUID(), {
          action: described?.action ?? tool.definition.description,
          targetSummary: described?.targetSummary ?? JSON.stringify(input),
          options: [...options],
        }, grant.signal, grant.progress)
      } catch (error) {
        await Promise.resolve(onDenied?.()).catch(() => undefined)
        throw error
      }
      if (decision.outcome !== 'selected' || decision.optionId !== 'allow_once') {
        await Promise.resolve(onDenied?.()).catch(() => undefined)
        throw new BrokerError(403, 'broker_approval_denied')
      }
    }
    if (!valid(grant)) throw new BrokerError(401, 'broker_grant_invalid')
    if (tool.access !== 'read' && tool.access !== 'internal') grant.onExternalCall()
    const webRead = tool.definition.name === 'read_public_url' ? randomUUID() : undefined
    if (webRead) recordWebTool(grant.task, 'read_public_url', 'started', webRead)
    const releaseBrokerExecution = requiresApproval ? grant.progress.beginBrokerExecution() : undefined
    try {
      const value = await run(grant.signal)
      if (webRead) recordWebTool(grant.task, 'read_public_url', 'completed', webRead)
      return { content: [{ type: 'text', text: JSON.stringify(value ?? { ok: true }) }] }
    } catch (error) {
      if (webRead) recordWebTool(grant.task, 'read_public_url', 'failed', webRead)
      if (error instanceof WorkbenchError) return { content: [{ type: 'text', text: error.message }], isError: true }
      throw error
    } finally {
      releaseBrokerExecution?.()
    }
  })
}
