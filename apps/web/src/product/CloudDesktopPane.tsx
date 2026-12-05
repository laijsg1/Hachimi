import { useState } from 'react'
import type { DesktopTakeoverReason } from '@hachimi/protocol'
import { isIos } from '../framework/native/platform.ts'
import { Drawer } from '../framework/components/Drawer.tsx'
import { ScreencastCanvas } from '../framework/components/ScreencastCanvas.tsx'
import { VncCanvas, vncQualityLevels } from '../framework/components/VncCanvas.tsx'
import type { VncQualityPreset } from '../framework/components/VncCanvas.tsx'
import type { useDesktopScreen } from '../framework/sync/use-desktop-screen.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const takeoverReasonLabels: Record<DesktopTakeoverReason, string> = {
  login_required: '需要登录账号',
  human_verification: '需要完成人机验证',
  mfa_or_hardware_key: '需要完成多因素或硬件密钥验证',
  manual_interaction: '需要人工交互操作',
}

export function CloudDesktopPane({ desktop, screen }: {
  desktop: boolean
  screen: ReturnType<typeof useDesktopScreen>
}) {
  const [quality, setQuality] = useState<VncQualityPreset>('fluid')
  const mobile = !desktop || isIos() || navigator.maxTouchPoints > 0
  const { qualityLevel, compressionLevel } = vncQualityLevels(quality, mobile)
  const isScreencast = screen.transport === 'screencast'
  const title = isScreencast ? '内置浏览器' : '云电脑'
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
            <Button type="button" variant="ghost" disabled={screen.busy} aria-pressed={screen.screen?.mode === 'view'}
              onClick={() => void screen.change('view')}>只读查看</Button>
            <Button type="button" variant="ghost" disabled={screen.busy}
              aria-pressed={screen.screen?.mode === 'takeover'} onClick={() => void screen.change('takeover')}>接管操作</Button>
            <Button type="button" variant="ghost" disabled={screen.busy || screen.screen?.mode !== 'takeover'}
              onClick={() => activeWait ? void screen.releaseAndResume(activeWait.id) : void screen.release()}>
              {activeWait ? '交还并继续' : '交还控制'}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {screen.nativeWindowSupported && (
              screen.browserMode === 'headed'
                ? <Button type="button" variant="outline" size="sm" disabled={screen.busy}
                    onClick={() => void screen.switchBrowserMode('headless')}>切回内置</Button>
                : <Button type="button" variant="outline" size="sm" disabled={screen.busy}
                    title="在原生 Chrome 窗口中打开（会短暂重连当前浏览器任务）"
                    onClick={() => void screen.switchBrowserMode('headed')}>原生窗口</Button>
            )}
            <div role="group" aria-label="画质模式" className="inline-flex rounded-full border border-border bg-secondary p-0.5 text-xs">
              <Button type="button" variant="ghost" size="sm"
                className="h-7 rounded-full px-2.5 text-xs aria-pressed:bg-card aria-pressed:shadow-xs"
                aria-pressed={quality === 'fluid'} onClick={() => setQuality('fluid')}>流畅</Button>
              <Button type="button" variant="ghost" size="sm"
                className="h-7 rounded-full px-2.5 text-xs aria-pressed:bg-card aria-pressed:shadow-xs"
                aria-pressed={quality === 'sharp'} onClick={() => setQuality('sharp')}>清晰</Button>
            </div>
          </div>
        </div>
        {screen.waits.length > 0 && (
          <div role="region" aria-label="等待人工接管" className="mx-3 mb-2 flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
            {screen.waits.map((wait) => {
              const targetView = screen.views.find((view) => view.scopeId === wait.scopeId && view.windowAlive)
              return (
                <div key={wait.id} className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{wait.title}</div>
                    <div className="truncate text-muted-foreground">{wait.summary || takeoverReasonLabels[wait.reason]}</div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1">
                    <Button type="button" size="sm" variant="secondary"
                      disabled={screen.busy || !screen.cdpConnected || !targetView}
                      onClick={() => targetView && void screen.focusView(targetView)}>
                      接管此窗口
                    </Button>
                    <Button type="button" size="sm" variant="default"
                      disabled={screen.busy || screen.screen?.mode === 'takeover'}
                      onClick={() => void screen.resumeWait(wait)}>
                      继续执行
                    </Button>
                    <Button type="button" size="sm" variant="ghost"
                      disabled={screen.busy}
                      onClick={() => void screen.cancelWait(wait)}>
                      忽略
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        <div role="group" aria-label="浏览器窗口" className="flex min-w-0 shrink-0 gap-1.5 overflow-x-auto px-3 pb-2">
          {screen.views.filter(view => view.kind === 'main' || view.windowAlive).map(view =>
            <Button key={view.scopeId} type="button" size="sm" variant="outline"
              title={view.label} className="max-w-[min(17rem,80vw)] shrink-0 rounded-full aria-pressed:bg-secondary" disabled={screen.busy || !screen.cdpConnected || !view.windowAlive}
              aria-pressed={activeScopeId === view.scopeId} onClick={() => void screen.selectView(view)}>
              <span className="truncate">{view.kind === 'main' ? '主浏览器' : view.label}</span>
              {(view.needsAttention || screen.waits.some((wait) => wait.scopeId === view.scopeId)) && (
                <span aria-label="需要关注" role="img" className="size-2 shrink-0 rounded-full bg-amber-500" />
              )}
            </Button>)}
        </div>
        {screen.modeSwitching && <p role="status" className="px-4 pb-2 text-xs text-muted-foreground">正在切换浏览器窗口模式…</p>}
        {screen.switchingScopeId && <p role="status" className="px-4 pb-2 text-xs text-muted-foreground">正在切换画面…</p>}
        {screen.cdpConnected === false && <p role="status" className="px-4 pb-2 text-xs text-muted-foreground">浏览器正在重连…</p>}
        {screen.screen && <p className="px-4 pb-2 text-xs text-muted-foreground" role="status">
          {screen.screen.mode === 'takeover'
            ? (activeWait
              ? `你正在控制${title}：完成后点击「交还并继续」自动恢复任务`
              : `你正在控制${title}：完成后点击「交还控制」`)
            : isScreencast
              ? '只读查看：可实时观看 Agent 操作网页，点击画面即可接管'
              : '只读查看：可实时观看 Agent 操作网页'}
        </p>}
        {screen.error && <p role="alert" className="px-4 pb-2 text-sm text-destructive">{screen.error}</p>}
        {screen.screen && (
          isScreencast
            ? <ScreencastCanvas key={screen.screen.url} url={screen.screen.url} scopeId={screen.watchedScopeId}
                viewOnly={screen.screen.mode === 'view'} softKeyboard={mobile} quality={quality}
                onRequestTakeover={() => void screen.requestTakeover()} />
            : <VncCanvas key={screen.screen.url} url={screen.screen.url}
                cutoverRef={screen.cutoverRef} viewOnly={screen.screen.mode === 'view'} softKeyboard={mobile}
                qualityLevel={qualityLevel} compressionLevel={compressionLevel} />
        )}
      </div>
    </Drawer>
  )
}
