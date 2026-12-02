import { expect, it } from 'vitest'
import {
  createMemoryBudget, gatewayReserveBytes, routerReserveBytes, workerStartupPeakBytes, workerSteadyBytes,
} from '../src/services/memory-budget.ts'

const MiB = 1024 * 1024

it('P1-4: caps activeWorkerRss credit at slots * workerBytes so a 1,400 MiB Worker cannot admit a second 640 MiB Worker', () => {
  expect(gatewayReserveBytes).toBe(512 * MiB)
  expect(routerReserveBytes).toBe(256 * MiB)
  expect(workerStartupPeakBytes + workerSteadyBytes).toBe(640 * MiB)

  const sample = { hostMemAvailable: gatewayReserveBytes + 900 * MiB, cgroupAvailable: Infinity }
  let workerRss = 0
  const budget = createMemoryBudget({
    maxPhysicalWorkerSlots: 2,
    startupPeakBytes: workerStartupPeakBytes,
    steadyBytes: workerSteadyBytes,
    routerBytes: routerReserveBytes,
    probe: () => sample,
    activeWorkerRss: () => workerRss,
  })

  // Admit the 1st 640 MiB Worker when 900 MiB is free above gatewayReserveBytes (900 - 256 = 644 >= 640).
  const first = budget.reserveWorker()
  expect(first).toBeTypeOf('function')

  // Worker 1 grows to 1,400 MiB RSS, leaving 700 MiB remaining above gatewayReserveBytes (512 MiB).
  // Credit must cap at slots * workerBytes (640 MiB), so effectiveAvailable = 700 + 640 = 1,340 MiB,
  // workerLimit = 1,340 - 256 = 1,084 MiB, remaining = 1,084 - 640 = 444 MiB < 640 MiB.
  sample.hostMemAvailable = gatewayReserveBytes + 700 * MiB
  workerRss = 1400 * MiB
  expect(budget.reserveWorker()).toBeUndefined()
  expect(budget.reserveBackgroundWorker(false)).toBeUndefined()

  // Even when a stale/oversized RSS reading lingers after slot release (slots === 0), credit caps at 0.
  first?.()
  expect(budget.reserveWorker()).toBeUndefined()

  // When host memory actually has 1,000 MiB free above gatewayReserveBytes (1,000 - 256 = 744 >= 640), 1 slot fits.
  sample.hostMemAvailable = gatewayReserveBytes + 1000 * MiB
  const replacement = budget.reserveWorker()
  expect(replacement).toBeTypeOf('function')
  replacement?.()
})
