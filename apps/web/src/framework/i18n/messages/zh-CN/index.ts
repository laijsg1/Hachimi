import { apps } from './apps.ts'
import { automation } from './automation.ts'
import { chat } from './chat.ts'
import { common } from './common.ts'
import { desktop } from './desktop.ts'
import { errors } from './errors.ts'
import { memory } from './memory.ts'
import { pairing } from './pairing.ts'
import { settings } from './settings.ts'
import { tasks } from './tasks.ts'
import { vault } from './vault.ts'

export const zhCNMessages = {
  ...common,
  ...errors,
  ...settings,
  ...chat,
  ...tasks,
  ...automation,
  ...apps,
  ...vault,
  ...memory,
  ...pairing,
  ...desktop,
} as const

export type MessageKey = keyof typeof zhCNMessages
