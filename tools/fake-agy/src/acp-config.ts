import { z } from 'zod'
import type { Session } from './session-store.ts'
import type { Scenario } from './scenario.ts'
import { send } from './wire.ts'

export const modeIds = ['default', 'accept-edits', 'plan', 'auto'] as const
export function advertisedModes(scenario: Scenario) {
  return modeIds.filter((mode) => mode !== 'auto' || scenario.advertiseAutoMode || scenario.sessionMode === 'auto')
}
const sessionParams = z.object({ sessionId: z.string() })
export const modeParams = sessionParams.extend({ modeId: z.enum(modeIds) })
export const modelIds = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'claude-sonnet-4-6', 'gemini-4-neon', 'gemini-4-carbon'] as const
export const thoughtLevels = ['low', 'medium', 'high'] as const
export const modelParams = z.discriminatedUnion('configId', [
  sessionParams.extend({ configId: z.literal('model'), value: z.enum(modelIds) }),
  sessionParams.extend({ configId: z.enum(['thinking-mode', 'effort']), value: z.enum(thoughtLevels) }),
])


export function configOptions(session: Session, scenario: Scenario, routerAgent: boolean) {
  if (session.model === null) return []
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: session.model,
      options: modelIds.filter((id) => !routerAgent || !scenario.routerModelMenu || scenario.routerModelMenu.includes(id)).map((value) => ({ value, name: value,
        ...(value === 'gemini-4-carbon' && { _meta: { 'hachimi/model-capabilities': { multimodal: false, desktop: false } } }),
      })) },
    ...(session.model === 'claude-sonnet-4-6' ? [] : [{
      id: routerAgent && session.model === 'gemini-4-neon' ? 'effort' : 'thinking-mode', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: session.thoughtLevel,
      options: thoughtLevels.filter((value) => session.model === 'gemini-4-neon' ? value !== 'high' && (!routerAgent || scenario.routerNeonMedium || value !== 'medium')
        : !routerAgent || session.model !== 'gemini-4-hydrogen' || value !== 'medium')
        .map((value) => ({ value, name: value })),
    }]),
    ...(scenario.sessionMode === 'unconfirmed' ? [] : [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: session.mode,
      options: advertisedModes(scenario).map((value) => ({ value, name: value })) }]),
  ]
}


export function notifyConfig(sessionId: string, session: Session, scenario: Scenario, routerAgent: boolean) {
  for (const update of [
    ...(!(routerAgent && scenario.routerHideConfig) ? [{ sessionUpdate: 'config_option_update', configOptions: configOptions(session, scenario, routerAgent) }] : []),
    { sessionUpdate: 'available_commands_update', availableCommands: [] },
    { sessionUpdate: 'session_info_update', title: null },
  ]) send({ method: 'session/update', params: { sessionId, update } })
}
