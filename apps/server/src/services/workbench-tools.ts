import {
  appGrantsSchema, appIdSchema, createReminderSchema, createRoutineSchema, heartbeatPatchRequestSchema,
  mcpDraftRequestSchema, updateReminderSchema, updateRoutineSchema,
} from '@hachimi/protocol'
import { z } from 'zod'
import type { createApps } from './apps.ts'
import { BrokerError } from './broker-http.ts'
import { parseMcpDraft } from './mcp-draft-parser.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { gatewayProactivity } from './gateway-proactivity.ts'

type WorkbenchTool = {
  definition: { name: string; description: string; inputSchema: object; annotations: { readOnlyHint: boolean } }
  prepare(args: unknown): { input: unknown; run: () => unknown }
}

export type WorkbenchTools = ReadonlyMap<string, WorkbenchTool>

export function isWorkbenchManagementRequest(text: string) {
  if (/提醒|例程|巡检|自动化|定时|定期|工作日|每天|每周|每月|叫醒|叫我|\b(?:cron|remind(?:er)?|routine|schedule|heartbeat|mcpServers)\b/iu.test(text)) return true
  if (/(?:接入|配置|连接|授权|添加|启用|停用|断开|移除|删除|管理|列出)[^。！？\n]{0,20}\bmcp\b|\bmcp\s*(?:服务器|服务|端点)?\s*(?:地址|配置|授权|连接)/iu.test(text)) return true
  if (/\b(?:add|connect|configure|enable|disable|remove|list|manage|authorize|register|setup|set up)\b(?:\s+[a-z0-9_-]+){0,5}\s+mcp\b/iu.test(text)) return true
  const value = text.trim()
  if (/^https:\/\/\S+$/iu.test(value)) return true
  if (!value.startsWith('{')) return false
  try { return Boolean(parseMcpDraft(value)) }
  catch { return false }
}

const empty = z.strictObject({})
const id = z.strictObject({ id: appIdSchema })
const remoteMcp = mcpDraftRequestSchema.refine(({ text }) => {
  try { return !parseMcpDraft(text).credential }
  catch { return false }
})

function tool<T extends z.ZodType>(name: string, description: string, schema: T, run: (input: z.output<T>) => unknown, readOnly = false): WorkbenchTool {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' })
  return {
    definition: { name, description, inputSchema, annotations: { readOnlyHint: readOnly } },
    prepare(args: unknown) {
      const input = schema.safeParse(args)
      if (!input.success) throw new BrokerError(400, 'workbench_tool_input_invalid')
      return { input: input.data, run: () => run(input.data) }
    },
  }
}

function reminderResult(result: ReturnType<ReturnType<typeof gatewayProactivity>['reminders']['create']>) {
  if (result.result !== 'saved') throw new BrokerError(400, 'workbench_reminder_schedule_invalid')
  return result.job
}

export function createWorkbenchTools({ reminders, routines, heartbeat }: ReturnType<typeof gatewayProactivity>,
  { mcp }: ReturnType<typeof createApps>, sessionId: string, events: GatewayEvents): WorkbenchTools {
  const sessionReminders = () => reminders.list().filter((job) => job.sessionId === sessionId)
  function reminder(id: string) {
    if (!sessionReminders().some((job) => job.id === id)) throw new BrokerError(404, 'workbench_reminder_missing')
    return id
  }
  async function mcpChange<T>(change: () => T) {
    const value = await change()
    events.persistent({ type: 'apps.updated' })
    return value
  }
  const definitions = [
    tool('list_automation', '查看主会话的提醒、例程和巡检配置及 ID。', empty, async () => ({
      reminders: sessionReminders(), routines: routines.list().map(({ recentRuns: _, ...routine }) => routine), heartbeat: await heartbeat.status(), heartbeatTasks: await heartbeat.tasks(),
    }), true),
    tool('create_reminder', '设置定时提醒。使用 Cron 表达式及 IANA 时区。', createReminderSchema.omit({ sessionId: true }),
      (input) => reminderResult(reminders.create({ ...input, sessionId }))),
    tool('update_reminder', '修改提醒内容、计划，或通过 enabled 暂停和恢复提醒。', id.extend({
      changes: z.strictObject(updateReminderSchema.shape).omit({ sessionId: true }).refine((input) => Object.keys(input).length > 0),
    }), ({ id, changes }) => reminderResult(reminders.update(reminder(id), changes))),
    tool('delete_reminder', '取消并删除指定提醒。', id, ({ id }) => ({ removed: reminders.delete(reminder(id)) })),
    tool('create_routine', '创建按 Cron 和 IANA 时区执行的自动化例程。', createRoutineSchema, routines.create),
    tool('update_routine', '修改例程，或通过 enabled 暂停和恢复例程。', id.extend({ changes: updateRoutineSchema }),
      ({ id, changes }) => routines.update(id, changes) ?? { error: 'workbench_routine_missing' }),
    tool('delete_routine', '取消并删除指定例程。', id, ({ id }) => ({ removed: routines.delete(id) })),
    tool('set_heartbeat_enabled', '打开或关闭网关已启用的 Heartbeat 巡检。', heartbeatPatchRequestSchema, heartbeat.patch),
    tool('set_heartbeat_tasks', '替换巡检任务清单。先查看现有任务并保留用户未要求修改的任务。空数组清空任务。', z.strictObject({
      tasks: z.array(z.string().trim().min(1).max(160).regex(/^[^\r\n]+$/u)).max(20),
    }), ({ tasks }) => heartbeat.setTasks(tasks)),
    tool('list_mcp_servers', '查看自定义 HTTPS MCP 服务器及其工具，获取配置 ID。', empty, mcp.list, true),
    tool('add_mcp_server', '保存并测试自定义 MCP 服务器。输入 HTTPS 地址或单服务器 JSON 配置。仅在用户明确请求时启用和授权工具。', remoteMcp,
      async ({ text }) => {
        const draft = mcp.parse(text)
        const { id } = await mcpChange(() => mcp.create({ text }))
        try { return await mcpChange(() => mcp.test(id)) }
        catch { return { id, endpoint: draft.endpoint, error: 'workbench_mcp_test_failed' } }
      }),
    tool('set_mcp_enabled', '启用或停用测试通过的自定义 MCP 服务器。', id.extend({ enabled: z.boolean() }),
      ({ id, enabled }) => mcpChange(() => mcp.patch(id, { enabled }))),
    tool('grant_mcp_tools', '为指定自定义 MCP 服务器授权或取消授权特定工具。', id.extend({ grants: appGrantsSchema }),
      ({ id, grants }) => mcpChange(() => mcp.grant(id, grants))),
    tool('start_mcp_oauth', '为指定服务器生成 OAuth 链接，请用户在浏览器授权。', id, ({ id }) => mcp.startOauth(id)),
    tool('test_mcp_server', '授权完成后重新测试指定 MCP 服务器的连接。', id, ({ id }) => mcpChange(() => mcp.test(id))),
    tool('remove_mcp_server', '断开并删除指定的自定义 MCP 服务器。', id,
      ({ id }) => mcpChange(() => { mcp.disconnect(id, true); return { removed: true } })),
  ]
  return new Map(definitions.map((entry) => [entry.definition.name, entry]))
}
