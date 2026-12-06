import type { CapacitorConfig } from '@capacitor/cli'
import { KeyboardResize } from '@capacitor/keyboard'

const config: CapacitorConfig = {
  appId: 'com.hachimiagent.app',
  appName: 'Hachimi',
  webDir: 'dist',
  loggingBehavior: 'none',
  ios: { contentInset: 'never' },
  plugins: {
    Keyboard: { resize: KeyboardResize.None },
    PushNotifications: { presentationOptions: ['badge', 'list'] },
  },
}

export default config
