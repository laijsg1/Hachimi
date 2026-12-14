import { BellRing, BellOff, FileText, Mail } from 'lucide-react'
import { useState } from 'react'
import type { AmbientAlertItem, AmbientAlertMeta } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import { openExternalUrl } from '../framework/native/external-url.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import '../ambient-alerts.css'

const validRecordIdPattern = /^[A-Za-z0-9_.:@/-]{1,256}$/u
const validGrantIdPattern = /^[A-Za-z0-9_-]{1,128}$/u
const validBareEmailPattern = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/u
const summaryUrlSplitPattern = /(https?:\/\/[^\s<>"'()（）【】「」『』，。！？；：、]+)/giu

function extractBareEmail(sender?: string): string | undefined {
  if (!sender) return undefined
  const bracket = /<([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/u.exec(sender)?.[1]
  const candidate = (bracket ?? sender.trim()).replace(/^[<"']+|[>"',;]+$/gu, '')
  return validBareEmailPattern.test(candidate) ? candidate : undefined
}

function safeSourceName(sourceLabel: string) {
  const clean = sourceLabel.replace(/[\r\n<>`]+/gu, ' ').trim().slice(0, 64)
  return clean || 'Connected Source'
}

function isEmailAlert(item: AmbientAlertItem) {
  return /mail|outlook/iu.test(item.sourceLabel) || Boolean(extractBareEmail(item.sender))
}

function formatAlertTime(receivedAtMs: number | undefined, locale: 'zh-CN' | 'en') {
  if (receivedAtMs === undefined || !Number.isFinite(receivedAtMs)) return undefined
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(receivedAtMs)
}

function SummaryText({ summary }: { summary: string }) {
  const parts = summary.split(summaryUrlSplitPattern)
  return (
    <p className="ambient-alert-summary">
      {parts.map((part, index) => {
        if (!/^https?:\/\//iu.test(part)) return <span key={index}>{part}</span>
        const clean = part.replace(/[.,;!?]+$/u, '')
        const trailing = part.slice(clean.length)
        return (
          <span key={index}>
            <button
              type="button"
              className="ambient-alert-link"
              onClick={() => void openExternalUrl(clean).catch(() => undefined)}
            >
              {clean}
            </button>
            {trailing}
          </span>
        )
      })}
    </p>
  )
}

export function AmbientAlertCard({ messageId, alert }: { messageId: string; alert: AmbientAlertMeta }) {
  const { locale } = useI18n()
  const [sendingKey, setSendingKey] = useState<string | null>(null)
  const isEn = locale === 'en'

  async function sendFixedIntent(key: string, text: string) {
    if (sendingKey) return
    setSendingKey(key)
    try {
      await conversationActions.send({ text, replyToMessageId: messageId })
    } catch {
      // ignore send failures
    } finally {
      setSendingKey(null)
    }
  }

  function triggerAction(action: 'view' | 'draft' | 'mute', item: AmbientAlertItem, index: number) {
    if (!validRecordIdPattern.test(item.recordId) || !validGrantIdPattern.test(item.sourceGrantId) || item.grantGeneration < 1) {
      return
    }
    const source = safeSourceName(item.sourceLabel)
    const bareEmail = extractBareEmail(item.sender)
    const order = index + 1
    let text: string
    if (action === 'view') {
      text = isEn
        ? `Please read the full original content for alert item #${order} (source: ${source}, sourceGrantId: ${item.sourceGrantId}, grantGeneration: ${item.grantGeneration}, recordId: ${item.recordId}).`
        : `请查看这条提醒第 ${order} 项的完整原文（来源：${source}，sourceGrantId：${item.sourceGrantId}，grantGeneration：${item.grantGeneration}，recordId：${item.recordId}）。`
    } else if (action === 'draft') {
      text = isEn
        ? `Please draft a reply for alert item #${order} (source: ${source}, sourceGrantId: ${item.sourceGrantId}, grantGeneration: ${item.grantGeneration}, recordId: ${item.recordId}), and ask me to confirm before sending.`
        : `请为这条提醒第 ${order} 项起草一封回复草稿（来源：${source}，sourceGrantId：${item.sourceGrantId}，grantGeneration：${item.grantGeneration}，recordId：${item.recordId}），先给我确认内容不要发送。`
    } else {
      text = isEn
        ? `Remember my alert preference: mute similar notifications to alert item #${order} (source: ${source}, sourceGrantId: ${item.sourceGrantId}, grantGeneration: ${item.grantGeneration}, recordId: ${item.recordId}${bareEmail ? `, sender: ${bareEmail}` : ''}) so they are no longer pushed as important alerts.`
        : `请记住我的提醒偏好：屏蔽这条提醒第 ${order} 项（来源：${source}，sourceGrantId：${item.sourceGrantId}，grantGeneration：${item.grantGeneration}，recordId：${item.recordId}${bareEmail ? `，发件人：${bareEmail}` : ''}）对应的同类通知，不再推送重要提醒。`
    }
    void sendFixedIntent(`${action}:${item.recordId}`, text)
  }

  return (
    <section className="ambient-alert-group" aria-label={isEn ? 'Important Alerts' : '重要提醒'}>
      <div className="ambient-alert-header">
        <span className="ambient-alert-header-title">
          <BellRing size={14} aria-hidden="true" />
          <span>{isEn ? `Important Alert · ${alert.sourceLabel}` : `重要提醒 · ${alert.sourceLabel}`}</span>
        </span>
        {alert.items.length > 1 && (
          <span>{isEn ? `${alert.items.length} items` : `共 ${alert.items.length} 条`}</span>
        )}
      </div>
      <div className="ambient-alert-list">
        {alert.items.map((item, index) => {
          const timeLabel = formatAlertTime(item.receivedAtMs, locale)
          const showDraft = isEmailAlert(item)
          const itemValid = validRecordIdPattern.test(item.recordId) && validGrantIdPattern.test(item.sourceGrantId) && item.grantGeneration >= 1
          return (
            <div key={`${item.sourceGrantId}:${item.recordId}`} className="ambient-alert-item" data-urgency={item.urgency}>
              <div className="ambient-alert-meta">
                <span className="ambient-alert-source">{item.sourceLabel}</span>
                <span className="ambient-alert-urgency" data-urgency={item.urgency}>
                  {item.urgency === 'high' ? (isEn ? 'Urgent' : '紧急') : (isEn ? 'Important' : '重要')}
                </span>
                {timeLabel && <span className="ambient-alert-time">{timeLabel}</span>}
              </div>
              <h4 className="ambient-alert-title">{item.title}</h4>
              {(item.sender || item.subject) && (
                <div className="ambient-alert-details">
                  {item.sender && (
                    <div className="ambient-alert-detail-row">
                      <span className="ambient-alert-detail-label">{isEn ? 'From:' : '发件人:'}</span>
                      <span className="ambient-alert-detail-value" title={item.sender}>{item.sender}</span>
                    </div>
                  )}
                  {item.subject && (
                    <div className="ambient-alert-detail-row">
                      <span className="ambient-alert-detail-label">{isEn ? 'Subject:' : '原主题:'}</span>
                      <span className="ambient-alert-detail-value" title={item.subject}>{item.subject}</span>
                    </div>
                  )}
                </div>
              )}
              <SummaryText summary={item.summary} />
              {itemValid && (
                <div className="ambient-alert-actions">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={sendingKey !== null}
                    onClick={() => triggerAction('view', item, index)}
                  >
                    <FileText size={13} aria-hidden="true" />
                    <span>{isEn ? 'View original' : '查看原文'}</span>
                  </Button>
                  {showDraft && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={sendingKey !== null}
                      onClick={() => triggerAction('draft', item, index)}
                    >
                      <Mail size={13} aria-hidden="true" />
                      <span>{isEn ? 'Draft reply' : '起草回复'}</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={sendingKey !== null}
                    onClick={() => triggerAction('mute', item, index)}
                  >
                    <BellOff size={13} aria-hidden="true" />
                    <span>{isEn ? 'Mute similar' : '屏蔽同类'}</span>
                  </Button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
