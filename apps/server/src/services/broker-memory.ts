import type { openDatabase } from '../db/database.ts'
import { workerMemoryToolEnabled, threadMayWriteMemory } from '../db/memory-tool.ts'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { findTask } from '../db/primary-tasks.ts'
import type { BrokerGrant, createBrokerGrants } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { memoryToolCallId, memoryToolInput, writeToolMemory } from './memory-tool.ts'
import type { TurnProgress } from './turn-progress.ts'

const { $schema: _, ...inputSchema } = z.toJSONSchema(memoryToolInput, { io: 'input' })
export const memoryDefinition = { name: 'memory', description: '维护长期记忆。用短句柄修改或合并条目，明确要求遗忘时使用 privacy。', inputSchema }
const call = z.object({ name: z.literal('memory'), arguments: z.unknown() })

export function mountMemory(db: ReturnType<typeof openDatabase>, grants: ReturnType<typeof createBrokerGrants>, url: string,
  task: TurnV2, progress: TurnProgress, signal: AbortSignal, onExternalCall: () => void) {
  if (!workerMemoryToolEnabled(db, task)) return
  const grant = grants.issue({ memory: true, turnId: task.id, executionGeneration: task.generation, runEpoch: task.runEpoch },
    task, progress, signal, onExternalCall)
  const server: McpServer = { type: 'http', name: 'hachimi_memory', url, headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }] }
  return { server, revoke() { grant.revoke(); return grant.drain() } }
}

export async function dispatchMemory(ctx: Parameters<typeof writeToolMemory>[0], grant: BrokerGrant, { method, id, params }: BrokerRpc) {
  if (method === 'tools/list') return { tools: [memoryDefinition] }
  if (method !== 'tools/call' || id == null) throw new BrokerError(400, 'broker_method_unknown')
  const task = findTask(ctx.db, grant.binding.turnId)
  const args = call.safeParse(params)
  const allowed = task && threadMayWriteMemory(ctx.db, task)
  const result = !allowed ? { ok: false, error: 'memory_write_not_allowed_in_automated_turn' }
    : !args.success ? { ok: false, error: 'invalid_memory_arguments' }
    : await writeToolMemory(ctx, task, 'thread', memoryToolCallId(id), args.data.arguments)
  if (result.ok) grant.onExternalCall()
  return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.ok }
}
