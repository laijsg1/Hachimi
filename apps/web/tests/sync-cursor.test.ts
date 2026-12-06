import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import { residentMessageLimit, SyncCursor } from '../src/framework/sync/sync-cursor.ts'
import { gatewayOrigin } from '../src/framework/gateway-origin.ts'
import { createGatewayApi } from '../src/framework/sync/gateway-api.ts'

beforeEach(() => {
  vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
})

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

describe('workbench cursor', () => {
  const page = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => ({ seq: first + index }))

  it('keeps pagination and forward synchronization independent while dropping distant messages', () => {
    const cursor = new SyncCursor<{ seq: number }>()
    cursor.bootstrap(page(951, 1000), 1000, 951)
    cursor.prepend(page(901, 950))
    expect([cursor.oldestLoadedSeq, cursor.syncedSeq]).toEqual([901, 1000])
    expect(cursor.receive('post', [{ seq: 1002 }]).advanced).toBe(false)
    expect(cursor.receive('push', [{ seq: 1002 }]).gap).toBe(true)
    cursor.prepend(page(751, 900))
    expect(cursor.messages).toEqual(page(751, 950))
    expect(cursor.viewingHistory).toBe(true)
    cursor.receive('delta', page(1001, 1030))
    expect([cursor.oldestLoadedSeq, cursor.syncedSeq]).toEqual([751, 1030])
    expect(cursor.messages).toHaveLength(residentMessageLimit)
    cursor.showLatest(page(981, 1030))
    expect([cursor.oldestLoadedSeq, cursor.syncedSeq]).toEqual([981, 1030])
    expect(cursor.viewingHistory).toBe(false)
  })

  it('opens 100,000 messages with a single tail request and caps all subsequent paging and forward appends', () => {
    const cursor = new SyncCursor<{ seq: number }>()
    const tail = vi.fn(() => page(99951, 100000))
    const before = vi.fn((seq: number) => page(seq - 50, seq - 1))
    const after = vi.fn((seq: number) => page(seq + 1, seq + 100))
    cursor.bootstrap(tail(), 100000, 99951)
    expect(tail).toHaveBeenCalledOnce()
    expect(before).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
    for (let request = 0; request < 8; request++) {
      cursor.prepend(before(cursor.oldestLoadedSeq))
      expect(cursor.messages.length).toBeLessThanOrEqual(residentMessageLimit)
    }
    expect(before).toHaveBeenCalledTimes(8)
    expect(cursor.syncedSeq).toBe(100000)
    cursor.receive('delta', after(cursor.syncedSeq))
    expect(cursor.syncedSeq).toBe(100100)
    expect(cursor.oldestLoadedSeq).toBe(99551)
    cursor.showLatest(before(cursor.syncedSeq + 1))
    for (let request = 0; request < 1000; request++) {
      cursor.receive('delta', after(cursor.syncedSeq))
      expect(cursor.messages.length).toBeLessThanOrEqual(residentMessageLimit)
    }
    expect(after).toHaveBeenCalledTimes(1001)
    expect(cursor.messages).toEqual(page(199901, 200100))
  })

  it('rejects remote plain HTTP before a Bearer request can be made', () => {
    const transport = vi.spyOn(globalThis, 'fetch')
    const signal = new AbortController().signal
    try {
      for (const origin of ['http://example.com', 'http://localhost.example.test', 'http://[fd00::1]', 'http://172.32.0.1',
        'https://user:pass@example.test', 'https://@example.test', 'https://example.test/path',
        'https://example.test/a/..', 'https://example.test/?', 'https://example.test/#']) {
        expect(() => createGatewayApi(origin, 'synthetic-token', signal)).toThrow('远程网关必须使用 HTTPS')
      }
      expect(transport).not.toHaveBeenCalled()
    } finally { transport.mockRestore() }

    expect(gatewayOrigin('', 'https://gateway.example.test')).toBe('https://gateway.example.test')
    expect(() => gatewayOrigin('', 'http://gateway.example.test')).toThrow('远程网关必须使用 HTTPS')
    for (const origin of [
      'http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787', 'https://example.test',
      'http://192.168.1.5:8787', 'http://10.23.4.5', 'http://172.16.0.1', 'http://172.31.255.254', 'http://169.254.10.11',
    ]) {
      expect(gatewayOrigin(origin)).toBe(origin)
    }
  })
})
