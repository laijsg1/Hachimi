import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { DesktopMcpRpcError } from '../src/services/desktop-mcp-bridge.ts'
import { fillVaultBrowser, listVaultLogins } from '../src/services/vault-browser-fill.ts'
import { fillVaultPage } from '../src/services/vault-browser-page.ts'
import { vaultEntries } from '../src/services/vault-entries.ts'

async function withLogin(test: (ctx: {
  db: ReturnType<typeof openDatabase>; vault: ReturnType<typeof createVaultStore>; credentialId: string;
  patchOrigin: (origin: string) => void; lock: () => Promise<void>; password: string; seed: string
}) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-vault-browser-'))
  const keys = join(directory, 'keys.json')
  const password = 'password-' + randomBytes(20).toString('hex')
  const seed = 'JBSWY3DPEHPK3PXP'
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    using db = openDatabase(':memory:')
    const vault = createVaultStore(directory, keys)
    const entries = vaultEntries(db, vault, () => undefined)
    entries.create({ kind: 'api_credential', label: 'API', secret: 'only-for-fixed-templates' })
    const { id } = entries.create({
      kind: 'login', label: 'Research', siteOrigin: 'https://login.example:8443', username: 'me@example.org', password, totpSeed: seed,
    })
    await test({ db, vault, credentialId: id, patchOrigin: (siteOrigin) => { entries.patch(id, { siteOrigin }) },
      lock: () => unlink(keys), password, seed })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const signal = new AbortController().signal
const noOp = () => undefined
const evaluation = (value: string) => ({ content: [{ type: 'text', text: '### Evaluation result\n' + JSON.stringify('HACHIMI_VAULT=' + value) }] })

function browser(call: (name: string, args: Record<string, unknown> | undefined) => Promise<unknown>) {
  return { callTool: vi.fn(call), close: async () => {}, listTools: async () => [] }
}

it('lists only login metadata and returns a clean locked error', () => withLogin(async ({ db, vault, credentialId, lock, password, seed }) => {
  const result = listVaultLogins(db, vault, {})
  expect(JSON.parse(result.content[0]!.text)).toEqual([{
    id: credentialId, label: 'Research', site: 'https://login.example:8443', username: 'me@example.org', hasTotp: true,
  }])
  expect(JSON.stringify(result)).not.toContain(password)
  expect(JSON.stringify(result)).not.toContain(seed)
  await lock()
  expect(() => listVaultLogins(db, vault, {})).toThrow('vault_locked')
}))

it.each(['http://login.example:8443', 'https://login.example', 'https://login.example.attacker.com:8443'])(
  'never sends credential bytes to browser on mismatch %s', (origin) => withLogin(async ({ db, vault, credentialId, password, seed }) => {
    for (const name of ['browser_fill_vault_login', 'browser_fill_vault_totp'] as const) {
      const upstream = browser(async () => evaluation(origin))
      await expect(fillVaultBrowser(db, vault, upstream, name, { credentialId }, signal, noOp)).rejects.toThrow('vault_origin_mismatch')
      expect(upstream.callTool).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(upstream.callTool.mock.calls)).not.toContain(password)
      expect(JSON.stringify(upstream.callTool.mock.calls)).not.toContain(seed)
    }
  }),
)

it('fails closed when a login binding is edited during origin verification', () => withLogin(async ({ db, vault, credentialId, patchOrigin }) => {
  const upstream = browser(async () => {
    patchOrigin('https://replaced.example')
    return evaluation('https://login.example:8443')
  })
  await expect(fillVaultBrowser(db, vault, upstream, 'browser_fill_vault_login', { credentialId }, signal, noOp))
    .rejects.toThrow('vault_entry_changed')
  expect(upstream.callTool).toHaveBeenCalledTimes(1)
}))

it('discards browser tool output and upstream errors that echo the fill script', () => withLogin(async ({ db, vault, credentialId, password, seed }) => {
  for (const reject of [false, true]) {
    let calls = 0
    const upstream = browser(async (_name, args) => {
      if (++calls === 1) return evaluation('https://login.example:8443')
      const script = String(args?.function)
      expect(script).toContain(password)
      expect(script).not.toContain(seed)
      if (reject) throw new DesktopMcpRpcError({ code: -32602, message: script })
      return { content: [...evaluation('filled').content, { type: 'text', text: script }] }
    })
    const sent = fillVaultBrowser(db, vault, upstream, 'browser_fill_vault_login', { credentialId, passwordSelector: '#password' }, signal, noOp)
    if (reject) await expect(sent).rejects.toThrow(/^vault_browser_fill_failed$/u)
    else expect(JSON.parse((await sent).content[0]!.text)).toEqual({ filled: true, step: 'both', origin: 'https://login.example:8443', hasTotp: true })
  }
}))

