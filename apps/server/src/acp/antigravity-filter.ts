import { isRecord } from './session-updates.ts'

export function antigravityUpdateFilter() {
  let runStart = true
  return (update: Record<string, unknown>) => {
    const content = isRecord(update.content) ? update.content : undefined
    if (update.sessionUpdate !== 'agent_message_chunk' || content?.type === 'image') {
      runStart = true
      return update
    }
    const text = content?.text
    if (typeof text !== 'string' || !text || !runStart) return update
    const kept = text.replace(/^(?:&_a_m_p_;_\s*)+/u, '')
    if (!kept) return null
    runStart = false
    return kept === text ? update : { ...update, content: { ...content, text: kept } }
  }
}
