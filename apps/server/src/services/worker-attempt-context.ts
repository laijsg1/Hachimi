import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, relative, resolve } from 'node:path'
import { join } from 'node:path'
import { containsPath } from '../acp/project-directories.ts'
import type { ToolPermission } from '../acp/event-collapser.ts'
import { isRecord } from '../acp/session-updates.ts'
import type { TurnV2 } from '@hachimi/protocol'
import type { UsageContext } from '../model-usage-types.ts'

export function workerUsageContext(task: TurnV2, workerAttemptNo: number) {
  return {
    role: 'worker', origin: 'primary_worker', productSessionId: task.sessionId,
    turnId: task.id, turnGeneration: task.generation, workerAttemptNo,
  } as const satisfies UsageContext
}

export function isReportEdit(toolCall: ToolPermission['toolCall'], cwd: string, directory: string) {
  const { rawInput, locations } = toolCall
  const paths = Array.isArray(locations) ? locations.map((location) => isRecord(location) ? location.path : undefined) : []
  if (isRecord(rawInput)) paths.push(...['TargetFile', 'FilePath', 'Path', 'path'].filter((key) => key in rawInput).map((key) => rawInput[key]))
  try {
    const parent = dirname(directory)
    const root = join(realpathSync(parent), basename(directory))
    if (realpathSync(directory) !== root) return false
    return paths.length > 0 && paths.every((value) => {
      if (typeof value !== 'string' || !value) return false
      const candidate = resolve(cwd, value)
      let existing = candidate
      while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing)
      const target = resolve(realpathSync(existing), relative(existing, candidate))
      return target !== root && containsPath(root, target)
    })
  } catch { return false }
}

