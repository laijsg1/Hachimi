import { randomUUID } from 'node:crypto'
import { outboundUrl } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { BrokerError } from './broker-http.ts'
import { mcpReply } from './mcp-rpc.ts'
import type { BeforeConnectorSend, McpReply, McpRequest } from './mcp-rpc.ts'

function failed() { return new BrokerError(502, 'apps_mcp_upstream_failed') }

export async function legacySse(outbound: OutboundHttp, endpoint: string, beforeSend: BeforeConnectorSend, parent?: AbortSignal) {
  const lifetime = new AbortController()
  const signal = parent ? AbortSignal.any([lifetime.signal, parent]) : lifetime.signal
  const postEndpoint = Promise.withResolvers<string>()
  let pending: { id: string; resolve: (value: McpReply) => void } | undefined
  let closed = false
  function stop() {
    closed = true
    lifetime.abort()
    postEndpoint.reject(failed())
    pending?.resolve(undefined)
  }
  const stream = outbound(endpoint, {
    method: 'GET', headers: { accept: 'text/event-stream' }, signal, beforeSend: () => beforeSend(false),
    onEvent(event) {
      if (event.type === 'endpoint') {
        try {
          const url = outboundUrl(new URL(event.data, endpoint).href)
          if (url.origin !== new URL(endpoint).origin) throw failed()
          postEndpoint.resolve(url.href)
        } catch {
          stop()
        }
      } else if (event.type === 'message' && pending) {
        const reply = mcpReply(event.data, pending.id)
        if (reply) pending.resolve(reply)
      }
      return false
    },
  })
  void stream.then(stop, stop)
  const url = await postEndpoint.promise

  const request: McpRequest = async (method, params, notification = false, authorizeCall = false) => {
    if (closed || signal.aborted) throw failed()
    const id = notification ? undefined : randomUUID()
    const reply = Promise.withResolvers<McpReply>()
    if (id) pending = { id, resolve: reply.resolve }
    try {
      const response = await outbound(url, {
        method: 'POST', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        beforeSend: () => beforeSend(authorizeCall),
      })
      if (response.status !== 202 && response.status !== 204) throw failed()
      if (!id) return
      const result = await reply.promise
      if (!result?.ok) throw failed()
      return result.result
    } finally {
      pending = undefined
    }
  }
  return { request, close: stop }
}
