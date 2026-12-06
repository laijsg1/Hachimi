export const MAX_VOICE_DRAFT_LENGTH = 32768

export type VoiceDraftFrame =
  | { type: 'interim'; segmentId: string; text: string }
  | { type: 'final'; segmentId: string; text: string }

export type VoiceDraftSegment = {
  id: string
  text: string
  finalized: boolean
}

export type VoiceDraftState = {
  prefix: string
  segments: VoiceDraftSegment[]
  lastEmitted: string
  reanchored: boolean
}

function normalizePrefix(text: string): string {
  const clamped = text.slice(0, MAX_VOICE_DRAFT_LENGTH)
  if (!clamped || /\s$/u.test(clamped)) return clamped
  return (clamped + ' ').slice(0, MAX_VOICE_DRAFT_LENGTH)
}

function joinSegmentTexts(segments: readonly VoiceDraftSegment[]): string {
  let out = ''
  for (const segment of segments) {
    const part = segment.text.trim()
    if (!part) continue
    out = out ? (/\s$/u.test(out) ? out : out + ' ') + part : part
  }
  return out
}

export function createVoiceDraft(initialDraft: string): VoiceDraftState {
  const lastEmitted = initialDraft.slice(0, MAX_VOICE_DRAFT_LENGTH)
  return {
    prefix: normalizePrefix(lastEmitted),
    segments: [],
    lastEmitted,
    reanchored: false,
  }
}

export function applyVoiceDraftFrame(
  state: VoiceDraftState,
  currentDraft: string,
  frame: VoiceDraftFrame,
): { state: VoiceDraftState; draft: string } {
  const clampedCurrent = currentDraft.slice(0, MAX_VOICE_DRAFT_LENGTH)

  // User manually edited the draft while recording: freeze current text and re-anchor.
  if (clampedCurrent !== state.lastEmitted) {
    const reanchoredState: VoiceDraftState = {
      prefix: normalizePrefix(clampedCurrent),
      segments: [],
      lastEmitted: clampedCurrent,
      reanchored: true,
    }
    if (frame.type === 'interim') {
      return { state: reanchoredState, draft: currentDraft }
    }
    const text = frame.text.trim()
    const nextSegments: VoiceDraftSegment[] = [{ id: frame.segmentId, text, finalized: true }]
    const body = joinSegmentTexts(nextSegments)
    const nextDraft = body ? (reanchoredState.prefix + body).slice(0, MAX_VOICE_DRAFT_LENGTH) : clampedCurrent
    return {
      state: {
        ...reanchoredState,
        segments: nextSegments,
        lastEmitted: nextDraft,
      },
      draft: nextDraft,
    }
  }

  if (state.reanchored && frame.type === 'interim') {
    return { state, draft: currentDraft }
  }

  const existingIndex = state.segments.findIndex((segment) => segment.id === frame.segmentId)
  const existing = existingIndex >= 0 ? state.segments[existingIndex] : undefined
  if (existing?.finalized) {
    return { state, draft: currentDraft }
  }

  const text = frame.text.trim()
  const updatedSegment: VoiceDraftSegment = {
    id: frame.segmentId,
    text,
    finalized: frame.type === 'final',
  }

  const nextSegments = existingIndex >= 0
    ? state.segments.map((segment, index) => (index === existingIndex ? updatedSegment : segment))
    : [...state.segments, updatedSegment]

  const body = joinSegmentTexts(nextSegments)
  if (!body) {
    return {
      state: { ...state, segments: nextSegments },
      draft: currentDraft,
    }
  }

  const nextDraft = (state.prefix + body).slice(0, MAX_VOICE_DRAFT_LENGTH)
  return {
    state: {
      ...state,
      segments: nextSegments,
      lastEmitted: nextDraft,
    },
    draft: nextDraft,
  }
}
