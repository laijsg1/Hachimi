import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { ThreadScrollTarget } from './use-thread-scroll.ts'

export function usePermissionDeeplink(
  containerRef: RefObject<HTMLElement | null>,
  pushTarget: ThreadScrollTarget | undefined,
  permissionIdsKey: string,
  visible = true,
) {
  const handledRevision = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    if (!visible || !pushTarget?.permissionId || pushTarget.revision === handledRevision.current) return
    const host = containerRef.current
    if (!host) return
    const row = host.querySelector<HTMLElement>('[data-permission-id="' + CSS.escape(pushTarget.permissionId) + '"]')
    if (!row) return
    row.scrollIntoView({ block: 'nearest' })
    row.focus({ preventScroll: true })
    handledRevision.current = pushTarget.revision
  }, [containerRef, pushTarget, permissionIdsKey, visible])
}
