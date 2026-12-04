import { useEffect, useState } from 'react'

/**
 * Delays turning a boolean signal true by `delayMs` while resetting immediately when deactivated.
 */
export function useDelayedBoolean(active: boolean, delayMs: number) {
  const [ready, setReady] = useState(false)
  if (!active && ready) setReady(false)

  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => setReady(true), delayMs)
    return () => clearTimeout(timer)
  }, [active, delayMs])

  return active && ready
}
