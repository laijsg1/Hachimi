import { useState } from 'react'
import { Mic, MicOff, Reply, X } from 'lucide-react'
import type {
  ModelCapabilitiesResponse, ReplyToSummary, SessionConfig, SessionConfigPatch, TaskThreadModelConfig,
} from '@hachimi/protocol'
import { PillSelect } from '../framework/components/PillSelect.tsx'
import { DotComposerInput } from '../framework/components/DotComposerInput.tsx'
import { useLocalPreview } from '../framework/sync/use-attachments.ts'
import type { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import type { useVoice } from '../framework/voice/use-voice.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

type Draft = ReturnType<typeof useAttachmentDraft>
type Voice = ReturnType<typeof useVoice>

const voiceMessages = {
  permission: '未获得语音权限，请检查麦克风设置。',
  'no-speech': '没有听到语音，可以再试一次。',
  aborted: '语音输入已中断。',
  network: '语音识别网络不可用，请稍后重试。',
  unavailable: '当前无法启动语音识别。',
}

function DraftChip({ slot, remove }: { slot: Draft['slots'][number]; remove: () => void }) {
  const url = useLocalPreview(slot.file)
  return (
    <li className="attachment-chip" title={slot.error ?? slot.file.name}>
      {url && <img src={url} alt="" className="draft-thumbnail" />}
      <div className="min-w-0">
        <span className="block truncate">{slot.file.name}</span>
        {slot.error ? <span role="alert" className="text-destructive">{slot.error}</span>
          : !slot.attachment && <span role="status" className="text-muted-foreground">上传中…</span>}
      </div>
      <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0 rounded-full"
        aria-label={'移除 ' + slot.file.name} onClick={remove}>
        <X aria-hidden="true" />
      </Button>
    </li>
  )
}

export type ConfigPillsProps = {
  value: Pick<TaskThreadModelConfig, 'routingMode' | 'model' | 'thoughtLevel'>
  modelConfig: SessionConfig['modelConfig']
  thoughtOptions: SessionConfig['thoughtLevelConfig']
  disabled: boolean
  onChange: (patch: SessionConfigPatch) => Promise<void> | void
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

export function ConfigPills({ value, modelConfig, thoughtOptions, disabled, onChange, compact }: ConfigPillsProps) {
  const [busy, setBusy] = useState(false)
  const [openKey, setOpenKey] = useState<'model' | 'thoughtLevel' | null>(null)
  const modelOptions = modelConfig?.options ?? []
  const adaptive = value.routingMode === 'auto'
  const adaptiveLabel = '自动（自适配）'
  let automatic = 'auto'
  while (modelOptions.some(({ value: optionValue }) => optionValue === automatic)) automatic += '-'
  async function patch(next: SessionConfigPatch) {
    setBusy(true)
    try { await onChange(next) }
    finally { setBusy(false) }
  }
  const showThought = adaptive || Boolean(thoughtOptions?.options.length)

  return (
    <div className="composer-options" data-compact={compact || undefined}>
      <PillSelect label="模型" displayLabel="模型" disabled={disabled || busy}
        open={openKey === 'model'}
        onOpenChange={(next) => setOpenKey((current) => next ? 'model' : current === 'model' ? null : current)}
        value={adaptive ? automatic : value.model ?? modelConfig?.currentValue ?? '已锁定'}
        options={[{ value: automatic, name: adaptiveLabel }, ...modelOptions]}
        onChange={(selected) => void patch(selected === automatic ? { routingMode: 'auto' } : { model: selected, routingMode: 'pinned' })} />
      {showThought && <PillSelect label="思考档位" displayLabel="思考档位"
        disabled={disabled || busy || !thoughtOptions?.options.length}
        open={openKey === 'thoughtLevel'}
        onOpenChange={(next) => setOpenKey((current) => next ? 'thoughtLevel' : current === 'thoughtLevel' ? null : current)}
        value={adaptive ? adaptiveLabel : value.thoughtLevel ?? thoughtOptions?.currentValue ?? ''} options={thoughtOptions?.options ?? []}
        onChange={(selected) => void patch({ thoughtLevel: selected })} />}
    </div>
  )
}

export function WorkbenchComposer({
  draft, setDraft, attachments, attachmentsEnabled, voice, voiceEnabled, config, disabled, disconnected, disconnectedNotice, locked, onSend, replyTo, onClearReply, focusOnOpen,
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
  onClearReply: () => void
}) {
  return (
    <>
      {(attachments.error || voice.error) && (
        <p role="alert" className="mb-2 px-2 text-sm text-destructive">
          {attachments.error || (voice.error && voiceMessages[voice.error])}
        </p>
      )}
      {voice.listening && <p role="status" className="voice-listening">正在听…</p>}
      {config && <ConfigPills {...config} disabled={disabled} />}
      {replyTo && <div className="composer-quote" aria-label="待发送引用">
        <Reply aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 opacity-75" />
        <span className="min-w-0 flex-1 truncate">{replyTo.previewText || '原消息'}</span>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          aria-label="取消引用" onClick={onClearReply}><X size={14} strokeWidth={1.75} aria-hidden="true" /></Button>
      </div>}
      <DotComposerInput focusOnOpen={focusOnOpen} value={draft} onChange={setDraft} onSend={onSend} disabled={disabled}
        disconnected={disconnected} disconnectedNotice={disconnectedNotice} locked={locked}
        threadCommands={threadCommands && !replyTo && !attachments.slots.length} compactDisabledReason={compactDisabledReason}
        onStop={!attachments.slots.length && !attachments.error ? onStop : undefined} stopping={stopping}
        allowEmpty={attachmentsEnabled && attachments.slots.some(({ attachment }) => Boolean(attachment))}
        uploading={attachmentsEnabled && attachments.slots.some(({ attachment, error }) => !attachment && !error)}
        onFiles={attachmentsEnabled ? attachments.add : undefined}
        previews={attachments.slots.length > 0 && (
          <ul className="attachment-drafts" aria-label="待发送附件">
            {attachments.slots.map((slot) => <DraftChip key={slot.id} slot={slot} remove={() => attachments.remove(slot.id)} />)}
          </ul>
        )}
        controls={voiceEnabled && voice.supported && (
          <Button type="button" variant="secondary" size="icon" className="composer-icon" disabled={disabled}
            aria-label={voice.listening ? '取消语音输入' : '语音输入'} aria-pressed={voice.listening}
            onClick={voice.listening ? voice.cancel : voice.start}>
            {voice.listening ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
          </Button>
        )}
      />
    </>
  )
}
