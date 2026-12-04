import { useState } from 'react'
import { isIos } from '../framework/native/platform.ts'
import { Drawer } from '../framework/components/Drawer.tsx'
import { VncCanvas, vncQualityLevels } from '../framework/components/VncCanvas.tsx'
import type { VncQualityPreset } from '../framework/components/VncCanvas.tsx'
import type { useDesktopScreen } from '../framework/sync/use-desktop-screen.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function CloudDesktopPane({ desktop, screen }: {
  desktop: boolean
  screen: ReturnType<typeof useDesktopScreen>
}) {
  const [quality, setQuality] = useState<VncQualityPreset>('fluid')
  const mobile = !desktop || isIos() || navigator.maxTouchPoints > 0
  const { qualityLevel, compressionLevel } = vncQualityLevels(quality, mobile)

  return (
    <Drawer title="云电脑" side="right" full inline={desktop} onClose={screen.close}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-1 px-3 pb-3">
          <div className="flex flex-wrap gap-1">
            <Button type="button" variant="ghost" disabled={screen.busy} aria-pressed={screen.screen?.mode === 'view'}
              onClick={() => screen.change('view')}>只读查看</Button>
            <Button type="button" variant="ghost" disabled={screen.busy}
              aria-pressed={screen.screen?.mode === 'takeover'} onClick={() => screen.change('takeover')}>接管操作</Button>
            <Button type="button" variant="ghost" disabled={screen.busy || screen.screen?.mode !== 'takeover'}
              onClick={screen.release}>交还控制</Button>
          </div>
          <div role="group" aria-label="画质模式" className="inline-flex rounded-full border border-border bg-secondary p-0.5 text-xs">
            <Button type="button" variant="ghost" size="sm"
              className="h-7 rounded-full px-2.5 text-xs aria-pressed:bg-card aria-pressed:shadow-xs"
              aria-pressed={quality === 'fluid'} onClick={() => setQuality('fluid')}>流畅</Button>
            <Button type="button" variant="ghost" size="sm"
              className="h-7 rounded-full px-2.5 text-xs aria-pressed:bg-card aria-pressed:shadow-xs"
              aria-pressed={quality === 'sharp'} onClick={() => setQuality('sharp')}>清晰</Button>
          </div>
        </div>
        <div role="group" aria-label="浏览器窗口" className="flex min-w-0 shrink-0 gap-1.5 overflow-x-auto px-3 pb-2">
          {screen.views.filter(view => view.kind === 'main' || view.windowAlive).map(view =>
            <Button key={view.scopeId} type="button" size="sm" variant="outline"
              title={view.label} className="max-w-[min(17rem,80vw)] shrink-0 rounded-full aria-pressed:bg-secondary" disabled={screen.busy || !screen.cdpConnected || !view.windowAlive}
              aria-pressed={screen.focusedScopeId === view.scopeId} onClick={() => void screen.focusView(view)}>
              <span className="truncate">{view.kind === 'main' ? '主浏览器' : view.label}</span>
              {view.needsAttention && <span aria-label="需要关注" role="img" className="size-2 shrink-0 rounded-full bg-amber-500" />}
            </Button>)}
        </div>
        {screen.switchingScopeId && <p role="status" className="px-4 pb-2 text-xs text-muted-foreground">正在切换画面…</p>}
        {screen.cdpConnected === false && <p role="status" className="px-4 pb-2 text-xs text-muted-foreground">浏览器正在重连…</p>}
        {screen.screen && <p className="px-4 pb-2 text-xs text-muted-foreground" role="status">
          {screen.screen.mode === 'takeover' ? '你正在控制云电脑：完成后点击「交还控制」' : '只读查看：可实时观看 Agent 操作网页'}
        </p>}
        {screen.error && <p role="alert" className="px-4 pb-2 text-sm text-destructive">{screen.error}</p>}
        {screen.screen && <VncCanvas key={screen.screen.url} url={screen.screen.url}
          cutoverRef={screen.cutoverRef} viewOnly={screen.screen.mode === 'view'} softKeyboard={mobile}
          qualityLevel={qualityLevel} compressionLevel={compressionLevel} />}
      </div>
    </Drawer>
  )
}
