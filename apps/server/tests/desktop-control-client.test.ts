import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopControlClient } from '../src/services/desktop-control-client.ts'

function installControlledAbortTimeout() {
  const entries: Array<{ ms: number; controller: AbortController }> = []
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController()
    entries.push({ ms, controller })
    return controller.signal
  })
  return {
    entries,
    advanceTo(elapsedMs: number) {
      for (const entry of entries) {
        if (elapsedMs >= entry.ms && !entry.controller.signal.aborted) {
          entry.controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        }
      }
    },
  }
}

function mockDeferredFetch() {
  let activeSignal: AbortSignal | undefined
  let activeDeferred: PromiseWithResolvers<Response> | undefined

  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
    const signal = init?.signal ?? undefined
    const deferred = Promise.withResolvers<Response>()
    activeSignal = signal
    activeDeferred = deferred

    if (signal?.aborted) {
      deferred.reject(signal.reason)
    } else {
      signal?.addEventListener('abort', () => {
        deferred.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }, { once: true })
    }
    return deferred.promise
  })

  return {
    spy,
    isAborted: () => Boolean(activeSignal?.aborted),
    resolveJson(payload: unknown) {
      if (!activeDeferred) throw new Error('No active fetch request to resolve')
      activeDeferred.resolve(new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    },
  }
}

describe('createDesktopControlClient cold-start control timeouts', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('allows activateScope, reconcile, and fence to complete across slow lazy Chrome cold starts', async () => {
    const timeouts = installControlledAbortTimeout()
    const deferredFetch = mockDeferredFetch()
    const control = createDesktopControlClient('http://127.0.0.1:9223/mcp')

    const activatePromise = control.activateScope({
      scopeId: 'worker-1',
      label: 'Worker 1',
      ownerId: 'turn-1',
      grantGen: 1,
    })
    timeouts.advanceTo(15_000)
    expect(deferredFetch.isAborted()).toBe(false)
    deferredFetch.resolveJson({
      scopeId: 'worker-1',
      label: 'Worker 1',
      ownerId: 'turn-1',
      incarnation: 1,
      grantGen: 1,
    })
    await expect(activatePromise).resolves.toMatchObject({ scopeId: 'worker-1', incarnation: 1 })

    const reconcilePromise = control.reconcile({ controllerEpoch: 2 })
    timeouts.advanceTo(15_000)
    expect(deferredFetch.isAborted()).toBe(false)
    deferredFetch.resolveJson({
      browserEpoch: 1,
      controllerEpoch: 2,
      controlSeq: 0,
      cdpConnected: true,
      cdpState: 'connected',
      daemonFence: 'open',
      daemonFenceOwner: 0,
      takeoverGen: 0,
      focusedScopeId: 'main',
      views: [],
    })
    await expect(reconcilePromise).resolves.toMatchObject({ cdpConnected: true, controllerEpoch: 2 })

    const fencePromise = control.fence({
      controllerEpoch: 2,
      controlSeq: 1,
      browserEpoch: 1,
      leaseId: 1,
      targetScopeId: 'main',
    })
    timeouts.advanceTo(20_000)
    expect(deferredFetch.isAborted()).toBe(false)
    deferredFetch.resolveJson({
      ok: true,
      browserEpoch: 1,
      takeoverGen: 1,
      focusedScopeId: 'main',
      activeXid: null,
      controlSeq: 1,
    })
    await expect(fencePromise).resolves.toMatchObject({ ok: true, controlSeq: 1 })

    expect(timeouts.entries.map((entry) => entry.ms)).toEqual([35_000, 35_000, 35_000])
  })

  it('still fails closed with TimeoutError when activateScope stalls to the 35s deadline', async () => {
    const timeouts = installControlledAbortTimeout()
    const deferredFetch = mockDeferredFetch()
    const control = createDesktopControlClient('http://127.0.0.1:9223/mcp')

    const pending = control.activateScope({
      scopeId: 'worker-stalled',
      label: 'Stalled',
      ownerId: 'turn-2',
      grantGen: 1,
    })
    timeouts.advanceTo(34_999)
    expect(deferredFetch.isAborted()).toBe(false)

    timeouts.advanceTo(35_000)
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
  })
})
