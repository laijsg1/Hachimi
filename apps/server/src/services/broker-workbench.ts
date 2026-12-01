import { randomUUID } from 'node:crypto'
import { projectTurnV1 } from '@hachimi/protocol'
import { z } from 'zod'
import type { BrokerGrant, WorkbenchBinding } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import { WorkbenchError } from './workbench-error.ts'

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
  valid: (grant: BrokerGrant) => boolean, permissions: PermissionCoordinator) {
  if (method === 'tools/list') return { tools: [...tools.values()].map(({ definition }) => definition) }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const parsed = call.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  const tool = tools.get(parsed.data.name)
  if (!tool) throw new BrokerError(403, 'broker_tool_denied')
  const { input, describeApproval, run } = tool.prepare(parsed.data.arguments)
  const described = describeApproval?.()
  if (tool.access === 'approval' || described) {
    const decision = await permissions.request(projectTurnV1(grant.task), randomUUID(), {
      action: described?.action ?? tool.definition.description,
      targetSummary: described?.targetSummary ?? JSON.stringify(input),
      options: [...options],
    }, grant.signal, grant.progress)
    if (decision.outcome !== 'selected' || decision.optionId !== 'allow_once') throw new BrokerError(403, 'broker_approval_denied')
  }
  if (!valid(grant)) throw new BrokerError(401, 'broker_grant_invalid')
  if (tool.access !== 'read') grant.onExternalCall()
  try {
    const value = await run()
    return { content: [{ type: 'text', text: JSON.stringify(value ?? { ok: true }) }] }
  } catch (error) {
    if (error instanceof WorkbenchError) return { content: [{ type: 'text', text: error.message }], isError: true }
    throw error
  }
}
