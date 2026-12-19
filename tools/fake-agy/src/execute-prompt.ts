import { randomBytes } from 'node:crypto'
import { open, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promptTokens } from './usage.ts'
import { dumpPrompt, parsePrompt, recordEffect, wireTextRuns } from './scenario.ts'
import type { Scenario } from './scenario.ts'
import { waitAtGate, waitForCancellation } from './gate.ts'
import { resultStderr, send, sendError } from './wire.ts'
import { emitMcpCall, mcpCall, promptMcp } from './mcp.ts'
import { getGeminiDir, preToolUse } from './profile.ts'
import { intentReply, readIntentPrompt, visibleControlTarget, visibleEventThreadId } from './router-scenario.ts'
import { exerciseAdjacentWorktree, exerciseProject, exerciseThreadRead } from './thread-scenario.ts'
import { ambientReply, readAmbientPrompt } from './ambient-scenario.ts'
import { memoryReply, readMemoryPrompt } from './memory-scenario.ts'
import type { HistoryChunk, Session, createSessionStore } from './session-store.ts'
import type { RpcId } from './wire.ts'

export type PromptRuntime = {
  scenario: Scenario
  sessions: ReturnType<typeof createSessionStore>
  active: Map<string, { controller: AbortController; stuckCancel: boolean }>
  requestPermission: (params: unknown, signal: AbortSignal) => Promise<{
    outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
  }>
}

const fenced = (value: object) => '```json\n' + JSON.stringify(value) + '\n```'

