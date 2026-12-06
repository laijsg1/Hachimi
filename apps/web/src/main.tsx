import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { dataConsentStore, initDataConsent } from './framework/data-consent.ts'
import { initI18n, t } from './framework/i18n/index.ts'
import { inCapacitor } from './framework/native/platform.ts'
import { conversationActions } from './framework/sync/use-conversation.ts'
import { DotConversation } from './product/DotConversation.tsx'
import './styles.css'

let runtimeStarted = false
let capacitorStarted = false

async function syncRuntimeWithConsent() {
  const { status } = dataConsentStore.snapshot()
  if (status === 'accepted') {
    if (runtimeStarted) return
    runtimeStarted = true
    await conversationActions.restoreCredentials()
    if (dataConsentStore.snapshot().status !== 'accepted') return
    if (inCapacitor() && !capacitorStarted) {
      capacitorStarted = true
      const { connectCapacitor } = await import('./framework/native/start-capacitor.ts')
      connectCapacitor(conversationActions)
    }
  } else if (status === 'required' && runtimeStarted) {
    runtimeStarted = false
    await conversationActions.suspendForConsent()
  }
}

async function start() {
  dataConsentStore.subscribe(() => { void syncRuntimeWithConsent() })
  await initDataConsent()
  await syncRuntimeWithConsent()
}

initI18n()
const root = document.getElementById('root')
if (!root) throw new Error(t('common.missingRoot'))
createRoot(root).render(<StrictMode><DotConversation /></StrictMode>)
void start()
