import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { initI18n, t } from './framework/i18n/index.ts'
import { inCapacitor } from './framework/native/platform.ts'
import { conversationActions } from './framework/sync/use-conversation.ts'
import { DotConversation } from './product/DotConversation.tsx'
import './styles.css'

async function start() {
  await conversationActions.restoreCredentials()
  if (inCapacitor()) {
    const { connectCapacitor } = await import('./framework/native/start-capacitor.ts')
    connectCapacitor(conversationActions)
  }
}

initI18n()
const root = document.getElementById('root')
if (!root) throw new Error(t('common.missingRoot'))
createRoot(root).render(<StrictMode><DotConversation /></StrictMode>)
void start()
