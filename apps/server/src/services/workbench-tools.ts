import {
  appCredentialSchema, appGrantsSchema, appIdSchema, createReminderSchema, createRoutineSchema, heartbeatPatchRequestSchema,
  mcpDraftRequestSchema, updateReminderSchema, updateRoutineSchema,
} from '@hachimi/protocol'
import { z } from 'zod'
import type { ambientOnboarding } from './ambient-onboarding.ts'
import { publicEntityKind } from './ambient-query.ts'
import type { createApps } from './apps.ts'
import { BrokerError } from './broker-http.ts'
import { parseMcpDraft } from './mcp-draft-parser.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { gatewayProactivity } from './gateway-proactivity.ts'
import type { createPublicPageReader } from './public-page-reader.ts'

type ToolAccess = 'read' | 'local' | 'approval'
export type ApprovalPresentation = { action: string; targetSummary: string }

type WorkbenchTool = {
  access: ToolAccess
  definition: { name: string; description: string; inputSchema: object; annotations: { readOnlyHint: boolean } }
  prepare(args: unknown): { input: unknown; describeApproval?: () => ApprovalPresentation | undefined; run: (signal?: AbortSignal) => unknown }
}

export type WorkbenchTools = ReadonlyMap<string, WorkbenchTool>

const empty = z.strictObject({})
const id = z.strictObject({ id: appIdSchema })
const radarTitle = z.string().trim().min(1).max(160)
const radarSearch = z.strictObject({ entityKind: publicEntityKind, query: z.string().trim().min(2).max(200) })
const remoteMcp = mcpDraftRequestSchema.refine(({ text }) => {
  try {
    parseMcpDraft(text)
    return true
  } catch {
    return false
  }
})

function defineTool<T extends z.ZodType>(
  name: string,
  description: string,
  schema: T,
  access: ToolAccess,
  prepare: (input: z.output<T>) => Omit<ReturnType<WorkbenchTool['prepare']>, 'input'>,
): WorkbenchTool {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' })
  return {
    access,
    definition: { name, description, inputSchema, annotations: { readOnlyHint: access === 'read' } },
    prepare(args: unknown) {
      const input = schema.safeParse(args)
      if (!input.success) throw new BrokerError(400, 'workbench_tool_input_invalid')
      return { input: input.data, ...prepare(input.data) }
    },
  }
}

function tool<T extends z.ZodType>(
  name: string,
  description: string,
  schema: T,
  run: (input: z.output<T>, signal?: AbortSignal) => unknown,
  access: ToolAccess = 'local',
  describeApproval?: (input: z.output<T>) => ApprovalPresentation,
) {
  return defineTool(name, description, schema, access, (input) => ({
    ...(describeApproval && { describeApproval: () => describeApproval(input) }),
    run: (signal) => run(input, signal),
  }))
}

function reminderResult(result: ReturnType<ReturnType<typeof gatewayProactivity>['reminders']['create']>) {
  if (result.result !== 'saved') throw new BrokerError(400, 'workbench_reminder_schedule_invalid')
  return result.job
}

