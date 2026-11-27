import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import { readTaskContext } from '../db/primary-read.ts'
import { readTurnInput } from '../db/primary-tasks.ts'
import type { openDatabase } from '../db/database.ts'
import { readCustomContext } from '../proactive/context-assembler.ts'
import type { AttachmentStore } from './attachments.ts'
import { maxPromptBytes } from './attachments.ts'
import { WorkbenchError } from './workbench-error.ts'

const names = new Map([['soul', 'SOUL.md'], ['user', 'USER.md'], ['memory', 'memory/MEMORY.md']])

function section(text: string, name: string): ContentBlock {
  return { type: 'text', text, _meta: { 'hachimi/context': name } }
}

export async function workerPrompt(db: ReturnType<typeof openDatabase>, workspace: string, attachments: AttachmentStore, task: TurnV2,
  input: ReturnType<typeof readTurnInput>, scopedReport: boolean, managementAllowed = false, browserEnabled = false) {
  const { checkpoint, history, memory, parentInput } = readTaskContext(db, task)
  const files = await Promise.all(input.attachmentIds.map((id) => attachments.read(id)))
  const agents = await readCustomContext(workspace, 'agents')
  const blocks: ContentBlock[] = [
    ...agents.map(({ name, content }) => section(content, name)),
    ...memory.flatMap(({ key, content }) => typeof content === 'string' && content.trim()
      ? [section(content, names.get(String(key)) ?? 'memory')] : []),
    section('外部写操作须遵守网关确认流程。' + (scopedReport
      ? '报告保存到当前工作目录，使用 [报告](reports/' + task.id + '/文件名.md) 引用。'
      : '报告保存到工作区 reports/ 下，使用 [报告](reports/文件名.md) 引用。'), 'reports'),
  ]
  if (managementAllowed) blocks.push(section(
    '用户要求管理提醒、例程、Heartbeat 或自定义 HTTPS MCP 时，使用 workbench 对应工具。'
    + '先读取现有配置以定位更新目标。变更需要用户在工作台确认，工具成功后才告知用户已完成。'
    + '请勿要求用户在聊天中粘贴密钥或 Authorization 请求头。', 'workbench',
  ))
  if (browserEnabled) blocks.push(section(
    '用户要求打开网站、登录、点击、填写表单、查看视觉内容或 JavaScript 渲染页面、截图时，主动使用云电脑 Chrome 的 Playwright MCP browser_* 工具。'
    + '普通问答、写代码或处理本地文件时，无需打开浏览器。'
    + '优先用 browser_navigate 打开网页，用 browser_snapshot 查看页面结构，再根据工具定义传入快照中的 ref（如 target 参数）来操作元素。'
    + '可用 browser_click、browser_type、browser_fill_form、browser_press_key、browser_select_option、browser_hover、'
    + 'browser_drag、browser_tabs、browser_handle_dialog、browser_wait_for、browser_take_screenshot 等工具连续完成多个步骤。'
    + '如果需要用户登录、两步验证或完成 CAPTCHA，回复「请接管云电脑完成登录或验证，完成后点击交还控制，再告诉我继续。」并结束本轮。',
    'desktop',
  ))
  if (checkpoint) blocks.push(section(checkpoint, 'checkpoint'))
  if (history.length) blocks.push(section(JSON.stringify(history), 'history'))
  if (parentInput && parentInput !== input.instruction) blocks.push(section(parentInput, 'parent'))
  for (const stored of files) {
    if (!stored) throw new WorkbenchError(409, '任务附件不可用')
    if (stored.file.mediaType.startsWith('image/')) {
      blocks.push({ type: 'image', mimeType: stored.file.mediaType, data: stored.bytes.toString('base64') })
    } else blocks.push(section(stored.bytes.toString('utf8'), 'attachment:' + stored.file.name))
  }
  blocks.push({ type: 'text', text: input.instruction || '请处理这条消息中的附件。' })
  if (Buffer.byteLength(JSON.stringify(blocks)) > maxPromptBytes) throw new WorkbenchError(413, '执行输入过大')
  return blocks
}
