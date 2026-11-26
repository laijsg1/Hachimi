import { App } from '@capacitor/app'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { Keyboard } from '@capacitor/keyboard'
import { Network } from '@capacitor/network'
import { Preferences } from '@capacitor/preferences'
import { PushNotifications } from '@capacitor/push-notifications'
import { setNativeKeyboardHeight } from '../components/viewport.ts'
import { gatewayOrigin } from '../storage.ts'
import type { Connection } from '../storage.ts'
import { createGatewayApi } from '../sync/gateway-api.ts'
import { nativeAppState, setNativeAppState, wakeNativeConnection } from './app-lifecycle.ts'
import { startCapacitorBridge } from './capacitor-bridge.ts'

export function connectCapacitor(store: {
  subscribe: (listener: () => void) => () => void
  snapshot: () => { preferences: Connection }
  select: (id: string) => void
}) {
  if (!Capacitor.isNativePlatform()) return
  const launch = registerPlugin<{ takeLaunchNotification: () => Promise<unknown> }>('HachimiKeychain')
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
      await PushNotifications.addListener('pushNotificationActionPerformed', listener)
      const cold = await launch.takeLaunchNotification()
      if (typeof cold !== 'object' || cold === null || !('notification' in cold)) return
      const { notification } = cold
      if (typeof notification !== 'object' || notification === null || !('id' in notification)
        || typeof notification.id !== 'string' || !('data' in notification)) return
      listener({ actionId: 'tap', notification: { id: notification.id, data: notification.data } })
    },
    token: (listener) => PushNotifications.addListener('registration', ({ value }) => listener(value)),
    async register() {
      const { receive } = await PushNotifications.checkPermissions()
      if (receive === 'prompt' || receive === 'prompt-with-rationale') {
        if ((await PushNotifications.requestPermissions()).receive === 'granted') await PushNotifications.register()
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
    route: store.select,
  })
  let previous: string | undefined
  function update() {
    const { serverUrl, bearerToken } = store.snapshot().preferences
    const config = JSON.stringify([serverUrl, bearerToken])
    if (previous === config) return
    previous = config
    try {
      const origin = gatewayOrigin(serverUrl)
      const api = createGatewayApi(origin, bearerToken, new AbortController().signal)
      void bridge?.setGateway(bearerToken ? { origin, ...api } : undefined)
    } catch {
      void bridge?.setGateway(undefined)
    }
  }
  store.subscribe(update)
  update()
}
