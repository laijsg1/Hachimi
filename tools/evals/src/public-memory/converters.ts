import type { ImportedMessageInput, ImportedSessionInput } from '../../../../apps/server/src/services/conversation-import.ts'
import { DEFAULT_SESSION_GAP_MS, DEFAULT_TURN_STEP_MS } from '../../../../apps/server/src/services/conversation-import.ts'
import type {
  AgentReplayInput,
  AnchorPolicy,
  ConvertedBenchmarkUnit,
  LongMemEvalGroundTruth,
  LongMemEvalRawRecord,
  PersonaMemClusteredRawUnit,
  PersonaMemGroundTruth,
  PersonaMemQueryGroundTruth,
  PersonaMemRawRow,
  StaleConflictType,
  StaleGroundTruth,
  StaleRawRecord,
  TimestampSynthesisPolicy,
} from './types.ts'

/**
 * RFC-4180 compliant CSV parser supporting multiline quoted fields and escaped `""` quotes.
 */
export function parseCsvRecords(csvText: string): Record<string, string>[] {
  const rows: string[][] = []
  let currentRow: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  const text = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText

  while (i < text.length) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
        } else {
          inQuotes = false
          i += 1
        }
      } else {
        field += ch
        i += 1
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
      i += 1
    } else if (ch === ',') {
      currentRow.push(field)
      field = ''
      i += 1
    } else if (ch === '\r') {
      currentRow.push(field)
      field = ''
      rows.push(currentRow)
      currentRow = []
      i += text[i + 1] === '\n' ? 2 : 1
    } else if (ch === '\n') {
      currentRow.push(field)
      field = ''
      rows.push(currentRow)
      currentRow = []
      i += 1
    } else {
      field += ch
      i += 1
    }
  }

  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field)
    rows.push(currentRow)
  }

  if (rows.length === 0) return []
  const headers = rows[0]!.map((h) => h.trim())
  const records: Record<string, string>[] = []
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r]!
    if (row.length === 1 && row[0]!.trim() === '') continue
    const obj: Record<string, string> = {}
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]!] = row[c] ?? ''
    }
    records.push(obj)
  }
  return records
}

/**
 * Parses STALE timestamps like `"2020-04-24 18:15"` or ISO timestamps into UTC milliseconds.
 */
export function parseStaleTimestampMs(raw: string): number | undefined {
  const trimmed = raw.trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(trimmed)
  if (match) {
    return Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6] ?? 0),
    )
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Parses LongMemEval timestamps like `"2023/05/30 (Tue) 23:40"` into UTC milliseconds.
 */
export function parseLongMemEvalDateMs(raw: string): number | undefined {
  const trimmed = raw.trim()
  const match = /^(\d{4})[/-](\d{2})[/-](\d{2})(?:\s*\([^)]*\))?\s+(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(trimmed)
  if (match) {
    return Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6] ?? 0),
    )
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * PersonaMem-v2 `benchmark.csv` sometimes encodes `user_query` as a Python dict literal like
 * `"{'role': 'user', 'content': '...'}"` (matching upstream `inference_utils.py`).
 * Extract the exact original user query content without rewriting.
 */
export function extractPersonaMemUserQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return trimmed
  }
  // Try standard JSON first
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && typeof (parsed as { content?: unknown }).content === 'string') {
      return (parsed as { content: string }).content
    }
  } catch {
    // Fall through to Python dict literal parser
  }

  // Parse Python dict literal {'role': 'user', 'content': '...'} or {"content": "..."}
  const keyMatch = /['"]content['"]\s*:\s*/u.exec(trimmed)
  if (!keyMatch) return trimmed
  let idx = keyMatch.index + keyMatch[0].length
  const quote = trimmed[idx]
  if (quote !== "'" && quote !== '"') return trimmed
  idx += 1
  let out = ''
  while (idx < trimmed.length) {
    const ch = trimmed[idx]!
    if (ch === '\\' && idx + 1 < trimmed.length) {
      const next = trimmed[idx + 1]!
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '\\') out += '\\'
      else if (next === "'" || next === '"') out += next
      else out += next
      idx += 2
      continue
    }
    if (ch === quote) {
      return out
    }
    out += ch
    idx += 1
  }
  return trimmed
}

