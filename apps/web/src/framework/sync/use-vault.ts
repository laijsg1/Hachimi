import { useEffect, useRef, useState } from 'react'
import type { Connection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'
import type { VaultApi } from './vault-api.ts'

type Status = Awaited<ReturnType<VaultApi['status']>>
type Data = Awaited<ReturnType<typeof readVault>>

async function readVault(api: VaultApi) {
  const status = await api.status()
  if (status.status !== 'ready') return { status }
  const [{ entries }, { templates, budget }] = await Promise.all([api.entries(), api.templates()])
  return { status, entries, templates, budget }
}

const messages: Readonly<Record<string, string>> = {
  broker_tool_budget_exceeded: '已超过 #1530 工具定义字节预算。请先取消部分授权。',
  apps_too_many_granted_connections: '已达到 Worker 的授权连接上限。请先取消部分授权。',
  vault_template_name_taken: '工具名称已使用。',
  vault_template_invalid: '模板字段不匹配，请检查参数、路径与凭据请求头。',
  vault_template_credential_invalid: '请选择现有的 API 凭据。',
  vault_metadata_contains_secret: '元数据字段包含凭据内容。请修改标签或模板。',
}

export function useVault({ serverUrl, bearerToken }: Connection, connected: boolean) {
  const [data, setData] = useState<Data>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<{ controller: AbortController; api: VaultApi; busy: boolean }>(null)

  function failure(error: unknown) {
    const code = error instanceof GatewayError ? error.code : undefined
    if (code === 'vault_locked' || code === 'vault_unconfigured') {
      const status: Status['status'] = code === 'vault_locked' ? 'locked' : 'unconfigured'
      setData((prior) => ({ status: { status, epoch: prior?.status.epoch ?? 1, records: [] } }))
    } else {
      setError(code && Object.hasOwn(messages, code) ? messages[code]! : '保险库请求失败，请检查输入后重试。')
    }
  }

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal).vault
    const current = { controller, api, busy: true }
    lifetime.current = current
    setData(undefined)
    setError('')
    setBusy(true)
    void readVault(api).then((next) => {
      if (!controller.signal.aborted) setData(next)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) failure(error)
    }).finally(() => {
      current.busy = false
      if (!controller.signal.aborted) setBusy(false)
    })
    return () => { controller.abort(); lifetime.current = null }
  }, [serverUrl, bearerToken, connected])

  async function run(action?: (api: VaultApi) => Promise<unknown>) {
    const current = lifetime.current
    if (!current || current.busy) return false
    current.busy = true
    setBusy(true)
    setError('')
    try {
      await action?.(current.api)
      const updated = await readVault(current.api)
      if (current.controller.signal.aborted) return false
      setData(updated)
      return true
    } catch (error) {
      if (!current.controller.signal.aborted) failure(error)
      return false
    } finally {
      current.busy = false
      if (!current.controller.signal.aborted) setBusy(false)
    }
  }

  return { data, error, busy, run }
}

export type VaultModel = ReturnType<typeof useVault>
