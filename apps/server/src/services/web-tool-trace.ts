import type { AcpSessionUpdate } from '../acp/session-updates.ts'
import { effectiveToolName } from '../acp/event-collapser.ts'
import type { EventCollapser } from '../acp/event-collapser.ts'
import type { TurnV2 } from '@hachimi/protocol'

function webTool(identifier?: string) {
  if (identifier === 'search_web' || identifier === 'web_search') return 'search_web'
  if (identifier === 'read_url_content' || identifier === 'web_fetch') return 'read_url_content'
  if (/^(?:(?:mcp_)?hachimi_desktop(?:_[a-f0-9]{8})?[_./:])?browser_[a-z0-9_]+$/u.test(identifier ?? '')) return 'browser'
}

export function recordWebTool(task: TurnV2, tool: 'search_web' | 'read_url_content' | 'browser' | 'read_public_url',
  status: 'started' | 'completed' | 'failed', call: number | string) {
  process.stderr.write(JSON.stringify({ event: 'worker.web_tool', turn: task.id, generation: task.generation, call, tool, status }) + '\n')
}

// Log only gateway-owned identifiers, ordinal and normalized lifecycle. ACP titles and tool input can contain secrets.
export function createWebToolTrace(task: TurnV2, collapser: EventCollapser) {
  const calls = new Map<string, { ordinal: number; status: string }>()
  return (update: AcpSessionUpdate) => {
    if (!('toolCallId' in update)) return
    const identity = collapser.toolIdentity(update.sessionId, update.toolCallId)
    if (identity?.identityConflict) return
    const tool = webTool(effectiveToolName(identity) ?? identity?.title?.split(/[\s(:]/u, 1)[0])
    if (!tool) return
    const status = update.status === 'completed' || update.status === 'failed' ? update.status : 'started'
    const previous = calls.get(update.toolCallId)
    if (previous && (previous.status === status || previous.status !== 'started')) return
    const ordinal = previous?.ordinal ?? calls.size + 1
    calls.set(update.toolCallId, { ordinal, status })
    recordWebTool(task, tool, status, ordinal)
  }
}
