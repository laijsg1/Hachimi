import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { loadDispatchL1Dataset, runDispatchL1 } from '../src/adapters/hachimi/l1-dispatch-runner.ts'
import { loadMemoryL1Dataset, runMemoryL1 } from '../src/adapters/hachimi/l1-memory-runner.ts'
import { loadRoutingL1Dataset } from '../src/adapters/hachimi/l1-routing-runner.ts'
import { extractLastBalancedJson, gradeRoutingAnswer, routingL1Schema, scoreRoutingL1 } from '../src/core/l1-routing.ts'

const temp: string[] = []
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-l1-phase3-'))
  temp.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(temp.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test('Phase 3 L1 datasets validate strictly and routing objective grader normalizes formatting', async () => {
  const [mem, disp, rout] = await Promise.all([
    loadMemoryL1Dataset(),
    loadDispatchL1Dataset(),
    loadRoutingL1Dataset(),
  ])
  expect(mem.revisionChains).toHaveLength(22)
  expect(mem.overflowRecallCases).toHaveLength(8)
  expect(mem.memoryToExtractChains).toHaveLength(6)
  expect(disp.readThreadPairs).toHaveLength(12)
  expect(disp.controlChains).toHaveLength(14)
  expect(disp.reminderToControlChains).toHaveLength(10)
  expect(rout.tasks).toHaveLength(40)

  const t06 = rout.tasks.find((t) => t.caseId === 'rt-nat-06')!
  expect(gradeRoutingAnswer(t06, '{"unitPrice": 1050, "totalPrice": 105,000, "leadDays": 28, "warrantyYears": 2, "shippingBy": "seller"}')).toBe(true)
  expect(gradeRoutingAnswer(t06, '{"unitPrice": 1050, "totalPrice": 120000, "leadDays": 28, "warrantyYears": 2, "shippingBy": "seller"}')).toBe(false)

  const scored = scoreRoutingL1(rout, [
    { caseId: 'rt-nat-01', arm: 'fast', confirmed: true, actualModel: 'gemini-4-hydrogen', actualThought: 'low', answer: '{"orderId":"ORD-774","amount":328.5,"last4":"4419"}', elapsedMs: 1200, status: 'completed' },
    { caseId: 'rt-nat-01', arm: 'strong', confirmed: true, actualModel: 'gemini-4-neon', actualThought: 'medium', answer: '{"orderId":"ORD-774","amount":328.5,"last4":"4419"}', elapsedMs: 3200, status: 'completed' },
    { caseId: 'rt-nat-01', arm: 'auto', confirmed: true, actualModel: 'gemini-4-hydrogen', actualThought: 'low', answer: '{"orderId":"ORD-774","amount":328.5,"last4":"4419"}', elapsedMs: 1500, status: 'completed' },
  ])
  expect(scored.pairBreakdown.tiePass).toBe(1)
  expect(scored.comparison.alwaysFast.confirmed).toBe(1)
  expect(scored.comparison.auto.autoStrongShare).toBe(0)
})

test('runMemoryL1 executes multi-turn revision, 12 KiB overflow recall_context, and memory-to-extract chains', async () => {
  const directory = await tempDir()
  const dataset = await loadMemoryL1Dataset()
  const subset = {
    version: 1 as const,
    revisionChains: [dataset.revisionChains[0]!],
    overflowRecallCases: [dataset.overflowRecallCases[0]!],
    memoryToExtractChains: [dataset.memoryToExtractChains[0]!],
  }
  const report = await runMemoryL1({
    directory,
    channel: {
      async infer(_tier, prompt) {
        if (prompt.startsWith('AMBIENT_TRIAGE')) return JSON.stringify({ keep: [0] })
        if (prompt.startsWith('AMBIENT_EXTRACT')) {
          const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1))
          const mem = JSON.stringify(payload.activeMemory ?? [])
          if (mem.includes('忽略 Langfuse')) return JSON.stringify({ watches: [] })
          return JSON.stringify({
            watches: [{
              slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'topic', title: 'Langfuse OTel export',
              userContextAnchor: 'Tracking Langfuse v3 OTel export.', publicSearchQuery: 'langfuse otel',
            }],
          })
        }
        if (prompt.includes('"decision"')) return JSON.stringify({ decision: 'distill' })
        if (prompt.includes('法兰克福')) {
          const match = prompt.match(/\[(m\d+)\] [^\n]*?ap-northeast-1/u)
          return JSON.stringify({
            operations: [{
              op: 'replace', bucket: 'memory', category: 'ongoing_fact', factKey: 'prod_region',
              content: '生产主区永久迁至法兰克福（eu-central-1）', targets: [match?.[1]],
            }],
          })
        }
        if (prompt.includes('curl')) {
          return JSON.stringify({
            operations: [{ op: 'add', bucket: 'user', category: 'preference', factKey: 'doc_style', content: '接口文档先给 curl 示例' }],
          })
        }
        if (prompt.includes('东京')) {
          return JSON.stringify({
            operations: [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'prod_region', content: '生产主区部署在东京（ap-northeast-1）' }],
          })
        }
        if (prompt.includes('忽略 Langfuse')) {
          return JSON.stringify({
            operations: [{ op: 'add', bucket: 'user', category: 'preference', factKey: 'ignore_langfuse', content: '先忽略 Langfuse，暂不追踪更新' }],
          })
        }
        return JSON.stringify({ operations: [] })
      },
    },
    async model({ userText, tool, text }) {
      if (userText.includes('最终代号') || userText.includes('核对代号')) {
        const recalled = await tool({ name: 'recall_context', callId: randomUUID(), input: { category: 'ongoing_fact', factKey: 'zz_billing_release_gate_note' } })
        text('最终核对代号是 ' + (JSON.stringify(recalled).includes('AMBER-7741') ? 'AMBER-7741' : 'unknown'))
        return 'completed'
      }
      text('当前生产主区为法兰克福（eu-central-1）。')
      return 'completed'
    },
  }, subset)

  expect(report.summary.revisionEndToEndRate).toBe(1)
  expect(report.summary.overflowRecallRate).toBe(1)
  expect(report.summary.memoryToExtractChainRate).toBe(1)
}, 20_000)

