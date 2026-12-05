/** Validates cross-site Origin headers in local gateway mode (allows null, Tauri, Capacitor, loopback, and same-Host). */
export function isAllowedLocalOrigin(originHeader: string | string[] | undefined, hostHeader: string | undefined): boolean {
  if (originHeader === undefined) return true
  if (Array.isArray(originHeader)) {
    if (originHeader.length !== 1) return false
    return isAllowedLocalOrigin(originHeader[0], hostHeader)
  }
  const trimmed = originHeader.trim()
  if (!trimmed) return false
  if (trimmed === 'null') return true

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }

  const protocol = parsed.protocol
  const hostname = parsed.hostname.toLowerCase()

  if (protocol === 'tauri:' && hostname === 'localhost') return true
  if ((protocol === 'http:' || protocol === 'https:') && hostname === 'tauri.localhost') return true
  if (protocol === 'capacitor:' && hostname === 'localhost') return true

  if (protocol === 'http:' || protocol === 'https:') {
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]') {
      return true
    }
    if (hostHeader) {
      try {
        const expected = new URL(`${protocol}//${hostHeader}`)
        if (expected.host.toLowerCase() === parsed.host.toLowerCase()) return true
      } catch {
        return false
      }
    }
  }

  return false
}
