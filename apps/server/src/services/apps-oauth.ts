import { createHash, randomBytes } from 'node:crypto'
import type { AppKind } from '../db/apps.ts'
import { vaultState } from '../db/broker.ts'
import type { openDatabase } from '../db/database.ts'
import { cancelOauth, consumeOauth, deleteOauth, expiredOauth, findOauth, insertOauth } from '../db/oauth-transactions.ts'
import type { OauthTransaction } from '../db/oauth-transactions.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import { canonicalJson, hash } from './broker-tools.ts'

export const oauthCallbackPath = '/mcp-oauth/callback'
const oauthTtl = 5 * 60_000

type Binding = { kind: AppKind; targetId: string; issuer: string; resource: string }
type PrepareRedeem = (entry: OauthTransaction, callback: URLSearchParams) => (verifier: string) => Promise<void>

function verifierBinding(entry: Pick<OauthTransaction, 'state' | 'kind' | 'target_id' | 'issuer' | 'resource' | 'redirect_uri'>) {
  const { state, kind, target_id, issuer, resource, redirect_uri } = entry
  return { recordId: 'oauth_' + hash(state), kind: 'oauth_verifier',
    bindingHash: hash(canonicalJson([state, kind, target_id, issuer, resource, redirect_uri])) }
}

function invalid() {
  return new BrokerError(400, 'apps_oauth_callback_invalid')
}

function callbackUri(configured: string, localMode: boolean) {
  const url = new URL(configured)
  if (configured !== url.href || url.pathname !== oauthCallbackPath || url.search || url.hash || url.username || url.password
    || (url.protocol !== 'https:' && !(localMode && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port))) {
    throw new Error('apps_oauth_redirect_uri_invalid')
  }
  return url
}

export function createAppsOauth(db: ReturnType<typeof openDatabase>, vault: VaultStore, configuredUri?: string, clock = Date.now, localMode = false) {
  let redirect = configuredUri ? callbackUri(configuredUri, localMode) : undefined

  function removeVerifier(entry: OauthTransaction) {
    if (vault.status().status === 'ready') vault.remove(verifierBinding(entry), entry.verifier_record_version)
  }

  function start({ kind, targetId, issuer, resource }: Binding) {
    if (!redirect) throw new BrokerError(503, 'apps_oauth_redirect_unconfigured')
    const now = clock()
    const epoch = vaultState(db).epoch
    for (const old of expiredOauth(db, now)) {
      removeVerifier(old)
      deleteOauth(db, old.state)
    }
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const entry = {
      state, kind, target_id: targetId, issuer, resource, redirect_uri: redirect.href,
      created_at_ms: now, expires_at_ms: now + oauthTtl, consumed_at_ms: null,
    }
    return {
      state, challenge, redirectUri: redirect.href, expiresAtMs: entry.expires_at_ms,
      save(metadata: object) {
        if (epoch !== vaultState(db).epoch || clock() >= entry.expires_at_ms) throw invalid()
        for (const old of cancelOauth(db, kind, targetId, clock())) removeVerifier(old)
        const secret = vault.write(verifierBinding(entry), Buffer.from(verifier))
        insertOauth(db, { ...entry, verifier_record_version: secret.version, metadata: JSON.stringify({ ...metadata, challenge, epoch }) })
      },
    }
  }

  async function complete(callbackUrl: string, prepare: Record<AppKind, PrepareRedeem>) {
    let url: URL
    try { url = new URL(callbackUrl) } catch { throw invalid() }
    const rawRedirect = callbackUrl.split('?', 1)[0]
    if (!redirect || rawRedirect !== redirect.href || url.hash || callbackUrl.length > 8192) throw invalid()
    const query = url.searchParams
    const state = query.get('state')
    if (!state || !/^[A-Za-z0-9_-]{43}$/u.test(state) || new Set(query.keys()).size !== [...query.keys()].length) throw invalid()
    const entry = findOauth(db, state)
    if (!entry || entry.redirect_uri !== redirect.href || entry.consumed_at_ms !== null || entry.expires_at_ms <= clock()
      || (query.has('iss') && query.get('iss') !== entry.issuer)
      || (query.has('resource') && query.get('resource') !== entry.resource)
      || (query.has('redirect_uri') && query.get('redirect_uri') !== entry.redirect_uri)) throw invalid()
    const verifier = vault.use(verifierBinding(entry), entry.verifier_record_version, (secret) => secret.toString('utf8'))
    const metadata: { challenge: string; epoch: number } = JSON.parse(entry.metadata)
    if (metadata.epoch !== vaultState(db).epoch || createHash('sha256').update(verifier).digest('base64url') !== metadata.challenge) throw invalid()
    const redeem = prepare[entry.kind](entry, query)
    if (!consumeOauth(db, entry, clock())) throw invalid()
    try {
      await redeem(verifier)
      return { kind: entry.kind, targetId: entry.target_id }
    } finally {
      removeVerifier(entry)
    }
  }

  return {
    start, complete,
    bindLocalPort(port: number) {
      if (localMode && !redirect) redirect = callbackUri('http://127.0.0.1:' + port + oauthCallbackPath, true)
    },
    cancel(kind: AppKind, targetId: string) {
      for (const entry of cancelOauth(db, kind, targetId, clock())) removeVerifier(entry)
    },
  }
}

export type AppsOauth = ReturnType<typeof createAppsOauth>