function untrustedAttachment(text: string) {
  return /^<untrusted_data_([a-f0-9]{16}) data_only="true">([\s\S]*)<\/untrusted_data_\1>$/u.exec(text)?.[2]
}
export async function executePrompt(runtime: PromptRuntime, id: RpcId, sessionId: string, content: unknown[], session: Session) {
  const { active, scenario, requestPermission, sessions } = runtime
  if (active.has(sessionId)) {
    sendError(id, -32000, 'Session already processing a prompt')
    return
  }

  const controller = new AbortController()
  const { signal } = controller
  const model = session.model
  const messages: HistoryChunk[] = []
  const update = (value: object) => {
    const content = 'content' in value ? value.content : undefined
    if ('sessionUpdate' in value && value.sessionUpdate === 'agent_message_chunk' && typeof content === 'object' && content !== null
      && 'text' in content && typeof content.text === 'string') {
      messages.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: content.text } })
    }
    send({ method: 'session/update', params: { sessionId, update: value } })
  }
  let tokens: ReturnType<typeof promptTokens> | undefined
  let usageSent = false
  let cancelDelayMs = 0
  function reportUsage() {
    if (!tokens || usageSent || !model) return
    session.writeGeneration?.(model, tokens.counts, session.zeroToolAgent ? ['manage_task'] : session.mcp.report.visible)
    session.used = tokens.used
    usageSent = true
    update({ sessionUpdate: 'usage_update', used: tokens.used, size: 1000, usage: tokens.usage })
  }
  let compactCommand = false
  async function finish(stopReason: string) {
    const cancelled = signal.aborted || stopReason === 'cancelled'
    if (!cancelled) reportUsage()
    await sessions.record(session, messages, compactCommand && !cancelled && stopReason === 'end_turn')
    if (cancelled && cancelDelayMs) await delay(cancelDelayMs)
    send({ id, result: { stopReason: cancelled ? 'cancelled' : stopReason,
      ...(tokens && usageSent && scenario.usageBasis && { usage: tokens.usage }) } })
  }
  let phase: string = 'dump'
  let toolCount = 0
  try {
    const { blocks, text: rawText, channel: role } = parsePrompt(content)
    const intent = session.zeroTool ? readIntentPrompt(rawText) : undefined
    const memory = session.zeroTool ? readMemoryPrompt(rawText) : undefined
    const ambient = session.zeroTool ? readAmbientPrompt(rawText) : undefined
    const channel = ambient?.channel ?? memory?.channel ?? (intent ? 'intent'
      : session.zeroTool && rawText.startsWith('TASK_THREAD_TITLE\n') ? 'thread_title'
      : role)
    const intentText = intent?.version === 2 ? intent.messages.map(({ originUserText }) => originUserText).join('\n\n') : intent?.originUserText
    const text = memory?.userText ?? intentText ?? rawText
    const specialized = Boolean(intent || memory || ambient || channel === 'thread_title')
    const execution = scenario.variants.find((variant) => (variant.channel === channel || (!variant.channel && !specialized))
      && (!variant.ambientContains || ambient?.current.includes(variant.ambientContains))
      && (!variant.model || variant.model === session.model) && (!variant.startsWith || text.startsWith(variant.startsWith))
      && (!variant.contains || text.includes(variant.contains))) ?? scenario
    cancelDelayMs = execution.cancelDelayMs ?? scenario.cancelDelayMs ?? 0
    const omitUsageOnCancel = execution.omitUsageOnCancel ?? scenario.omitUsageOnCancel ?? false
    const usageAfterSteps = execution.usageAfterSteps ?? scenario.usageAfterSteps ?? 0
    active.set(sessionId, { controller, stuckCancel: execution.stuckCancel || (execution.ignoreCancel ?? scenario.ignoreCancel ?? false) })
    for (const block of blocks) if (block.type === 'text') {
      messages.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: block.text } })
    }
    const reportBlock = blocks.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'report-path')
    const report = reportBlock?.type === 'text' && /^独立报告目录：([^\n]+)\n/u.exec(reportBlock.text)?.[1]
    const outputDirectory = report || session.cwd
    const reportLink = 'reports/' + basename(outputDirectory) + '/'
    const dump = process.env.FAKE_AGY_DUMP
    const isRadarMemory = memory?.channel === 'chat_radar_dream'
      || memory?.channel === 'chat_fast_radar_gate'
      || memory?.channel === 'chat_fast_radar_extract'
    const dumpSuffix = memory && !isRadarMemory ? '.memory' : intent ? '.intent' : ''
    await dumpPrompt(dump ? dump + dumpSuffix : undefined, blocks, sessionId, session.cwd)
    if (!model) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ failed to construct executor: plan model not specified' } })
      await finish('end_turn')
      return
    }
    compactCommand = /^\/compact(?:\s|$)/u.test(rawText)
    const compact = compactCommand && execution === scenario
    if (compactCommand && scenario.compactGate) await waitAtGate(process.env.FAKE_AGY_GATE_DIR, scenario.compactGate, signal)
    signal.throwIfAborted()
    const defaultInference = specialized && execution === scenario
    if (scenario.usage && (!defaultInference || scenario.usageBasis || scenario.writeGenMetadata || scenario.cumulativeUsage)) {
      tokens = promptTokens(session.used, scenario.cumulativeUsage === true, compact, scenario.usageBasis)
      if (!omitUsageOnCancel && usageAfterSteps === 0) reportUsage()
    }
    if ((channel === 'thread_title' || ambient) && execution === scenario) {
      await finish('end_turn')
      return
    }
    if (compact) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted.' } })
      await finish('end_turn')
      return
    }
    if ((intent || memory) && execution === scenario) {
      const reply = memory ? memoryReply(memory) : intentReply(intent)
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fenced(reply) } })
      await finish('end_turn')
      return
    }
    const directive = channel === 'worker' ? promptMcp(text) : undefined
    const steps = directive ? [...execution.steps, directive] : execution.steps
    const hangingTools: Array<{ toolCallId: string; kind: string; title?: string; cancelBehavior: 'fail_tool' | 'no_receipt' | 'ignore_cancel' }> = []
    for (const [index, step] of steps.entries()) {
      phase = step.type
      signal.throwIfAborted()
      if (session.zeroToolAgent && ['project_probe', 'adjacent_worktree', 'thread_read', 'router_tool', 'coord_call',
        'control_proposal', 'private_path', 'report', 'show_card', 'mcp_call', 'mcp_schema_read', 'permission', 'subagent_call'].includes(step.type)) {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tool unavailable in text-only inference.' } })
        await finish('end_turn')
        return
      }
      if (step.type === 'mcp_schema_read') {
        const serverDir = session.mcp.registeredServer(step.server) ?? step.server
        const targetPath = step.path ?? join(getGeminiDir(), 'antigravity-cli', 'mcp', serverDir, step.file)
        const toolCallId = sessionId + '-schema-' + ++toolCount
        const allowed = await preToolUse('read_file', { Path: targetPath }, sessionId, session.cwd, signal)
        update({
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'read_file',
          kind: 'read',
          status: 'in_progress',
          rawInput: { Path: targetPath },
        })
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          name: 'read_file',
          kind: 'read',
          status: allowed ? 'completed' : 'failed',
        })
        if (step.expectAllowed !== undefined && allowed !== step.expectAllowed) {
          throw new Error('Unexpected mcp_schema_read gate decision')
        }
        if (step.reply) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.reply } })
      }
      if (step.type === 'manage_task') {
        const allowed = await preToolUse('manage_task', step.arguments, sessionId, session.cwd, signal)
        update({ sessionUpdate: 'tool_call', toolCallId: sessionId + '-task-' + ++toolCount,
          name: 'manage_task', status: allowed ? 'completed' : 'failed' })
      }
      if (step.type === 'subagent_call') {
        const toolCallId = sessionId + '-subagent-' + ++toolCount
        const allowed = await preToolUse(step.name, step.arguments, sessionId, session.cwd, signal)
        update({
          sessionUpdate: 'tool_call',
          toolCallId,
          name: step.name,
          kind: 'other',
          status: 'in_progress',
          ...(step.title !== undefined && { title: step.title }),
          rawInput: step.arguments,
        })
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          name: step.name,
          kind: 'other',
          status: allowed ? 'completed' : 'failed',
          rawInput: step.arguments,
        })
        if (allowed !== step.expectAllowed) throw new Error('Unexpected subagent gate decision')
        if (step.reply) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.reply } })
      }
      if (step.type === 'update') {
        if (scenario.cumulativeUsage && step.update.sessionUpdate === 'usage_update'
          && typeof step.update.used === 'number' && Number.isSafeInteger(step.update.used) && step.update.used >= 0) session.used = step.update.used
        update(step.update)
      }
      if (step.type === 'recall_user_message') {
        const recalled = session.history.filter(({ sessionUpdate }) => sessionUpdate === 'user_message_chunk').at(-1)
        if (recalled) update({ ...recalled, sessionUpdate: 'agent_message_chunk' })
      }
      if (step.type === 'previous_update') {
        const previous = [...sessions.keys()].filter((key) => key !== sessionId).at(-1)
        if (previous) send({ method: 'session/update', params: { sessionId: previous, update: step.update } })
      }
      if (step.type === 'ambient_reply') {
        if (blocks.length !== 1) throw new Error('Expected one ambient input block')
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ambientReply(ambient, step) } })
      }
      if (step.type === 'memory_reply') {
        if (!memory || blocks.length !== 1) throw new Error('Expected one memory input block')
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fenced(memoryReply(memory, step)) } })
      }
      if (step.type === 'thread_read') await exerciseThreadRead(step, text, blocks, session.mcp, sessionId + '-thread-' + ++toolCount, update, signal)
      if (step.type === 'project_probe' || step.type === 'adjacent_worktree') {
        const allow = async (name: string, args: object) => {
          if (!await preToolUse(name, args, sessionId, session.cwd, signal)) throw new Error('Project tool denied by hook')
        }
        if (step.type === 'project_probe') await exerciseProject(step, session.cwd, blocks, update, allow)
        else await exerciseAdjacentWorktree(text, session.cwd, update, signal, allow)
      }
      if (step.type === 'router_tool') update({ sessionUpdate: 'hachimi_router_tool', name: step.name, callId: step.callId, input: step.input })
      if (step.type === 'coord_call' || step.type === 'control_proposal') {
        const target = step.type === 'control_proposal' ? visibleControlTarget(blocks) : undefined
        const rawCoord = step.type === 'coord_call' ? step.input : undefined
        const coordInput = rawCoord
          ? {
              ...rawCoord,
              ...(rawCoord.sessionId === '$event_thread' && { sessionId: visibleEventThreadId(blocks) ?? rawCoord.sessionId }),
              ...(rawCoord.dispatchKey === '$unique' && { dispatchKey: 'dispatch-' + randomBytes(4).toString('hex') }),
            }
          : undefined
        const action = step.type === 'coord_call' ? { name: step.name, arguments: coordInput! } : {
          name: step.action, arguments: { ...target, ...(step.instruction !== undefined && { instruction: step.instruction }) },
        }
        const result = await emitMcpCall(session.mcp, mcpCall.parse({ type: 'mcp_call', server: 'hachimi_coord', ...action }),
          sessionId + '-coord-' + ++toolCount, update, signal)
        if (step.type === 'control_proposal') {
          const committed = JSON.parse(result) as { turnId?: unknown; generation?: unknown; status?: unknown }
          if (committed.turnId !== target!.expectedTurnId || committed.generation !== target!.expectedGeneration || committed.status !== 'cancelling') {
            throw new Error('Control tool did not commit cancellation')
          }
          if (step.reply) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.reply } })
        }
      }
      if (step.type === 'intent_reply') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fenced(intentReply(intent, step)) } })
      }
      if (step.type === 'assert_blocks') {
        const images = blocks.filter(({ type }) => type === 'image')
        const texts = blocks.filter((block) => block.type === 'text'
          && String(block._meta?.['hachimi/context']).startsWith('attachment:'))
        const runs = wireTextRuns(blocks)
        if (images.length !== step.image || texts.length !== step.embeddedText
          || Object.entries(step.textBlocks ?? {}).some(([name, text]) => !blocks.some((block) =>
            block.type === 'text' && block._meta?.['hachimi/context'] === name
            && (name.startsWith('attachment:') ? untrustedAttachment(block.text) : block.text) === text))
          || (step.wireIncludes ?? []).some((needle) => !runs.some((run) => run.includes(needle)))
          || (step.wireExcludes ?? []).some((needle) => runs.some((run) => run.includes(needle)))) {
          throw new Error('unexpected prompt blocks')
        }
      }
      if (step.type === 'private_path') {
        const denied = (error: unknown) => {
          if (error instanceof Error && 'code' in error && ['EPERM', 'EACCES', 'ENOENT'].includes(String(error.code))) return true
          throw error
        }
        const unreadable = await readFile(step.path).then(() => false, denied)
        const unwritable = await open(step.path, 'r+').then(async (handle) => {
          await handle.close()
          return false
        }, denied)
        if (!unreadable || !unwritable) throw new Error('Private file is accessible')
      }
      if (step.type === 'show_card') {
        const server = step.server ?? (channel === 'router' ? 'hachimi_coord' : 'hachimi_workbench')
        const eventThreadId = channel === 'router' ? visibleEventThreadId(blocks) : undefined
        const substituteThread = (value: unknown): unknown => {
          if (value === '$event_thread' && eventThreadId) return eventThreadId
          if (Array.isArray(value)) return value.map(substituteThread)
          if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteThread(v)]))
          }
          return value
        }
        const cardArgs = substituteThread(step.card) as Record<string, unknown>
        const result = await emitMcpCall(session.mcp, mcpCall.parse({
          type: 'mcp_call', server, name: 'show_card', arguments: cardArgs,
        }), sessionId + '-card-' + ++toolCount, update, signal)
        let parsed: Record<string, unknown> | undefined
        try {
          const raw: unknown = JSON.parse(result)
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>
        } catch {
          // Non-JSON error string from WorkbenchError
        }
        const isOk = parsed?.ok === true
        if (step.expectError ? isOk : !isOk) {
          throw new Error('Unexpected show_card result: ' + result)
        }
        if (step.reply) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.reply } })
      }
      if (step.type === 'record_thread_item') {
        const result = await emitMcpCall(session.mcp, mcpCall.parse({
          type: 'mcp_call',
          server: 'hachimi_workbench',
          name: 'record_thread_item',
          arguments: step.item,
          ...(step.lazy !== undefined && { lazy: step.lazy }),
        }), sessionId + '-item-' + ++toolCount, update, signal)
        let parsed: Record<string, unknown> | undefined
        try {
          const raw: unknown = JSON.parse(result)
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>
        } catch {
          // Non-JSON error string from WorkbenchError
        }
        const isOk = parsed?.ok === true
        if (step.expectCapReached) {
          if (parsed?.ok !== false || parsed?.capReached !== true) {
            throw new Error('Expected capReached from record_thread_item: ' + result)
          }
        } else if (step.expectError ? isOk : !isOk) {
          throw new Error('Unexpected record_thread_item result: ' + result)
        }
        if (step.expectUnchanged !== undefined && Boolean(parsed?.unchanged) !== step.expectUnchanged) {
          throw new Error('Unexpected record_thread_item unchanged state: ' + result)
        }
        if (step.expectAdvice !== undefined && Boolean(parsed?.advice) !== step.expectAdvice) {
          throw new Error('Unexpected record_thread_item advice state: ' + result)
        }
        if (step.reply) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.reply } })
      }
      if (step.type === 'report') {
        const path = join(outputDirectory, step.name)
        const payload = step.encoding === 'base64' ? Buffer.from(step.content, 'base64') : step.content
        if (!await preToolUse('write_file', { TargetFile: path, CodeContent: step.encoding === 'base64' ? '<binary>' : step.content }, sessionId, session.cwd, signal)) {
          throw new Error('Report tool denied by hook')
        }
        await writeFile(path, payload)
        const embed = step.embed ?? 'link'
        if (embed === 'image') {
          update({ sessionUpdate: 'agent_message_chunk', content: {
            type: 'text', text: '![' + step.label + '](' + reportLink + step.name + ')',
          } })
        } else if (embed === 'agent-embed') {
          update({ sessionUpdate: 'agent_message_chunk', content: {
            type: 'text', text: '<agent-embed src="' + reportLink + step.name + '"></agent-embed>',
          } })
        } else if (embed === 'link') {
          update({ sessionUpdate: 'agent_message_chunk', content: {
            type: 'text', text: '[' + step.label + '](' + reportLink + step.name + ')',
          } })
        }
      }
      if (step.type === 'antigravity_amp_glitch') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '&_a_m_p_;_ ' + step.text } })
      }
      if (step.type === 'mcp_call') {
        const call = step
        const toolCallId = sessionId + '-mcp-' + ++toolCount
        const result = await emitMcpCall(session.mcp, call, toolCallId, update, signal)
        if (step.capture) {
          const name = step.name + '.txt'
          resultStderr(result)
          await writeFile(join(outputDirectory, name), result)
          update({ sessionUpdate: 'agent_message_chunk', content: {
            type: 'text', text: '\n[报告](' + reportLink + name + ')\n',
          } })
        }
        // Scripted steps assert their fixtures. A live /mcp directive returns the tool's own result.
        if ((step !== directive || !scenario.disableMcpOnHttpError)
          && (step.expectPrefix === undefined ? result !== step.expect : !result.startsWith(step.expectPrefix))) {
          throw new Error('Unexpected MCP tool result')
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result } })
      }
      if (step.type === 'effect') await recordEffect(process.env.FAKE_AGY_DUMP, step.name)
      if (step.type === 'gate') await waitAtGate(process.env.FAKE_AGY_GATE_DIR, step.name, signal)
      if (step.type === 'permission') {
        const { outcome } = await requestPermission({
          sessionId, toolCall: step.toolCall, options: step.options,
        }, signal)
        if (step.expect) {
          if (outcome.outcome !== step.expect.outcome
            || (outcome.outcome === 'selected' && step.expect.outcome === 'selected' && outcome.optionId !== step.expect.optionId)) {
            sendError(id, -32000, 'Unexpected permission outcome')
            return
          }
        } else {
          const rejected = outcome.outcome === 'cancelled'
            || (outcome.outcome === 'selected' && (
              Boolean(step.options?.some((opt) => opt.optionId === outcome.optionId && (opt.kind === 'reject_once' || opt.kind === 'reject_always')))
              || /^reject/iu.test(outcome.optionId)
            ))
          if (rejected) {
            if (step.rejectedText) {
              update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.rejectedText } })
            }
            break
          }
        }
      }
      if (step.type === 'fault') {
        if (step.mode === 'hang') await waitForCancellation(signal)
        if (step.mode === 'exit') process.exit(23)
        if (step.mode === 'invalid_json') process.stdout.write('fake-invalid-json\n')
        if (step.mode === 'rate_limit') {
          sendError(id, -32000, 'Rate limited', { status: 429 })
          return
        }
      }
      if (step.type === 'hanging_tool') {
        update({
          sessionUpdate: 'tool_call',
          toolCallId: step.toolCallId,
          kind: step.kind,
          status: 'in_progress',
          ...(step.title ? { title: step.title } : {}),
        })
        hangingTools.push(step)
        if (step.cancelBehavior === 'ignore_cancel') {
          const entry = active.get(sessionId)
          if (entry) entry.stuckCancel = true
        }
      }
      if (!omitUsageOnCancel && index + 1 === usageAfterSteps) reportUsage()
    }
    if (hangingTools.length > 0) {
      try {
        await waitForCancellation(signal)
      } finally {
        for (const tool of hangingTools) {
          if (tool.cancelBehavior === 'fail_tool') {
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId: tool.toolCallId,
              kind: tool.kind,
              status: 'failed',
            })
          }
        }
      }
    }
    await finish(execution.stopReason)
  } catch (error) {
    if (signal.aborted) {
      try { await finish('cancelled') }
      catch { sendError(id, -32603, 'Session history could not be saved') }
    } else {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
        && /^[A-Z0-9_]+$/u.test(error.code) ? error.code : undefined
      if ((phase === 'project_probe' || phase === 'adjacent_worktree') && error instanceof Error) return sendError(id, -32603, 'Project fixture: ' + error.message)
      sendError(id, -32603, 'Scenario step failed (' + phase + (code ? ': ' + code : '') + ')')
    }
  } finally {
    active.delete(sessionId)
  }
}
