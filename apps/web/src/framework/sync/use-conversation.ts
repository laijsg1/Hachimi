import { useSyncExternalStore } from 'react'
import { conversationStore } from './conversation-store.ts'

export function useConversation() {
  return useSyncExternalStore(conversationStore.subscribe, conversationStore.snapshot)
}

export const conversationActions = conversationStore