export function createWorkbenchTools({ reminders, routines, heartbeat }: ReturnType<typeof gatewayProactivity>,
  { mcp, composio }: ReturnType<typeof createApps>, sessionId: string, events: GatewayEvents, ambient: ReturnType<typeof ambientOnboarding>,
  readPublicPage: ReturnType<typeof createPublicPageReader>): WorkbenchTools {
  const sessionReminders = () => reminders.list().filter((job) => job.sessionId === sessionId)
  function reminder(id: string) {
    if (!sessionReminders().some((job) => job.id === id)) throw new BrokerError(404, 'workbench_reminder_missing')
    return id
  }
  async function appChange<T>(change: () => T) {
    const value = await change()
    events.persistent({ type: 'apps.updated' })
    return value
  }
  const definitions = [
    tool('read_public_url', '直接读取公开 HTTPS 网页的标题和正文文本。在原生 read_url_content 不可用时，普通网页查阅优先使用此工具。结果含 nextOffsetBytes 时，可传回 offsetBytes 继续读取。PDF、视觉或交互内容请用浏览器。', z.strictObject({
      url: z.string().trim().min(1).max(4096), offsetBytes: z.int().nonnegative().optional(),
    }), ({ url, offsetBytes }, signal) => readPublicPage(url, offsetBytes, signal), 'read'),
    tool('list_automation', '查看主会话的提醒、例程和巡检配置及 ID。', empty, async () => ({
      reminders: sessionReminders(), routines: routines.list().map(({ recentRuns: _, ...routine }) => routine), heartbeat: await heartbeat.status(), heartbeatTasks: await heartbeat.tasks(),
    }), 'read'),
    tool('create_reminder', '设置定时提醒。一次性提醒（如“明天下午3点”）请传 runAt（ISO-8601 时间）或 expression="at:YYYY-MM-DDTHH:mm:ss" 配合 IANA 时区，触发后自动停用不会来年循环；重复提醒使用标准 5 段 Cron 表达式及 IANA 时区。', createReminderSchema.omit({ sessionId: true }),
      (input) => reminderResult(reminders.create({ ...input, sessionId }))),
    tool('update_reminder', '修改提醒内容、计划，或通过 enabled 暂停和恢复提醒。', id.extend({
      changes: z.strictObject(updateReminderSchema.shape).omit({ sessionId: true }).refine((input) => Object.keys(input).length > 0),
    }), ({ id, changes }) => reminderResult(reminders.update(reminder(id), changes))),
    tool('delete_reminder', '取消并删除指定提醒。', id, ({ id }) => ({ removed: reminders.delete(reminder(id)) })),
    tool('create_routine', '创建按标准 5 段 Cron 和 IANA 时区执行的自动化例程（间隔不少于 15 分钟、每日不超过 24 次）。', createRoutineSchema, routines.create),
    tool('update_routine', '修改例程，或通过 enabled 暂停和恢复例程。', id.extend({ changes: updateRoutineSchema }),
      ({ id, changes }) => routines.update(id, changes) ?? { error: 'workbench_routine_missing' }),
    tool('delete_routine', '取消并删除指定例程。', id, ({ id }) => ({ removed: routines.delete(id) })),
    tool('set_heartbeat_enabled', '打开或关闭网关已启用的 Heartbeat 巡检。', heartbeatPatchRequestSchema, heartbeat.patch),
    tool('set_heartbeat_tasks', '替换巡检任务清单。先查看现有任务并保留用户未要求修改的任务。空数组清空任务。', z.strictObject({
      tasks: z.array(z.string().trim().min(1).max(160).regex(/^[^\r\n]+$/u)).max(20),
    }), ({ tasks }) => heartbeat.setTasks(tasks)),
    tool('list_radar_watches', '列出关注雷达的当前关注项（含 ID、主题、状态和查询）及来源授权。用 ID 精确定位用户要修改或取消的单项。', empty, ambient.list, 'read'),
    tool('create_radar_watch', '在已启用的来源授权下创建公开关注项。先用 list_radar_watches 确认 sourceGrantId。仅提交用户要追踪的公开主题、论文编号或公开仓库，不提交私有资料。', z.strictObject({
      sourceGrantId: appIdSchema, title: radarTitle, search: radarSearch,
    }), ({ sourceGrantId, title, search }) => ambient.createWatch(sourceGrantId, title, search)),
    tool('update_radar_watch', '按 ID 修改单个关注项的标题或公开查询。先用 list_radar_watches 定位目标。修改查询将重新建立公开进展基线。', id.extend({
      changes: z.strictObject({ title: radarTitle.optional(), search: radarSearch.optional() }).refine((value) => Object.keys(value).length > 0),
    }), ({ id, changes }) => ambient.updateWatch(id, changes)),
    tool('approve_radar_watch', '批准旧版待批关注项。仅在用户明确要求时使用，传入 list_radar_watches 返回的 ID 和原公开查询。', id.extend({
      resolvedPublicQuery: z.string().max(4096),
    }), ({ id, resolvedPublicQuery }) => { ambient.watch(id, resolvedPublicQuery); return { approved: true } }),
    tool('delete_radar_watch', '按 ID 取消指定关注项的追踪和未来通知。先用 list_radar_watches 定位目标。', id,
      ({ id }) => { ambient.watch(id); return { removed: true } }),
    tool('list_connected_apps', '查看已连接应用的账号 ID、工具分类、授权状态和当前审批模式。', empty, composio.listConnected, 'read'),
    defineTool('grant_connected_app_tools',
      '为已连接应用调整工具权限。先用 list_connected_apps 获取账号 ID 和工具名。granted 控制启停，access 可选（write 表示执行前确认，read 表示免逐次确认）。启用写入工具或改为免逐次确认时，网关会向用户申请授权。',
      id.extend({ grants: appGrantsSchema }), 'local', ({ id, grants }) => {
        const { approval, run } = composio.prepareGrant(id, grants)
        return { describeApproval: () => approval, run: () => appChange(run) }
      }),
    tool('list_mcp_servers', '查看自定义 HTTPS MCP 服务器及其工具，获取配置 ID。', empty, mcp.list, 'read'),
    tool('add_mcp_server', '保存并测试自定义 HTTPS MCP 服务器。支持 HTTPS 地址、单服务器 JSON 配置（可含认证头，将加密存入 Vault）或 gemini/agy/claude mcp add HTTP 命令；严禁在终端执行 gemini/agy/claude mcp add。仅在用户明确请求时启用和授权工具。', remoteMcp,
      async ({ text }) => {
        const draft = mcp.parse(text)
        const { id } = await appChange(() => mcp.create({ text }))
        try { return await appChange(() => mcp.test(id)) }
        catch { return { id, endpoint: draft.endpoint, error: 'workbench_mcp_test_failed' } }
      }),
    tool('set_mcp_enabled', '启用或停用测试通过的自定义 MCP 服务器。', id.extend({ enabled: z.boolean() }),
      ({ id, enabled }) => appChange(() => mcp.patch(id, { enabled }))),
    defineTool('grant_mcp_tools',
      '为指定自定义 MCP 服务器调整工具权限。granted 控制启停，access 可选（write 表示执行前确认，read 表示免逐次确认）。启用写入工具或改为免逐次确认时，网关会向用户申请授权。',
      id.extend({ grants: appGrantsSchema }), 'local', ({ id, grants }) => {
        const { approval, run } = mcp.prepareGrant(id, grants)
        return { describeApproval: () => approval, run: () => appChange(run) }
      }),
    tool('start_mcp_oauth', '为指定服务器生成 OAuth 链接，请用户在浏览器授权。', id, ({ id }) => mcp.startOauth(id)),
    tool('set_mcp_credential', '为已保存的自定义 MCP 服务器设置或更换 API Key / 静态认证头（若原为 OAuth 连接将切换为 API Key 模式），并立即测试连接。Authorization 头使用 "Bearer <token>" 格式（传裸 token 将自动补全 Bearer 前缀）；禁止回显密钥。',
      z.strictObject({
        id: appIdSchema,
        header: appCredentialSchema.shape.header.default('Authorization'),
        value: appCredentialSchema.shape.value,
      }),
      async ({ id, header, value }) => {
        const normalized = header.toLowerCase() === 'authorization' && !/\s/u.test(value) ? 'Bearer ' + value : value
        await appChange(() => mcp.patch(id, { credential: { header, value: normalized } }))
        try { return await appChange(() => mcp.test(id)) }
        catch { return { id, error: 'workbench_mcp_test_failed' } }
      }),
    tool('test_mcp_server', '授权完成后重新测试指定 MCP 服务器的连接。', id, ({ id }) => appChange(() => mcp.test(id))),
    tool('remove_mcp_server', '断开并删除指定的自定义 MCP 服务器。', id,
      ({ id }) => appChange(() => { mcp.disconnect(id, true); return { removed: true } }), 'approval',
      ({ id }) => {
        let server: ReturnType<typeof mcp.list>['servers'][number] | undefined
        try { server = mcp.list().servers.find((entry) => entry.id === id) } catch {}
        return {
          action: server ? `删除自定义 MCP 服务器「${server.label}」` : '删除自定义 MCP 服务器',
          targetSummary: (server ? `服务地址：${server.endpoint}` : `服务器 ID：${id}`)
            + '\n原因：删除后将立即断开连接，并清除已保存的认证凭据与工具授权，需要你确认后再执行。',
        }
      }),
  ]
  return new Map(definitions.map((entry) => [entry.definition.name, entry]))
}
