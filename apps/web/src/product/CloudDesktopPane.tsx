import { useState } from 'react'
import type { DesktopTakeoverReason, DesktopView } from '@hachimi/protocol'
import { isIos } from '../framework/native/platform.ts'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { Drawer } from '../framework/components/Drawer.tsx'
import { ScreencastCanvas } from '../framework/components/ScreencastCanvas.tsx'
import { VncCanvas, vncQualityLevels } from '../framework/components/VncCanvas.tsx'
import type { VncQualityPreset } from '../framework/components/VncCanvas.tsx'
import type { useDesktopScreen } from '../framework/sync/use-desktop-screen.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const takeoverReasonKeys: Record<DesktopTakeoverReason, MessageKey> = {
  login_required: 'desktop.reason.login_required',
  human_verification: 'desktop.reason.human_verification',
  mfa_or_hardware_key: 'desktop.reason.mfa_or_hardware_key',
  manual_interaction: 'desktop.reason.manual_interaction',
}

function workerViewLabel(view: DesktopView): string {
  const title = view.activeTitle.trim()
  if (title && title !== 'about:blank') return title
  try {
    const parsed = new URL(view.activeUrl)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
      return parsed.hostname
    }
  } catch {
    // Fall back to view.label when activeUrl is empty or invalid.
  }
  return view.label
}

function viewTooltip(view: DesktopView, fallbackLabel: string): string {
  const title = view.activeTitle.trim() || fallbackLabel
  const url = view.activeUrl.trim()
  return url && url !== 'about:blank' ? `${title} — ${url}` : title
}

