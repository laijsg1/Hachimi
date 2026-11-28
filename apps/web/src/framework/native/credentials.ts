import { inCapacitor, inTauri } from './platform.ts'

type Keychain = {
  takeLaunchNotification: () => Promise<unknown>
  readBearer: () => Promise<{ value: string | null }>
  writeBearer: (input: { value: string }) => Promise<void>
  readRemoteProfile: () => Promise<{ value: string | null }>
  writeRemoteProfile: (input: { value: string }) => Promise<void>
}

let keychain: Promise<{ plugin: Keychain }> | undefined

function capacitorKeychain() {
  return keychain ??= import('@capacitor/core').then(({ registerPlugin }) => ({
    plugin: registerPlugin<Keychain>('HachimiKeychain'),
  }))
}

export async function takeLaunchNotification() {
  const { plugin } = await capacitorKeychain()
  return plugin.takeLaunchNotification()
}

export function nativeProfileCredentials() {
  if (!inCapacitor()) return
  const keychain = capacitorKeychain()
  return {
    read: async () => (await (await keychain).plugin.readRemoteProfile()).value,
    write: async (value: string) => (await keychain).plugin.writeRemoteProfile({ value }),
  }
}

export function nativeCredentials() {
  if (inCapacitor()) {
    const keychain = capacitorKeychain()
    return {
      readBearer: async () => (await (await keychain).plugin.readBearer()).value,
      writeBearer: async (value: string) => (await keychain).plugin.writeBearer({ value }),
    }
  }
  if (inTauri()) {
    const core = import('@tauri-apps/api/core')
    return {
      readBearer: async () => (await core).invoke<string | null>('read_bearer'),
      writeBearer: async (value: string) => (await core).invoke<void>('write_bearer', { value }),
    }
  }
}
