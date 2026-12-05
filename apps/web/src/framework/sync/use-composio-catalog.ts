import { useEffect, useRef, useState } from 'react'
import type { ComposioToolkit } from '@hachimi/protocol'
import type { Connection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'

type Result = {
  serverUrl: string
  bearerToken: string
  query: string
  revision: number
  generation: number
  toolkits: ComposioToolkit[]
  failed: boolean
}

const catalogCache = new Map<string, ComposioToolkit[]>()
const catalogGeneration = new Map<string, number>()

export function clearComposioCatalog(identity: string) {
  catalogCache.delete(identity)
  catalogGeneration.set(identity, (catalogGeneration.get(identity) ?? 0) + 1)
}

export function useComposioCatalog({ serverUrl, bearerToken }: Connection, enabled: boolean, revision: number, failure: (error: unknown) => void) {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<Result>()
  const loadedRevision = useRef(revision)
  const search = query.trim()
  const identity = JSON.stringify([serverUrl, bearerToken])

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal).apps
    const generation = catalogGeneration.get(identity) ?? 0
    const refresh = revision !== loadedRevision.current
    loadedRevision.current = revision
    const load = () => {
      void api.toolkits(search, { refresh }).then(({ toolkits }) => {
        if (!controller.signal.aborted && generation === (catalogGeneration.get(identity) ?? 0)) {
          if (!search) catalogCache.set(identity, toolkits)
          setResult({ serverUrl, bearerToken, query: search, revision, generation, toolkits, failed: false })
        }
      }).catch((error: unknown) => {
        if (error instanceof GatewayError && (error.status === 401 || error.code === 'vault_locked')) {
          if (!controller.signal.aborted) failure(error)
          return
        }
        if (!controller.signal.aborted && generation === (catalogGeneration.get(identity) ?? 0)) setResult((prior) => ({
          serverUrl, bearerToken, query: search, revision, generation, failed: true,
          toolkits: prior?.serverUrl === serverUrl && prior.bearerToken === bearerToken ? prior.toolkits : [],
        }))
      })
    }
    const timer = search ? setTimeout(load, 200) : undefined
    if (!search) load()
    return () => { clearTimeout(timer); controller.abort() }
  }, [serverUrl, bearerToken, enabled, search, revision, identity, failure])

  const current = enabled && result?.serverUrl === serverUrl && result.bearerToken === bearerToken
    && result.generation === (catalogGeneration.get(identity) ?? 0) ? result : undefined
  const cached = !search ? catalogCache.get(identity) : undefined
  const refreshing = Boolean(current && current.revision !== revision)
  const pending = enabled && (!cached || refreshing) && (current?.query !== search || current.revision !== revision)
  return { query, setQuery, pending, failed: !pending && Boolean(current?.failed), toolkits: current?.toolkits ?? cached ?? [] }
}
