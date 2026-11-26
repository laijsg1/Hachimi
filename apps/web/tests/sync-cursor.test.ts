import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { SyncCursor } from '../src/framework/sync/sync-cursor.ts'

const operation = fc.oneof(
  fc.record({ type: fc.constant('post'), index: fc.nat(100) }),
  fc.record({ type: fc.constant('push'), index: fc.nat(100) }),
  fc.record({ type: fc.constant('delta'), limit: fc.integer({ min: 1, max: 12 }) }),
)

describe('session sync cursor', () => {
  it('ignores the first POST acknowledgement and requests the missing prefix for a jump', () => {
    const cursor = new SyncCursor<{ seq: number }>()
    expect(cursor.receive('post', [{ seq: 2 }])).toEqual({ advanced: false, gap: false })
    expect(cursor.receive('push', [{ seq: 2 }])).toEqual({ advanced: false, gap: true })
    expect(cursor.syncedSeq).toBe(0)
    expect(cursor.receive('delta', [{ seq: 1 }, { seq: 2 }])).toEqual({ advanced: true, gap: false })
    expect(cursor.receive('push', [{ seq: 1 }])).toEqual({ advanced: false, gap: false })
    expect(cursor.messages).toEqual([{ seq: 1 }, { seq: 2 }])
  })

  it('keeps a unique contiguous prefix under reordered POST, duplicated live delivery and paginated catch-up', () => {
    fc.assert(fc.property(
      fc.array(fc.string(), { minLength: 1, maxLength: 120 }),
      fc.array(operation, { minLength: 1, maxLength: 300 }),
      (texts, events) => {
        const log = texts.map((text, index) => ({ seq: index + 1, text }))
        const cursor = new SyncCursor<(typeof log)[number]>()
        let expected = 0
        for (const event of events) {
          const before = cursor.syncedSeq
          if (event.type === 'delta') {
            cursor.receive('delta', log.slice(before, before + event.limit))
            expected = Math.min(expected + event.limit, log.length)
          } else {
            const message = log.at(event.index % log.length)
            if (!message) throw new Error('缺少属性测试输入')
            const result = cursor.receive(event.type, [message])
            if (event.type === 'push') {
              expect(result.gap).toBe(message.seq > expected + 1)
              if (message.seq === expected + 1) expected++
            } else {
              expect(result).toEqual({ advanced: false, gap: false })
            }
          }
          expect(cursor.syncedSeq).toBe(expected)
          expect(cursor.messages).toEqual(log.slice(0, expected))
        }
        while (cursor.syncedSeq < log.length) {
          const before = cursor.syncedSeq
          cursor.receive('delta', log.slice(before, before + 10))
          expect(cursor.syncedSeq).toBe(Math.min(before + 10, log.length))
        }
        expect(cursor.messages).toEqual(log)
      },
    ), { numRuns: 250 })
  })

  it('never jumps a gap in a delta page, even when the page starts before the cursor', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 2, max: 100 }), (prefix, jump) => {
      const cursor = new SyncCursor<{ seq: number }>()
      cursor.receive('delta', Array.from({ length: prefix }, (_, index) => ({ seq: index + 1 })))
      const response = [{ seq: prefix }, { seq: prefix + 1 }, { seq: prefix + 1 + jump }]
      expect(cursor.receive('delta', response)).toEqual({ advanced: true, gap: true })
      expect(cursor.syncedSeq).toBe(prefix + 1)
    }))
  })
})
