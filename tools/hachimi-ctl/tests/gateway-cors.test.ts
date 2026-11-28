import { afterEach, beforeEach, expect, it } from 'vitest'
import { workbenchFixture } from './support/workbench.ts'

let fixture: Awaited<ReturnType<typeof workbenchFixture>>
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

it('allows a browser gateway origin to make Bearer requests without granting credentials', async () => {
  const instance = await fixture.start({ steps: [] })
  const origin = 'http://127.0.0.1:4173'
  const response = await fetch(instance.url + '/api/sessions', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization',
    },
  })
  expect(response.status).toBe(204)
  expect(response.headers.get('access-control-allow-origin')).toBe('*')
  expect(response.headers.get('access-control-allow-headers')).toContain('authorization')
  expect(response.headers.get('access-control-allow-credentials')).toBeNull()
  const unauthenticated = await fetch(instance.url + '/api/sessions', { headers: { Origin: origin } })
  expect(unauthenticated.status).toBe(401)
  expect(unauthenticated.headers.get('access-control-allow-origin')).toBe('*')
  const authenticated = await fetch(instance.url + '/api/sessions', {
    headers: { Origin: origin, Authorization: 'Bearer ' + instance.authToken },
  })
  expect(authenticated.status).toBe(200)
  expect(authenticated.headers.get('access-control-allow-origin')).toBe('*')
})
