import { openExternalUrl } from './external-url.ts'
import { desktopRuntime } from './desktop-runtime.ts'
import { inCapacitor, isIos } from './platform.ts'

export function prepareOAuthWindow() {
  const desktop = desktopRuntime()
  if (desktop.isDesktop || (inCapacitor() && isIos())) return {
    async open(url: string) {
      if (!/^https:\/\//iu.test(url)) return false
      await openExternalUrl(url, desktop)
      return true
    },
    close() {},
  }
  const popup = globalThis.open('about:blank', '_blank')
  if (popup) popup.opener = null
  return {
    async open(url: string) {
      if (!popup || popup.closed) return false
      const link = popup.document.createElement('a')
      link.href = url
      link.rel = 'noreferrer'
      popup.document.body.append(link)
      link.click()
      return true
    },
    close() { popup?.close() },
  }
}
