import { AgyAcpExecutor } from '../acp/agy-acp-executor.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import type { PromptObserver } from '../acp/prompt-observer.ts'
import type { openDatabase } from '../db/database.ts'
import { registerWorker, unregisterWorker } from '../db/runtime-state.ts'
import { memoryRevision } from '../db/memory-items.ts'
import { beginModelUsage, finishModelUsage } from '../db/model-usage.ts'
import type { ModelUsageSink } from '../model-usage-types.ts'
import { memoryContext } from './memory-migration.ts'

export function gatewayExecutor(
  db: ReturnType<typeof openDatabase>,
  launch: LaunchOptions,
  workspace: string,
  observePrompt?: PromptObserver,
) {
  const register = (path: string) => registerWorker(db, path)
  const unregister = (path: string) => unregisterWorker(db, path)
  const activeWorkerPids = new Set<number>()
  const trackWorkerPid = (pid: number) => {
    activeWorkerPids.add(pid)
    return () => { activeWorkerPids.delete(pid) }
  }
  const usageSink: ModelUsageSink = {
    begin(attempt) { beginModelUsage(db, attempt) },
    finish(attempt, capture) {
      if (finishModelUsage(db, attempt, capture)) process.stderr.write('模型用量物理行归属冲突\n')
    },
  }
  const createExecutor = (options: ConstructorParameters<typeof AgyAcpExecutor>[0], bootstrap?: ConstructorParameters<typeof AgyAcpExecutor>[3]) =>
    new AgyAcpExecutor({ trackWorkerPid, observePrompt, ...options, usageSink }, register, unregister, bootstrap)
  const executor = createExecutor(launch,
    async () => [
      ...await memoryContext(db, workspace, memoryRevision(db)),
      { name: 'reports', text: '若任务产出报告，请保存到工作区 reports/ 下的单层文件（.md、.txt、.json、.png），并在答复中使用 [报告](reports/文件名.md) 引用。路径中的空格请编码为 %20。' },
    ])
  return { executor, register, unregister, usageSink, createExecutor, activeWorkerPids }
}
