import type { DotState, Message, PermissionRequest, Turn, WsFrame } from '@hachimi/protocol'
import { GatewayError, messagePageSize } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { SyncCursor } from './sync-cursor.ts'

type ReplicaOptions = {
  id: string
  api: GatewayApi
  signal: AbortSignal
  isConnected: () => boolean
  isActive: () => boolean
  onChange: () => void
  onMissing: () => void
  onError: (error: unknown) => void
}

export function createSessionReplica({ id, api, signal, isConnected, isActive, onChange, onMissing, onError }: ReplicaOptions) {
  const history = new SyncCursor<Message>()
  const permissions = new Map<string, PermissionRequest>()
  let turn: Turn | null = null
  let dot: DotState | null = null
  let revision = 0
  let missing = false

  async function readState() {
    const requestedAtRevision = revision
    const state = await api.snapshot(id)
    if (signal.aborted || !isConnected()) return
    if (state.sessionId !== id) throw new Error('网关快照的会话不匹配')
    if (revision !== requestedAtRevision) {
      sync.invalidate()
      return
    }
    turn = state.turn
    permissions.clear()
    for (const permission of state.pendingPermissions) permissions.set(permission.id, permission)
    onChange()
  }

  async function readHistory() {
    while (!signal.aborted && isConnected()) {
      const page = await api.messages(id, history.syncedSeq)
      if (signal.aborted) return
      if (page.some((message) => message.sessionId !== id)) throw new Error('网关消息的会话不匹配')
      const result = history.receive('delta', page)
      if (result.advanced) onChange()
      if (result.gap) throw new Error('网关消息序列不连续')
      if (page.length < messagePageSize) return
    }
  }

  const sync = new InvalidateSync(async () => {
    if (missing || !isConnected()) return
    const results = await Promise.allSettled([readHistory(), isActive() && readState()])
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }
  }, signal, (error) => {
    if (error instanceof GatewayError && error.status === 404) {
      missing = true
      onMissing()
    } else onError(error)
  })

  function updatePermission(permission: PermissionRequest) {
    revision++
    if (permission.status === 'pending') permissions.set(permission.id, permission)
    else permissions.delete(permission.id)
    onChange()
  }

  return {
    invalidate: () => sync.invalidate(),
    snapshot: () => ({
      messages: history.messages,
      turn,
      dot,
      permissions: [...permissions.values()],
    }),
    disconnect() {
      revision++
      dot = null
      permissions.clear()
    },
    receive(frame: WsFrame) {
      switch (frame.type) {
        case 'message.created':
        case 'scheduled_reminder': {
          const result = history.receive('push', [frame.message])
          if (result.advanced) onChange()
          if (result.gap) sync.invalidate()
          break
        }
        case 'turn.updated':
          revision++
          turn = frame.turn
          for (const [permissionId, permission] of permissions) {
            if (turn.executionStatus !== 'running' || permission.turnId !== turn.id) permissions.delete(permissionId)
          }
          onChange()
          break
        case 'permission.updated':
          updatePermission(frame.permission)
          break
        case 'dot.state':
          dot = frame.state
          onChange()
          break
      }
    },
    acknowledge(message: Message) {
      history.receive('post', [message])
      sync.invalidate()
    },
    updatePermission,
  }
}
