export function parseAllowedOrigins(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const url = URL.parse(entry)
    if (!url || url.origin !== entry || !['https:', 'http:'].includes(url.protocol)) {
      throw new Error('invalid_cors_origin')
    }
    return url.origin
  }))
}
