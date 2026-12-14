import { RouterToolForbiddenError, sanitizeRouterToolName } from './failure-diagnostics.ts'
import { diagnoseRouterWireToolRejection, isAllowedRouterCoordCall, isAllowedRouterWireTool, routerWire, scopedRouterInput } from './scoped-router.ts'
import { isRecord } from './session-updates.ts'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { RouterSessionMode } from './scoped-router.ts'
import type { RouterToolRejection, RouterToolRejectionDetail, RouterToolRejectionReason } from '../observability-types.ts'

import type { RouterActivation } from './router-cache-scope.ts'

export { RouterToolForbiddenError }

const sessionMetadata = new Set(['config_option_update', 'available_commands_update', 'session_info_update'])

export function routerRoundWire(state: {
  cwd: string; port: number; systemPromptAppend: string; observer?: PromptObserver
  routerHome?: string
  routerHomeRemote?: boolean
  onToolRejection?: (rejection: RouterToolRejection) => void
  sessions: Set<string>
  activation?: RouterActivation
  round(): { invocationId?: string; mode: RouterSessionMode; session?: string; tools: Set<string>; compact?: boolean } | undefined
  deny(settled: Promise<void>): void
}) {
  let denied = false
  let promptId: unknown
  let prompting = false
  const permissionSettled = Promise.withResolvers<void>()
  const output = routerWire((frame) => {
    if (!('method' in frame)) {
      if (!('id' in frame) || (!('result' in frame) && !('error' in frame))) throw new Error('router_response_invalid')
      if (prompting && frame.id === promptId) {
        prompting = false
        if (denied) permissionSettled.resolve()
      }
      return
    }
    if (frame.method === 'session/request_permission' && 'id' in frame) {
      if (!isRecord(frame.params) || !Array.isArray(frame.params.options) || !isRecord(frame.params.toolCall)) {
        throw new Error('router_permission_invalid')
      }
      if (state.activation && !prompting) return
      const { sessionId, toolCall } = frame.params
      const round = state.round()
      if (round?.mode !== 'coord' || round.compact || !round.session || sessionId !== round.session
        || !isAllowedRouterCoordCall(toolCall.name, toolCall.args ?? toolCall.rawInput)) {
        denied = true
        state.deny(permissionSettled.promise)
      }
      return
    }
    if (frame.method !== 'session/update' || 'id' in frame || !isRecord(frame.params)
      || typeof frame.params.sessionId !== 'string' || !isRecord(frame.params.update)) throw new Error('router_agent_method_forbidden')
    const { sessionId, update } = frame.params
    const round = state.round()
    const same = round?.session === sessionId
    const type = update.sessionUpdate
    if (state.activation && !prompting && !sessionMetadata.has(String(type)) && type !== 'current_mode_update') return false
    if (state.sessions.has(sessionId) && !same) return
    if (round?.mode === 'zero_tool') {
      if (typeof type === 'string' && sessionMetadata.has(type) && (same || round.session === undefined)) return
      if (!same || !((type === 'agent_message_chunk' || type === 'agent_thought_chunk')
        && isRecord(update.content) && update.content.type === 'text' && typeof update.content.text === 'string')
        && type !== 'usage_update' && !(type === 'current_mode_update' && update.currentModeId === 'default')) {
        throw new Error('router_zero_tool_update_forbidden')
      }
    }
    if (type === 'hachimi_router_tool') throw new Error('router_update_forbidden')
    if (type === 'current_mode_update' && update.currentModeId !== 'default') throw new Error('router_mode_forbidden')
    if (type === 'tool_call' || type === 'tool_call_update') {
      const id = update.toolCallId
      const name = update.name
      const hasToolArgs = update.args !== undefined || update.rawInput !== undefined
      const toolArgs = update.args ?? update.rawInput
      const homeOptions = state.routerHomeRemote ? { remoteHome: true } : undefined
      const allowedName = name === undefined
        ? type === 'tool_call_update'
        : typeof name === 'string' && (
          hasToolArgs || type === 'tool_call'
            ? isAllowedRouterWireTool(name, toolArgs, state.routerHome, homeOptions)
            : isAllowedRouterWireTool(name, toolArgs, state.routerHome, homeOptions) || name === 'call_mcp_tool' || name === 'get_mcp_tool_schema' || name === 'read_file'
        )
      function reject(reason: RouterToolRejectionReason, detailCode?: RouterToolRejectionDetail): never {
        const sanitizedTool = sanitizeRouterToolName(name)
        const rejection: RouterToolRejection = {
          reason,
          ...(detailCode && { detailCode }),
          frameType: type === 'tool_call_update' ? 'tool_call_update' : 'tool_call',
          ...(sanitizedTool && { toolName: sanitizedTool }),
        }
        try { state.onToolRejection?.(rejection) } catch { /* observer is best-effort */ }
        throw new RouterToolForbiddenError(rejection)
      }
      if (!round) reject('missing_round')
      if (!same) reject('wrong_session')
      if (round.compact) reject('compacting')
      if (typeof id !== 'string') reject('invalid_tool_call_id')
      if (!allowedName) reject('disallowed_tool', diagnoseRouterWireToolRejection(name, toolArgs, state.routerHome, homeOptions))
      if (type === 'tool_call_update' && !round.tools.has(id)) reject('untracked_tool_update')
      round.tools.add(id)
      const toolName = (name === 'call_mcp_tool' || name === 'get_mcp_tool_schema')
        && isRecord(toolArgs) && typeof toolArgs.ToolName === 'string' && toolArgs.ToolName
        ? toolArgs.ToolName
        : typeof name === 'string' && name
          ? name
          : undefined
      if (state.observer) observePrompt(state.observer, { kind: 'tool', invocationId: round.invocationId, id, ...(toolName && { toolName }) })
    }
  })
  const input = scopedRouterInput(state.cwd, state.port, (frame) => {
    if (frame.method === 'session/prompt') { promptId = frame.id; prompting = true }
  }, state.systemPromptAppend, () => state.round()?.mode, state.activation, undefined, () => state.round()?.session)
  return { input, output, prompting: () => prompting, denied: () => denied, settle: () => permissionSettled.resolve() }
}
