import { randomUUID } from 'node:crypto'
import {
  appCredentialSchema, appGrantsSchema, appIdSchema, createReminderSchema, createRoutineSchema, heartbeatPatchRequestSchema,
  mcpDraftRequestSchema, messageCardInputSchema, runNowRequestSchema, taskThreadItemInputSchema, updateReminderSchema, updateRoutineSchema,
} from '@hachimi/protocol'
import type { MessageCardInput, TaskThreadItemInput, TaskThreadItemKind } from '@hachimi/protocol'
import { z } from 'zod'
import type { ambientOnboarding } from './ambient-onboarding.ts'
import { publicEntityKind } from './ambient-query.ts'
import type { createApps } from './apps.ts'
import { BrokerError } from './broker-http.ts'
import { parseMcpDraft } from './mcp-draft-parser.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { gatewayProactivity } from './gateway-proactivity.ts'
import type { createPublicPageReader } from './public-page-reader.ts'
import { VpsUpdaterHttpError } from './vps-updater.ts'
import type { StageResult, VpsUpdater } from './vps-updater.ts'
import { WorkbenchError } from './workbench-error.ts'

type ToolAccess = 'read' | 'local' | 'approval' | 'internal'
export type ApprovalPresentation = { action: string; targetSummary: string }
export type ToolPrepareContext = { sessionId: string; turnId: string; signal?: AbortSignal }
export type PreparedWorkbenchTool = {
  input: unknown
  describeApproval?: () => ApprovalPresentation | undefined
  run: (signal?: AbortSignal) => unknown
  onDenied?: () => Promise<void> | void
}