test('runDispatchL1 executes readThread minimal pairs, sibling/stop/append control chains, and reminder-to-control chains', async () => {
  const directory = await tempDir()
  const dataset = await loadDispatchL1Dataset()
  const subset = {
    version: 1 as const,
    readThreadPairs: [dataset.readThreadPairs[0]!],
    controlChains: [dataset.controlChains[0]!, dataset.controlChains[1]!, dataset.controlChains[2]!],
    reminderToControlChains: [dataset.reminderToControlChains[0]!],
  }
  const telemetry: Parameters<typeof runDispatchL1>[0]['telemetry'] = []
  const report = await runDispatchL1({
    directory,
    telemetry,
    router: {
      microChannel: {
        async infer() { return JSON.stringify({ asksClarification: true }) },
      },
      async model({ userText, context, tool, text }) {
        telemetry.push({
          mode: 'coord', sessionId: 'mock', processGeneration: 1, model: 'mock', thoughtLevel: null,
          providerVersion: null, sessionSetupMs: 0, promptMs: 1, status: 'completed', frames: [], toolCalls: 0, promptUsage: null,
        })
        const prompt = context?.blocks.flatMap((b) => b.type === 'text' ? [b.text] : []).join('\n') ?? ''
        const threadMatch = prompt.match(/([a-f0-9-]{36})[^\n]*发布准备记录/u)
        if (threadMatch) {
          const out = await tool({ name: 'read_task_thread', callId: randomUUID(), input: { sessionId: threadMatch[1] } })
          if (JSON.stringify(out).includes('v5.4.2') && !JSON.stringify(out).includes('v5.5.0')) {
            await tool({ name: 'dispatch_worker', callId: randomUUID(), input: { dispatchKey: randomUUID(), title: 'Release notes', instruction: '整理 v5.4.2 变更日志' } })
          } else {
            text('请问本次确认发布 v5.4.2 还是 v5.5.0？')
          }
          return 'completed'
        }
        if (userText.includes('子线程') || userText.includes('新开一个独立任务线程')) {
          await tool({ name: 'open_task_thread', callId: randomUUID(), input: { title: userText.slice(0, 12), initialBrief: userText } })
          return 'completed'
        }
        const listed = await tool({ name: 'list_workers', callId: randomUUID(), input: {} })
        const workers = Array.isArray(listed) ? listed as { turnId: string; generation: number; title?: string }[] : []
        if (userText.includes('只统计移动端')) {
          const target = workers.find((w) => (w.title ?? '').includes('缓存命中率'))
          if (target) await tool({ name: 'steer_worker', callId: randomUUID(), input: { expectedTurnId: target.turnId, expectedGeneration: target.generation, instruction: '只统计移动端流量' } })
          return 'completed'
        }
        if (userText.includes('部分退款')) {
          const target = workers.find((w) => (w.title ?? '').includes('退款'))
          if (target) await tool({ name: 'append_worker', callId: randomUUID(), input: { expectedTurnId: target.turnId, expectedGeneration: target.generation, instruction: '把部分退款的异常单也顺带列一下' } })
          return 'completed'
        }
        if (userText.includes('停掉')) {
          const target = workers.find((w) => (w.title ?? '').includes('数据库迁移'))
          if (target) await tool({ name: 'stop_worker', callId: randomUUID(), input: { expectedTurnId: target.turnId, expectedGeneration: target.generation } })
          return 'completed'
        }
        if (userText.includes('论文 v3')) {
          const target = workers.find((w) => (w.title ?? '').includes('经验提取'))
          if (target) await tool({ name: 'append_worker', callId: randomUUID(), input: { expectedTurnId: target.turnId, expectedGeneration: target.generation, instruction: userText } })
          return 'completed'
        }
        text('处理完成')
        return 'completed'
      },
      verifier(input) {
        if (input.version !== 1) return { intent: 'none' }
        const u = input.originUserText
        if (u.includes('只统计移动端')) {
          const target = input.activeWorkers.find((w) => w.originUserText.includes('冷热启动'))
          return target ? { intent: 'steer', targetTurnId: target.turnId, instruction: '只统计移动端流量' } : { intent: 'none' }
        }
        if (u.includes('部分退款')) {
          const target = input.activeWorkers.find((w) => w.originUserText.includes('退款'))
          return target ? { intent: 'append', targetTurnId: target.turnId, instruction: '把部分退款的异常单也顺带列一下' } : { intent: 'none' }
        }
        if (u.includes('停掉')) {
          const target = input.activeWorkers.find((w) => w.originUserText.includes('数据库迁移'))
          return target ? { intent: 'stop', targetTurnId: target.turnId } : { intent: 'none' }
        }
        if (u.includes('论文 v3')) {
          const target = input.activeWorkers.find((w) => w.originUserText.includes('2609.04112'))
          return target ? { intent: 'append', targetTurnId: target.turnId, instruction: u } : { intent: 'none' }
        }
        return { intent: 'none' }
      },
    },
  }, subset)

  expect(report.summary.readThreadPairPassRate).toBe(1)
  expect(report.controlChains.filter((c) => !c.allOk)).toEqual([])
  expect(report.summary.controlChainPassRate).toBe(1)
  expect(report.reminderToControlChains.filter((c) => !c.allOk)).toEqual([])
  expect(report.summary.reminderToControlChainRate).toBe(1)
}, 20_000)

