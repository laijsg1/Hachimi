import { section, textWireBytes } from './prompt-blocks.ts'
export { PromptTooLarge } from './prompt-blocks.ts'
export { workerPrompt } from './worker-prompt.ts'
export { routerPrompt } from './router-prompt.ts'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import { isRecallSession } from '../db/context-recall.ts'
import { limitBytes } from '../db/context-text.ts'
import { readAmbientRadar } from '../db/primary-read.ts'
import type { openDatabase } from '../db/database.ts'
import { ambientRadarEnvelope } from './context-envelope.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { recordedAt } from './ambient-ingest.ts'
import { projectAmbientText } from './ambient-public-data.ts'
import { ambientGrantLabel } from './ambient-sources.ts'
import { withRedactor } from './connector-redaction.ts'

export type PrimaryAmbient = (sessionId: string) => ContentBlock[]

export function primaryAmbientContext(
  db: ReturnType<typeof openDatabase>,
  vault?: VaultStore,
  credentials?: readonly string[],
  now: () => number = Date.now,
  options?: { excludeChat?: boolean },
): PrimaryAmbient {
  return (sessionId) => {
    if (!vault || vault.status().status !== 'ready' || !isRecallSession(db, sessionId)) return []
    const currentNow = now()
    const radar = readAmbientRadar(db, currentNow, options)
    if (!radar.length) return []
    return withRedactor(vault, (redact) => {
      const each = Math.floor(2800 / radar.length)
      const clean = (text: string, keys: number) => limitBytes(projectAmbientText(text, redact).replace(/\s+/gu, ' '), keys)
      const lines = radar.map(({ title, anchor, evidenceAt, timeUnknown, tools, connectorKind, progress }) => {
        const origin = ambientGrantLabel({ connectorKind, tools, label: '数据源' })
        const timeText = timeUnknown || evidenceAt === null ? '加星时间未知（背景）' : recordedAt(evidenceAt, currentNow)
        return [origin + '／' + clean(title, Math.floor(each * 0.2)), timeText,
          clean(anchor, Math.floor(each * 0.42)), progress && clean(progress, Math.floor(each * 0.2))].filter(Boolean).join(' · ')
      })
      return [section(ambientRadarEnvelope(lines.join('\n'), 3 * 1024, textWireBytes), 'ambient-radar')]
    }, { credentials })
  }
}
