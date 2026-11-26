import { inCapacitor, inTauri } from './platform.ts'

type Keychain = {
  readBearer: () => Promise<{ value: string | null }>
  writeBearer: (input: { value: string }) => Promise<void>
}

export function nativeCredentials() {
  if (inCapacitor()) {
    const keychain = import('@capacitor/core').then(({ registerPlugin }) => registerPlugin<Keychain>('HachimiKeychain'))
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
