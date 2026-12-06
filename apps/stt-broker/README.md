# Hachimi STT Broker

Speech-to-text WebSocket proxy and quota-metering broker for Hachimi, supporting Cloudflare Workers + D1 in production and a zero-dependency Node 24 in-memory server (`127.0.0.1:18791`) for local development.

## Local Development (Node 24.11+)

From `apps/stt-broker`, run:

```sh
node src/main.ts
```

Check health:

```sh
curl -fsS http://127.0.0.1:18791/health
```

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | Unset | OpenAI Realtime API key (`gpt-live-transcribe`). |
| `GEMINI_API_KEY` | Unset | Google Gemini API key (`gemini-3.5-transcribe-live`). |
| `PRIMARY_PROVIDER` | `openai` | Primary STT provider (`openai` or `gemini`). |
| `OPENAI_MONTHLY_CAP_CENTS` | `8500` | Soft monthly budget cap in cents ($85) before auto-fallback. |
| `GEMINI_MONTHLY_CAP_CENTS` | `5000` | Soft monthly budget cap in cents ($50). |
| `OPENAI_CENTS_PER_MINUTE` | `1` | Integer cents charged per started minute on OpenAI. |
| `GEMINI_CENTS_PER_MINUTE` | `1` | Integer cents charged per started minute on Gemini. |
| `MAX_SESSION_SECONDS` | `300` | Hard per-session PCM duration cap in seconds (`MAX_SESSION_SECONDS * 24000 * 2` bytes). |
| `MAX_DAILY_DEVICE_SECONDS` | `3600` | Per-installation UTC daily quota in seconds. |
| `MAX_DAILY_GLOBAL_SECONDS` | `86400` | Global UTC daily quota in seconds. |
| `OPENAI_WS_ORIGIN` | `https://api.openai.com` | Override OpenAI WebSocket origin (tests/mocks). |
| `GEMINI_WS_ORIGIN` | `https://generativelanguage.googleapis.com` | Override Gemini WebSocket origin (tests/mocks). |
| `BROKER_HOST` | `127.0.0.1` | Node listener address (`127.0.0.1` or `::1`). |
| `BROKER_PORT` | `18791` | Node listener port. |
| `BROKER_REGISTRATION_MODE` | `open` | Set to `closed` to reject new installations while keeping existing tokens active. |
| `BROKER_REGISTRATION_TOKEN` | Unset | Optional shared secret required in `x-broker-registration-token` when registering. |
| `BROKER_CORS_ORIGINS` | Unset | Comma-separated exact browser origins. Requests without an `Origin` header are allowed. |

## Cloudflare Workers and D1 Deployment

1. Create the D1 database and update `database_id` in `wrangler.jsonc`:

```sh
npx wrangler d1 create hachimi-stt-broker
```

2. Apply D1 migrations:

```sh
npx wrangler d1 migrations apply hachimi-stt-broker --remote
```

3. Upload upstream API keys (and optional registration secret) as Worker secrets:

```sh
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put GEMINI_API_KEY
# Optional shared registration secret:
npx wrangler secret put BROKER_REGISTRATION_TOKEN
```

4. Deploy the Worker and verify `/health`:

```sh
npx wrangler deploy
curl -fsS https://<your-worker-subdomain>.workers.dev/health
```

### US Region & Routing Notes

- `wrangler.jsonc` enables `"placement": { "mode": "smart" }` so Cloudflare automatically places the Worker close to D1 and upstream STT endpoints (OpenAI Realtime US / Gemini Live), minimizing WebSocket handshake and audio-frame latency.
- If your Cloudflare account uses regional D1 placement or if OpenAI Realtime endpoint latency is sensitive for users outside North America, prefer creating the D1 database in the `WNAM` / `ENAM` (US) region (`--location wnam` or `--location enam` on `wrangler d1 create`) so Smart Placement keeps the Worker isolate in North America next to both D1 and OpenAI Realtime.
- OpenAI is the default primary provider (`PRIMARY_PROVIDER=openai`) with an `$85` monthly soft cap (`OPENAI_MONTHLY_CAP_CENTS=8500`). If OpenAI is unconfigured, reaches its monthly cap, or fails WebSocket handshake (429/5xx/network), new sessions automatically fail over to Gemini Live (`gemini-3.5-transcribe-live`, `GEMINI_MONTHLY_CAP_CENTS=5000`).

### Hachimi Gateway Environment Configuration

Configure the Hachimi gateway environment variables and restart the gateway:

```sh
HACHIMI_STT_BROKER_URL=https://<your-worker-subdomain>.workers.dev
# Optional, if BROKER_REGISTRATION_TOKEN is set on the broker:
HACHIMI_STT_BROKER_REGISTRATION_TOKEN=<registration-secret>
```

For local Node development:

```sh
HACHIMI_STT_BROKER_URL=http://127.0.0.1:18791
```

To revoke an abusive installation in D1 without affecting other devices:

```sql
UPDATE installations
SET disabled_at_ms = unixepoch('subsec') * 1000
WHERE id = '<installation-id>';
```

## Protocol Summary

- `GET /health` -> `200 { status: "ok", configured, primaryProvider, providers }`
- `POST /v1/installations` -> `201 { installationId, token }`
- `GET /v1/voice/stream` (WebSocket Upgrade, `Authorization: Bearer <token>`):
  - Server emits `{ type: "ready", sessionId, provider, source: "broker", sampleRate: 24000 }`
  - Client streams 24kHz 16-bit LE PCM binary frames (and optional JSON control frames `start` / `stop` / `cancel`)
  - Server emits unified frames: `interim`, `final`, `done`, or sanitized `error` (`VoiceStreamErrorCode`)

Run tests from repository root:

```sh
node --test apps/stt-broker/tests/broker.test.ts
```
