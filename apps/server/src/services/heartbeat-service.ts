import type { HeartbeatPatchRequest, HeartbeatStatusResponse } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { transaction } from '../db/database.ts'
import { readHeartbeatPreference, readHeartbeatState, readHeartbeatTasks, saveHeartbeatPreference, saveHeartbeatState, saveHeartbeatTasks } from '../db/heartbeat.ts'
import { heartbeatFromEnvironment } from '../proactive/heartbeat-config.ts'
import { activeHeartbeatTasks, localHeartbeatTime } from '../proactive/heartbeat-policy.ts'
import type { HeartbeatOptions } from '../proactive/heartbeat.ts'
import { readWorkspaceFile } from '../workspace/safe-files.ts'
import { WorkbenchError } from './workbench-error.ts'

function taskTitles(text: string) {
  return text.split('\n').flatMap((line) => {
    const title = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/u, '').replace(/^\[[ xX]\]\s*/u, '')
      .replace(/!?(?:\[([^\]]*)\])\([^)]*\)/gu, '$1').replace(/<[^>]*>/gu, '')
      .replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 160)
    return title ? [title] : []
  }).slice(0, 20)
}

export function createHeartbeatService(db: ReturnType<typeof openDatabase>, workspace: string,
  options: HeartbeatOptions | undefined, resetByOps: boolean, changed: () => void, wake: () => void, clock = Date.now,
) {
  if (resetByOps && !options) {
    const state = readHeartbeatState(db)
    if (state?.paused) {
      const { pauseReason: _pauseReason, ...previous } = state
      saveHeartbeatState(db, { ...previous, paused: false, errors: 0 })
    }
  }
  const config = options ?? heartbeatFromEnvironment({ HACHIMI_HEARTBEAT_ENABLED: 'true' }, workspace, false)!

  async function tasks() {
    const saved = readHeartbeatTasks(db)
    if (saved) return saved.map((task) => '- ' + task).join('\n')
    const file = await readWorkspaceFile(workspace, null, 'HEARTBEAT.md', 32_768)
    return activeHeartbeatTasks(file?.toString('utf8') ?? '')
  }

  async function status(): Promise<HeartbeatStatusResponse> {
    const text = await tasks()
    const state = readHeartbeatState(db)
    const userEnabled = readHeartbeatPreference(db)
    const day = localHeartbeatTime(clock(), config.activeHours.timeZone).day
    return {
      status: !options ? 'disabled_by_ops' : state?.paused ? 'circuit_broken' : userEnabled ? 'active' : 'off_by_user',
      userEnabled,
      pauseReason: state?.paused ? state.pauseReason ?? '执行器巡检失败' : null,
      activeHours: config.activeHours, intervalMs: config.intervalMs, dailyLimit: config.dailyLimit,
      callsToday: state?.day === day ? state.calls : 0, errorLimit: config.errorLimit, errors: state?.errors ?? 0,
      lastCheck: state?.lastCheck ?? null, lastCheckAtMs: state?.lastCheckAtMs ?? null,
      activeTasksSummary: taskTitles(text),
    }
  }

  return {
    status,
    tasks,
    setTasks(tasks: string[]) {
      saveHeartbeatTasks(db, tasks)
      changed()
      wake()
      return status()
    },
    patch({ userEnabled }: HeartbeatPatchRequest) {
      if (!options) throw new WorkbenchError(409, '运维已禁用 Heartbeat，无法在前端开启')
      transaction(db, () => {
        const state = readHeartbeatState(db)
        if (userEnabled && state?.paused) {
          const { pauseReason: _pauseReason, ...previous } = state
          saveHeartbeatState(db, { ...previous, paused: false, errors: 0, lastCheck: 'silent' })
        }
        saveHeartbeatPreference(db, userEnabled)
      })
      changed()
      if (userEnabled) wake()
      return status()
    },
  }
}
