import type { useConversation } from '../framework/sync/use-conversation.ts'

type View = ReturnType<typeof useConversation>
type ConnectionState = View['status']

export const connectionLabels = {
  connected: '已连接',
  reconnecting: '重连中',
  unconfigured: '未配置',
} satisfies Record<ConnectionState, string>

export function ConnectionStatus({ status }: { status: ConnectionState }) {
  return (
    <span className="settings-status">
      <span className="dot-connection size-1.5 shrink-0 rounded-full" data-status={status} aria-hidden="true" />
      {connectionLabels[status]}
    </span>
  )
}
