import { useEffect, useState, useSyncExternalStore } from 'react'
import type { VpsProvisionRequest, VpsProvisionStage } from '@hachimi/protocol'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { isMobilePairing } from '../native/platform.ts'
import { localVpsProvisionAvailable, provisionVps } from './vps-provision-api.ts'

export type ProvisionStageKey = VpsProvisionStage | 'redeeming'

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

type FeedbackValue = { key: MessageKey } | { raw: string } | null
type ProvisionState = { feedback: FeedbackValue; stage: ProvisionStageKey | null }
let provision: ProvisionState = { feedback: null, stage: null }
const listeners = new Set<() => void>()

function readProvision() { return provision }

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function update(patch: Partial<ProvisionState>) {
  provision = { ...provision, ...patch }
  for (const listener of listeners) listener()
}

export function useVpsProvision(pair: (bundle: string) => Promise<string | null>) {
  const { t } = useI18n()
  const { stage, feedback } = useSyncExternalStore(subscribe, readProvision)

  async function submit(input: VpsProvisionRequest) {
    if (provision.stage) return
    update({ stage: 'connecting', feedback: null })
    try {
      const bundle = await provisionVps(input, (nextStage) => update({ stage: nextStage }), new AbortController().signal)
      update({ stage: 'redeeming' })
      const pairFeedback = await pair(bundle)
      update({ feedback: pairFeedback ? { raw: pairFeedback } : null })
    } catch (error) {
      update({
        feedback: error instanceof Error && error.message
          ? { raw: error.message }
          : { key: 'pairing.vps.error.failed' },
      })
    } finally { update({ stage: null }) }
  }

  return {
    feedback: feedback ? ('key' in feedback ? t(feedback.key) : feedback.raw) : '',
    setFeedback: (value: string) => update({ feedback: value ? { raw: value } : null }),
    setFeedbackKey: (key: MessageKey | null) => update({ feedback: key ? { key } : null }),
    stage,
    submit,
  }
}