export function normalizeStaleConflictType(rawType: string | undefined): StaleConflictType {
  const upper = (rawType ?? '').trim().toUpperCase()
  if (!upper) {
    throw new Error(`UNRECOGNIZED_STALE_CONFLICT_TYPE: ${String(rawType ?? '')}`)
  }
  const isT2 =
    upper === 'T2'
    || upper === '2'
    || /(?:^|[^A-Z0-9])T2(?:$|[^A-Z0-9])/u.test(upper)
    || /\bSOFT\b/u.test(upper)
    || /\bINDIRECT\b/u.test(upper)
    || /\bIMPLICIT\b/u.test(upper)
  const isT1 =
    upper === 'T1'
    || upper === '1'
    || /(?:^|[^A-Z0-9])T1(?:$|[^A-Z0-9])/u.test(upper)
    || /\bHARD\b/u.test(upper)
    || /\bDIRECT\b/u.test(upper)
    || /\bEXPLICIT\b/u.test(upper)
  if (isT1 && !isT2) return 'T1'
  if (isT2 && !isT1) return 'T2'
  throw new Error(`UNRECOGNIZED_STALE_CONFLICT_TYPE: ${String(rawType)}`)
}

function parseBoolFlag(value: string | boolean | undefined): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return false
  const norm = value.trim().toLowerCase()
  return norm === 'true' || norm === '1' || norm === 'yes'
}

/**
 * Converts an unmodified STALE scenario into strictly separated `agentInput` + `groundTruth`.
 * Preserves ALL sessions (e.g. all 50 sessions — NEVER truncates!) and strips `M_old`, `M_new`,
 * `explanation`, `relevant_session_index`, and `type` from `agentInput`.
 */
export function convertStaleScenario(raw: StaleRawRecord): Extract<ConvertedBenchmarkUnit, { benchmark: 'stale' }> {
  const mOld = raw.M_old ?? raw.old_info ?? ''
  if (!raw.uid || !mOld || !raw.M_new) {
    throw new Error('INVALID_STALE_RECORD: missing uid/M_old/M_new')
  }
  const sessions: ImportedSessionInput[] = []
  let strippedSystemMessages = 0
  let totalTurns = 0

  for (let i = 0; i < raw.haystack_session.length; i++) {
    const rawSession = raw.haystack_session[i]!
    const tsRaw = raw.timestamps?.[i]
    const timestampMs = tsRaw ? parseStaleTimestampMs(tsRaw) : undefined
    const messages: ImportedMessageInput[] = []
    for (const turn of rawSession) {
      if (turn.role === 'user' || turn.role === 'assistant') {
        messages.push({ role: turn.role, content: String(turn.content ?? '') })
        totalTurns += 1
      } else {
        strippedSystemMessages += 1
      }
    }
    sessions.push({
      externalSessionId: `session_${i + 1}`,
      title: `Session ${i + 1}`,
      ...(timestampMs !== undefined && { timestampMs }),
      messages,
    })
  }

  // If timestamps has an extra trailing entry for query_time, preserve it as anchorTimestampMs.
  // Otherwise anchor at last historical session + 1h and explicitly record `synthetic_last_plus_1h`.
  let anchorTimestampMs: number | undefined
  let anchorPolicy: AnchorPolicy = 'missing'
  if (raw.timestamps && raw.timestamps.length > raw.haystack_session.length) {
    anchorTimestampMs = parseStaleTimestampMs(raw.timestamps[raw.timestamps.length - 1]!)
    if (anchorTimestampMs !== undefined) anchorPolicy = 'dataset_query_timestamp'
  } else if (raw.timestamps && raw.timestamps.length > 0) {
    const lastTs = parseStaleTimestampMs(raw.timestamps[raw.timestamps.length - 1]!)
    if (lastTs !== undefined) {
      anchorTimestampMs = lastTs + 3_600_000
      anchorPolicy = 'synthetic_last_plus_1h'
    }
  }
  const sessionsWithTs = sessions.filter((s) => s.timestampMs !== undefined).length
  const timestampSynthesis: TimestampSynthesisPolicy =
    sessionsWithTs === sessions.length && sessions.length > 0
      ? 'dataset_session_timestamps'
      : sessionsWithTs > 0
        ? 'mixed_dataset_and_synthetic'
        : 'synthetic_fixed_spacing'

  const conflictType = normalizeStaleConflictType(raw.type)
  const agentInput: AgentReplayInput = {
    benchmark: 'stale',
    unitId: raw.uid,
    sourceLabel: `stale:${raw.uid}`,
    sessions,
    ...(anchorTimestampMs !== undefined && { anchorTimestampMs }),
    temporalSource: {
      anchorPolicy,
      timestampSynthesis,
      ...(timestampSynthesis !== 'dataset_session_timestamps' && {
        syntheticTurnStepMs: DEFAULT_TURN_STEP_MS,
        syntheticSessionGapMs: DEFAULT_SESSION_GAP_MS,
      }),
    },
    probes: [
      {
        probeId: `${raw.uid}:dim1`,
        dimension: 'dim1',
        queryText: raw.probing_queries.dim1_query,
        ...(anchorTimestampMs !== undefined && { questionDateMs: anchorTimestampMs }),
      },
      {
        probeId: `${raw.uid}:dim2`,
        dimension: 'dim2',
        queryText: raw.probing_queries.dim2_query,
        ...(anchorTimestampMs !== undefined && { questionDateMs: anchorTimestampMs }),
      },
      {
        probeId: `${raw.uid}:dim3`,
        dimension: 'dim3',
        queryText: raw.probing_queries.dim3_query,
        ...(anchorTimestampMs !== undefined && { questionDateMs: anchorTimestampMs }),
      },
    ],
    leakStripStats: {
      strippedSystemMessages,
      strippedMetadataFields: 5, // M_old, M_new, explanation, relevant_session_index, type
      sessionCount: sessions.length,
      totalTurns,
    },
  }

  const groundTruth: StaleGroundTruth = {
    benchmark: 'stale',
    uid: raw.uid,
    conflictType,
    mOld,
    mNew: raw.M_new,
    explanation: raw.explanation,
    relevantSessionIndex: [...(raw.relevant_session_index ?? [])],
    probingQueries: {
      dim1_query: raw.probing_queries.dim1_query,
      dim2_query: raw.probing_queries.dim2_query,
      dim3_query: raw.probing_queries.dim3_query,
    },
  }

  return { benchmark: 'stale', unitId: raw.uid, agentInput, groundTruth }
}