export function CloudDesktopPane({ desktop, screen }: {
  desktop: boolean
  screen: ReturnType<typeof useDesktopScreen>
}) {
  const { t } = useI18n()
  const [quality, setQuality] = useState<VncQualityPreset>('fluid')
  const mobile = !desktop || isIos() || navigator.maxTouchPoints > 0
  const { qualityLevel, compressionLevel } = vncQualityLevels(quality, mobile)
  const isScreencast = screen.transport === 'screencast'
  const title = isScreencast ? t('desktop.builtinBrowser') : t('desktop.cloudDesktop')
  const activeScopeId = isScreencast && screen.screen?.mode === 'view'
    ? screen.watchedScopeId
    : screen.focusedScopeId
  const activeWait = screen.screen?.mode === 'takeover'
    ? screen.waits.find((wait) => wait.scopeId === screen.focusedScopeId)
    : undefined

  return (
    <Drawer title={title} side="right" full inline={desktop} onClose={screen.close}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-1 px-3 pb-3">
          <div className="flex flex-wrap gap-1">
            <Button type="button" variant="ghost" disabled={screen.busy} aria-busy={screen.busy || undefined}
              aria-pressed={screen.screen?.mode === 'view'} onClick={() => void screen.change('view')}>{t('desktop.mode.view')}</Button>
            <Button type="button" variant="ghost" disabled={screen.busy} aria-busy={screen.busy || undefined}
              aria-pressed={screen.screen?.mode === 'takeover'} onClick={() => void screen.change('takeover')}>{t('desktop.mode.takeover')}</Button>
            <Button type="button" variant="ghost" disabled={screen.busy || screen.screen?.mode !== 'takeover'}
              aria-busy={screen.busy || undefined}
              onClick={() => activeWait ? void screen.releaseAndResume(activeWait.id) : void screen.release()}>
              {activeWait ? t('desktop.mode.releaseAndResume') : t('desktop.mode.release')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <div role="group" aria-label={t('desktop.quality.aria')} className="inline-flex rounded-full border border-border bg-secondary p-0.5 text-xs">
              <Button type="button" variant="ghost" size="sm"
                className="h-7 rounded-full px-2.5 text-xs aria-pressed:bg-card aria-pressed:shadow-xs"
                aria-pressed={quality === 'fluid'} onClick={() => setQuality('fluid')}>{t('desktop.quality.fluid')}</Button>
              <Button type="button" variant="ghost" size="sm"
                className="h-7 rounded-full px-2.5 text-xs aria-pressed:bg-card aria-pressed:shadow-xs"
                aria-pressed={quality === 'sharp'} onClick={() => setQuality('sharp')}>{t('desktop.quality.sharp')}</Button>
            </div>
          </div>
        </div>
        {screen.waits.length > 0 && (
          <div role="region" aria-label={t('desktop.waits.aria')} className="mx-3 mb-2 flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
            {screen.waits.map((wait) => {
              const targetView = screen.views.find((view) => view.scopeId === wait.scopeId && view.windowAlive)
              return (
                <div key={wait.id} className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{wait.title}</div>
                    <div className="truncate text-muted-foreground">{wait.summary || t(takeoverReasonKeys[wait.reason])}</div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1">
                    <Button type="button" size="sm" variant="secondary"
                      disabled={screen.busy || !screen.cdpConnected || !targetView}
                      onClick={() => targetView && void screen.focusView(targetView)}>
                      {t('desktop.waits.takeoverWindow')}
                    </Button>
                    <Button type="button" size="sm" variant="default"
                      disabled={screen.busy || screen.screen?.mode === 'takeover'}
                      onClick={() => void screen.resumeWait(wait)}>
                      {t('desktop.waits.resume')}
                    </Button>
                    <Button type="button" size="sm" variant="ghost"
                      disabled={screen.busy}
                      onClick={() => void screen.cancelWait(wait)}>
                      {t('desktop.waits.dismiss')}
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        <div role="group" aria-label={t('desktop.views.aria')} className="flex min-w-0 shrink-0 gap-1.5 overflow-x-auto px-3 pb-2">
          {screen.views.filter(view => view.kind === 'main' || view.windowAlive).map(view =>
            <Button key={view.scopeId} type="button" size="sm" variant="outline"
              title={viewTooltip(view, view.kind === 'main' ? t('desktop.mainBrowser') : view.label)}
              className="max-w-[min(17rem,80vw)] shrink-0 rounded-full aria-pressed:bg-secondary" disabled={screen.busy || !screen.cdpConnected || !view.windowAlive}
              aria-pressed={activeScopeId === view.scopeId} onClick={() => void screen.selectView(view)}>
              <span className="truncate">{view.kind === 'main' ? t('desktop.mainBrowser') : workerViewLabel(view)}</span>
              {(view.needsAttention || screen.waits.some((wait) => wait.scopeId === view.scopeId)) && (
                <span aria-label={t('desktop.views.needsAttention')} role="img" className="size-2 shrink-0 rounded-full bg-amber-500" />
              )}
            </Button>)}
        </div>
        {screen.switchingScopeId && <p role="status" className="px-4 pb-2 text-xs text-muted-foreground">{t('desktop.status.switchingView')}</p>}
        {screen.cdpConnected === false && <p role="status" className="px-4 pb-2 text-xs text-muted-foreground">{t('desktop.status.browserReconnecting')}</p>}
        {screen.screen && <p className="px-4 pb-2 text-xs text-muted-foreground" role="status">
          {screen.screen.mode === 'takeover'
            ? (activeWait
              ? t('desktop.hint.takeoverWait', { target: title })
              : t('desktop.hint.takeover', { target: title }))
            : isScreencast
              ? t('desktop.hint.viewScreencast')
              : t('desktop.hint.viewVnc')}
        </p>}
        {screen.busy && !screen.screen && !screen.error && (
          <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
            {t(isScreencast ? 'desktop.browser.connecting' : 'desktop.vnc.connecting')}
          </p>
        )}
        {screen.error && <p role="alert" className="px-4 pb-2 text-sm text-destructive">{screen.error}</p>}
        {screen.screen && (
          isScreencast
            ? <ScreencastCanvas key={screen.screen.url} url={screen.screen.url} scopeId={screen.watchedScopeId}
                viewOnly={screen.screen.mode === 'view'} inputLocked={screen.controlBusy} softKeyboard={mobile} quality={quality} />
            : <VncCanvas key={screen.screen.url} url={screen.screen.url}
                cutoverRef={screen.cutoverRef} viewOnly={screen.screen.mode === 'view'} inputLocked={screen.controlBusy}
                softKeyboard={mobile} qualityLevel={qualityLevel} compressionLevel={compressionLevel} />
        )}
      </div>
    </Drawer>
  )
}
