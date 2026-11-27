import { useState } from 'react'
import type { FormEvent } from 'react'
import type { AgyAuthAttempt } from '@hachimi/protocol'
import { copyText } from '../framework/components/clipboard.ts'
import type { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

type Auth = ReturnType<typeof useAgyAuth>

const accountLabels = {
  signed_in: '已登录',
  signed_out: '未登录',
  unavailable: '未检测到 agy',
  unknown: '状态未知',
}

const activePhases = new Set(['starting', 'awaiting_browser', 'awaiting_code', 'verifying'])

function LoginProgress({ attempt, agyAuth }: {
  attempt: AgyAuthAttempt
  agyAuth: Auth
}) {
  const [code, setCode] = useState('')
  const [feedback, setFeedback] = useState('')
  const { phase, authorizationUrl } = attempt
  const cancel = (
    <Button type="button" variant="ghost" className="rounded-full" disabled={agyAuth.actionPending}
      onClick={() => void agyAuth.cancelLogin(attempt.id)}>取消</Button>
  )

  if (phase !== 'awaiting_code') return (
    <div className="settings-row flex-wrap">
      <p role="status" className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <PixelArt name="loading" />
        {phase === 'verifying' ? '正在验证授权码…' : '请在浏览器中完成 Google 登录…'}
      </p>
      {phase !== 'verifying' && cancel}
    </div>
  )

  function complete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (code.trim()) void agyAuth.completeLogin(attempt.id, code.trim())
  }

  return (
    <form onSubmit={complete} className="settings-row flex-col items-stretch!">
      {authorizationUrl && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" className="rounded-full" onClick={() => {
            void conversationActions.openExternalUrl(authorizationUrl).catch(() => setFeedback('无法打开授权页，请复制授权链接'))
          }}>打开 Google 授权页</Button>
          <Button type="button" variant="ghost" className="rounded-full" onClick={() => {
            void copyText(authorizationUrl).then(() => setFeedback('已复制授权链接'), () => setFeedback('无法复制授权链接'))
          }}>复制授权链接</Button>
          {feedback && <span role="status" className="text-sm text-muted-foreground">{feedback}</span>}
        </div>
      )}
      <label className="grid min-w-0 gap-2">
        授权码或回调链接
        <input className="dot-field w-full" value={code} maxLength={2048} spellCheck={false} autoCapitalize="none"
          autoComplete="off" onChange={(event) => setCode(event.currentTarget.value)} />
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        {cancel}
        <Button type="submit" className="rounded-full" disabled={agyAuth.actionPending || !code.trim()}>完成登录</Button>
      </div>
    </form>
  )
}

function LogoutControl({ agyAuth }: { agyAuth: Auth }) {
  const [confirm, setConfirm] = useState(false)

  if (!confirm) return (
    <Button type="button" variant="secondary" className="rounded-full" disabled={agyAuth.actionPending}
      onClick={() => setConfirm(true)}>退出登录</Button>
  )

  return (
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="destructive" className="rounded-full" disabled={agyAuth.actionPending} onClick={() => {
        setConfirm(false)
        void agyAuth.logout()
      }}>确认退出</Button>
      <Button type="button" variant="ghost" className="rounded-full" onClick={() => setConfirm(false)}>取消</Button>
    </div>
  )
}

export function AgyAuthSection({ agyAuth }: { agyAuth: Auth }) {
  const { status, loading, error, actionPending } = agyAuth
  const attempt = status?.attempt
  const active = attempt && activePhases.has(attempt.phase)
  const failed = attempt?.phase === 'failed' || attempt?.phase === 'expired'
  const mode = status?.modes.includes('browser') ? 'browser' : 'code'
  const canStart = status?.canManage && status.modes.length > 0 && !active && !status.busy
    && (status.state === 'signed_out' || status.state === 'unknown')

  return (
    <section aria-labelledby="settings-agy">
      <h3 id="settings-agy" className="settings-group-label">Antigravity 登录</h3>
      <div className="settings-group">
        <div className="settings-row flex-wrap">
          <span>Antigravity 账号</span>
          <div className="flex flex-wrap items-center gap-2">
            <span className="settings-badge" role="status">
              {active ? '登录中' : status ? accountLabels[status.state] : loading ? '检测中…' : '状态未知'}
              {status?.state === 'signed_in' && !active && status.version && <span className="text-muted-foreground">{status.version}</span>}
            </span>
            {status?.state === 'signed_in' && !active && status.canManage && status.canLogout && <LogoutControl agyAuth={agyAuth} />}
          </div>
        </div>
        {active && <LoginProgress key={attempt.id} attempt={attempt} agyAuth={agyAuth} />}
        {failed && <p role="alert" className="settings-row text-destructive">
          {attempt.phase === 'expired' ? 'Antigravity 登录已超时，请重试。' : 'Antigravity 登录失败，请重试。'}
        </p>}
        {canStart && (
          <div className="settings-row flex-wrap">
            <Button type="button" className="rounded-full" disabled={actionPending}
              onClick={() => void agyAuth.startLogin(mode)}>{failed ? '重试登录' : '使用 Google 登录 Antigravity'}</Button>
            {mode === 'browser' && status.modes.includes('code') && (
              <Button type="button" variant="ghost" className="rounded-full" disabled={actionPending}
                onClick={() => void agyAuth.startLogin('code')}>改用授权码登录</Button>
            )}
          </div>
        )}
        {status?.state === 'unavailable' && (
          <div className="settings-row flex-wrap">
            <p className="text-muted-foreground">未检测到 agy CLI，请先在当前设备安装 Antigravity CLI 后重试。</p>
            <Button type="button" variant="secondary" className="rounded-full" disabled={loading}
              onClick={() => void agyAuth.refresh()}>重新检测</Button>
          </div>
        )}
        {status && !status.canManage && status.state !== 'unavailable' && (
          <p className="settings-row text-muted-foreground">当前为普通配对设备，由主设备管理 Antigravity 登录。</p>
        )}
        {status?.busy && !attempt && (
          <p className="settings-row text-muted-foreground">另一台设备正在进行 Antigravity 登录，请稍候。</p>
        )}
        {error && (
          <div className="settings-row flex-wrap">
            <p role="alert" className="text-destructive">{error}</p>
            <Button type="button" variant="secondary" className="rounded-full" disabled={loading || actionPending}
              onClick={() => void agyAuth.refresh()}>重新检测</Button>
          </div>
        )}
      </div>
    </section>
  )
}
