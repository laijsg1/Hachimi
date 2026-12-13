# Hachimi APNs Push Relay

Zero-retention APNs push notification relay for Hachimi, supporting Cloudflare Workers + D1 in production and a zero-dependency Node 24 in-memory server (`127.0.0.1:18792`) for local development.

## Local Development (Node 24.11+)

From `apps/push-relay`, run:

```sh
node src/main.ts
```

Check health:

```sh
curl -fsS http://127.0.0.1:18792/health
```

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `APNS_KEY_ID` | Unset | 10-character Apple APNs `.p8` key identifier. |
| `APNS_TEAM_ID` | Unset | 10-character Apple Developer Team ID (set in gitignored `wrangler.local.jsonc` or environment). |
| `APNS_PRIVATE_KEY` | Unset | PKCS#8 `.p8` EC P-256 private key (with or without PEM armor / `\n` escapes). |
| `APNS_TOPIC` | `com.hachimiagent.app` | Server-enforced APNs bundle topic (`apns-topic`). |
| `APNS_ENV` | `production` | Upstream Apple host (`production` or `sandbox`). |
| `APNS_ORIGIN` | Unset | Optional HTTP/HTTPS origin override for local tests/mocks. |
| `MAX_DAILY_DEVICE_PUSHES` | `500` | Per-installation UTC daily push quota. |
| `MAX_DAILY_GLOBAL_PUSHES` | `25000` | Global UTC daily push quota. |
| `BROKER_HOST` | `127.0.0.1` | Node listener address (`127.0.0.1` or `::1`). |
| `BROKER_PORT` | `18792` | Node listener port. |
| `BROKER_REGISTRATION_MODE` | `open` | Set to `closed` to reject new installations while keeping existing tokens active. |
| `BROKER_REGISTRATION_TOKEN` | Unset | Optional shared secret required in `x-broker-registration-token` when registering. |
| `BROKER_CORS_ORIGINS` | Unset | Comma-separated exact browser origins. Requests without an `Origin` header are allowed. |

## Cloudflare Workers and D1 Deployment

1. Create the D1 database and update `database_id` in gitignored `wrangler.local.jsonc`:

```sh
npx wrangler d1 create hachimi-push-relay
```

2. Apply D1 migrations:

```sh
npx wrangler d1 migrations apply hachimi-push-relay --remote
```

3. Upload APNs secrets (and optional registration secret) as Worker secrets:

```sh
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_PRIVATE_KEY
# Optional shared registration secret:
npx wrangler secret put BROKER_REGISTRATION_TOKEN
```

4. Deploy the Worker and verify `/health`:

```sh
npx wrangler deploy --config wrangler.local.jsonc
curl -fsS https://push.hachimi-agent.com/health
```

### D1 Quota & Pricing Notes

- Each `POST /v1/push` request checks pre-auth IP rate limiting in memory at the Cloudflare edge (`PREAUTH_LIMITER`) before querying D1, protecting D1 read units from invalid-token floods.
- Authenticated requests touch `installations.last_seen_at_ms` at most once per hour (`waitUntil`) and run an atomic conditional increment across `push_usage_daily` and `push_usage_global_daily`.
- Free Cloudflare D1 allowance covers 5M rows read/day and 100K rows written/day; `MAX_DAILY_GLOBAL_PUSHES=25000` keeps daily writes comfortably within free-tier bounds while allowing 500 pushes/day per installation.

### Hachimi Gateway Environment Configuration

Mac Desktop and VPS systemd inject `HACHIMI_DEFAULT_PUSH_RELAY_URL=https://push.hachimi-agent.com` by default.
To override or disable:

```sh
# Point to a self-hosted or local dev relay:
HACHIMI_PUSH_RELAY_URL=http://127.0.0.1:18792
# Optional, if BROKER_REGISTRATION_TOKEN is set on the relay:
HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN=<registration-secret>
# Disable hosted push relay completely:
HACHIMI_PUSH_RELAY_URL=off
```

To revoke an abusive installation in D1 without affecting other devices (returns `403 installation_disabled` so the gateway will not silently re-register):

```sql
UPDATE installations
SET disabled_at_ms = unixepoch('subsec') * 1000
WHERE id = '<installation-id>';
```

## Protocol Summary

- `GET /health` -> `200 { status: "ok", configured, keyValid, env, topic }`
- `POST /v1/installations` -> `201 { installationId, token }`
- `POST /v1/push` (`Authorization: Bearer <token>`, JSON body `<= 8 KiB`):
  - Validates `{ deviceToken, apnsId?, expiration?, payload: { aps: { alert: { title, body }, sound?, 'thread-id'? }, body?: { kind, sessionId, ... } } }`
  - Enforces re-serialized payload `<= 4096` bytes (`413 payload_too_large` if exceeded)
  - Signs ES256 APNs JWT (45-minute cache, 403 single retry with storm cooldown) and forwards to Apple APNs
  - Returns `{ status, reason }` with header `x-push-relay-upstream: apns`, or `502 { error: "apns_unreachable" }` on upstream transport failure
  - Zero-retention: never stores or logs notification content, session IDs, apns IDs, or device push tokens.

Run tests from repository root:

```sh
node --test apps/push-relay/tests/relay.test.ts
```
