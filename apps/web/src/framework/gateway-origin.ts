const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function gatewayOrigin(serverUrl: string, sameOrigin = globalThis.location?.origin) {
  const url = new URL(serverUrl.trim() || sameOrigin || '')
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname)))) {
    throw new Error('远程网关必须使用 HTTPS')
  }
  return url.origin
}
