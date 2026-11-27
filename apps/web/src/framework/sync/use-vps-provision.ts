import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { VpsProvisionRequest, VpsProvisionStage } from '@hachimi/protocol'
import { isMobilePairing } from '../native/platform.ts'
import { localVpsProvisionAvailable, provisionVps } from './vps-provision-api.ts'

const stages = {
  connecting: '正在连接 VPS',
  installing: '正在部署 Hachimi',
  pairing: '正在获取主设备配对码',
  redeeming: '正在配对并连接',
} satisfies Record<VpsProvisionStage | 'redeeming', string>

function subscribeViewport(update: () => void) {
  const viewport = globalThis.matchMedia?.('(max-width: 600px)')
  viewport?.addEventListener('change', update)
  return () => viewport?.removeEventListener('change', update)
}

export function usePairingOptions(isDesktop: boolean, canPair: boolean) {
  const mobileViewport = useSyncExternalStore(subscribeViewport, isMobilePairing, () => false)
  const mobile = !isDesktop && mobileViewport
  const [provisionAvailable, setProvisionAvailable] = useState(isDesktop)

  useEffect(() => {
    if (!canPair || mobile || isDesktop) return
    const controller = new AbortController()
    void localVpsProvisionAvailable(controller.signal).then((available) => {
      if (!controller.signal.aborted) setProvisionAvailable(available)
    })
    return () => controller.abort()
  }, [canPair, isDesktop, mobile])

  return { mobile, provisionAvailable }
}

export function useVpsProvision(pair: (bundle: string) => Promise<string | null>) {
  const [feedback, setFeedback] = useState('')
  const [currentStage, setStage] = useState<keyof typeof stages | null>(null)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  async function submit(input: VpsProvisionRequest) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    setFeedback('')
    setStage('connecting')
    try {
      const bundle = await provisionVps(input, (next) => {
        if (!signal.aborted) setStage(next)
      }, signal)
      if (signal.aborted) return
      setStage('redeeming')
      const failure = await pair(bundle)
      if (!signal.aborted) setFeedback(failure ?? '')
    } catch (error) {
      if (!signal.aborted) setFeedback(error instanceof Error ? error.message : 'VPS 配置失败')
    } finally {
      request.current = null
      if (!signal.aborted) setStage(null)
    }
  }

  return { feedback, setFeedback, stage: currentStage ? stages[currentStage] : null, submit }
}
