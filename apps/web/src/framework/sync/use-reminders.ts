import { useEffect, useState } from 'react'
import type { CronJob, CreateReminder } from '@hachimi/protocol'
import { gatewayOrigin } from '../storage.ts'
import type { Connection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'

export function useReminders({ serverUrl, bearerToken }: Connection) {
  const [jobs, setJobs] = useState<CronJob[] | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void createGatewayApi(gatewayOrigin(serverUrl), bearerToken, controller.signal).reminders().then((result) => {
      if (!controller.signal.aborted) setJobs(result)
    }).catch(() => {
      if (!controller.signal.aborted) setError('无法读取定时提醒')
    })
    return () => controller.abort()
  }, [serverUrl, bearerToken, refresh])

  async function mutate(action: (api: ReturnType<typeof createGatewayApi>) => Promise<void>) {
    setError('')
    setPending(true)
    try {
      await action(createGatewayApi(gatewayOrigin(serverUrl), bearerToken, AbortSignal.timeout(10_000)))
      return true
    } catch (error) {
      setError(error instanceof GatewayError && error.status === 400
        ? '请检查 Cron 表达式与 IANA 时区' : '无法保存定时提醒')
      return false
    } finally {
      setPending(false)
    }
  }

  return {
    jobs, error, pending,
    retry() { setError(''); setRefresh(refresh + 1) },
    create: (input: CreateReminder) => mutate(async (api) => {
      const job = await api.createReminder(input)
      setJobs((jobs) => [...(jobs ?? []), job])
    }),
    toggle: (job: CronJob) => mutate(async (api) => {
      const changed = await api.updateReminder(job.id, { enabled: !job.enabled })
      setJobs((jobs) => jobs?.map((item) => item.id === changed.id ? changed : item) ?? null)
    }),
    remove: (id: string) => mutate(async (api) => {
      await api.deleteReminder(id)
      setJobs((jobs) => jobs?.filter((item) => item.id !== id) ?? null)
    }),
  }
}
