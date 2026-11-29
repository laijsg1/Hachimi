import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { DesktopMcpRpcError } from '../src/services/desktop-mcp-bridge.ts'
import { fillVaultBrowser, listVaultLogins } from '../src/services/vault-browser-fill.ts'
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
