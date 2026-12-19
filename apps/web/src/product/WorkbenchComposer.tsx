import { useMemo, useRef, useState } from 'react'
import { CornerDownRight, Mic, Reply, Square, X } from 'lucide-react'
import type {
  MessageV2, ModelCapabilitiesResponse, ReplyToSummary, SessionConfig, SessionConfigPatch, TaskThreadItemQuote, TaskThreadModelConfig,
} from '@hachimi/protocol'
import { PillSelect } from '../framework/components/PillSelect.tsx'
import { DotComposerInput } from '../framework/components/DotComposerInput.tsx'
import { translateReplyPreviewText, useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { useLocalPreview } from '../framework/sync/use-attachments.ts'
import type { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import type { useVoiceSessionControls } from '../framework/voice/use-voice.ts'
import type { VoiceError } from '../framework/voice/voice-controller.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { itemKindLabelKeys } from './TaskThreadItemsPanel.tsx'

type Draft = ReturnType<typeof useAttachmentDraft>
type Voice = ReturnType<typeof useVoiceSessionControls>

const voiceMessageKeys: Record<VoiceError, MessageKey> = {
  permission: 'chat.voice.permission',
  'no-speech': 'chat.voice.noSpeech',
  aborted: 'chat.voice.aborted',
  network: 'chat.voice.network',
  'rate-limited': 'chat.voice.rateLimited',
  'quota-exceeded': 'chat.voice.quotaExceeded',
  'auth-failed': 'chat.voice.authFailed',
  unavailable: 'chat.voice.unavailable',
}

function voiceStatusKey(voice: Voice): MessageKey {
  if (voice.phase === 'finalizing') return 'chat.composer.voiceFinalizing'
  if (voice.phase === 'connecting') return 'chat.composer.voiceConnecting'
  if (voice.activeSource?.source === 'broker') return 'chat.composer.voiceListeningBroker'
  if (voice.activeSource?.source === 'custom' && voice.activeSource.provider === 'openai') {
    return 'chat.composer.voiceListeningOpenAI'
  }
  if (voice.activeSource?.source === 'custom' && voice.activeSource.provider === 'gemini') {
    return 'chat.composer.voiceListeningGemini'
  }
  return 'chat.composer.voiceListening'
}

function DraftChip({ slot, remove }: { slot: Draft['slots'][number]; remove: () => void }) {
  const { t } = useI18n()
  const url = useLocalPreview(slot.file)
  return (
    <li className="attachment-chip" title={slot.error ?? slot.file.name}>
      {url && <img src={url} alt="" className="draft-thumbnail" />}
      <div className="min-w-0">
        <span className="block truncate">{slot.file.name}</span>
        {slot.error ? <span role="alert" className="text-destructive">{slot.error}</span>
          : !slot.attachment && <span role="status" className="text-muted-foreground">{t('chat.composer.uploading')}</span>}
      </div>
      <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0 rounded-full"
        aria-label={t('chat.composer.removeAttachment', { name: slot.file.name })} onClick={remove}>
        <X aria-hidden="true" />
      </Button>
    </li>
  )
}

const EMPTY_OPTIONS: readonly { value: string; name: string }[] = []

export type ConfigPillsProps = {
  value: Pick<TaskThreadModelConfig, 'routingMode' | 'model' | 'thoughtLevel'>
  modelConfig: SessionConfig['modelConfig']
  thoughtOptions: SessionConfig['thoughtLevelConfig']
  disabled: boolean
  onChange: (patch: SessionConfigPatch) => Promise<boolean | void> | boolean | void
  queueRef?: { current: Promise<void> }
  externalQueue?: boolean
  compact?: boolean
}

export function toSessionConfigPatch(
  config: Pick<TaskThreadModelConfig, 'routingMode' | 'model' | 'thoughtLevel'>,
): SessionConfigPatch {
  if (config.routingMode === 'auto') return { routingMode: 'auto' }
  return {
    routingMode: 'pinned',
    ...(config.model ? { model: config.model } : {}),
    ...(config.thoughtLevel ? { thoughtLevel: config.thoughtLevel } : {}),
  }
}

export function resolveThoughtOptions(
  value: Pick<TaskThreadModelConfig, 'routingMode' | 'model'>,
  gatewayConfig: SessionConfig | null,
  modelCapabilities: ModelCapabilitiesResponse | null,
): SessionConfig['thoughtLevelConfig'] {
  const targetModel = value.routingMode === 'pinned'
    ? value.model
    : gatewayConfig?.modelConfig?.currentValue ?? gatewayConfig?.model ?? null
  const matchedCapabilities = modelCapabilities && gatewayConfig && modelCapabilities.providerVersion === gatewayConfig.providerVersion
    ? modelCapabilities
    : null
  const capability = targetModel && matchedCapabilities && Object.hasOwn(matchedCapabilities.models, targetModel)
    ? matchedCapabilities.models[targetModel]
    : undefined
  if (capability) return capability.thoughtOptions
  if (value.routingMode === 'auto') return gatewayConfig?.thoughtLevelConfig ?? null
  const fallbackModel = gatewayConfig?.model ?? gatewayConfig?.modelConfig?.currentValue ?? null
  return targetModel && targetModel === fallbackModel ? (gatewayConfig?.thoughtLevelConfig ?? null) : null
}

export function ConfigPills({ value, modelConfig, thoughtOptions, disabled, onChange, queueRef, externalQueue, compact }: ConfigPillsProps) {
  const { t } = useI18n()
  const [openKey, setOpenKey] = useState<'model' | 'thoughtLevel' | null>(null)
  const localQueueRef = useRef<Promise<void>>(Promise.resolve())
  const pendingCountRef = useRef(0)
  const activeQueueRef = queueRef ?? localQueueRef
  const modelOptions = modelConfig?.options ?? EMPTY_OPTIONS
  const adaptive = value.routingMode === 'auto'
  const adaptiveLabel = t('chat.composer.adaptive')
  let automatic = 'auto'
  while (modelOptions.some(({ value: optionValue }) => optionValue === automatic)) automatic += '-'
  const modelSelectOptions = useMemo(
    () => [{ value: automatic, name: adaptiveLabel }, ...modelOptions],
    [automatic, adaptiveLabel, modelOptions],
  )
  const thoughtSelectOptions = thoughtOptions?.options ?? EMPTY_OPTIONS
  function patch(next: SessionConfigPatch) {
    if (externalQueue) {
      return Promise.resolve(onChange(next)).then(() => undefined)
    }
    let run: Promise<void>
    if (pendingCountRef.current === 0) {
      try {
        run = Promise.resolve(onChange(next)).then(() => undefined)
      } catch (error) {
        run = Promise.reject(error)
      }
    } else {
      run = activeQueueRef.current.catch(() => undefined).then(() => onChange(next)).then(() => undefined)
    }
    pendingCountRef.current += 1
    activeQueueRef.current = run.catch(() => undefined).finally(() => {
      pendingCountRef.current -= 1
    })
    return run
  }
  const showThought = adaptive || Boolean(thoughtOptions?.options.length)

  return (
    <div className="composer-options" data-compact={compact || undefined}>
      <PillSelect label={t('chat.composer.model')} displayLabel={t('chat.composer.model')} disabled={disabled}
        open={openKey === 'model'}
        onOpenChange={(next) => setOpenKey((current) => next ? 'model' : current === 'model' ? null : current)}
        value={adaptive ? automatic : value.model ?? modelConfig?.currentValue ?? t('chat.composer.locked')}
        options={modelSelectOptions}
        onChange={(selected) => void patch(selected === automatic ? { routingMode: 'auto' } : { model: selected, routingMode: 'pinned' })} />
      {showThought && <PillSelect label={t('chat.composer.thoughtLevel')} displayLabel={t('chat.composer.thoughtLevel')}
        disabled={disabled || !thoughtSelectOptions.length}
        allowReselect={!adaptive && value.thoughtLevel === null}
        open={openKey === 'thoughtLevel'}
        onOpenChange={(next) => setOpenKey((current) => next ? 'thoughtLevel' : current === 'thoughtLevel' ? null : current)}
        value={adaptive ? adaptiveLabel : value.thoughtLevel ?? thoughtOptions?.currentValue ?? ''} options={thoughtSelectOptions}
        onChange={(selected) => void patch({ thoughtLevel: selected })} />}
    </div>
  )
}

export function WorkbenchComposer({
  draft, setDraft, attachments, attachmentsEnabled, voice, voiceEnabled, config, disabled, disconnected, disconnectedNotice, locked, onSend, replyTo, replyTargetMessage, onClearReply, quotedItem, onClearQuotedItem, focusOnOpen,
  threadCommands, compactDisabledReason, onStop, stopping,
}: {
  threadCommands?: boolean
  compactDisabledReason?: string
  onStop?: () => void
  stopping?: boolean
  focusOnOpen?: number
  draft: string
  setDraft: (draft: string) => void
  attachments: Draft
  attachmentsEnabled: boolean
  voice: Voice
  voiceEnabled: boolean
  config?: Omit<ConfigPillsProps, 'disabled'> | null
  disabled: boolean
  disconnected?: boolean
  disconnectedNotice?: boolean
  locked?: boolean
  onSend: (text: string) => void
  replyTo?: ReplyToSummary
  replyTargetMessage?: Pick<MessageV2, 'ambientAlert'>
  onClearReply: () => void
  quotedItem?: TaskThreadItemQuote
  onClearQuotedItem?: () => void
}) {
  const { t, locale } = useI18n()
  return (
    <>
      {(attachments.error || voice.error) && (
        <p role="alert" className="mb-2 px-2 text-sm text-destructive">
          {attachments.error || (voice.error && t(voiceMessageKeys[voice.error]))}
        </p>
      )}
      {voice.listening && <p role="status" className="voice-listening">{t(voiceStatusKey(voice))}</p>}
      {config && <ConfigPills {...config} disabled={disabled} />}
      {replyTo && <div className="composer-quote" aria-label={t('chat.composer.pendingQuoteAria')}>
        <Reply aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 opacity-75" />
        <span className="min-w-0 flex-1 truncate">{translateReplyPreviewText(replyTo, locale, replyTargetMessage) || t('chat.originalMessage')}</span>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          aria-label={t('chat.composer.clearReply')} onClick={onClearReply}><X size={14} strokeWidth={1.75} aria-hidden="true" /></Button>
      </div>}
      {!replyTo && quotedItem && <div className="composer-quote composer-item-quote" data-item-kind={quotedItem.kind} aria-label={t('tasks.items.pendingQuoteAria')}>
        <CornerDownRight aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 opacity-75" />
        <span className="composer-item-quote-badge" data-item-kind={quotedItem.kind}>{t(itemKindLabelKeys[quotedItem.kind])}</span>
        <span className="shrink-0 text-xs opacity-75 tabular-nums">#{quotedItem.seq}</span>
        <span className="min-w-0 flex-1 truncate">{quotedItem.title}</span>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          aria-label={t('tasks.items.clearQuote')} onClick={onClearQuotedItem}><X size={14} strokeWidth={1.75} aria-hidden="true" /></Button>
      </div>}
      <DotComposerInput focusOnOpen={focusOnOpen} value={draft} onChange={setDraft} onSend={onSend} disabled={disabled}
        disconnected={disconnected} disconnectedNotice={disconnectedNotice} locked={locked}
        threadCommands={threadCommands && !replyTo && !quotedItem && !attachments.slots.length} compactDisabledReason={compactDisabledReason}
        onStop={!attachments.slots.length && !attachments.error ? onStop : undefined} stopping={stopping}
        allowEmpty={attachmentsEnabled && attachments.slots.some(({ attachment }) => Boolean(attachment))}
        uploading={attachmentsEnabled && attachments.slots.some(({ attachment, error }) => !attachment && !error)}
        onFiles={attachmentsEnabled ? attachments.add : undefined}
        previews={attachments.slots.length > 0 && (
          <ul className="attachment-drafts" aria-label={t('chat.composer.pendingAttachmentsAria')}>
            {attachments.slots.map((slot) => <DraftChip key={slot.id} slot={slot} remove={() => attachments.remove(slot.id)} />)}
          </ul>
        )}
        controls={voiceEnabled && voice.supported && (
          voice.listening ? (
            <Button type="button" variant="secondary" size="icon" className="composer-icon"
              disabled={disabled || voice.phase === 'finalizing'}
              aria-label={t('chat.composer.voiceStop')} aria-pressed={true}
              onClick={voice.stop}>
              <Square aria-hidden="true" size={14} fill="currentColor" />
            </Button>
          ) : (
            <Button type="button" variant="secondary" size="icon" className="composer-icon" disabled={disabled}
              aria-label={t('chat.composer.voiceStart')} aria-pressed={false}
              onClick={voice.start}>
              <Mic aria-hidden="true" />
            </Button>
          )
        )}
      />
    </>
  )
}
