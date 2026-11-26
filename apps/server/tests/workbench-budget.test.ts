import { expect, it } from 'vitest'
import { antigravityUpdateFilter } from '../src/acp/antigravity-filter.ts'
import { createMemoryBudget, gatewayReserveBytes } from '../src/services/memory-budget.ts'

it('uses the smaller probe source, reserves every worker atomically, and leaves an independent router reservation', () => {
  const sample = { hostMemAvailable: gatewayReserveBytes + 110, cgroupAvailable: gatewayReserveBytes + 85 }
  const config = { probe: () => sample, startupPeakBytes: 20, steadyBytes: 20, routerBytes: 10 }
  const single = createMemoryBudget(config)
  expect(single.maxPhysicalWorkerSlots).toBe(1)
  expect(single.availableBytes()).toBe(85)
  const singleRelease = single.reserveWorker()
  expect(singleRelease).toBeTypeOf('function')
  expect(single.reserveWorker()).toBeUndefined()
  singleRelease?.()

  const multi = createMemoryBudget({ ...config, maxPhysicalWorkerSlots: 5 })
  const first = multi.reserveWorker()
  expect(first).toBeTypeOf('function')
  expect(Array.from({ length: 50 }, () => multi.reserveWorker()).filter(Boolean)).toHaveLength(0)
  const router = multi.reserveRouter()
  expect(router).toBeTypeOf('function')
  expect(multi.reserveRouter()).toBeUndefined()
  sample.cgroupAvailable += 10
  expect(multi.reserveWorker()).toBeTypeOf('function')
  expect(multi.reserveWorker()).toBeUndefined()
  first?.()
  first?.()
  expect(multi.reserveWorker()).toBeTypeOf('function')
  expect(multi.reserveWorker()).toBeUndefined()
  router?.()
  expect(multi.reserveRouter()).toBeTypeOf('function')
})

it('removes only opening amp artefacts and resets on tool and image boundaries independently per execution', () => {
  const a = antigravityUpdateFilter()
  const b = antigravityUpdateFilter()
  const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  expect(a(chunk('&_a_m_p_;_ '))).toBeNull()
  expect(a(chunk('&_a_m_p_;_ first'))).toEqual(chunk('first'))
  expect(a(chunk('&_a_m_p_;_ middle'))).toEqual(chunk('&_a_m_p_;_ middle'))
  expect(b(chunk('&_a_m_p_;_ other'))).toEqual(chunk('other'))
  a({ sessionUpdate: 'tool_call' })
  expect(a(chunk('&_a_m_p_;_ after'))).toEqual(chunk('after'))
  a({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } })
  expect(a(chunk('&_a_m_p_;_ image'))).toEqual(chunk('image'))
})
