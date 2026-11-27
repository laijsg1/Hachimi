type NativeWindow = typeof globalThis & {
  Capacitor?: { isNativePlatform?: () => boolean }
  isTauri?: boolean
}

const platform = globalThis as NativeWindow

export function inCapacitor() {
  return platform.Capacitor?.isNativePlatform?.() === true
}

export function inTauri() {
  return platform.isTauri === true
}

export function pairingDeviceName(isDesktop: boolean) {
  if (isDesktop) return 'Mac 桌面端'
  return inCapacitor() || /\biPhone\b/u.test(globalThis.navigator?.userAgent ?? '') ? 'iPhone' : '浏览器'
}
