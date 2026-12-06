import { useEffect, useState } from 'react'
import { inCapacitor } from './platform.ts'

export function getStaticAppVersion() {
  return typeof __HACHIMI_APP_VERSION__ === 'string' && __HACHIMI_APP_VERSION__
    ? __HACHIMI_APP_VERSION__
    : '0.1.0'
}

export function useAppVersion() {
  const [version, setVersion] = useState(getStaticAppVersion)

  useEffect(() => {
    if (!inCapacitor()) return
    let cancelled = false
    void import('@capacitor/app')
      .then(({ App }) => App.getInfo())
      .then((info) => {
        if (!cancelled && typeof info.version === 'string' && info.version.trim()) {
          setVersion(info.version.trim())
        }
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [])

  return version
}
