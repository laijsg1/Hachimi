import { t } from '../i18n/index.ts'

type NativeWindow = typeof globalThis & {
  Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string }
  isTauri?: boolean
}

const platform = globalThis as NativeWindow

export function inCapacitor() {
  return platform.Capacitor?.isNativePlatform?.() === true
}

export function inTauri() {
  return platform.isTauri === true
}

export function isIos() {
  const navigator = globalThis.navigator
  return platform.Capacitor?.getPlatform?.() === 'ios' || /\b(?:iPhone|iPad|iPod)\b/u.test(navigator?.userAgent ?? '')
    || (navigator?.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

export function isMobilePairing() {
  return isIos() || globalThis.matchMedia?.('(max-width: 600px)').matches === true
}

export function pairingDeviceName(isDesktop: boolean) {
  if (isDesktop) return t('pairing.deviceName.macDesktop')
  return isIos() ? 'iPhone' : t('pairing.deviceName.currentDevice')
}
