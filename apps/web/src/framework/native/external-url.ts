import { registerPlugin } from '@capacitor/core'
import { t } from '../i18n/index.ts'
import { desktopRuntime } from './desktop-runtime.ts'
import { inCapacitor, isIos } from './platform.ts'

const browser = registerPlugin<{ open(options: { url: string }): Promise<void> }>('HachimiBrowser')

export function isExternalUrl(value?: string) {
  return /^(?:https?:\/\/|mailto:)/iu.test(value ?? '')
}

export async function openExternalUrl(value: string, desktop = desktopRuntime()) {
  if (!isExternalUrl(value) || /[\s\p{Cc}\\]/u.test(value)) throw new Error(t('errors.invalidExternalUrl'))
  const url = new URL(value)
  if (url.protocol === 'mailto:' ? !url.pathname : !url.hostname || url.username || url.password) {
    throw new Error(t('errors.invalidExternalUrl'))
  }
  if (desktop.isDesktop) await desktop.openExternalUrl(url.href)
  else if (inCapacitor() && isIos()) await browser.open({ url: url.href })
  else window.open(url.href, '_blank', 'noopener,noreferrer')
}
