import { useCallback, useEffect, useRef, useState } from 'react'
import type { Connection } from '../storage.ts'
import type { AppsApi } from './apps-api.ts'
import { useComposioCatalog } from './use-composio-catalog.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'

const messages: Readonly<Record<string, string>> = {
  apps_tool_write_approval_required: '此工具的写入操作必须经过审批。',
  apps_oauth_callback_invalid: '回调地址无效、已用过或已过期。向应用重新发起授权。',
  apps_oauth_redirect_unconfigured: '网关尚未配置 OAuth 回调地址。',
  apps_composio_broker_failed: 'Composio 服务暂不可用，请重试。',
  apps_composio_installation_rejected: 'Composio 连接已失效，请刷新后重连。',
  apps_composio_upstream_failed: 'Composio 请求失败，请检查项目密钥、账号与工具包。',
  apps_connection_changed: '连接已变化，请刷新后重试。',
  broker_tool_budget_exceeded: '已超过 工具定义字节预算。请先取消部分授权。',
  vault_unconfigured: '网关尚未配置保险库密钥。',
}

type Data = Awaited<ReturnType<AppsApi['composio']>>

const read = (api: AppsApi) => api.composio()

export function useApps({ serverUrl, bearerToken }: Connection, connected: boolean, revision: number) {
  const [data, setData] = useState<Data>()
  const [error, setError] = useState('')
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const loadedRevision = useRef(revision)
  const lifetime = useRef<{ controller: AbortController; api: AppsApi }>(null)

  const catalog = useComposioCatalog({ serverUrl, bearerToken }, connected && !locked && data?.managedBroker === true, catalogRevision)

  const failure = useCallback((error: unknown) => {
    const code = error instanceof GatewayError ? error.code : undefined
    setLocked(code === 'vault_locked')
    setError(code === 'vault_locked' ? '' : code && Object.hasOwn(messages, code) ? messages[code]! : '应用请求失败，请检查输入后重试。')
  }, [])

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    setData(undefined)
    setError('')
    setLocked(false)
    setBusy(true)
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal).apps
    lifetime.current = { controller, api }
    active.current = true
    void read(api).then((next) => {
      if (!controller.signal.aborted) setData(next)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) failure(error)
    }).finally(() => {
      if (!controller.signal.aborted) {
        active.current = false
        setBusy(false)
      }
    })
    return () => { controller.abort(); lifetime.current = null; active.current = false }
  }, [serverUrl, bearerToken, connected, failure])

  const run = useCallback(async <T,>(action: (api: AppsApi) => Promise<T>, refresh = true): Promise<{ value: T } | undefined> => {
    const current = lifetime.current
    if (active.current || !current) return
    const { api, controller } = current
    active.current = true
    setBusy(true)
    setError('')
    try {
      const value = await action(api)
      const next = refresh ? await read(api) : undefined
      if (controller.signal.aborted) return
      if (next) setData(next)
      setLocked(false)
      return { value }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (refresh) {
          const next = await read(api).catch(() => undefined)
          if (!controller.signal.aborted && next) setData(next)
        }
        if (!controller.signal.aborted) failure(error)
      }
    } finally {
      if (!controller.signal.aborted) {
        active.current = false
        setBusy(false)
      }
    }
  }, [failure])

  const reload = useCallback(async () => {
    const result = await run(read, false)
    if (result) setData(result.value)
  }, [run])

  useEffect(() => {
    if (!connected || busy || active.current || loadedRevision.current === revision) return
    loadedRevision.current = revision
    void reload()
  }, [connected, busy, revision, reload])

  function refresh() {
    setCatalogRevision((value) => value + 1)
    return reload()
  }

  return { data, error, busy, locked, run, reload: refresh, catalog }
}

export type AppsModel = ReturnType<typeof useApps>
