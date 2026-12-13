import { addAbortListener } from 'node:events'
import { readFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { dirname, join } from 'node:path'
import { sampleDarwinProcessRssBytes } from '../acp/process-launcher.ts'

const MiB = 1024 * 1024
export const gatewayReserveBytes = 512 * MiB
export const defaultRouterReserveMiB = 288
export const routerReserveBytes = defaultRouterReserveMiB * MiB
export const workerStartupPeakBytes = 256 * MiB
export const workerSteadyBytes = 384 * MiB

export type MemorySample = { hostMemAvailable: number; cgroupAvailable: number }
export type BackgroundRouterStatus = 'allowed' | 'preempted' | 'unavailable'
export type BackgroundRouterReason = 'allowed' | 'preempted' | 'ram_gate' | 'exclusive'
export type BackgroundRouterGate = (() => boolean) & {
  status?: () => BackgroundRouterStatus
  reason?: () => BackgroundRouterReason
}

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

export function sampleProcessRssBytes(pids: readonly number[]): number {
  const valid = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  if (valid.length === 0) return 0
  if (process.platform === 'linux') {
    let total = 0
    for (const pid of valid) {
      const kb = read(`/proc/${pid}/status`)?.match(/^VmRSS:\s+(\d+)\s+kB$/mu)?.[1]
      if (kb) total += Number(kb) * 1024
    }
    return total
  }
  return sampleDarwinProcessRssBytes(valid)
}

type ResidentRole = 'coord' | 'micro'
type ResidentState = 'starting' | 'active' | 'idle' | 'retiring'
type Resident = { routerId?: string; evict: () => void; role: ResidentRole; state: ResidentState; held: boolean; lastUsedAt: number }

export function createMemoryBudget(options: {
  probe?: () => MemorySample
  activeRouterRss?: () => number
  activeWorkerRss?: () => number
  maxPhysicalWorkerSlots?: number
  startupPeakBytes?: number
  steadyBytes?: number
  routerBytes?: number
} = {}) {
  const { probe = probeMemory, activeWorkerRss = () => 0, maxPhysicalWorkerSlots, startupPeakBytes = workerStartupPeakBytes,
    steadyBytes = workerSteadyBytes, routerBytes = routerReserveBytes } = options
  if (maxPhysicalWorkerSlots !== undefined && (!Number.isSafeInteger(maxPhysicalWorkerSlots) || maxPhysicalWorkerSlots < 1)) {
    throw new Error('worker_slots_invalid')
  }
  const maxSlots = maxPhysicalWorkerSlots ?? Infinity
  let slots = 0
  let backgroundSlots = 0
  let routerActive = false
  const residents = new Set<Resident>()
  const evictions = new Set<Resident>()
  const listeners = new Set<() => void>()
  if (!Number.isSafeInteger(routerBytes) || routerBytes < 1) throw new Error('router_reserve_invalid')
  let exclusive = false
  const workerBytes = startupPeakBytes + steadyBytes
  const waiters = new Set<() => void>()

  function availableBytes() {
    const sample = probe()
    return Math.max(0, Math.min(sample.hostMemAvailable, sample.cgroupAvailable) - gatewayReserveBytes)
  }

  function effectiveAvailable() {
    const creditedWorkerRss = Math.min(Math.max(0, activeWorkerRss()), slots * workerBytes)
    // Keep one quarter of each Router reservation free for growth during a turn.
    const creditedRouterRss = Math.min(Math.max(0, options.activeRouterRss?.() ?? 0), residents.size * routerBytes * 0.75)
    return availableBytes() + creditedWorkerRss + creditedRouterRss
  }

  function routerReserve(count = Math.max(1, residents.size)) {
    return count * routerBytes
  }

  function routerFits(count = Math.max(1, residents.size)) {
    return slots * workerBytes + routerReserve(count) <= effectiveAvailable()
  }

  function evictResident(role: ResidentRole, exclude?: () => void) {
    if (routerActive) return false
    let target: Resident | undefined
    for (const entry of residents) {
      if (entry.role === role && entry.state === 'idle' && !entry.held && entry.evict !== exclude
        && (!target || entry.lastUsedAt < target.lastUsedAt)) target = entry
    }
    if (!target) return false
    target.state = 'retiring'
    evictions.add(target)
    target.evict()
    return true
  }

  function currentWorkerSlots() {
    if (Number.isFinite(maxSlots)) return maxSlots
    const memoryCapacity = Math.floor((effectiveAvailable() - routerReserve()) / workerBytes)
    return Number.isFinite(memoryCapacity) ? Math.max(1, memoryCapacity) : 64
  }

  function reserveWorker(background = false, userQueued = false) {
    if (exclusive || evictions.size || slots >= maxSlots) return
    const available = effectiveAvailable()
    const workerLimit = available - routerReserve()
    const remaining = workerLimit - slots * workerBytes
    if (remaining < workerBytes) {
      if (residents.size > 1 && available - routerReserve(residents.size - 1) - slots * workerBytes >= workerBytes) {
        evictResident('micro')
      }
      return
    }
    if (background) {
      const capacity = Math.min(maxSlots, Math.floor(workerLimit / workerBytes))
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

  function backgroundRouterReason(): BackgroundRouterReason {
    const hasMicro = [...residents].some((entry) => entry.role === 'micro')
    const needed = Math.max(2, residents.size + Number(!hasMicro))
    if (exclusive) return 'exclusive'
    if (!routerFits(needed)) return 'ram_gate'
    if (routerActive || evictions.size) return 'preempted'
    return 'allowed'
  }
  function backgroundRouterStatus(): BackgroundRouterStatus {
    const reason = backgroundRouterReason()
    return reason === 'allowed' || reason === 'preempted' ? reason : 'unavailable'
  }
  const backgroundRouterAllowed: BackgroundRouterGate = Object.assign(
    () => backgroundRouterStatus() === 'allowed',
    { status: backgroundRouterStatus, reason: backgroundRouterReason },
  )

  return {
    get maxPhysicalWorkerSlots() { return currentWorkerSlots() }, availableBytes,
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
    reserveRouter(routerId?: string, role: ResidentRole = 'coord') {
      if (exclusive || routerActive || evictions.size) return
      const reuse = [...residents].find((entry) => entry.role === role && (!routerId || entry.routerId === routerId))
      const required = () => residents.size + Number(!reuse)
      if (!routerFits(required())) {
        const retiring = evictResident('micro', reuse?.evict) || (routerId && evictResident('coord', reuse?.evict))
        if (!retiring || evictions.size || !routerFits(required())) return
      }
      routerActive = true
      let released = false
      return () => {
        if (released) return
        released = true
        routerActive = false
      }
    },
    backgroundRouterAllowed,
    evictResident,
    onResidentReleased(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    reserveRouterResident(evict: () => void, options?: { role?: ResidentRole; starting?: boolean; routerId?: string }) {
      if (exclusive || evictions.size) return
      const role = options?.role ?? 'micro'
      if (!routerFits(residents.size + 1)) {
        if (role !== 'coord' || routerActive) return
        if (!evictResident('micro')) evictResident('coord', evict)
        if (evictions.size || !routerFits(residents.size + 1)) return
      }
      const entry: Resident = { evict, role, routerId: options?.routerId, state: options?.starting ? 'starting' : 'idle', held: false, lastUsedAt: performance.now() }
      residents.add(entry)
      return Object.assign(() => {
        if (!residents.delete(entry)) return
        evictions.delete(entry)
        for (const wake of waiters) wake()
        for (const wake of listeners) wake()
      }, {
        update(state: ResidentState) { entry.state = state },
        touch() { entry.lastUsedAt = performance.now() },
        hold(held: boolean) { entry.held = held },
        canCompact: () => routerFits(),
      })
    },
    get routerResidentBytes() { return residents.size * routerBytes },
  }
}

export type MemoryBudget = ReturnType<typeof createMemoryBudget>