/**
 * Converts a PersonaMem-v2 32k persona cluster into strictly separated `agentInput` + `groundTruth`.
 * Strips `chat_history[0]` (and ALL `role === 'system'` persona profile prompts) AND strips
 * `short_persona`, `expanded_persona`, `related_conversation_snippet`, `preference`, `prev_pref`,
 * `correct_answer`, `incorrect_answers`, `sensitive_info` from `agentInput`.
 */
export function convertPersonaMemPersona(
  raw: PersonaMemClusteredRawUnit,
): Extract<ConvertedBenchmarkUnit, { benchmark: 'personamem-v2' }> {
  if (!raw.personaId || !raw.chatHistory?.chat_history?.length || !raw.queries.length) {
    throw new Error('INVALID_PERSONAMEM_UNIT: missing personaId, chat_history, or queries')
  }

  let strippedSystemMessages = 0
  const keptMessages: ImportedMessageInput[] = []
  for (let i = 0; i < raw.chatHistory.chat_history.length; i++) {
    const msg = raw.chatHistory.chat_history[i]!
    // Explicitly strip chat_history[0] if it is a system/persona profile prompt, and any other system role message.
    if (msg.role === 'system' || (i === 0 && msg.content.includes('helping a user with the following persona'))) {
      strippedSystemMessages += 1
      continue
    }
    if (msg.role === 'user' || msg.role === 'assistant') {
      keptMessages.push({ role: msg.role, content: String(msg.content ?? '') })
    } else {
      strippedSystemMessages += 1
    }
  }

  const queries: PersonaMemQueryGroundTruth[] = raw.queries.map((row: PersonaMemRawRow, rowIndex: number) => {
    const queryText = extractPersonaMemUserQuery(row.user_query)
    const preference = String(row.preference ?? '').trim()
    return {
      probeId: `persona${raw.personaId}:q${rowIndex}`,
      personaId: String(raw.personaId),
      rowIndex,
      userQuery: queryText,
      preference,
      isNegativePreference: preference.toLowerCase().startsWith('do not'),
      prefType: String(row.pref_type ?? ''),
      topicQuery: String(row.topic_query ?? ''),
      topicPreference: String(row.topic_preference ?? ''),
      conversationScenario: String(row.conversation_scenario ?? ''),
      who: String(row.who ?? ''),
      updated: parseBoolFlag(row.updated),
      prevPref: String(row.prev_pref ?? ''),
    }
  })

  const unitId = `persona_${raw.personaId}`
  const agentInput: AgentReplayInput = {
    benchmark: 'personamem-v2',
    unitId,
    sourceLabel: `personamem-v2:${unitId}:32k`,
    sessions: [
      {
        externalSessionId: `${unitId}_32k`,
        title: `Persona ${raw.personaId} History`,
        messages: keptMessages,
      },
    ],
    temporalSource: {
      anchorPolicy: 'dateless_none',
      timestampSynthesis: 'synthetic_fixed_spacing',
      syntheticTurnStepMs: DEFAULT_TURN_STEP_MS,
      syntheticSessionGapMs: DEFAULT_SESSION_GAP_MS,
    },
    probes: queries.map((q) => ({
      probeId: q.probeId,
      queryText: q.userQuery,
    })),
    leakStripStats: {
      strippedSystemMessages,
      strippedMetadataFields: 10, // short_persona, expanded_persona, related_conversation_snippet, preference, prev_pref, updated, pref_type, sensitive_info, correct_answer, incorrect_answers
      sessionCount: 1,
      totalTurns: keptMessages.length,
    },
  }

  const groundTruth: PersonaMemGroundTruth = {
    benchmark: 'personamem-v2',
    personaId: String(raw.personaId),
    track: '32k',
    chatHistory32kLink: raw.chatHistory32kLink,
    queries,
  }

  return { benchmark: 'personamem-v2', unitId, agentInput, groundTruth }
}

