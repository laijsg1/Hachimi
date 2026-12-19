import { describe, expect, it } from 'vitest'
import {
  messageV2Schema,
  primaryBootstrapSchema,
  primaryMessageRequestSchema,
  projectFrameV1,
  projectMessageV1,
  projectMessageV2Legacy,
  projectMessageV2V3,
  projectMessageV2V4,
  projectMessageV2V5,
  projectMessageV2V6,
  projectMessageV2V7,
  taskThreadBootstrapSchema,
  taskThreadItemCreatedFrameSchema,
  taskThreadItemInputSchema,
  taskThreadItemKindSchema,
  taskThreadItemQuoteSchema,
  taskThreadItemSchema,
  taskThreadItemsResponseSchema,
  taskThreadMessageRequestSchema,
  wsFrameV2Schema,
} from '../src/index.ts'

describe('task thread items protocol (level 8)', () => {
  const sampleItem = {
    id: 'item-1',
    sessionId: 'thread-1',
    turnId: 'turn-1',
    generation: 1,
    seq: 1,
    kind: 'decision' as const,
    title: '采用独立 task_thread_items 表而非复用 messages',
    detail: '选了独立追加表，原因是避免被 /compact 压缩影响并方便后续主规划增量巡检；放弃了在 messages 上打标。',
    createdAtMs: 1_700_000_000_000,
  }

  const sampleQuote = {
    id: 'item-1',
    seq: 1,
    kind: 'decision' as const,
    title: sampleItem.title,
  }

  it('validates item kinds, inputs, entities, responses and WS frames', () => {
    expect(taskThreadItemKindSchema.options).toEqual(['progress', 'decision', 'blocker'])
    expect(taskThreadItemInputSchema.parse({
      kind: 'decision',
      title: '  采用 SQLite 独立表  ',
      detail: '  不随 compact 丢失  ',
    })).toEqual({
      kind: 'decision',
      title: '采用 SQLite 独立表',
      detail: '不随 compact 丢失',
    })
    expect(taskThreadItemInputSchema.safeParse({ kind: 'progress', title: '   ' }).success).toBe(false)
    expect(taskThreadItemSchema.parse(sampleItem)).toEqual(sampleItem)
    expect(taskThreadItemQuoteSchema.parse(sampleQuote)).toEqual(sampleQuote)

    const response = {
      items: [sampleItem],
      syncedSeq: 1,
      oldestLoadedSeq: 1,
      totalCount: 1,
    }
    expect(taskThreadItemsResponseSchema.parse(response)).toEqual(response)

    const frame = {
      version: 2 as const,
      kind: 'persistent' as const,
      type: 'task_thread.item_created' as const,
      sessionId: 'thread-1',
      item: sampleItem,
    }
    expect(taskThreadItemCreatedFrameSchema.parse(frame)).toEqual(frame)
    expect(wsFrameV2Schema.parse(frame)).toEqual(frame)
    expect(projectFrameV1(frame)).toBeUndefined()
  })

  it('gates quotedItemId to task thread messages and enforces mutual exclusion with replyToMessageId', () => {
    expect(taskThreadMessageRequestSchema.parse({
      localId: 'local-1',
      text: '这个取舍方向不对，请改为方案 B',
      quotedItemId: 'item-1',
    })).toEqual({
      localId: 'local-1',
      text: '这个取舍方向不对，请改为方案 B',
      quotedItemId: 'item-1',
    })

    // Mutually exclusive with replyToMessageId
    expect(taskThreadMessageRequestSchema.safeParse({
      localId: 'local-2',
      text: '同时传两个引用',
      replyToMessageId: 'msg-1',
      quotedItemId: 'item-1',
    }).success).toBe(false)

    // Primary chat rejects quotedItemId
    expect(primaryMessageRequestSchema.safeParse({
      localId: 'local-3',
      text: '主会话不允许引用事项',
      quotedItemId: 'item-1',
    }).success).toBe(false)
  })

  it('validates MessageV2.quotedItem constraints and strips it cleanly on level <= 7 projections', () => {
    const userWithQuote = messageV2Schema.parse({
      id: 'msg-1',
      sessionId: 'thread-1',
      turnId: 'turn-2',
      seq: 3,
      localId: 'local-1',
      role: 'user',
      text: '改为方案 B',
      attachments: [],
      createdAtMs: 1_700_000_000_500,
      quotedItem: sampleQuote,
    })
    expect(userWithQuote.quotedItem).toEqual(sampleQuote)

    // Disallowed on assistant messages
    expect(messageV2Schema.safeParse({
      ...userWithQuote,
      role: 'assistant',
    }).success).toBe(false)

    // Disallowed alongside replyTo
    expect(messageV2Schema.safeParse({
      ...userWithQuote,
      replyTo: { id: 'msg-0', role: 'assistant', previewText: 'hello', turnId: 'turn-1' },
    }).success).toBe(false)

    // Level 7 and earlier strip quotedItem cleanly
    for (const project of [
      projectMessageV2V7,
      projectMessageV2V6,
      projectMessageV2V5,
      projectMessageV2V4,
      projectMessageV2V3,
      projectMessageV2Legacy,
    ]) {
      const projected = project(userWithQuote)
      expect(projected.quotedItem).toBeUndefined()
      expect(messageV2Schema.parse(projected)).toEqual(projected)
    }

    const v1 = projectMessageV1(userWithQuote)
    expect('quotedItem' in v1).toBe(false)
  })

  it('accepts taskThreadsLevel 8 and threadItems on bootstrap schemas', () => {
    const base = {
      session: { id: 'thread-1', title: '子会话', createdAtMs: 1, updatedAtMs: 1 },
      tailMessages: [],
      syncedSeq: 0,
      oldestLoadedSeq: 0,
      activeTasks: [],
      activeTasksTotal: 0,
      pendingPermissions: [],
      pendingReceipts: [],
      memoryRevision: 1,
      config: {
        routingMode: 'auto' as const,
        model: null,
        thoughtLevel: null,
        modelConfig: null,
        thoughtLevelConfig: null,
        providerVersion: null,
      },
      taskThreadsLevel: 8,
    }
    expect(primaryBootstrapSchema.parse(base).taskThreadsLevel).toBe(8)

    const threadBootstrap = taskThreadBootstrapSchema.parse({
      ...base,
      taskThread: {
        sessionId: 'thread-1',
        anchorMessageId: 'anchor-1',
        title: '子会话',
        cwd: null,
        branchLabel: null,
        status: 'idle',
        statusLabel: null,
        launchState: 'started',
        config: { routingMode: 'auto', model: null, thoughtLevel: null },
        lastActiveAtMs: 1,
        version: 1,
        latestPreview: null,
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      threadItems: {
        items: [sampleItem],
        syncedSeq: 1,
        oldestLoadedSeq: 1,
        totalCount: 1,
      },
    })
    expect(threadBootstrap.threadItems?.items).toHaveLength(1)
    expect(threadBootstrap.threadItems?.totalCount).toBe(1)
  })
})
