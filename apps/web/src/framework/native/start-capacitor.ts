import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { Keyboard } from '@capacitor/keyboard'
import { Network } from '@capacitor/network'
import { Preferences } from '@capacitor/preferences'
import { PushNotifications } from '@capacitor/push-notifications'
import { registerNativeAccessoryBarHandler, setNativeKeyboardHeight } from '../components/viewport.ts'
import { getResolvedLocale, subscribeI18n } from '../i18n/index.ts'
import { gatewayOrigin } from '../storage.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi } from '../sync/gateway-api.ts'
import { nativeAppState, setNativeAppState, wakeNativeConnection } from './app-lifecycle.ts'
import { startCapacitorBridge } from './capacitor-bridge.ts'
import type { NotificationAction, PushRoute } from './capacitor-bridge.ts'
import { takeLaunchNotification } from './credentials.ts'

export function connectCapacitor(store: {
  subscribe: (listener: () => void) => () => void
  snapshot: () => { connection: ScopedConnection }
  routePush: (route: PushRoute) => void
}) {
  if (!Capacitor.isNativePlatform()) return
  registerNativeAccessoryBarHandler((isVisible) => {
    void Keyboard.setAccessoryBarVisible({ isVisible }).catch(() => undefined)
  })
  const bridge = startCapacitorBridge({
    isNativePlatform: Capacitor.isNativePlatform,
    async appState(listener) {
      await App.addListener('appStateChange', ({ isActive }) => listener(isActive))
      const { isActive } = await App.getState()
      if (nativeAppState() === undefined) listener(isActive)
    },
    network: (listener) => Network.addListener('networkStatusChange', ({ connected }) => listener(connected)),
    keyboard: (listener) => Promise.all([
      Keyboard.addListener('keyboardWillShow', ({ keyboardHeight }) => listener(keyboardHeight)),
      Keyboard.addListener('keyboardWillHide', () => listener(0)),
    ]),
    async notification(listener) {
      let ready = false
      const warm: NotificationAction[] = []
      await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
        if (ready) listener(action)
        else warm.push(action)
      })
      const cold = await takeLaunchNotification().catch(() => undefined)
      if (typeof cold === 'object' && cold !== null && 'notification' in cold) {
        const { notification } = cold
        if (typeof notification === 'object' && notification !== null && 'id' in notification
          && typeof notification.id === 'string' && 'data' in notification) {
          listener({ actionId: 'tap', notification: { id: notification.id, data: notification.data } })
        }
      }
      ready = true
      warm.splice(0).forEach(listener)
    },
    token: (listener) => PushNotifications.addListener('registration', ({ value }) => listener(value)),
    async register(shouldContinue = () => true) {
      const { receive } = await PushNotifications.checkPermissions()
      if (!shouldContinue()) return
      if (receive === 'prompt' || receive === 'prompt-with-rationale') {
        const permission = await PushNotifications.requestPermissions()
        if (!shouldContinue() || permission.receive !== 'granted') return
        await PushNotifications.register()
      } else if (receive === 'granted') {
        await PushNotifications.register()
      }
    },
    async loadToken(origin) {
      return (await Preferences.get({ key: 'push-token:' + origin })).value
    },
    async saveToken(origin, value) {
      await Preferences.set({ key: 'push-token:' + origin, value })
    },
  }, {
    appState: setNativeAppState,
    wake: wakeNativeConnection,
    keyboard: setNativeKeyboardHeight,
    route: store.routePush,
  })
  let previous: ScopedConnection | undefined
  function update() {
    const current = store.snapshot().connection
    if (previous === current) return
    previous = current
    try {
      const { serverUrl, bearerToken, signal, onUnauthorized } = current
      const origin = gatewayOrigin(serverUrl)
      const api = createGatewayApi(origin, bearerToken, signal ?? new AbortController().signal, onUnauthorized)
      void bridge?.setGateway(bearerToken ? { origin, ...api } : undefined)
    } catch {
      void bridge?.setGateway(undefined)
    }
  }
  let lastLocale = getResolvedLocale()
  subscribeI18n(() => {
    const next = getResolvedLocale()
    if (next !== lastLocale) {
      lastLocale = next
      void bridge?.refreshLocale()
    }
  })
  store.subscribe(update)
  update()
  return bridge
}
