import type { Page } from '@playwright/test'

// Interrupt the event stream while keeping the foreground pane and HTTP requests alive.
export async function interceptSessionSocket(page: Page) {
  let disconnect: (() => Promise<void>) | undefined
  await page.routeWebSocket('**/ws?*', (socket) => {
    const server = socket.connectToServer()
    disconnect = async () => {
      await server.close({ code: 1012 })
      await socket.close({ code: 1012 })
    }
  })
  return async () => {
    if (!disconnect) throw new Error('No connected session socket')
    const retry = page.waitForRequest('**/api/ws-ticket')
    await page.route('**/api/ws-ticket', (route) => route.abort())
    await disconnect()
    await retry
    return () => page.unroute('**/api/ws-ticket')
  }
}
