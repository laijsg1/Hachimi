import { z } from 'zod'
import { projectDirectorySchema } from '@hachimi/protocol'

export const maxWorkerMcpServers = 128

const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const header = z.strictObject({ name: z.literal('Authorization'), value: z.string().regex(/^Bearer [A-Za-z0-9_-]{43}$/u) })
const server = z.strictObject({
  type: z.literal('http'), name: z.string(), url: z.string(), headers: z.tuple([header]),
})
export const workerActivationSchema = z.strictObject({
  format: z.literal(1), role: z.literal('worker'), mode: z.enum(['scoped', 'project']),
  homeScope: z.uuid(), chainId: z.uuid(), fence: z.int().positive(), epoch: z.uuid(),
  preserveSnapshot: z.boolean().optional(),
  maintenance: z.boolean().optional(),
  expectedEpoch: z.uuid().optional(),
  account: z.uuid(), credential: z.string().regex(/^(?:remote-managed|anonymous|[a-f0-9]{64})$/u),
  sessionId: sessionId.optional(), cwd: projectDirectorySchema, reportScope: z.uuid(),
  mcpServers: z.array(server).max(maxWorkerMcpServers), systemPromptAppend: z.string().max(128 * 1024).optional(),
})

export type WorkerActivation = z.infer<typeof workerActivationSchema>
export const workerSessionId = (id: string) => sessionId.parse(id)
