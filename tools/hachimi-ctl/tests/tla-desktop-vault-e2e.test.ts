import { randomBytes, randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vaultEntrySchema } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { DesktopFileHandoff } from '../../../apps/server/src/desktop-daemon/file-handoff.ts'
import { createDesktopDaemonServer } from '../../../apps/server/src/desktop-daemon/http-server.ts'
import { detectLocalBrowserExecutable, LocalBrowserManager } from '../../../apps/server/src/desktop-daemon/local-browser.ts'
import { DesktopScopeController } from '../../../apps/server/src/desktop-daemon/scope-controller.ts'
import { DesktopVaultTransactionManager } from '../../../apps/server/src/desktop-daemon/vault-tx.ts'
import { answerApns, localApns } from './support/apns.ts'
import { appsGateway } from './support/apps-gateway.ts'
import { startScopedDesktopDaemon } from './support/scoped-desktop.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 15_000, interval: 25 }

function desktopCall(name: string, args: object, expectResult: { expect?: string; expectPrefix?: string }) {
  return { type: 'mcp_call', server: 'hachimi_desktop', name, arguments: args, ...expectResult }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe('TLA+ desktop vault fence e2e', () => {
  it('records zero dispatched_unknown receipts on pre-submit 423 human takeover fence and completes cleanly after unfence', async () => {
    const apns = await localApns((_req, res) => answerApns(res, 200))
    cleanups.push(() => apns.close())
    const fixture = await workbenchFixture(apns.url)
    cleanups.push(() => fixture.close())
    const { root, database } = fixture.isolation
    let hasLocalBrowser = false
    try {
      detectLocalBrowserExecutable()
      hasLocalBrowser = true
    } catch {
      hasLocalBrowser = false
    }
    const daemon = hasLocalBrowser
      ? await (async () => {
        const manager = new LocalBrowserManager({ profileDir: join(root, 'chrome') })
        const controller = new DesktopScopeController({
          localBrowser: manager,
          lazyStart: false,
          files: new DesktopFileHandoff({ stateDir: join(root, 'daemon'), humanDownloadsDir: join(root, 'downloads') }),
        })
        await controller.start()
        const vault = new DesktopVaultTransactionManager(controller)
        const server = createDesktopDaemonServer({ controller, vault })
        const addr = await server.listen('127.0.0.1', 0)
        return {
          url: `http://127.0.0.1:${addr.port}/mcp`,
          context: manager.getContext()!,
          controller,
          vault,
          async close() {
            await server.close()
            await controller.close()
          },
        }
      })()
      : await startScopedDesktopDaemon(root, { focusStrategy: 'cdp-direct' })
    cleanups.push(() => daemon.close())

    const suffix = randomBytes(4).toString('hex')
    const origin = 'https://vault-fence-' + suffix + '.example.test'
    await daemon.context.route('**/login*', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><body><form method="post" action="/login">
        <input id="user" type="email" autocomplete="username">
        <input id="pin" type="password" autocomplete="current-password">
        <button id="submit" onclick="this.dataset.clicked='yes'; event.preventDefault()">Sign in</button>
      </form></body></html>`,
    }))

    const options = await appsGateway(root, 'https://mcp.test')
    const password = 'pw_' + randomBytes(16).toString('hex')
    const username = 'fence@example.org'

    await fixture.start({ steps: [] }, {
      ...options,
      vncPort: 5901,
      desktopMcpUrl: daemon.url,
      localMode: true,
      localAgyHome: join(root, 'agy-home'),
      requireAgyProfile: true,
    })

    const entryRes = await fixture.api('vault/entries', 'POST', {
      kind: 'login',
      label: 'Takeover fence test',
      username,
      siteOrigin: origin + '/login',
      password,
    })
    expect(entryRes.status).toBe(201)
    const { id: credentialId } = vaultEntrySchema.parse(await entryRes.json())

    const turn1Prompt = 'vault-fence-turn1-' + randomUUID()
    const turn2Prompt = 'vault-fence-turn2-' + randomUUID()
    await writeFile(join(root, 'scenario.json'), JSON.stringify({
      usage: true,
      steps: [],
      variants: [
        {
          channel: 'worker',
          startsWith: turn1Prompt,
          steps: [
            desktopCall('browser_navigate', { url: origin + '/login' }, { expectPrefix: 'Page URL: ' + origin + '/login' }),
            gate('before-vault-fill'),
            desktopCall('browser_fill_vault_login', { credentialId, passwordSelector: '#pin', submitSelector: '#submit' }, { expect: 'HTTP 423' }),
            gate('after-423'),
            desktopCall('browser_request_human_takeover', { reason: 'login_required', summary: '人工释放后可继续' }, { expectPrefix: '{"ok":true' }),
            chunk('423中止且未污染回执'),
          ],
        },
        {
          channel: 'worker',
          startsWith: turn2Prompt,
          steps: [
            desktopCall('browser_fill_vault_login', { credentialId, passwordSelector: '#pin', submitSelector: '#submit' }, {
              expect: JSON.stringify({ filled: true, step: 'both', origin, hasTotp: false }),
            }),
            chunk('释放后登录提交成功'),
          ],
        },
      ],
    }))

    const threads = threadApi(fixture)
    const created = await threads.create({ localId: randomUUID(), title: 'Vault takeover fence', text: turn1Prompt, desktop: false })
    const threadId = created.taskThread.sessionId
    await expect.poll(() => fixture.reached('before-vault-fill'), poll).toBe(true)

    const origFill = daemon.vault.fill.bind(daemon.vault)
    const fills = vi.spyOn(daemon.vault, 'fill')
    fills.mockImplementationOnce(async (params) => {
      const status = await daemon.controller.controlReconcile({ controllerEpoch: 1 })
      await daemon.controller.controlFence({
        controllerEpoch: 1,
        controlSeq: status.controlSeq + 1,
        browserEpoch: status.browserEpoch,
        leaseId: 1,
        targetScopeId: params.scopeId,
        drainTimeoutMs: 100,
      })
      const abort = new AbortController()
      abort.abort()
      return origFill({ ...params, signal: AbortSignal.any([params.signal, abort.signal]) })
    })

    await fixture.release('before-vault-fill')
    await expect.poll(() => fixture.reached('after-423'), poll).toBe(true)

    {
      using db = openDatabase(database)
      expect(db.prepare("SELECT count(*) AS n FROM operation_receipts WHERE status = 'dispatched_unknown'").get()).toEqual({ n: 0 })
    }
    const page = daemon.context.pages().find((candidate) => candidate.url().startsWith(origin + '/login'))!
    expect(await page.locator('#pin').inputValue()).toBe('')
    expect(await page.locator('#submit').getAttribute('data-clicked')).toBeNull()

    const fencedStatus = daemon.controller.getStatus()
    await daemon.controller.controlUnfence({
      controllerEpoch: 1,
      controlSeq: fencedStatus.controlSeq + 1,
      browserEpoch: fencedStatus.browserEpoch,
      leaseId: 1,
    })

    await fixture.release('after-423')
    await expect.poll(
      async () => (await threads.messages(threadId)).some((m) => m.role === 'assistant' && m.text.includes('423中止且未污染回执')),
      poll,
    ).toBe(true)

    {
      using db = openDatabase(database)
      expect(db.prepare("SELECT count(*) AS n FROM operation_receipts WHERE status = 'dispatched_unknown'").get()).toEqual({ n: 0 })
      expect(db.prepare("SELECT count(*) AS n FROM desktop_takeover_waits WHERE session_id = ? AND status = 'waiting'").get(threadId))
        .toEqual({ n: 1 })
      expect(db.prepare("SELECT status FROM session_bindings WHERE chain_id IS NOT NULL ORDER BY rowid DESC LIMIT 1").get())
        .toEqual({ status: 'ready' })
    }

    const followRes = await fixture.api('task-threads/' + threadId + '/messages', 'POST', {
      localId: randomUUID(),
      text: turn2Prompt,
      desktop: false,
    })
    expect(followRes.status).toBe(200)
    await expect.poll(
      async () => (await threads.messages(threadId)).some((m) => m.role === 'assistant' && m.text.includes('释放后登录提交成功')),
      poll,
    ).toBe(true)

    expect(await page.locator('#user').inputValue()).toBe(username)
    expect(await page.locator('#pin').inputValue()).toBe(password)
    expect(await page.locator('#submit').getAttribute('data-clicked')).toBe('yes')
    expect(fills).toHaveBeenCalledTimes(2)
    {
      using db = openDatabase(database)
      expect(db.prepare("SELECT count(*) AS n FROM operation_receipts WHERE status = 'dispatched_unknown'").get()).toEqual({ n: 0 })
      expect(db.prepare("SELECT count(*) AS n FROM desktop_takeover_waits WHERE session_id = ? AND status = 'waiting'").get(threadId))
        .toEqual({ n: 0 })
    }
  }, 45_000)
})
