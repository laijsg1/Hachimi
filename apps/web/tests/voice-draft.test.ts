import { describe, expect, it } from 'vitest'
import {
  applyVoiceDraftFrame,
  createVoiceDraft,
  MAX_VOICE_DRAFT_LENGTH,
} from '../src/framework/voice/voice-draft.ts'

describe('voice draft CAS anchoring and re-anchoring', () => {
  it('anchors initial draft with a space separator when non-empty and not ending with whitespace', () => {
    const empty = createVoiceDraft('')
    expect(empty.prefix).toBe('')
    expect(empty.lastEmitted).toBe('')
    expect(empty.reanchored).toBe(false)

    const withText = createVoiceDraft('先写草稿')
    expect(withText.prefix).toBe('先写草稿 ')
    expect(withText.lastEmitted).toBe('先写草稿')

    const withSpace = createVoiceDraft('先写草稿\n')
    expect(withSpace.prefix).toBe('先写草稿\n')
    expect(withSpace.lastEmitted).toBe('先写草稿\n')
  })

  it('replaces streaming interim frames with final text and preserves multiple ordered segments', () => {
    let state = createVoiceDraft('草稿')
    let draft = '草稿'

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'seg-1', text: '' }))
    expect(draft).toBe('草稿')

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'seg-1', text: '第一' }))
    expect(draft).toBe('草稿 第一')

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'seg-1', text: '第一句' }))
    expect(draft).toBe('草稿 第一句')

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'final', segmentId: 'seg-1', text: '第一句话。' }))
    expect(draft).toBe('草稿 第一句话。')

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'seg-2', text: '第二' }))
    expect(draft).toBe('草稿 第一句话。 第二')

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'final', segmentId: 'seg-2', text: '第二句话。' }))
    expect(draft).toBe('草稿 第一句话。 第二句话。')
  })

  it('drops late interim or duplicate final frames for already finalized segments', () => {
    let state = createVoiceDraft('')
    let draft = ''

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'item-1', text: 'hello' }))
    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'final', segmentId: 'item-1', text: 'hello world' }))
    expect(draft).toBe('hello world')

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'item-1', text: 'stale' }))
    expect(draft).toBe('hello world')

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'final', segmentId: 'item-1', text: 'override attempt' }))
    expect(draft).toBe('hello world')
  })

  it('re-anchors on user manual edit, suppresses interim jitter, and keeps appending subsequent finals', () => {
    let state = createVoiceDraft('前缀')
    let draft = '前缀'

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'final', segmentId: 'seg-1', text: '第一段' }))
    expect(draft).toBe('前缀 第一段')

    // User manually modifies the draft during recording
    const userEdited = '前缀 第一段（手改）'
    ;({ state, draft } = applyVoiceDraftFrame(state, userEdited, { type: 'interim', segmentId: 'seg-2', text: '中间预览' }))
    expect(state.reanchored).toBe(true)
    expect(state.segments).toEqual([])
    expect(draft).toBe(userEdited)

    // Subsequent interim continues to be suppressed
    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'seg-2', text: '更多预览' }))
    expect(draft).toBe(userEdited)

    // New segment final appends cleanly after user edit
    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'final', segmentId: 'seg-2', text: '后半段' }))
    expect(draft).toBe('前缀 第一段（手改） 后半段')

    // Second manual edit re-anchors again and appends seg-3 final
    const secondEdit = '前缀 第一段（手改） 后半段！'
    ;({ state, draft } = applyVoiceDraftFrame(state, secondEdit, { type: 'final', segmentId: 'seg-3', text: '收尾' }))
    expect(draft).toBe('前缀 第一段（手改） 后半段！ 收尾')
  })

  it('clamps composed draft at 32768 characters and preserves CAS consistency', () => {
    const base = 'a'.repeat(MAX_VOICE_DRAFT_LENGTH - 5)
    let state = createVoiceDraft(base)
    let draft = base

    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'interim', segmentId: 'seg-1', text: '1234567890' }))
    expect(draft.length).toBe(MAX_VOICE_DRAFT_LENGTH)
    expect(state.lastEmitted).toBe(draft)

    // Next frame should still pass CAS against clamped lastEmitted
    ;({ state, draft } = applyVoiceDraftFrame(state, draft, { type: 'final', segmentId: 'seg-1', text: 'bcdefghij' }))
    expect(draft.length).toBe(MAX_VOICE_DRAFT_LENGTH)
    expect(draft.endsWith(' bcde')).toBe(true)
  })
})
