import { useCallback, useEffect, useRef, useState } from 'react'
import type { Connection } from '../storage.ts'
import type { AppsApi } from './apps-api.ts'
import { clearComposioCatalog, useComposioCatalog } from './use-composio-catalog.ts'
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
const accountCache = new Map<string, Data>()

const read = (api: AppsApi) => api.composio()

export function useApps({ serverUrl, bearerToken }: Connection, connected: boolean, revision: number) {
  const identity = JSON.stringify([serverUrl, bearerToken])
  const [state, setState] = useState<{ identity: string; data: Data }>()
  const [validated, setValidated] = useState('')
  const data = connected ? (state?.identity === identity ? state.data : accountCache.get(identity)) : undefined
  const setData = useCallback((value: Data | undefined) => {
    if (value) { accountCache.set(identity, value); setState({ identity, data: value }) }
    else { accountCache.delete(identity); setState(undefined) }
  }, [identity])
  const [error, setError] = useState('')
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const securityVersion = useRef(0)
  const loadedRevision = useRef(revision)
  const lifetime = useRef<{ controller: AbortController; api: AppsApi }>(null)

  const failure = useCallback((error: unknown) => {
    const code = error instanceof GatewayError ? error.code : undefined
    if (code === 'vault_locked' || (error instanceof GatewayError && error.status === 401)) {
      securityVersion.current += 1
      setData(undefined)
      clearComposioCatalog(identity)
    }
    setLocked(code === 'vault_locked')
    setError(code === 'vault_locked' ? '' : code && Object.hasOwn(messages, code) ? messages[code]! : '应用请求失败，请检查输入后重试。')
  }, [identity, setData])

  const catalog = useComposioCatalog({ serverUrl, bearerToken }, connected && !locked && data?.managedBroker === true, catalogRevision, failure)

  useEffect(() => {
    if (!connected) { setData(undefined); clearComposioCatalog(identity); setValidated(''); return }
    const controller = new AbortController()
    setError('')
    setLocked(false)
    setValidated('')
    setBusy(true)
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal).apps
    const version = securityVersion.current
    lifetime.current = { controller, api }
    active.current = true
    void read(api).then((next) => {
      if (!controller.signal.aborted && securityVersion.current === version) setData(next)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && securityVersion.current === version) failure(error)
    }).finally(() => {
      if (!controller.signal.aborted) {
        active.current = false
        setBusy(false)
        setValidated(identity)
      }
    })
    return () => { controller.abort(); lifetime.current = null; active.current = false }
  }, [serverUrl, bearerToken, connected, failure, identity, setData])

  const run = useCallback(async <T,>(action: (api: AppsApi) => Promise<T>, refresh = true): Promise<{ value: T } | undefined> => {
    const current = lifetime.current
    if (active.current || !current) return
    const { api, controller } = current
    const version = securityVersion.current
    active.current = true
    setBusy(true)
    setError('')
    try {
      const value = await action(api)
      const next = refresh ? await read(api) : undefined
      if (controller.signal.aborted || securityVersion.current !== version) return
      if (next) setData(next)
      setLocked(false)
      return { value }
    } catch (error) {
      if (!controller.signal.aborted && securityVersion.current === version) {
        let denied = error instanceof GatewayError && (error.code === 'vault_locked' || error.status === 401)
        if (denied) failure(error)
        if (refresh && !denied) {
          const next = await read(api).catch((readError: unknown) => {
            if (readError instanceof GatewayError && (readError.code === 'vault_locked' || readError.status === 401)) {
              denied = true
              if (!controller.signal.aborted) failure(readError)
            }
          })
          if (!controller.signal.aborted && securityVersion.current === version && next) setData(next)
        }
        if (!denied && !controller.signal.aborted) failure(error)
      }
    } finally {
      if (!controller.signal.aborted) {
        active.current = false
        setBusy(false)
      }
    }
  }, [failure, setData])

  const reload = useCallback(async () => {
    const result = await run((api) => api.composio({ refresh: true }), false)
    if (result) setData(result.value)
  }, [run, setData])

  useEffect(() => {
    if (!connected || busy || active.current || loadedRevision.current === revision) return
    loadedRevision.current = revision
    void run(read, false).then((result) => { if (result) setData(result.value) })
  }, [connected, busy, revision, run, setData])

  function refresh() {
    setCatalogRevision((value) => value + 1)
    return reload()
  }

  return { data, error, busy: busy || (connected && validated !== identity), locked, run, reload: refresh, catalog }
}

export type AppsModel = ReturnType<typeof useApps>
