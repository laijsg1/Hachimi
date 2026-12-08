import { expect, it } from 'vitest'
import { antigravityUpdateFilter } from '../src/acp/antigravity-filter.ts'
import { createMemoryBudget, gatewayReserveBytes } from '../src/services/memory-budget.ts'

it('uses the smaller probe source, reserves every worker atomically, and leaves an independent router reservation', () => {
  const sample = { hostMemAvailable: gatewayReserveBytes + 110, cgroupAvailable: gatewayReserveBytes + 85 }
  const config = { probe: () => sample, startupPeakBytes: 20, steadyBytes: 20, routerBytes: 10 }
  const single = createMemoryBudget({ ...config, maxPhysicalWorkerSlots: 1 })
  expect(single.maxPhysicalWorkerSlots).toBe(1)
  expect(single.availableBytes()).toBe(85)
  const singleRelease = single.reserveWorker()
  expect(singleRelease).toBeTypeOf('function')
  expect(single.reserveWorker()).toBeUndefined()
  singleRelease?.()

  const dynamic = createMemoryBudget(config)
  expect(dynamic.maxPhysicalWorkerSlots).toBe(1)
  const firstDyn = dynamic.reserveWorker()
  expect(firstDyn).toBeTypeOf('function')
  expect(dynamic.reserveWorker()).toBeUndefined()
  sample.cgroupAvailable = gatewayReserveBytes + 210
  sample.hostMemAvailable = gatewayReserveBytes + 210
  expect(dynamic.maxPhysicalWorkerSlots).toBe(5)
  const extraDyn = Array.from({ length: 5 }, () => dynamic.reserveWorker()).filter(Boolean)
  expect(extraDyn).toHaveLength(4)
  expect(dynamic.reserveWorker()).toBeUndefined()
  for (const release of extraDyn) release?.()
  firstDyn?.()
  sample.hostMemAvailable = gatewayReserveBytes + 110
  sample.cgroupAvailable = gatewayReserveBytes + 85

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

it.each([1, 2])('lets an idle background task borrow a single effective slot with %i configured slots', async (maxPhysicalWorkerSlots) => {
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots, startupPeakBytes: 20, steadyBytes: 20, routerBytes: 10,
    probe: () => ({ hostMemAvailable: gatewayReserveBytes + 50, cgroupAvailable: Infinity }),
  })
  expect(budget.reserveBackgroundWorker(true)).toBeUndefined()
  const background = budget.reserveBackgroundWorker(false)!
  expect(background).toBeTypeOf('function')
  const signal = new AbortController().signal
  const waitingUser = budget.acquireWorker(signal)
  expect(budget.reserveWorker()).toBeUndefined()
  expect(budget.reserveBackgroundWorker(false)).toBeUndefined()
  background()
  expect(budget.reserveBackgroundWorker(false)).toBeUndefined()
  const releaseUser = await waitingUser
  expect(budget.reserveBackgroundWorker(false)).toBeUndefined()
  releaseUser()
  expect(budget.reserveBackgroundWorker(false)).toBeTypeOf('function')
})

it('counts the Router resident once and preserves spare Worker memory through pressure and recovery', () => {
  const sample = { hostMemAvailable: gatewayReserveBytes + 130, cgroupAvailable: gatewayReserveBytes + 89 }
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: 3, startupPeakBytes: 20, steadyBytes: 20, routerBytes: 10, probe: () => sample })
  const resident = budget.reserveRouterResident(() => {})!
  expect(budget.reserveBackgroundWorker(true)).toBeUndefined()
  const first = budget.reserveBackgroundWorker(false)!
  expect(first).toBeTypeOf('function')
  expect(budget.reserveWorker()).toBeUndefined()
  sample.cgroupAvailable = gatewayReserveBytes + 90
  expect(budget.reserveBackgroundWorker(false)).toBeUndefined()
  const user = budget.reserveWorker()!
  expect(user).toBeTypeOf('function')
  user()
  sample.cgroupAvailable = sample.hostMemAvailable
  const second = budget.reserveBackgroundWorker(false)!
  expect(second).toBeTypeOf('function')
  expect(budget.reserveBackgroundWorker(false)).toBeUndefined()
  expect(budget.reserveWorker()).toBeTypeOf('function')
  second()
  first()
  resident()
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

it('coexists multiple Router residents under budget, prioritizes evicting micro over coord, and avoids R8a RSS double-deduction', () => {
  const sample = { hostMemAvailable: gatewayReserveBytes + 140, cgroupAvailable: Infinity }
  let workerRss = 0
  const budget = createMemoryBudget({
    maxPhysicalWorkerSlots: 2,
    startupPeakBytes: 20,
    steadyBytes: 30,
    routerBytes: 10,
    probe: () => sample,
    activeWorkerRss: () => workerRss,
  })
  const coordEvict = () => { coordRelease?.() }
  const microEvict = () => { microRelease?.() }
  let coordRelease = budget.reserveRouterResident(coordEvict, { role: 'coord' })
  let microRelease = budget.reserveRouterResident(microEvict, { role: 'micro' })
  expect(coordRelease).toBeTypeOf('function')
  expect(microRelease).toBeTypeOf('function')
  expect(budget.routerResidentBytes).toBe(20)

  // Under R8a: 1 background worker occupies slot 1 (using 35 bytes of OS RSS, dropping hostMemAvailable from 140 to 105).
  // Without activeWorkerRss, available=105 - routerReserve=20 = 85 -> remaining = 85 - 50 = 35 < 50 (false rejection!).
  // With activeWorkerRss=35, effectiveAvailable=140 -> workerLimit=120 -> remaining=70 >= 50 -> slot 2 succeeds!
  const bg = budget.reserveBackgroundWorker(false)
  expect(bg).toBeTypeOf('function')
  sample.hostMemAvailable = gatewayReserveBytes + 105
  workerRss = 35
  const fg = budget.reserveWorker()
  expect(fg).toBeTypeOf('function')

  // Without activeWorkerRss at the same reduced sample, slot 2 would be rejected.
  const withoutRss = createMemoryBudget({
    maxPhysicalWorkerSlots: 2,
    startupPeakBytes: 20,
    steadyBytes: 30,
    routerBytes: 10,
    probe: () => sample,
  })
  const bgNoRss = withoutRss.reserveBackgroundWorker(false)
  expect(bgNoRss).toBeTypeOf('function')
  expect(withoutRss.reserveWorker()).toBeUndefined()
  bgNoRss?.()

  fg?.()
  bg?.()
  workerRss = 0

  // Under tight budget where only 1 resident fits (slots=0, available=15), micro cannot evict coord, while reserveRouter evicts micro first.
  sample.hostMemAvailable = gatewayReserveBytes + 15
  expect(budget.reserveRouterResident(() => {}, { role: 'micro' })).toBeUndefined()
  expect(coordRelease).toBeTypeOf('function')
  const round = budget.reserveRouter()
  expect(round).toBeTypeOf('function')
  expect(budget.routerResidentBytes).toBe(10)
  round?.()
  coordRelease?.()
  expect(budget.routerResidentBytes).toBe(0)
})
