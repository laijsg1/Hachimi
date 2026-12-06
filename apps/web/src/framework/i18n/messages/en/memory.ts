import type { memory as zhMemory } from '../zh-CN/memory.ts'

export const memory = {
  'memory.title': 'Memory',
  'memory.connectSupported': 'Connect to a gateway with Memory enabled to view.',
  'memory.categoriesAria': 'Memory categories',
  'memory.itemsAria': 'Memory entries',
  'memory.filter.all': 'All',
  'memory.filter.responseStyle': 'Response Style',
  'memory.filter.preference': 'Preferences',
  'memory.filter.background': 'Context & Facts',
  'memory.forgetting': 'Forgetting…',
  'memory.forget': 'Forget',
  'memory.empty': 'No memories yet',
  'memory.loading': 'Loading memories…',
  'memory.connectRequired': 'Connect to a gateway to load memories.',
  'memory.hint': 'Ask Hachimi in chat to remember or forget things',
  'memory.loadFailed': 'Unable to load memories. Try again.',
  'memory.forgetFailed': 'Unable to forget this memory. Try again.',
} as const satisfies Record<keyof typeof zhMemory, string>
