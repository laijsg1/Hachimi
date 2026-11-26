import { generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { answerApns, localApns } from '../../../tools/hachimi-ctl/tests/support/apns.ts'
import { createApnsClient, createApnsJwt, validateLocalApnsUrl } from '../src/push/apns.ts'
import { apnsFromEnvironment } from '../src/push/apns-config.ts'
import { retryDelay } from '../src/push/outbox-worker.ts'

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const credentials = {
  teamId: 'test-team', keyId: 'test-key', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
}
const now = Date.UTC(2026, 10, 26, 10)
const span = 50 * 60_000

function verifyToken(token: string, issuedAt: number) {
  const [header = '', claims = '', signature = ''] = token.split('.')
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'test-key' })
  expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({ iss: 'test-team', iat: issuedAt / 1000 })
  const rawSignature = Buffer.from(signature, 'base64url')
  expect(rawSignature.length).toBe(64)
  expect(verify('sha256', Buffer.from(header + '.' + claims), { key: publicKey, dsaEncoding: 'ieee-p1363' },
    rawSignature)).toBe(true)
}

describe('embedded APNs', () => {
  it('signs ES256 and keeps the settled JWT for exactly 50 minutes', () => {
    const jwt = createApnsJwt(credentials)
    const original = jwt.get(now)
    verifyToken(original, now)
    expect(jwt.get(now + span - 1)).toBe(original)
    const refreshed = jwt.get(now + span)
    verifyToken(refreshed, now + span)
    jwt.invalidate(original)
    expect(jwt.get(now + span + 1)).toBe(refreshed)
  })

  it('invalidates and retries immediately after HTTP/2 403, then reuses the replacement', async () => {
    let time = now
    let attempt = 0
    const apns = await localApns((_request, stream) => {
      if (++attempt === 1) {
        time += 1000
        answerApns(stream, 403, 'ExpiredProviderToken')
      } else answerApns(stream, 200)
    })
    const client = createApnsClient({ mode: 'isolated', url: apns.url, topic: 'test.topic', credentials }, () => time)
    try {
      const notification = {
        id: randomUUID(), kind: 'permission', eventId: 'permit-1', sessionId: 'session-1', title: '操作确认', text: '请打开应用',
      }
      const signal = AbortSignal.timeout(4000)
      expect(await client.send('device', notification, signal)).toMatchObject({ status: 200 })
      expect(await client.send('device', { ...notification, id: randomUUID() }, signal)).toMatchObject({ status: 200 })
      const tokens = apns.requests.map(({ headers }) => String(headers.authorization).replace(/^bearer /u, ''))
      expect(tokens).toHaveLength(3)
      verifyToken(tokens[0] ?? '', now)
      verifyToken(tokens[1] ?? '', now + 1000)
      expect(tokens[2]).toBe(tokens[1])
      expect(apns.requests[1]).toMatchObject({
        token: 'device', headers: { ':method': 'POST', 'apns-topic': 'test.topic', 'apns-id': notification.id },
        payload: { body: { kind: 'permission', permissionId: 'permit-1', sessionId: 'session-1' } },
      })
    } finally {
      client.close()
      await apns.close()
    }
  })

  it('validates the isolated destination before choosing any Apple endpoint', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 65535 }), (port) => {
      const url = 'http://127.0.0.1:' + port
      expect(validateLocalApnsUrl(url)).toBe(url)
      for (const other of ['https://127.0.0.1:', 'http://127.0.0.2:', 'http://localhost:', 'http://127.0.0.1@apple.test:']) {
        expect(() => apnsFromEnvironment({ HACHIMI_APNS_URL: other + port }, true)).toThrow()
      }
      expect(() => validateLocalApnsUrl(url + '/?to=apple')).toThrow()
    }))
    expect(() => apnsFromEnvironment({}, true)).toThrow()
    expect(() => validateLocalApnsUrl('http://127.0.0.1:65536')).toThrow()
  })

  it('caps retry backoff at one hour', () => {
    expect([1, 2, 3, 12, 13, 100].map(retryDelay)).toEqual([1000, 2000, 4000, 2048000, 3600000, 3600000])
  })
})
