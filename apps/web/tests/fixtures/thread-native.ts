import type { Page } from '@playwright/test'

type Notification = { id: string; data: unknown }

export async function mockThreadNative(page: Page, cold?: Notification) {
  await page.addInitScript((launch) => {
    const listeners = new Map<string, (value: unknown) => void>()
    const methods = (names: string[]) => names.map((name) => ({ name, rtype: 'promise' }))
    const host = globalThis as typeof globalThis & { Capacitor: object; webkit: object }
    host.webkit ??= { messageHandlers: { bridge: {} } }
    host.Capacitor = {
      isNativePlatform: () => true,
      PluginHeaders: [
        { name: 'HachimiKeychain', methods: methods(['readBearer', 'readRemoteProfile', 'writeRemoteProfile', 'takeLaunchNotification']) },
        { name: 'Preferences', methods: methods(['get', 'set', 'remove']) },
        { name: 'App', methods: [{ name: 'addListener' }, ...methods(['getState'])] },
        { name: 'Keyboard', methods: [{ name: 'addListener' }] },
        { name: 'Network', methods: [{ name: 'addListener' }] },
        { name: 'PushNotifications', methods: [{ name: 'addListener' }, ...methods(['checkPermissions'])] },
      ],
      async nativePromise(plugin: string, method: string, data?: { key?: string; value?: string }) {
        if (plugin === 'Preferences') {
          const storageKey = 'preferences-fixture:' + (data?.key ?? '')
          switch (method) {
            case 'get': return { value: sessionStorage.getItem(storageKey) }
            case 'set': sessionStorage.setItem(storageKey, data?.value ?? ''); return
            case 'remove': sessionStorage.removeItem(storageKey); return
          }
        }
        switch (method) {
          case 'getState': return { isActive: true }
          case 'checkPermissions': return { receive: 'denied' }
          case 'readBearer': return { value: null }
          case 'readRemoteProfile': return { value: sessionStorage.getItem('pairing-fixture') }
          case 'writeRemoteProfile': sessionStorage.setItem('pairing-fixture', data?.value ?? ''); return
          case 'takeLaunchNotification':
            if (launch && sessionStorage.getItem('pairing-fixture')) return { notification: launch }
        }
      },
      nativeCallback(_plugin: string, _method: string, { eventName }: { eventName: string }, listener: (value: unknown) => void) {
        listeners.set(eventName, listener)
        return eventName
      },
    }
    window.addEventListener('test-native-tap', (event) => {
      if (event instanceof CustomEvent) listeners.get('pushNotificationActionPerformed')?.({ actionId: 'tap', notification: event.detail })
    })
    window.addEventListener('test-native-keyboard', (event) => {
      if (event instanceof CustomEvent) listeners.get(event.detail ? 'keyboardWillShow' : 'keyboardWillHide')
        ?.({ keyboardHeight: event.detail })
    })
  }, cold)
}

export function tapNotification(page: Page, notification: Notification) {
  return page.evaluate((detail) => window.dispatchEvent(new CustomEvent('test-native-tap', { detail })), notification)
}
