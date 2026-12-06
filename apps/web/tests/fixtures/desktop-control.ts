import { createServer, type ServerResponse } from 'node:http'
import type { DesktopView } from '@hachimi/protocol'

// Companion to the isolated RFB screen. Only the upstream browser/window system is simulated.
export function fixtureDesktopControl(onFocus: (view: DesktopView) => void) {
  const main: DesktopView = { scopeId: 'main', kind: 'main', ownerId: 'main', label: '主浏览器', incarnation: 0,
    tabCount: 1, activeUrl: '', activeTitle: '', needsAttention: false, windowAlive: true, lastActiveAtMs: Date.now() }
  const scopes = new Map([[main.scopeId, main]])
  const events = new Set<ServerResponse>()
  let incarnation = 0
  let controllerEpoch = 0
  let controlSeq = 0
  let focusedScopeId = 'main'
  let leaseId = 0
  let takeoverGen = 0
  const browserEpoch = 1
  const views = () => [...scopes.values()]
  const status = () => ({ cdpConnected: true, cdpState: 'connected', controllerEpoch, browserEpoch, controlSeq, focusedScopeId,
    daemonFence: leaseId ? 'fenced' : 'open', daemonFenceOwner: leaseId, takeoverGen, views: views() })

  return createServer(async (req, res) => {
    function reply(data: unknown, code = 200) {
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    }
    if (req.url === '/control/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify(status()) + '\n\n')
      events.add(res)
      res.on('close', () => events.delete(res))
      return
    }
    if (req.method === 'GET') return reply(status())
    const chunks: Buffer[] = []
    for await (const chunk of req) if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      controllerEpoch: number; controlSeq: number; targetScopeId: string; expectedOwnerId?: string; expectedIncarnation?: number
      scopeId: string; ownerId: string; label: string; grantGen: number; leaseId: number; restoreMain?: boolean
    }
    switch (req.url) {
      case '/control/reconcile':
        controllerEpoch = body.controllerEpoch
        return reply(status())
      case '/control/scopes/activate': {
        const view: DesktopView = { ...main, kind: 'worker', scopeId: body.scopeId, label: body.label,
          ownerId: body.ownerId, incarnation: ++incarnation, needsAttention: true }
        scopes.set(view.scopeId, view)
        for (const listener of events) listener.write('data: ' + JSON.stringify({ type: 'views_changed', browserEpoch, views: views() }) + '\n\n')
        return reply({ ...view, grantGen: body.grantGen })
      }
      case '/control/scopes/revoke': return reply({ ok: true })
      case '/control/fence':
      case '/control/focus': {
        const target = scopes.get(body.targetScopeId)
        if (!target || body.controllerEpoch !== controllerEpoch || body.controlSeq <= controlSeq
          || target.ownerId !== body.expectedOwnerId || target.incarnation !== body.expectedIncarnation
          || (req.url === '/control/focus' && leaseId !== body.leaseId)) return reply({ error: 'focus_mismatch' }, 409)
        if (req.url === '/control/fence') takeoverGen++
        leaseId = body.leaseId
        controlSeq = body.controlSeq
        focusedScopeId = target.scopeId
        onFocus(target)
        return reply({ ok: true, browserEpoch, controlSeq, takeoverGen, activeXid: target.incarnation + 1, focusedScopeId })
      }
      case '/control/view-focus': {
        const target = scopes.get(body.targetScopeId)
        if (!target || leaseId !== 0 || body.controllerEpoch !== controllerEpoch || body.controlSeq <= controlSeq
          || (body.expectedOwnerId !== undefined && target.ownerId !== body.expectedOwnerId)
          || (body.expectedIncarnation !== undefined && target.incarnation !== body.expectedIncarnation)) {
          return reply({ error: leaseId !== 0 ? 'desktop_fenced' : 'focus_mismatch' }, 409)
        }
        controlSeq = body.controlSeq
        focusedScopeId = target.scopeId
        onFocus(target)
        for (const listener of events) {
          listener.write('data: ' + JSON.stringify({ type: 'views_changed', browserEpoch, focusedScopeId, views: views() }) + '\n\n')
        }
        return reply({ ok: true, browserEpoch, controlSeq, activeXid: target.incarnation + 1, focusedScopeId })
      }
      case '/control/unfence':
        if (body.leaseId === leaseId) {
          leaseId = 0
          if (body.restoreMain !== false) {
            focusedScopeId = 'main'
            onFocus(main)
          }
        }
        return reply({ ok: true, lifted: !leaseId, controlSeq: body.controlSeq, browserEpoch })
      default: return reply({ error: 'missing' }, 404)
    }
  })
}
