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
  input: ReturnType<typeof readTurnInput>) {
  const { checkpoint, history, memory, parentInput } = readTaskContext(db, task)
  const files = await Promise.all(input.attachmentIds.map((id) => attachments.read(id)))
  const agents = await readCustomContext(workspace, 'agents')
  const blocks: ContentBlock[] = [
    ...agents.map(({ name, content }) => section(content, name)),
    ...memory.flatMap(({ key, content }) => typeof content === 'string' && content.trim()
      ? [section(content, names.get(String(key)) ?? 'memory')] : []),
    section('桌面能力：' + (input.desktop ? '已授权' : '禁用') + '。外部写操作未经网关确认不得执行。'
      + '报告保存到当前工作目录，使用 [报告](reports/' + task.id + '/文件名.md) 引用。', 'reports'),
  ]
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
