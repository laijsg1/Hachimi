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

export function listModelCapabilities(db: DatabaseSync, version: string | null) {
  const models: Record<string, { thoughtOptions: SessionConfig['thoughtLevelConfig'] }> = {}
  if (!version) return models
  const rows = db.prepare('SELECT model_id, thought_options FROM model_capabilities WHERE provider_version = ? ORDER BY model_id').all(version)
  for (const row of rows) {
    models[String(row.model_id)] = {
      thoughtOptions: typeof row.thought_options === 'string' ? configOptionSchema.parse(JSON.parse(row.thought_options)) : null,
    }
  }
  return models
}

export function saveModelCapability(db: DatabaseSync, version: string | null, model: ModelCapability): boolean {
  if (!version) return false
  const result = db.prepare(`
    INSERT INTO model_capabilities (provider_version, model_id, thought_options, multimodal, desktop)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider_version, model_id) DO UPDATE SET
      thought_options = excluded.thought_options, multimodal = excluded.multimodal, desktop = excluded.desktop
    WHERE thought_options IS NOT excluded.thought_options
      OR multimodal IS NOT excluded.multimodal
      OR desktop IS NOT excluded.desktop
  `).run(version, model.modelId, model.thoughtOptions && JSON.stringify(model.thoughtOptions),
    model.multimodal === undefined ? null : Number(model.multimodal), model.desktop === undefined ? null : Number(model.desktop))
  return result.changes > 0
}

export function pruneModelCapabilities(db: DatabaseSync, version: string | null, allowedModelIds: ReadonlySet<string>): boolean {
  if (!version || !allowedModelIds.size) return false
  const rows = db.prepare('SELECT model_id FROM model_capabilities WHERE provider_version = ?').all(version)
  let removed = false
  for (const row of rows) {
    const modelId = String(row.model_id)
    if (!allowedModelIds.has(modelId)
      && db.prepare('DELETE FROM model_capabilities WHERE provider_version = ? AND model_id = ?').run(version, modelId).changes > 0) {
      removed = true
    }
  }
  return removed
}