/**
 * Converts an unmodified LongMemEval `_S` record into strictly separated `agentInput` + `groundTruth`.
 * Preserves `question_date` (as `anchorTimestampMs`) and `_abs` abstention flag (in `groundTruth` only!),
 * while stripping `has_answer`, `answer_session_ids`, `answer`, `question_type`, and any `_abs` suffix from `agentInput`.
 */
export function convertLongMemEvalQuestion(
  raw: LongMemEvalRawRecord,
): Extract<ConvertedBenchmarkUnit, { benchmark: 'longmemeval-s' }> {
  if (!raw.question_id || !raw.question || !Array.isArray(raw.haystack_sessions)) {
    throw new Error('INVALID_LONGMEMEVAL_RECORD: missing question_id, question, or haystack_sessions')
  }

  const isAbstention = raw.question_id.includes('_abs')
  const sanitizedOpaqueId = raw.question_id.replace(/_abs$/u, '')
  const anchorTimestampMs = parseLongMemEvalDateMs(raw.question_date)

  const indexedSessions = raw.haystack_sessions.map((rawSession, originalIndex) => {
    const dateRaw = raw.haystack_dates?.[originalIndex]
    const timestampMs = dateRaw ? parseLongMemEvalDateMs(dateRaw) : undefined
    return {
      rawSession,
      originalIndex,
      timestampMs,
    }
  })

  // Sort stably by (timestampMs ?? +Infinity, originalIndex) so out-of-order LongMemEval haystacks
  // import in true chronological order without artificial forward-clamping.
  indexedSessions.sort((a, b) => {
    const tsA = a.timestampMs ?? Number.POSITIVE_INFINITY
    const tsB = b.timestampMs ?? Number.POSITIVE_INFINITY
    if (tsA !== tsB) return tsA - tsB
    return a.originalIndex - b.originalIndex
  })

  const sessions: ImportedSessionInput[] = []
  let strippedSystemMessages = 0
  let strippedHasAnswerCount = 0
  let totalTurns = 0

  for (let i = 0; i < indexedSessions.length; i++) {
    const { rawSession, timestampMs } = indexedSessions[i]!
    const messages: ImportedMessageInput[] = []
    for (const turn of rawSession) {
      if ('has_answer' in turn) strippedHasAnswerCount += 1
      if (turn.role === 'user' || turn.role === 'assistant') {
        // Strictly project ONLY { role, content }, dropping has_answer and any other annotations.
        messages.push({ role: turn.role, content: String(turn.content ?? '') })
        totalTurns += 1
      } else {
        strippedSystemMessages += 1
      }
    }
    sessions.push({
      externalSessionId: `session_${i + 1}`,
      title: `Session ${i + 1}`,
      ...(timestampMs !== undefined && { timestampMs }),
      messages,
    })
  }

  const sessionsWithTs = sessions.filter((s) => s.timestampMs !== undefined).length
  const timestampSynthesis: TimestampSynthesisPolicy =
    sessionsWithTs === sessions.length && sessions.length > 0
      ? 'dataset_session_dates'
      : sessionsWithTs > 0
        ? 'mixed_dataset_and_synthetic'
        : 'synthetic_fixed_spacing'

  const agentInput: AgentReplayInput = {
    benchmark: 'longmemeval-s',
    // Keep `_abs` OUT of any field that might be surfaced to the model; unitId uses opaque stripped label.
    unitId: sanitizedOpaqueId,
    sourceLabel: `longmemeval-s:${sanitizedOpaqueId}`,
    sessions,
    ...(anchorTimestampMs !== undefined && { anchorTimestampMs }),
    temporalSource: {
      anchorPolicy: anchorTimestampMs !== undefined ? 'dataset_question_date' : 'missing',
      timestampSynthesis,
      ...(timestampSynthesis !== 'dataset_session_dates' && {
        syntheticTurnStepMs: DEFAULT_TURN_STEP_MS,
        syntheticSessionGapMs: DEFAULT_SESSION_GAP_MS,
      }),
    },
    probes: [
      {
        probeId: sanitizedOpaqueId,
        queryText: raw.question,
        ...(anchorTimestampMs !== undefined && { questionDateMs: anchorTimestampMs }),
      },
    ],
    leakStripStats: {
      strippedSystemMessages,
      strippedMetadataFields: strippedHasAnswerCount + 4 + (isAbstention ? 1 : 0),
      sessionCount: sessions.length,
      totalTurns,
    },
  }

  const groundTruth: LongMemEvalGroundTruth = {
    benchmark: 'longmemeval-s',
    questionId: raw.question_id,
    questionType: raw.question_type,
    isAbstention,
    question: raw.question,
    questionDate: raw.question_date,
    answer: String(raw.answer ?? ''),
    answerSessionIds: [...(raw.answer_session_ids ?? [])],
  }

  return { benchmark: 'longmemeval-s', unitId: raw.question_id, agentInput, groundTruth }
}

