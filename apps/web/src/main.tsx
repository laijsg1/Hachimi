import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { inCapacitor } from './framework/native/platform.ts'
import { conversationActions } from './framework/sync/use-conversation.ts'
import { DotConversation } from './product/DotConversation.tsx'
import './styles.css'

async function start() {
  const root = document.getElementById('root')
  if (!root) throw new Error('找不到应用根节点')
  await conversationActions.restoreCredentials()
  if (inCapacitor()) {
    const { connectCapacitor } = await import('./framework/native/start-capacitor.ts')
    connectCapacitor(conversationActions)
  }
  createRoot(root).render(<StrictMode><DotConversation /></StrictMode>)
}

void start()
