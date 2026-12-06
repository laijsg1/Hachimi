import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'

type View = ReturnType<typeof useConversation>
type ConnectionState = View['status']

export const connectionLabelKeys = {
  connected: 'settings.connection.connected',
  reconnecting: 'settings.connection.reconnecting',
  unconfigured: 'settings.connection.unconfigured',
} satisfies Record<ConnectionState, MessageKey>

export function ConnectionStatus({ status }: { status: ConnectionState }) {
  const { t } = useI18n()
  return (
    <span className="settings-status">
      <span className="dot-connection size-1.5 shrink-0 rounded-full" data-status={status} aria-hidden="true" />
      {t(connectionLabelKeys[status])}
    </span>
  )
}
