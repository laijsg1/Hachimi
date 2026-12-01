import { useEffect, useState } from 'react'
import type { ComposioToolkit } from '@hachimi/protocol'
import type { Connection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'

type Result = {
  serverUrl: string
  bearerToken: string
  query: string
  revision: number
  toolkits: ComposioToolkit[]
  failed: boolean
}

export function useComposioCatalog({ serverUrl, bearerToken }: Connection, enabled: boolean, revision: number) {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<Result>()
  const search = query.trim()

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal).apps
    const load = () => {
      void api.toolkits(search).then(({ toolkits }) => {
        if (!controller.signal.aborted) setResult({ serverUrl, bearerToken, query: search, revision, toolkits, failed: false })
      }).catch(() => {
        if (!controller.signal.aborted) setResult((prior) => ({
          serverUrl, bearerToken, query: search, revision, failed: true,
          toolkits: prior?.serverUrl === serverUrl && prior.bearerToken === bearerToken ? prior.toolkits : [],
        }))
      })
    }
    const timer = search ? setTimeout(load, 200) : undefined
    if (!search) load()
    return () => { clearTimeout(timer); controller.abort() }
  }, [serverUrl, bearerToken, enabled, search, revision])

  const current = enabled && result?.serverUrl === serverUrl && result.bearerToken === bearerToken ? result : undefined
  const pending = enabled && (current?.query !== search || current.revision !== revision)
  return { query, setQuery, pending, failed: !pending && Boolean(current?.failed), toolkits: current?.toolkits ?? [] }
}
