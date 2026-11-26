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
