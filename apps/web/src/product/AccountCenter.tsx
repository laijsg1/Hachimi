import { useI18n } from '../framework/i18n/index.ts'
import type { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { useConversation } from '../framework/sync/use-conversation.ts'
import { AgyAuthSection } from './AgyAuthSection.tsx'
import { AgyUsageSection } from './AgyUsageSection.tsx'

export function AccountCenter({ agyAuth }: { agyAuth: ReturnType<typeof useAgyAuth> }) {
  const { t } = useI18n()
  const { status, connection } = useConversation()
  if (status !== 'connected') return <p className="text-sm text-muted-foreground">{t('settings.account.connectRequired')}</p>

  return (
    <div className="space-y-5">
      <AgyAuthSection agyAuth={agyAuth} />
      {agyAuth.status?.state === 'signed_in' && !agyAuth.status.busy && !agyAuth.actionPending && <AgyUsageSection connection={connection} />}
    </div>
  )
}
