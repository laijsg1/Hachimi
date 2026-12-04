import { primaryMessageResponseSchema, taskThreadBootstrapSchema, taskThreadListSchema, taskThreadSchema } from '@hachimi/protocol'
import { expect } from 'vitest'
import type { workbenchFixture } from './workbench.ts'

const createResponse = primaryMessageResponseSchema.extend({ taskThread: taskThreadSchema })

export function threadApi(fixture: Awaited<ReturnType<typeof workbenchFixture>>) {
  async function json(path: string, method = 'GET', body?: unknown) {
    const response = await fixture.api('task-threads' + path, method, body)
    const value: unknown = await response.json()
    expect(response.status, JSON.stringify(value)).toBe(200)
    return value
  }
  return {
    create: async (payload: unknown) => createResponse.parse(await json('?taskThreadsV2=1', 'POST', payload)),
    list: async () => taskThreadListSchema.parse(await json('?taskThreadsV2=1')),
    bootstrap: async (id: string) => taskThreadBootstrapSchema.parse(await json('/' + id + '/bootstrap?taskThreadsV2=1')),
    messages: async (id: string, query = '') => {
      const { messages } = await json('/' + id + '/messages' + query) as { messages: unknown }
      return taskThreadBootstrapSchema.shape.tailMessages.parse(messages)
    },
    send: async (id: string, localId: string, text: string) => primaryMessageResponseSchema.parse(
      await json('/' + id + '/messages', 'POST', { localId, text })),
  }
}
