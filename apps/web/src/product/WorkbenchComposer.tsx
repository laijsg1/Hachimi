import { Mic, MicOff, Reply, X } from 'lucide-react'
import type { ReplyToSummary, SessionConfig, SessionConfigPatch } from '@hachimi/protocol'
import { PillSelect } from '../framework/components/PillSelect.tsx'
import { DotComposerInput } from '../framework/components/DotComposerInput.tsx'
import { useLocalPreview } from '../framework/sync/use-attachments.ts'
import type { useAttachmentDraft } from '../framework/sync/use-attachments.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useVoice } from '../framework/voice/use-voice.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { useState } from 'react'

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

function ConfigPills({ config, disabled }: { config: SessionConfig; disabled: boolean }) {
  const [busy, setBusy] = useState(false)
  const [openKey, setOpenKey] = useState<'model' | 'thoughtLevel' | null>(null)
  const { modelConfig, thoughtLevelConfig } = config
  const modelOptions = modelConfig?.options ?? []
  const adaptive = config.routingMode === 'auto'
  const adaptiveLabel = '自动（自适配）'
  let automatic = 'auto'
  while (modelOptions.some(({ value }) => value === automatic)) automatic += '-'
  async function patch(value: SessionConfigPatch) {
    setBusy(true)
    try { await conversationActions.patchConfig(value) }
    finally { setBusy(false) }
  }

  return (
    <>
      <PillSelect label="模型" displayLabel="网关共享模型" disabled={disabled || busy}
        open={openKey === 'model'}
        onOpenChange={(next) => setOpenKey((current) => next ? 'model' : current === 'model' ? null : current)}
        value={adaptive ? automatic : config.model ?? modelConfig?.currentValue ?? '已锁定'}
        options={[{ value: automatic, name: adaptiveLabel }, ...modelOptions]}
        onChange={(value) => void patch(value === automatic ? { routingMode: 'auto' } : { model: value, routingMode: 'pinned' })} />
      {(adaptive || thoughtLevelConfig) && <PillSelect label="思考档位" displayLabel="共享思考档位"
        disabled={disabled || busy || !thoughtLevelConfig?.options.length}
        open={openKey === 'thoughtLevel'}
        onOpenChange={(next) => setOpenKey((current) => next ? 'thoughtLevel' : current === 'thoughtLevel' ? null : current)}
        value={adaptive ? adaptiveLabel : config.thoughtLevel ?? thoughtLevelConfig?.currentValue ?? ''} options={thoughtLevelConfig?.options ?? []}
        onChange={(value) => void patch({ thoughtLevel: value })} />}
    </>
  )
}

export function WorkbenchComposer({
  draft, setDraft, attachments, attachmentsEnabled, voice, voiceEnabled, config, disabled, disconnected, onSend, replyTo, onClearReply, focusOnOpen,
}: {
  focusOnOpen?: number
  draft: string
  setDraft: (draft: string) => void
  attachments: Draft
  attachmentsEnabled: boolean
  voice: Voice
  voiceEnabled: boolean
  config: SessionConfig | null
  disabled: boolean
  disconnected?: boolean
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
      {config && (
        <div className="composer-options">
          <ConfigPills config={config} disabled={disabled} />
        </div>
      )}
      {replyTo && <div className="composer-quote" aria-label="待发送引用">
        <Reply aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 opacity-75" />
        <span className="min-w-0 flex-1 truncate">{replyTo.previewText || '原消息'}</span>
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          aria-label="取消引用" onClick={onClearReply}><X size={14} strokeWidth={1.75} aria-hidden="true" /></Button>
      </div>}
      <DotComposerInput focusOnOpen={focusOnOpen} value={draft} onChange={setDraft} onSend={onSend} disabled={disabled} disconnected={disconnected}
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
