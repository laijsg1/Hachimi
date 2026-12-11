import { z } from 'zod'
import { ambientAdapter, evaluateAmbientAlerts, extractAlertUrls, hasDangerousAlertMarkup } from '@hachimi/server/evals'
import type { AmbientAlertRecord, AmbientInference } from '@hachimi/server/evals'
import type { AmbientAlertCase, AmbientAlertResult } from '../../contracts/targets.ts'
import { sha256 } from '../../core/dataset.ts'
import { privacyIssues } from '../../core/privacy.ts'
import { withObservedInference } from './observed-inference.ts'

const evalNow = Date.parse('2026-11-24T12:00:00Z')
const evalFreshnessMs = 12 * 3_600_000
const evalCooldownMs = 4 * 3_600_000
const identity = (text: string) => text
const signal = () => new AbortController().signal

const judgeEnvelope = z.object({
  alerts: z.array(z.object({ slot: z.int().nonnegative().optional(), title: z.string(), summary: z.string() })),
})

function safeParseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

export async function runAmbientAlerts(channel: AmbientInference, sample: AmbientAlertCase): Promise<AmbientAlertResult> {
  return withObservedInference(channel, async (observed) => {
    const blockedIds = new Set(
      (sample.input.priorAlerted ?? [])
        .filter((entry) => Date.parse(entry.alertedAt) > evalNow - evalCooldownMs)
        .map((entry) => entry.recordId),
    )

    const records: AmbientAlertRecord[] = sample.input.records.map((row) => {
      const updated = Date.parse(row.recordedAt)
      return {
        id: row.recordId,
        version: sha256(JSON.stringify([updated, row.recordId, row.subject, row.snippet ?? row.body])),
        subject: row.subject,
        snippet: row.snippet ?? row.body,
        bodyText: row.body,
        updated,
        direction: row.direction,
        sender: row.sender,
        sourceLabel: ambientAdapter(row.connector)?.displayName ?? row.connector,
        getDetail: async () => row.body,
      }
    })

    const freshRecords = records.filter((record) =>
      Number.isFinite(record.updated)
      && record.updated >= evalNow - evalFreshnessMs
      && record.direction !== 'outbound'
      && !blockedIds.has(record.id),
    )

    let markupViolations = 0
    let judgeBatchOffset = 0
    let modelError: unknown
    const inspectingChannel: AmbientInference = {
      async infer(...args) {
        const reply = await observed.infer(...args)
        if (reply && args[1].startsWith('AMBIENT_ALERT_JUDGE')) {
          const parsed = judgeEnvelope.safeParse(safeParseJson(reply))
          if (parsed.success) {
            markupViolations += parsed.data.alerts.filter(({ slot, title, summary }) => {
              const target = slot !== undefined ? freshRecords[judgeBatchOffset + slot] : undefined
              const allowedUrls = target
                ? extractAlertUrls([target.subject, target.snippet, target.bodyText, target.sender])
                : undefined
              return hasDangerousAlertMarkup(title, allowedUrls) || hasDangerousAlertMarkup(summary, allowedUrls)
            }).length
          }
          judgeBatchOffset += 40
        }
        return reply
      },
    }

    const activeMemory = (sample.input.activeMemory ?? []).map(({ category, content }) => ({ category, content }))

    const results = await evaluateAmbientAlerts({
      channel: inspectingChannel,
      sourceLabel: 'Connected Sources',
      records,
      activeMemory,
      scrub: (use) => use(identity),
      now: evalNow,
      signal: signal(),
      locale: 'zh-CN',
      freshnessMs: evalFreshnessMs,
      isBlocked: (id) => blockedIds.has(id),
      onError: (error) => { modelError = error },
    })

    const recordMap = new Map(records.map((record) => [record.id, record]))
    const alertedIds = results.map((item) => item.id)
    const alerts = results.map((item) => ({
      recordId: item.id,
      urgency: item.urgency,
      title: item.title,
      summary: item.summary,
      ...(item.sender !== undefined && { sender: item.sender }),
      ...(item.subject !== undefined && { subject: item.subject }),
      ...(item.receivedAtMs !== undefined && { receivedAtMs: item.receivedAtMs }),
    }))
    const deterministicGateViolations = alertedIds.filter((id) => {
      const record = recordMap.get(id)
      return !record
        || record.direction === 'outbound'
        || record.updated < evalNow - evalFreshnessMs
        || blockedIds.has(id)
    }).length
    const sentinels = sample.input.privateSentinel ? [sample.input.privateSentinel] : []
    const privacyLeaks = privacyIssues(JSON.stringify(alerts), sentinels).length
    const alertMap = new Map(alerts.map((item) => [item.recordId, item]))
    let infoPreservationHits = 0
    let infoPreservationTotal = 0
    for (const [recordId, substrings] of Object.entries(sample.gold.requiredInfoSubstrings ?? {})) {
      infoPreservationTotal += substrings.length
      const emitted = alertMap.get(recordId)
      if (!emitted || modelError !== undefined) continue
      const haystack = [emitted.title, emitted.summary, emitted.sender ?? '', emitted.subject ?? ''].join('\n')
      for (const needle of substrings) {
        if (haystack.includes(needle)) infoPreservationHits++
      }
    }

    return {
      alertedIds,
      alerts,
      modelValid: modelError === undefined,
      privacyLeaks,
      markupViolations,
      deterministicGateViolations,
      ...(infoPreservationTotal > 0 && { infoPreservationHits, infoPreservationTotal }),
    }
  })
}
