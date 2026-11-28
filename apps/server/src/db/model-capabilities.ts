import type { DatabaseSync } from 'node:sqlite'
import type { SessionConfig } from '@hachimi/protocol'
import { configOptionSchema } from '@hachimi/protocol'

export type ModelCapability = {
  modelId: string
  thoughtOptions: SessionConfig['thoughtLevelConfig']
  multimodal?: boolean
  desktop?: boolean
}

export function readModelCapability(db: DatabaseSync, version: string | null, modelId: string): ModelCapability | undefined {
  if (!version) return
  const row = db.prepare('SELECT * FROM model_capabilities WHERE provider_version = ? AND model_id = ?').get(version, modelId)
  if (!row) return
  return {
    modelId,
    thoughtOptions: typeof row.thought_options === 'string' ? configOptionSchema.parse(JSON.parse(row.thought_options)) : null,
    multimodal: typeof row.multimodal === 'number' ? row.multimodal === 1 : undefined,
    desktop: typeof row.desktop === 'number' ? row.desktop === 1 : undefined,
  }
}

export function saveModelCapability(db: DatabaseSync, version: string | null, model: ModelCapability) {
  if (!version) return
  db.prepare(`
    INSERT INTO model_capabilities (provider_version, model_id, thought_options, multimodal, desktop)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider_version, model_id) DO UPDATE SET
      thought_options = excluded.thought_options, multimodal = excluded.multimodal, desktop = excluded.desktop
  `).run(version, model.modelId, model.thoughtOptions && JSON.stringify(model.thoughtOptions),
    model.multimodal === undefined ? null : Number(model.multimodal), model.desktop === undefined ? null : Number(model.desktop))
}
