import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

const googleOrigin = 'https://accounts.google.com'
const googlePath = '/o/oauth2/auth'
const callbackOrigin = 'https://antigravity.google'
const callbackPath = '/oauth-callback'
const maxOutputBytes = 32 * 1024

function googleAuthorization(value: string) {
  if (value.length > 4096) return
  const url = URL.parse(value)
  if (url?.origin === googleOrigin && url.pathname === googlePath && !url.username && !url.password && !url.hash
    && url.searchParams.getAll('redirect_uri').length === 1
    && url.searchParams.get('redirect_uri') === callbackOrigin + callbackPath
    && url.searchParams.getAll('state').length <= 1) return url.href
}

export function scanAuthorizationUrl(stdout: Readable, stderr: Readable, found: (url: string) => void, exceeded: () => void) {
  let bytes = 0
  let stopped = false
  const cleanups: (() => void)[] = []
  function stop() {
    stopped = true
    for (const clean of cleanups) clean()
  }

  for (const stream of [stdout, stderr]) {
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    function scan(allowUnterminated: boolean) {
      for (const match of buffer.matchAll(/https:\/\/[^\s<>"']+/gu)) {
        if (!allowUnterminated && match.index + match[0].length === buffer.length) break
        const url = googleAuthorization(match[0])
        if (url) {
          stop()
          found(url)
          return
        }
      }
    }
    function read(chunk: Buffer) {
      clearTimeout(timer)
      bytes += chunk.length
      if (bytes > maxOutputBytes) {
        stop()
        exceeded()
        return
      }
      buffer += decoder.write(chunk)
      scan(false)
      if (!stopped) timer = setTimeout(() => scan(true), 200).unref()
    }
    stream.on('data', read)
    cleanups.push(() => {
      clearTimeout(timer)
      stream.off('data', read)
      buffer = ''
    })
  }
  stdout.resume()
  stderr.resume()
  return stop
}

export function validLoginCode(value: string, authorizationUrl: string) {
  if (!value.trim() || value.length > 2048 || /[\r\n\0]/u.test(value)) return false
  const url = URL.parse(value)
  if (!url) return !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(value.trim())
  if (url.origin !== callbackOrigin || url.pathname !== callbackPath || url.username || url.password || url.hash
    || url.searchParams.getAll('code').length !== 1 || !url.searchParams.get('code') || url.searchParams.getAll('state').length > 1) return false
  const state = new URL(authorizationUrl).searchParams.get('state')
  return state === null || state === url.searchParams.get('state')
}