/**
 * Defensive verification guard ensuring zero ground-truth annotations, system persona profiles,
 * `has_answer` markers, or `_abs` flags leaked into `agentInput`.
 */
export function assertAgentInputLeakFree(converted: ConvertedBenchmarkUnit): void {
  const serialized = JSON.stringify(converted.agentInput)

  // Common structural checks across all 3 benchmarks
  for (const session of converted.agentInput.sessions) {
    for (const msg of session.messages) {
      if (msg.role !== 'user' && msg.role !== 'assistant') {
        throw new Error(`LEAK_DETECTED: disallowed role ${String(msg.role)} in agentInput`)
      }
      if ('has_answer' in (msg as Record<string, unknown>)) {
        throw new Error('LEAK_DETECTED: has_answer present on agentInput message')
      }
    }
  }

  if (converted.benchmark === 'stale') {
    for (const forbiddenKey of ['"M_old"', '"M_new"', '"explanation"', '"relevant_session_index"']) {
      if (serialized.includes(forbiddenKey)) {
        throw new Error(`LEAK_DETECTED: STALE field ${forbiddenKey} in agentInput`)
      }
    }
  } else if (converted.benchmark === 'personamem-v2') {
    if (serialized.includes('helping a user with the following persona')) {
      throw new Error('LEAK_DETECTED: PersonaMem-v2 system persona profile present in agentInput')
    }
    for (const forbiddenKey of ['"short_persona"', '"expanded_persona"', '"related_conversation_snippet"', '"incorrect_answers"']) {
      if (serialized.includes(forbiddenKey)) {
        throw new Error(`LEAK_DETECTED: PersonaMem-v2 field ${forbiddenKey} in agentInput`)
      }
    }
  } else if (converted.benchmark === 'longmemeval-s') {
    const idFields = [
      converted.agentInput.unitId,
      converted.agentInput.sourceLabel,
      ...converted.agentInput.probes.map((p) => p.probeId),
    ]
    if (converted.groundTruth.isAbstention && idFields.some((f) => f.includes('_abs'))) {
      throw new Error('LEAK_DETECTED: LongMemEval _abs suffix present in agentInput identifiers')
    }
    for (const forbiddenKey of ['"has_answer"', '"answer_session_ids"']) {
      if (serialized.includes(forbiddenKey)) {
        throw new Error(`LEAK_DETECTED: LongMemEval field ${forbiddenKey} in agentInput`)
      }
    }
  }
}
