import { useEffect, useState } from 'react'
import type { ComposioToolkit } from '@hachimi/protocol'
import type { Connection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'

type Result = { query: string; toolkits: ComposioToolkit[] } | { query: string; failed: true }

export function useComposioCatalog({ serverUrl, bearerToken }: Connection, enabled: boolean, revision: number) {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<Result>()
  const search = query.trim()

  useEffect(() => {
    setResult(undefined)
    if (!enabled) return
    const controller = new AbortController()
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal).apps
    const load = () => {
      void api.toolkits(search).then(({ toolkits }) => {
        if (!controller.signal.aborted) setResult({ query: search, toolkits })
      }).catch(() => {
        if (!controller.signal.aborted) setResult({ query: search, failed: true })
      })
    }
    const timer = search ? setTimeout(load, 200) : undefined
    if (!search) load()
    return () => { clearTimeout(timer); controller.abort() }
  }, [serverUrl, bearerToken, enabled, search, revision])

  const current = enabled && result?.query === search ? result : undefined
  return { query, setQuery, pending: enabled && !current, failed: Boolean(current && 'failed' in current),
    toolkits: current && 'toolkits' in current ? current.toolkits : [] }
}
