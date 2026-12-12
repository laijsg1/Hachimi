import { expect, it } from 'vitest'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import {
  createMemoryBudget, gatewayReserveBytes, routerReserveBytes, workerStartupPeakBytes, workerSteadyBytes,
} from '../src/services/memory-budget.ts'

const MiB = 1024 * 1024

it('P1-4: caps activeWorkerRss credit at slots * workerBytes so a 1,400 MiB Worker cannot admit a second 640 MiB Worker', () => {
  expect(gatewayReserveBytes).toBe(512 * MiB)
  expect(routerReserveBytes).toBe(288 * MiB)
  expect(gatewayOptions({}).routerResidentReserveMiB).toBe(288)
  expect(gatewayOptions({ HACHIMI_ROUTER_RESIDENT_RESERVE_MIB: '320' }).routerResidentReserveMiB).toBe(320)
  expect(workerStartupPeakBytes + workerSteadyBytes).toBe(640 * MiB)

  const sample = { hostMemAvailable: gatewayReserveBytes + 932 * MiB, cgroupAvailable: Infinity }
  let workerRss = 0
  const budget = createMemoryBudget({
    maxPhysicalWorkerSlots: 2,
    startupPeakBytes: workerStartupPeakBytes,
    steadyBytes: workerSteadyBytes,
    routerBytes: routerReserveBytes,
    probe: () => sample,
    activeWorkerRss: () => workerRss,
  })

  // Admit the 1st 640 MiB Worker when 932 MiB is free above gatewayReserveBytes (932 - 288 = 644 >= 640).
  const first = budget.reserveWorker()
  expect(first).toBeTypeOf('function')

  // Worker 1 grows to 1,400 MiB RSS, leaving 700 MiB remaining above gatewayReserveBytes (512 MiB).
  // Credit must cap at slots * workerBytes (640 MiB), so effectiveAvailable = 700 + 640 = 1,340 MiB,
  // workerLimit = 1,340 - 288 = 1,052 MiB, remaining = 1,052 - 640 = 412 MiB < 640 MiB.
  sample.hostMemAvailable = gatewayReserveBytes + 700 * MiB
  workerRss = 1400 * MiB
  expect(budget.reserveWorker()).toBeUndefined()
  expect(budget.reserveBackgroundWorker(false)).toBeUndefined()

  // Even when a stale/oversized RSS reading lingers after slot release (slots === 0), credit caps at 0.
  first?.()
  expect(budget.reserveWorker()).toBeUndefined()

  // When host memory actually has 1,000 MiB free above gatewayReserveBytes (1,000 - 288 = 712 >= 640), 1 slot fits.
  sample.hostMemAvailable = gatewayReserveBytes + 1000 * MiB
  const replacement = budget.reserveWorker()
  expect(replacement).toBeTypeOf('function')
  replacement?.()
})

it('reclaims only idle unheld residents of the requested role in last-use order', () => {
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: Infinity, cgroupAvailable: Infinity }) })
  const evicted: string[] = []
  const a = budget.reserveRouterResident(() => { evicted.push('a') }, { role: 'coord' })!
  const b = budget.reserveRouterResident(() => { evicted.push('b') }, { role: 'coord' })!
  a.touch()
  expect(budget.evictResident('micro')).toBe(false)
  expect(budget.evictResident('coord')).toBe(true)
  expect(evicted).toEqual(['b'])
  a.hold(true)
  expect(budget.evictResident('coord')).toBe(false)
  a.hold(false)
  for (const state of ['active', 'starting', 'retiring'] as const) {
    a.update(state)
    expect(budget.evictResident('coord')).toBe(false)
  }
  a.update('idle')
  expect(budget.evictResident('coord')).toBe(true)
  expect(evicted).toEqual(['b', 'a'])
  a()
  b()
})

it('protects the coord being reused and resamples after physical release with capped resident RSS', () => {
  let free = 200
  let rss = 0
  let wakes = 0
  const retired: string[] = []
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: gatewayReserveBytes + free, cgroupAvailable: Infinity }),
    routerBytes: 100, activeRouterRss: () => rss })
  budget.onResidentReleased(() => { wakes++ })
  const first = budget.reserveRouterResident(() => { retired.push('reuse') }, { role: 'coord', routerId: 'reuse' })!
  const other = budget.reserveRouterResident(() => { retired.push('other') }, { role: 'coord', routerId: 'other' })!
  free = 10
  expect(budget.reserveRouter('reuse')).toBeUndefined()
  expect(retired).toEqual(['other'])
  expect(wakes).toBe(0)
  free = 1000
  expect(budget.reserveRouter('reuse')).toBeUndefined()
  other()
  free = 10
  expect(wakes).toBe(1)
  rss = 120
  expect(budget.reserveRouter('reuse')).toBeUndefined()
  free = 25
  const release = budget.reserveRouter('reuse')
  expect(release).toBeTypeOf('function')
  expect(retired).toEqual(['other'])
  release?.()
  first()
})

it('distinguishes transient foreground preemption from RAM-gate and exclusive blocks on backgroundRouterAllowed', () => {
  let free = 600 * MiB
  const budget = createMemoryBudget({
    probe: () => ({ hostMemAvailable: gatewayReserveBytes + free, cgroupAvailable: Infinity }),
    routerBytes: 256 * MiB,
  })
  expect(budget.backgroundRouterAllowed()).toBe(true)
  expect(budget.backgroundRouterAllowed.status?.()).toBe('allowed')

  const releaseRouter = budget.reserveRouter('coord-1', 'coord')
  expect(releaseRouter).toBeTypeOf('function')
  expect(budget.backgroundRouterAllowed()).toBe(false)
  expect(budget.backgroundRouterAllowed.status?.()).toBe('preempted')
  releaseRouter?.()
  expect(budget.backgroundRouterAllowed.status?.()).toBe('allowed')

  const releaseExclusive = budget.reserveExclusive()
  expect(releaseExclusive).toBeTypeOf('function')
  expect(budget.backgroundRouterAllowed()).toBe(false)
  expect(budget.backgroundRouterAllowed.status?.()).toBe('unavailable')
  releaseExclusive?.()

  free = 300 * MiB
  expect(budget.backgroundRouterAllowed()).toBe(false)
  expect(budget.backgroundRouterAllowed.status?.()).toBe('unavailable')
})
