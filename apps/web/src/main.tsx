import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { dataConsentStore, initDataConsent } from './framework/data-consent.ts'
import { initI18n, t } from './framework/i18n/index.ts'
import { inCapacitor } from './framework/native/platform.ts'
import { conversationActions } from './framework/sync/use-conversation.ts'
import { DotConversation } from './product/DotConversation.tsx'
import './styles.css'

type CapacitorBridge = ReturnType<typeof import('./framework/native/start-capacitor.ts')['connectCapacitor']>

let runtimeStarted = false
let capacitorStarted = false
let capacitorBridge: CapacitorBridge | undefined
let lifecycleQueue = Promise.resolve()

function syncRuntimeWithConsent() {
  if (dataConsentStore.snapshot().status === 'required' && runtimeStarted) {
    runtimeStarted = false
    void capacitorBridge?.suspend()
    void conversationActions.suspendForConsent()
  }
  lifecycleQueue = lifecycleQueue.then(async () => {
    const { status } = dataConsentStore.snapshot()
    if (status === 'accepted') {
      if (runtimeStarted) return
      runtimeStarted = true
      capacitorBridge?.resume()
      await conversationActions.restoreCredentials()
      if (dataConsentStore.snapshot().status !== 'accepted') {
        runtimeStarted = false
        void capacitorBridge?.suspend()
        await conversationActions.suspendForConsent()
        return
      }
      if (inCapacitor() && !capacitorStarted) {
        capacitorStarted = true
        const { connectCapacitor } = await import('./framework/native/start-capacitor.ts')
        capacitorBridge = connectCapacitor(conversationActions)
      }
    } else if (status === 'required' && runtimeStarted) {
      runtimeStarted = false
      void capacitorBridge?.suspend()
      await conversationActions.suspendForConsent()
    }
  })
  return lifecycleQueue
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
