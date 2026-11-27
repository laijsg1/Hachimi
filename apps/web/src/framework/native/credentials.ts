import { inCapacitor, inTauri } from './platform.ts'

type Keychain = {
  readBearer: () => Promise<{ value: string | null }>
  writeBearer: (input: { value: string }) => Promise<void>
  readRemoteProfile: () => Promise<{ value: string | null }>
  writeRemoteProfile: (input: { value: string }) => Promise<void>
}

function capacitorKeychain() {
  return import('@capacitor/core').then(({ registerPlugin }) => registerPlugin<Keychain>('HachimiKeychain'))
}

export function nativeProfileCredentials() {
  if (!inCapacitor()) return
  const keychain = capacitorKeychain()
  return {
    read: async () => (await (await keychain).readRemoteProfile()).value,
    write: async (value: string) => (await keychain).writeRemoteProfile({ value }),
  }
}

export function nativeCredentials() {
  if (inCapacitor()) {
    const keychain = capacitorKeychain()
    return {
      readBearer: async () => (await (await keychain).readBearer()).value,
      writeBearer: async (value: string) => (await keychain).writeBearer({ value }),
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