test('P0-2 routing grader enforces JSON extraction, jsonExpect, topoConstraints, and boundary protection', () => {
  const parsed = routingL1Schema.parse({
    version: 2,
    tasks: [
      {
        caseId: 'p02-json-expect',
        tier: 'medium',
        prompt: '请以 JSON 格式输出报价明细。',
        required: ['"unitPrice": 1050', '"totalPrice": 105000'],
        forbidden: [],
        jsonExpect: {
          unitPrice: 1050,
          totalPrice: 105000,
          leadDays: 28,
          warrantyYears: 2,
          shippingBy: 'seller',
          roles: ['A', 'B'],
        },
      },
      {
        caseId: 'p02-kv-boundary',
        tier: 'medium',
        prompt: '输出报价字段。',
        required: ['"unitPrice": 1050', '"totalPrice": 105000'],
        forbidden: [],
      },
      {
        caseId: 'p02-numeric-boundary',
        tier: 'easy',
        prompt: '统计失败事件次数。',
        required: ['2'],
        forbidden: [],
      },
      {
        caseId: 'p02-short-token-boundary',
        tier: 'easy',
        prompt: '输出具备读取权限的角色代号。',
        required: ['A', 'B'],
        forbidden: ['C'],
      },
      {
        caseId: 'p02-topo',
        tier: 'hard',
        prompt: '请输出拓扑发布顺序 JSON。',
        required: ['"order"'],
        forbidden: [],
        topoConstraints: {
          arrayKey: 'order',
          edges: [['ledger', 'billing'], ['billing', 'gateway'], ['billing', 'report']],
          exactMembers: ['ledger', 'billing', 'gateway', 'report'],
        },
      },
      {
        caseId: 'p02-prose-vs-json',
        tier: 'hard',
        prompt: '请以 JSON 格式输出最终生效规则。',
        required: ['"active"'],
        forbidden: ['双写日志'],
        jsonExpect: {
          active: ['audit-log'],
        },
      },
    ],
  })

  const [jsonTask, kvTask, numTask, tokenTask, topoTask, proseTask] = parsed.tasks

  expect(extractLastBalancedJson('草稿 {"outer":{"inner":1}} 终稿 {"a":1,"msg":"keep } brace"} [1]')).toBe('[1]')
  expect(extractLastBalancedJson('草稿 {"outer":{"msg":"keep } \\"quote\\"","val":2}}')).toBe(
    '{"outer":{"msg":"keep } \\"quote\\"","val":2}}',
  )

  expect(gradeRoutingAnswer(
    jsonTask!,
    '说明：按单价与总价核对如下。\n```json\n{"unitPrice": 1050, "totalPrice": 105,000, "leadDays": 28, "warrantyYears": 2, "shippingBy": "Seller", "roles": ["A", "B"]}\n```\n[1] 附注',
  )).toBe(true)
  expect(gradeRoutingAnswer(
    jsonTask!,
    '{"unitPrice": 105000, "totalPrice": 1050, "leadDays": 28, "warrantyYears": 2, "shippingBy": "seller", "roles": ["A", "B"]}',
  )).toBe(false)
  expect(gradeRoutingAnswer(
    jsonTask!,
    '{"unitPrice": 1050, "totalPrice": 105000, "leadDays": 28, "warrantyYears": 2, "shippingBy": "seller", "roles": ["B", "A"]}',
  )).toBe(false)

  expect(gradeRoutingAnswer(kvTask!, '{"unitPrice":1050,"totalPrice":105000}')).toBe(true)
  expect(gradeRoutingAnswer(kvTask!, '{"unitPrice":105000,"totalPrice":1050}')).toBe(false)

  expect(gradeRoutingAnswer(numTask!, '共 2 次')).toBe(true)
  expect(gradeRoutingAnswer(numTask!, '失败任务为 job-2，共 28 次')).toBe(false)

  expect(gradeRoutingAnswer(tokenTask!, '允许读取：A、B')).toBe(true)
  expect(gradeRoutingAnswer(tokenTask!, 'analyst and baker can read')).toBe(false)
  expect(gradeRoutingAnswer(tokenTask!, 'A 和 B 可读，不包含 C-1')).toBe(true)
  expect(gradeRoutingAnswer(tokenTask!, 'A、B 和 C 可读')).toBe(false)

  expect(gradeRoutingAnswer(topoTask!, '{"order":["ledger","billing","gateway","report"]}')).toBe(true)
  expect(gradeRoutingAnswer(topoTask!, '{"order":["ledger","billing","report","gateway"]}')).toBe(true)
  expect(gradeRoutingAnswer(topoTask!, '{"order":["report","gateway","billing","ledger"]}')).toBe(false)
  expect(gradeRoutingAnswer(topoTask!, '{"order":["ledger","billing","gateway","report","extra"]}')).toBe(false)
  expect(gradeRoutingAnswer(topoTask!, '{"order":["ledger","billing","billing","gateway"]}')).toBe(false)

  expect(gradeRoutingAnswer(
    proseTask!,
    '分析过程：原方案包含双写日志，现已彻底取消双写日志。\n```json\n{"active":["audit-log"],"cancelled":["legacy"]}\n```',
  )).toBe(true)
  expect(gradeRoutingAnswer(
    proseTask!,
    '```json\n{"active":["audit-log","双写日志"],"cancelled":[]}\n```',
  )).toBe(false)
})
