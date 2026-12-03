import { EventEmitter, once } from 'node:events'

export function retireRouterChild(child: { terminate(): void; stop(): Promise<void>; closed: Promise<unknown> }) {
  child.terminate()
  const force = setTimeout(() => { void child.stop().catch(() => undefined) }, 10_000).unref()
  void child.closed.finally(() => clearTimeout(force)).catch(() => undefined)
}

type Slot = { retire(): void }

export function createRouterSlots<T extends Slot>(microLimit: number, purgeCache: (scope?: string) => Promise<void>) {
  const coordSlots = new Map<string, T>()
  const microSlots = new Set<T>()
  const active = new Map<T, { scope?: string; done: Promise<void> }>()
  const pending = new Map<string, Promise<void>>()
  const admissions = new EventEmitter().setMaxListeners(0)
  let globalPurge: Promise<void> | undefined

  function purge(scope?: string) {
    if (globalPurge) return globalPurge
    if (!scope) {
      const slots = [...active]
      globalPurge = Promise.allSettled([...pending.values(), ...slots.map(([, { done }]) => done)])
        .then(() => purgeCache()).finally(() => {
          globalPurge = undefined
          admissions.emit('change')
        })
      for (const [slot] of slots) slot.retire()
      return globalPurge
    }
    const existing = pending.get(scope)
    if (existing) return existing
    const owners = [...active.values()].filter((owner) => owner.scope === scope)
    const run = Promise.all(owners.map(({ done }) => done)).then(() => purgeCache(scope)).finally(() => {
      pending.delete(scope)
      admissions.emit('change')
    })
    pending.set(scope, run)
    return run
  }

  async function acquire(slot: T, signal: AbortSignal, coordKey?: string, scope?: string) {
    const waitingForPurge = Boolean(globalPurge || (scope && pending.has(scope)))
    const unavailable = waitingForPurge ? 'purging' as const : 'busy' as const
    if (waitingForPurge) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)])
      while (globalPurge || (scope && pending.has(scope))) {
        try { await once(admissions, 'change', { signal: deadline }) }
        catch {
          signal.throwIfAborted()
          return 'purging' as const
        }
      }
    }
    signal.throwIfAborted()
    if (coordKey !== undefined) {
      if (coordSlots.has(coordKey)) return unavailable
      coordSlots.set(coordKey, slot)
    } else {
      if (microSlots.size >= microLimit) return unavailable
      microSlots.add(slot)
    }
    const done = Promise.withResolvers<void>()
    active.set(slot, { scope, done: done.promise })
    return () => {
      if (!active.delete(slot)) return
      if (coordKey !== undefined) coordSlots.delete(coordKey)
      else microSlots.delete(slot)
      done.resolve()
    }
  }

  return { purge, acquire, slots: () => active.keys() }
}