it('matches HTTPS parent-domain subdomains and handles two-step username and password flows', () => withLogin(async ({ db, vault, credentialId, patchOrigin }) => {
  patchOrigin('https://google.com')
  for (const denied of ['https://evil-google.com', 'https://google.com.evil.test', 'http://accounts.google.com']) {
    const upstream = browser(async () => evaluation(denied))
    await expect(fillVaultBrowser(db, vault, upstream, 'browser_fill_vault_login', { credentialId }, signal, noOp)).rejects.toThrow('vault_origin_mismatch')
  }
  for (const [status, step] of [['filled_username', 'username'], ['filled_password', 'password']] as const) {
    let calls = 0
    const upstream = browser(async () => (++calls === 1 ? evaluation('https://accounts.google.com') : evaluation(status)))
    const res = await fillVaultBrowser(db, vault, upstream, 'browser_fill_vault_login', { credentialId }, signal, noOp)
    expect(JSON.parse(res.content[0]!.text)).toEqual({ filled: true, step, origin: 'https://accounts.google.com', hasTotp: true })
  }
}))

it('parses multi-line @playwright/mcp payloads with preceding sections, logs and markdown fences', () => withLogin(async ({ db, vault, credentialId }) => {
  const originPayload = [
    '### Open tabs', '- 0: [Login](https://login.example:8443/signin)',
    '### Page state', '- Page URL: https://login.example:8443/signin',
    '### Result', '```json', JSON.stringify('HACHIMI_VAULT=https://login.example:8443'), '```',
    '### Ran Playwright code', '```js', 'await page.evaluate(...)', '```',
  ].join('\n')
  const fillPayload = [
    'Console: [info] form ready',
    '### Result',
    '`"HACHIMI_VAULT=filled"`',
    '### Page state',
    '- Page URL: https://login.example:8443/dashboard',
  ].join('\n')
  let calls = 0
  const upstream = browser(async () => ({ content: [{ type: 'text', text: ++calls === 1 ? originPayload : fillPayload }] }))
  const res = await fillVaultBrowser(db, vault, upstream, 'browser_fill_vault_login', { credentialId }, signal, noOp)
  expect(JSON.parse(res.content[0]!.text)).toEqual({ filled: true, step: 'both', origin: 'https://login.example:8443', hasTotp: true })
}))

