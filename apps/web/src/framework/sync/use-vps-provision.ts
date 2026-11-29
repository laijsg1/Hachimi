import { useEffect, useState, useSyncExternalStore } from 'react'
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
  const provisioning = Boolean(useSyncExternalStore(subscribe, readProvision).stage)
  const [provisionAvailable, setProvisionAvailable] = useState(isDesktop)

  useEffect(() => {
    if (!canPair || mobile || isDesktop) return
    const controller = new AbortController()
    void localVpsProvisionAvailable(controller.signal).then((available) => {
      if (!controller.signal.aborted) setProvisionAvailable(available)
    })
    return () => controller.abort()
  }, [canPair, isDesktop, mobile])

  return { mobile, provisionAvailable: provisionAvailable || provisioning }
}

type ProvisionState = { feedback: string; stage: keyof typeof stages | null }
let provision: ProvisionState = { feedback: '', stage: null }
const listeners = new Set<() => void>()

function readProvision() { return provision }

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function update(update: Partial<ProvisionState>) {
  provision = { ...provision, ...update }
  for (const listener of listeners) listener()
}

export function useVpsProvision(pair: (bundle: string) => Promise<string | null>) {
  const { stage, feedback } = useSyncExternalStore(subscribe, readProvision)

  async function submit(input: VpsProvisionRequest) {
    if (provision.stage) return
    update({ stage: 'connecting', feedback: '' })
    try {
      const bundle = await provisionVps(input, (stage) => update({ stage }), new AbortController().signal)
      update({ stage: 'redeeming' })
      update({ feedback: await pair(bundle) ?? '' })
    } catch (error) {
      update({ feedback: error instanceof Error ? error.message : 'VPS 配置失败' })
    } finally { update({ stage: null }) }
  }

  return { feedback, setFeedback: (feedback: string) => update({ feedback }), stage: stage ? stages[stage] : null, submit }
}
