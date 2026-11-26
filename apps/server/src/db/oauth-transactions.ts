import type { DatabaseSync } from 'node:sqlite'
import type { AppKind } from './apps.ts'

export type OauthTransaction = {
  state: string; verifier_record_version: number; kind: AppKind; target_id: string; issuer: string; resource: string
  redirect_uri: string; metadata: string; created_at_ms: number; expires_at_ms: number; consumed_at_ms: number | null
}

export function insertOauth(db: DatabaseSync, value: OauthTransaction) {
  db.prepare(`
    INSERT INTO oauth_transactions (state, verifier_record_version, kind, target_id, issuer, resource, redirect_uri,
      metadata, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(value.state, value.verifier_record_version, value.kind, value.target_id, value.issuer, value.resource,
    value.redirect_uri, value.metadata, value.created_at_ms, value.expires_at_ms)
}

export function findOauth(db: DatabaseSync, state: string) {
  return db.prepare('SELECT * FROM oauth_transactions WHERE state = ?').get(state) as OauthTransaction | undefined
}

export function consumeOauth(db: DatabaseSync, entry: OauthTransaction, now: number) {
  return db.prepare(`
    UPDATE oauth_transactions SET consumed_at_ms = ?
    WHERE state = ? AND kind = ? AND target_id = ? AND issuer = ? AND resource = ? AND redirect_uri = ?
      AND consumed_at_ms IS NULL AND created_at_ms <= ? AND expires_at_ms > ?
  `).run(now, entry.state, entry.kind, entry.target_id, entry.issuer, entry.resource, entry.redirect_uri, now, now).changes === 1
}

export function expiredOauth(db: DatabaseSync, now: number) {
  return db.prepare('SELECT * FROM oauth_transactions WHERE expires_at_ms <= ?').all(now) as unknown as OauthTransaction[]
}

export function cancelOauth(db: DatabaseSync, kind: AppKind, target: string, now: number) {
  return db.prepare(`
    UPDATE oauth_transactions SET consumed_at_ms = ?
    WHERE kind = ? AND target_id = ? AND consumed_at_ms IS NULL RETURNING *
  `).all(now, kind, target) as unknown as OauthTransaction[]
}

export function deleteOauth(db: DatabaseSync, state: string) {
  db.prepare('DELETE FROM oauth_transactions WHERE state = ?').run(state)
}