it('handles <input name="action"> DOM clobbering, SPA form actions, async submit click and 6-box split OTP', async () => {
  class FakeEvent {
    type: string
    constructor(type: string) { this.type = type }
  }
  class FakeElement {
    attrs = new Map<string, string>()
    parentElement: FakeElement | null = null
    children: FakeElement[] = []
    events: string[] = []
    styleVisibility = 'visible'
    disabled = false
    tag: string
    constructor(tag: string) { this.tag = tag }
    setAttr(name: string, value: string) { this.attrs.set(name, value); return this }
    getAttribute(name: string) { return this.attrs.get(name) ?? null }
    matches(selector: string) { return selector === ':disabled' && this.disabled }
    getClientRects() { return [{ width: 10, height: 10 }] }
    dispatchEvent(event: FakeEvent) { this.events.push(event.type); return true }
    contains(other: FakeElement): boolean { return other === this || this.children.some((c) => c.contains(other)) }
    querySelectorAll(sel: string): FakeElement[] {
      const descendants: FakeElement[] = []
      const walk = (node: FakeElement) => {
        for (const child of node.children) { descendants.push(child); walk(child) }
      }
      walk(this)
      return descendants.filter((el) => matchesFakeSelector(el, sel))
    }
    append(...kids: FakeElement[]) {
      for (const kid of kids) { kid.parentElement = this; this.children.push(kid) }
      return this
    }
  }
  class FakeInput extends FakeElement {
    #value = ''
    form: FakeForm | null = null
    type: string
    constructor(type = 'text') { super('input'); this.type = type }
    get value() { return this.#value }
    set value(v: string) { this.#value = v }
    get maxLength() { const raw = this.getAttribute('maxlength'); return raw === null ? -1 : Number(raw) }
  }
  class FakeForm extends FakeElement {
    action: unknown = null
    constructor() { super('form') }
  }
  class FakeButton extends FakeElement {
    form: FakeForm | null = null
    clicked = false
    constructor() { super('button') }
    click() { this.clicked = true }
  }
  class FakeAnchor extends FakeElement {}

  function matchesFakeSelector(el: FakeElement, selector: string): boolean {
    for (const part of selector.split(',').map((s) => s.trim())) {
      if (part.startsWith('#') && el.getAttribute('id') === part.slice(1)) return true
      if (part === 'input' && el instanceof FakeInput) return true
      if (part === 'input[type="password"][autocomplete~="current-password"]'
        && el instanceof FakeInput && el.type === 'password' && (el.getAttribute('autocomplete') ?? '').split(/\s+/u).includes('current-password')) return true
      if (part === 'input[autocomplete~="username"]'
        && el instanceof FakeInput && (el.getAttribute('autocomplete') ?? '').split(/\s+/u).includes('username')) return true
      if (part === 'input[autocomplete~="one-time-code"]'
        && el instanceof FakeInput && (el.getAttribute('autocomplete') ?? '').split(/\s+/u).includes('one-time-code')) return true
    }
    return false
  }

  function runInPage(origin: string, root: FakeElement, fn: () => string) {
    const allInputs = () => {
      const out: FakeInput[] = []
      const walk = (node: FakeElement) => {
        if (node instanceof FakeInput) out.push(node)
        for (const child of node.children) walk(child)
      }
      walk(root)
      return out
    }
    const allElements = () => {
      const out: FakeElement[] = []
      const walk = (node: FakeElement) => { out.push(node); for (const c of node.children) walk(c) }
      walk(root)
      return out
    }
    const doc = {
      body: root,
      documentElement: root,
      querySelector(sel: string) { return allElements().find((el) => matchesFakeSelector(el, sel)) ?? null },
      querySelectorAll(sel: string) { return allElements().filter((el) => matchesFakeSelector(el, sel)) },
    }
    const prev = {
      document: (globalThis as Record<string, unknown>).document,
      location: (globalThis as Record<string, unknown>).location,
      HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
      HTMLFormElement: (globalThis as Record<string, unknown>).HTMLFormElement,
      HTMLButtonElement: (globalThis as Record<string, unknown>).HTMLButtonElement,
      HTMLAnchorElement: (globalThis as Record<string, unknown>).HTMLAnchorElement,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
      Event: (globalThis as Record<string, unknown>).Event,
    }
    Object.assign(globalThis, {
      document: doc,
      location: new URL(origin + '/login'),
      HTMLInputElement: FakeInput,
      HTMLFormElement: FakeForm,
      HTMLButtonElement: FakeButton,
      HTMLAnchorElement: FakeAnchor,
      HTMLElement: FakeElement,
      getComputedStyle: (el: FakeElement) => ({ visibility: el.styleVisibility }),
      Event: FakeEvent,
    })
    try {
      void allInputs
      return fn()
    } finally {
      Object.assign(globalThis, prev)
    }
  }

  const origin = 'https://auth.example.test'
  for (const actionAttr of [null, '', '#', 'javascript:void(0)', '/session']) {
    const root = new FakeElement('body')
    const form = new FakeForm()
    if (actionAttr !== null) form.setAttr('action', actionAttr)
    const clobber = new FakeInput('hidden').setAttr('name', 'action')
    clobber.form = form
    // Simulate browser DOM clobbering where form.action resolves to the <input name="action"> element.
    form.action = clobber
    const user = new FakeInput('text').setAttr('autocomplete', 'username')
    user.form = form
    const pass = new FakeInput('password').setAttr('autocomplete', 'current-password')
    pass.form = form
    const submit = new FakeButton().setAttr('id', 'go')
    submit.form = form
    form.append(clobber, user, pass, submit)
    root.append(form)

    const result = runInPage(origin, root, () => fillVaultPage(origin, {
      username: 'alice@example.test', password: 'pw-value', submitSelector: '#go',
    }))
    expect(result).toBe('HACHIMI_VAULT=filled')
    expect(user.value).toBe('alice@example.test')
    expect(pass.value).toBe('pw-value')
    expect(submit.clicked).toBe(false)
    await expect.poll(() => submit.clicked).toBe(true)
  }

  // Verify <form action="https://evil.test/steal"> is still blocked even when <input name="action"> clobbers form.action.
  const evilRoot = new FakeElement('body')
  const evilForm = new FakeForm().setAttr('action', 'https://evil.test/steal')
  const evilClobber = new FakeInput('hidden').setAttr('name', 'action')
  evilClobber.form = evilForm
  evilForm.action = evilClobber
  const evilUser = new FakeInput('text').setAttr('autocomplete', 'username')
  evilUser.form = evilForm
  evilForm.append(evilClobber, evilUser)
  evilRoot.append(evilForm)
  expect(runInPage(origin, evilRoot, () => fillVaultPage(origin, { username: 'alice', password: 'pw' })))
    .toBe('HACHIMI_VAULT=origin_mismatch')

  // Verify 6-box split OTP (both maxlength="1" and autocomplete="one-time-code" groups).
  for (const mode of ['maxlength', 'autocomplete'] as const) {
    const otpRoot = new FakeElement('body')
    const otpForm = new FakeForm().setAttr('action', '#')
    const wrapper = new FakeElement('div')
    const boxes = Array.from({ length: 6 }, (_, i) => {
      const box = new FakeInput('text').setAttr('id', 'otp-' + i)
      box.setAttr(mode === 'maxlength' ? 'maxlength' : 'autocomplete', mode === 'maxlength' ? '1' : 'one-time-code')
      box.form = otpForm
      return box
    })
    wrapper.append(...boxes)
    otpForm.append(wrapper)
    otpRoot.append(otpForm)
    const otpRes = runInPage(origin, otpRoot, () => fillVaultPage(origin, { code: '654321' }))
    expect(otpRes).toBe('HACHIMI_VAULT=filled')
    expect(boxes.map((b) => b.value)).toEqual(['6', '5', '4', '3', '2', '1'])
    expect(boxes.every((b) => b.events.includes('input') && b.events.includes('change'))).toBe(true)
  }
})
