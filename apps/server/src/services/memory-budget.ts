import { addAbortListener } from 'node:events'
import { readFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { dirname, join } from 'node:path'

const MiB = 1024 * 1024
export const gatewayReserveBytes = 512 * MiB
export const routerReserveBytes = 256 * MiB
export const workerStartupPeakBytes = 256 * MiB
export const workerSteadyBytes = 384 * MiB

export type MemorySample = { hostMemAvailable: number; cgroupAvailable: number }

function read(path: string) {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return undefined
  }
}

function cgroupAvailable() {
  const root = '/sys/fs/cgroup'
  const group = read('/proc/self/cgroup')?.match(/^0::(\/[^\n]*)$/mu)?.[1]
  if (!group) return Infinity
  let directory = join(root, group)
  let available = Infinity
  while (directory === root || directory.startsWith(root + '/')) {
    const maximum = Number(read(join(directory, 'memory.max')))
    const current = Number(read(join(directory, 'memory.current')))
    if (Number.isFinite(maximum) && Number.isFinite(current)) available = Math.min(available, Math.max(0, maximum - current))
    if (directory === root) break
    directory = dirname(directory)
  }
  return available
}

export function probeMemory(): MemorySample {
  if (process.platform !== 'linux') return { hostMemAvailable: Math.max(freemem(), process.availableMemory()), cgroupAvailable: Infinity }
  const kilobytes = read('/proc/meminfo')?.match(/^MemAvailable:\s+(\d+)\s+kB$/mu)?.[1]
  return { hostMemAvailable: kilobytes ? Number(kilobytes) * 1024 : freemem(), cgroupAvailable: cgroupAvailable() }
}

export function createMemoryBudget(options: {
  probe?: () => MemorySample
  maxPhysicalWorkerSlots?: number
  startupPeakBytes?: number
  steadyBytes?: number
  routerBytes?: number
} = {}) {
  const { probe = probeMemory, maxPhysicalWorkerSlots = 1, startupPeakBytes = workerStartupPeakBytes,
    steadyBytes = workerSteadyBytes, routerBytes = routerReserveBytes } = options
  let slots = 0
  let backgroundSlots = 0
  let routerActive = false
  let resident: { evict: () => void } | undefined
  let exclusive = false
  const workerBytes = startupPeakBytes + steadyBytes
  const waiters = new Set<() => void>()

  function availableBytes() {
    const sample = probe()
    return Math.max(0, Math.min(sample.hostMemAvailable, sample.cgroupAvailable) - gatewayReserveBytes)
  }

  function reserveWorker(background = false, userQueued = false) {
    if (exclusive || slots >= maxPhysicalWorkerSlots) return
    const workerLimit = availableBytes() - routerBytes
    const remaining = workerLimit - slots * workerBytes
    if (remaining < workerBytes) return
    if (background) {
      const capacity = Math.min(maxPhysicalWorkerSlots, Math.floor(workerLimit / workerBytes))
      const borrowing = capacity === 1 && slots === 0 && !userQueued && waiters.size === 0
      const hasSpare = backgroundSlots < capacity - 1 && remaining >= 2 * workerBytes
      if (!borrowing && !hasSpare) return
      backgroundSlots++
    }
    slots += 1
    let released = false
    return () => {
      if (released) return
      released = true
      slots -= 1
      if (background) backgroundSlots--
      for (const wake of waiters) wake()
    }
  }

  function routerFits() {
    return slots * workerBytes + routerBytes <= availableBytes()
  }

  return {
    maxPhysicalWorkerSlots, availableBytes,
    reserveWorker: () => reserveWorker(),
    reserveBackgroundWorker: (userQueued: boolean) => reserveWorker(true, userQueued),
    isIdle: () => !exclusive && !slots && !routerActive,
    async acquireWorker(signal: AbortSignal) {
      while (!signal.aborted) {
        const release = reserveWorker()
        if (release) return release
        const waiter = Promise.withResolvers<void>()
        const timer = setTimeout(waiter.resolve, 1000).unref()
        const abort = addAbortListener(signal, () => waiter.resolve())
        waiters.add(waiter.resolve)
        try {
          await waiter.promise
        } finally {
          clearTimeout(timer)
          waiters.delete(waiter.resolve)
          abort[Symbol.dispose]()
        }
      }
      throw signal.reason
    },
    reserveExclusive(retireRouter = false) {
      if (exclusive || slots || (routerActive && !retireRouter)) return
      exclusive = true
      let released = false
      return () => {
        if (released) return
        released = true
        exclusive = false
        for (const wake of waiters) wake()
      }
    },
    reserveRouter() {
      if (exclusive || routerActive) return
      if (!routerFits()) {
        resident?.evict()
        return
      }
      routerActive = true
      let released = false
      return () => {
        if (released) return
        released = true
        routerActive = false
      }
    },
    backgroundRouterAllowed() {
      return !exclusive && !routerActive && routerFits()
    },
    reserveRouterResident(evict: () => void) {
      if (exclusive || resident || !routerFits()) return
      const entry = { evict }
      resident = entry
      return () => {
        if (resident !== entry) return
        resident = undefined
        for (const wake of waiters) wake()
      }
    },
    get routerResidentBytes() { return resident ? routerBytes : 0 },
  }
}

export type MemoryBudget = ReturnType<typeof createMemoryBudget>