type WorkbenchTool = {
  access: ToolAccess
  definition: { name: string; description: string; inputSchema: object; annotations: { readOnlyHint: boolean } }
  prepare(args: unknown): PreparedWorkbenchTool
  prepareAsync?: (args: unknown, context: ToolPrepareContext) => Promise<PreparedWorkbenchTool>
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

function asyncDefineTool<T extends z.ZodType>(
  name: string,
  description: string,
  schema: T,
  access: ToolAccess,
  prepareAsync: (input: z.output<T>, context: ToolPrepareContext) => Promise<Omit<PreparedWorkbenchTool, 'input'>>,
): WorkbenchTool {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' })
  return {
    access,
    definition: { name, description, inputSchema, annotations: { readOnlyHint: access === 'read' } },
    prepare() {
      throw new BrokerError(500, 'workbench_tool_requires_async_prepare')
    },
    async prepareAsync(args: unknown, context: ToolPrepareContext) {
      const input = schema.safeParse(args)
      if (!input.success) throw new BrokerError(400, 'workbench_tool_input_invalid')
      return { input: input.data, ...await prepareAsync(input.data, context) }
    },
  }
}

const sensitiveAreaNotices: Record<string, string> = {
  acp: '🔴 涉及 ACP 执行器（apps/server/src/acp/）：重启后将追加运行 hachimi-worker-smoke.service 隔离冒烟验证。',
  security_auth: '🔴 涉及安全与认证模块（security / broker / permission / auth / pairing / workbench-tools）。',
  db_migration: '🔴 涉及数据库迁移（db/migration*）：停服后将自动执行 SQLite 快照备份，若健康门禁失败将同步回滚代码与数据库。',
  desktop_daemon: '🔴 涉及云电脑守护进程（desktop-daemon/）：将重启远程桌面服务，云电脑会话会短暂断开。',
  protocol: '🔴 涉及跨端协议（packages/protocol/）：上线后 Mac / iPhone 客户端可按需同步升级。',
}

function formatStageError(error: unknown): never {
  if (error instanceof VpsUpdaterHttpError) {
    const details = error.details && typeof error.details === 'object' && 'paths' in error.details && Array.isArray(error.details.paths)
      ? `（涉及：${(error.details.paths as string[]).slice(0, 8).join(', ')}）`
      : ''
    if (error.code === 'deps_change_requires_ssh') {
      throw new WorkbenchError(422, `禁止在线更新：检测到依赖或锁文件变更${details}，请通过 SSH 运行 deploy/setup-vps.sh 更新。`)
    }
    if (error.code === 'root_trusted_path') {
      throw new WorkbenchError(422, `禁止在线更新：检测到 Root 信任闭包文件变更${details}，请通过 SSH 部署。`)
    }
    throw new WorkbenchError(error.status, `${error.message}${details}`)
  }
  throw error
}

function formatStageApproval(stage: StageResult, summary?: string): ApprovalPresentation {
  const changeMarks: Record<'added' | 'modified' | 'deleted', string> = { added: '+', modified: 'M', deleted: '-' }
  const branch = stage.gitInfo.branch ?? '未知'
  const commit = stage.gitInfo.commit ? stage.gitInfo.commit.slice(0, 12) : '未知'
  const previewFiles = stage.changedFiles.slice(0, 12).map((item) => `  ${changeMarks[item.change]} ${item.path}`)
  if (stage.changedFiles.length > 12) previewFiles.push(`  ...其余 ${stage.changedFiles.length - 12} 个文件`)

  const hostDeployPaths = stage.requiresHostDeployPaths ?? []
  const hostDeployNotice = hostDeployPaths.length > 0
    ? [
        `⚠️ 检测到宿主机部署文件变更（在线更新不会同步，需后续 SSH 部署并重载 systemd/AppArmor）：`
        + `${hostDeployPaths.slice(0, 8).join(', ')}${hostDeployPaths.length > 8 ? ` 等 ${hostDeployPaths.length} 项` : ''}`,
      ]
    : []
  const lines = [
    ...hostDeployNotice,
    `来源目录：${stage.sourceDir}`,
    `分支 / 提交（工作区自报）：${branch} / ${commit}`,
    `快照树校验：${stage.treeSha256.slice(0, 12)}`,
    ...(summary ? [`变更摘要：${summary}`] : []),
    `变更文件（共 ${stage.changedFiles.length} 个）：`,
    ...previewFiles,
  ]
  for (const area of stage.sensitiveAreas) {
    const notice = sensitiveAreaNotices[area]
    if (notice) lines.push(notice)
  }
  if (stage.driftWarning) {
    lines.push('⚠️ 注意：线上 /opt/hachimi 当前文件与 .release.json 记录存在漂移。')
  }
  if (stage.skippedProtectedPaths.length > 0) {
    const previewSkipped = stage.skippedProtectedPaths.slice(0, 6).join(', ')
    const suffix = stage.skippedProtectedPaths.length > 6 ? ` 等 ${stage.skippedProtectedPaths.length} 项` : ''
    lines.push(`已自动跳过受保护路径（不会在线同步）：${previewSkipped}${suffix}`)
  }
  return {
    action: `在线更新当前 VPS 服务（${stage.changedFiles.length} 个文件变更）`,
    targetSummary: lines.join('\n'),
  }
}

function reminderResult(result: ReturnType<ReturnType<typeof gatewayProactivity>['reminders']['create']>) {
  if (result.result !== 'saved') throw new BrokerError(400, 'workbench_reminder_schedule_invalid')
  return result.job
}

const waitInput = z.strictObject({
  environment: z.enum(['worker', 'tools', 'clean', 'development']).optional(),
  command: z.string().trim().min(1).max(32768).optional(), jobId: z.uuid().optional(),
  message: z.string().trim().min(1).max(300).optional(), wakeOn: z.enum(['exit', 'change']).optional(),
  timeoutMs: z.number().int().min(1000).max(3600000).optional(),
})
export type WaitInput = z.output<typeof waitInput>
export type WaitHandler = (input: WaitInput) => Promise<Omit<PreparedWorkbenchTool, 'input'>>

export function createWaitTool(handler?: WaitHandler) {
  return asyncDefineTool('wait_for',
    '通用跨轮等待。需要等用户登录、外部变化或长命令时，从第一步用 command 托管前台 shell 命令，不能接管 run_command。'
    + '默认 worker 沿用用户配置。安装、登录、调用个人工具及可信开发命令优先用 environment=tools，主会话与子会话共用持久 HOME。'
    + '需空白配置、可复现测试或不可信项目脚本用 environment=clean（旧名 development），临时 HOME，不加载用户工具，项目文件仍共享。'
    + '默认 wakeOn=exit，change 监听脚本输出的新行；用 jobId 续听同一任务。仅传 message 则等用户。timeoutMs 默认 900000，最长一小时。'
    + '不要输出秘密。waiting=true 时展示必要操作步骤后结束本轮，系统自动续跑，不能重复启动。', waitInput, 'local',
    async input => {
      if (!handler || (input.environment && !input.command) || (input.command && input.jobId) || (!input.command && !input.jobId && !input.message)
          || input.command?.includes('\0')) throw new WorkbenchError(400, '请提供一条命令、已有任务编号或等待说明')
      return handler(input)
    })
}

export type ShowCardToolResult = { ok: true; cardId: string; count: number } | { ok: false; error: string }
export type ShowCardToolHandler = (input: MessageCardInput) => ShowCardToolResult
export const showCardToolName = 'show_card'

const { $schema: _showCardSchema, ...showCardInputJsonSchema } = z.toJSONSchema(messageCardInputSchema, { io: 'input' })
const showCardDefinition = {
  name: showCardToolName,
  description: '向用户展示一张结构化交互卡片（单选/多选选项、快速回复按钮、跳转子会话或外部链接）。每轮最多调用 4 次，仅在需要用户做离散选择或提供关键后续动作时使用。',
  inputSchema: showCardInputJsonSchema,
  annotations: { readOnlyHint: true },
}

export function createShowCardWorkbenchTool(handler?: ShowCardToolHandler): WorkbenchTool {
  return {
    access: 'read',
    definition: showCardDefinition,
    prepare(args: unknown) {
      const parsed = messageCardInputSchema.safeParse(args)
      if (!parsed.success) throw new WorkbenchError(400, '卡片参数无效')
      return {
        input: parsed.data,
        run() {
          if (!handler) return { ok: true, cardId: randomUUID(), count: 1 }
          const result = handler(parsed.data)
          if (!result.ok) throw new WorkbenchError(400, result.error)
          return result
        },
      }
    },
  }
}

export type RecordThreadItemToolResult =
  | {
    ok: true
    item: { id: string; seq: number; kind: TaskThreadItemKind; title: string }
    count: number
    limit: number
    unchanged?: true
    advice?: string
  }
  | { ok: false; capReached: true; count: number; limit: number; tip: string }
  | { ok: false; error: string }
export type RecordThreadItemToolHandler = (input: TaskThreadItemInput) => RecordThreadItemToolResult
export const recordThreadItemToolName = 'record_thread_item'

const { $schema: _recordThreadItemSchema, ...recordThreadItemInputJsonSchema } = z.toJSONSchema(
  taskThreadItemInputSchema,
  { io: 'input' },
)
export const recordThreadItemDefinition = {
  name: recordThreadItemToolName,
  description:
    '在当前子会话的「事项」时间线记录一条关键进展（progress）、关键决策/取舍（decision）或阻塞卡点（blocker），供用户无需翻聊天即可快速抽查进展与识别方向跑偏。'
    + '仅在实质阶段推进、关键方案分叉或明确阻塞时调用；严禁记录读文件、搜代码、跑单条命令等流水账；简单问答允许 0 条。'
    + 'decision 类须在 detail 中简明写清选了什么、为什么、放弃了什么。'
    + '事项为追加式不可变记录；若返回含 advice 提示，表示该条已成功落库，无需重复补发同一条，下次打点按提示改进即可。',
  inputSchema: recordThreadItemInputJsonSchema,
  annotations: { readOnlyHint: false },
}

export function createRecordThreadItemWorkbenchTool(handler?: RecordThreadItemToolHandler): WorkbenchTool {
  return {
    access: 'internal',
    definition: recordThreadItemDefinition,
    prepare(args: unknown) {
      const parsed = taskThreadItemInputSchema.safeParse(args)
      if (!parsed.success) {
        const detail = parsed.error.issues[0]?.message
        throw new WorkbenchError(
          400,
          `事项参数无效（kind 须为 progress/decision/blocker，title 须为 1–200 字非空文本，detail 不超过 2000 字，勿传未定义字段）${detail ? `：${detail}` : ''}`,
        )
      }
      return {
        input: parsed.data,
        run() {
          if (!handler) throw new WorkbenchError(503, '事项记录能力当前不可用')
          const result = handler(parsed.data)
          if (!result.ok && 'error' in result) throw new WorkbenchError(409, result.error)
          return result
        },
      }
    },
  }
}

export function createWorkbenchTools({ reminders, routines, heartbeat }: ReturnType<typeof gatewayProactivity>,
  { mcp, composio }: ReturnType<typeof createApps>, sessionId: string, events: GatewayEvents, ambient: ReturnType<typeof ambientOnboarding>,
  readPublicPage: ReturnType<typeof createPublicPageReader>, vpsUpdater?: VpsUpdater): WorkbenchTools {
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
    createShowCardWorkbenchTool(),
    createWaitTool(),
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
    tool('run_routine', '立即试跑指定的自动化例程（已暂停例程也可手动试跑）。传入例程 ID，可选传 idempotencyKey 以防重。',
      id.extend({ idempotencyKey: runNowRequestSchema.shape.idempotencyKey.optional() }),
      ({ id, idempotencyKey }) => {
        const run = routines.runNow(id, idempotencyKey ?? randomUUID())
        if (!run) throw new WorkbenchError(404, '找不到指定的自动化例程')
        return run
      }),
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
    tool('delete_radar_watch', '按 ID 取消或标记完成指定关注项的追踪和未来通知。先用 list_radar_watches 定位目标。', id.extend({
      reason: z.enum(['dismiss', 'resolve']).optional(),
    }), ({ id, reason }) => {
      ambient.watch(id, undefined, reason)
      return reason === 'resolve' ? { resolved: true, removed: true } : { removed: true }
    }),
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
    ...(vpsUpdater ? [
      tool('get_vps_update_status', '查询当前 VPS 线上版本、更新器忙碌状态、可回滚版本及最近一次更新任务状态。', empty,
        async () => {
          const status = await vpsUpdater.status()
          return status.systemdDrift
            ? status
            : { ...status, systemdDrift: { verified: false, drifted: false, reason: 'updater_legacy_unverified', issues: [] } }
        }, 'read'),
      asyncDefineTool('request_vps_update',
        '将工作区独立目录（git worktree）已通过本地校验的代码改动打包暂存并申请单次人工批准以在线更新当前 VPS。返回 accepted: true 后简短告知用户等待预构建与平滑重启完成即可结束本轮。',
        z.strictObject({
          sourceDir: z.string().trim().min(1).max(1024),
          summary: z.string().trim().min(1).max(300).optional(),
        }), 'approval', async ({ sourceDir, summary }, context) => {
          let staged: StageResult
          try {
            staged = await vpsUpdater.stage(sourceDir, context.signal)
          } catch (error) {
            formatStageError(error)
          }
          if (staged.changedFiles.length === 0) {
            await vpsUpdater.deleteStage(staged.stageId).catch(() => undefined)
            const hostPaths = staged.requiresHostDeployPaths ?? []
            if (hostPaths.length > 0) {
              const preview = hostPaths.slice(0, 8).join(', ')
              const suffix = hostPaths.length > 8 ? ` 等 ${hostPaths.length} 项` : ''
              throw new WorkbenchError(
                422,
                `仅检测到宿主机部署文件（deploy/）变更（${preview}${suffix}），在线更新器无法修改 systemd/AppArmor/宿主脚本，请通过 SSH 部署并重载服务。`,
              )
            }
            throw new WorkbenchError(422, '工作区相对当前线上版本没有可部署的代码变更，无需发起在线更新。')
          }
          return {
            describeApproval: () => formatStageApproval(staged, summary),
            async run() {
              try {
                const applied = await vpsUpdater.apply({
                  stageId: staged.stageId,
                  sessionId: context.sessionId,
                  turnId: context.turnId,
                  summary,
                })
                return {
                  accepted: true,
                  ...applied,
                  stageId: staged.stageId,
                  treeSha256: staged.treeSha256,
                  changedFilesCount: staged.changedFiles.length,
                  message: '已提交预构建与在线更新任务，网关将在空闲窗口自动平滑重启并回传结果。',
                }
              } catch (error) {
                formatStageError(error)
              }
            },
            async onDenied() {
              await vpsUpdater.deleteStage(staged.stageId).catch(() => undefined)
            },
          }
        }),
      asyncDefineTool('rollback_vps_update',
        '申请单次人工批准，将当前 VPS 在线回滚到上一次在线更新前的代码（及如有迁移的数据库快照）。',
        z.strictObject({
          reason: z.string().trim().min(1).max(300).optional(),
        }), 'approval', async ({ reason }, context) => {
          const status = await vpsUpdater.status()
          if (!status.rollbackAvailable || !status.rollbackMeta) {
            const msg = status.rollbackMeta?.stale
              ? '当前线上版本已通过 SSH 修改，在线回滚目标已失效，请通过 SSH 处理。'
              : '当前没有可用的在线回滚历史版本。'
            throw new WorkbenchError(409, msg)
          }
          const meta = status.rollbackMeta
          const lines = [
            `目标版本：${meta.branch ?? '未知'} / ${meta.commit ? meta.commit.slice(0, 12) : '未知'}`,
            `目标 tree 校验：${meta.treeSha256 ? meta.treeSha256.slice(0, 12) : '未知'}`,
            ...(reason ? [`回滚原因：${reason}`] : []),
            ...(meta.migrationChanged ? ['🔴 包含数据库迁移回退：将同步恢复更新前 SQLite 数据库快照。'] : []),
            ...(meta.desktopDaemonChanged ? ['🔴 包含云电脑守护进程：远程桌面服务将短暂断开重启。'] : []),
            ...(meta.acpChanged ? ['🔴 包含 ACP 执行器：恢复后将运行隔离冒烟验证。'] : []),
          ]
          return {
            describeApproval: () => ({
              action: '在线回滚当前 VPS 服务至上一稳定版本',
              targetSummary: lines.join('\n'),
            }),
            async run() {
              try {
                const rolled = await vpsUpdater.rollback({
                  sessionId: context.sessionId,
                  turnId: context.turnId,
                  summary: reason,
                  expectedJobId: meta.jobId,
                })
                return {
                  accepted: true,
                  ...rolled,
                  message: '已提交在线回滚任务，网关将在空闲窗口自动平滑恢复并回传结果。',
                }
              } catch (error) {
                formatStageError(error)
              }
            },
          }
        }),
    ] : []),
  ]
  return new Map(definitions.map((entry) => [entry.definition.name, entry]))
}
