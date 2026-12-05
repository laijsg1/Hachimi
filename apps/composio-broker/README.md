# Hachimi Composio Broker

Run on Node 24.11 or newer in the Node 24 release line. From this directory, run `node src/main.ts`. The service uses built-in Node modules and starts on `127.0.0.1:18790`. Check it with `curl -fsS http://127.0.0.1:18790/health`.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `COMPOSIO_API_KEY` | Unset | Composio project key. Upstream routes return 503 when unset. |
| `COMPOSIO_API_BASE` | `https://backend.composio.dev/api/v3` | Upstream API base, including the version path. HTTP is allowed for local mocks. |
| `BROKER_HOST` | `127.0.0.1` | Listener address, either `127.0.0.1` or `::1`. |
| `BROKER_PORT` | `18790` | Listener port. |
| `BROKER_DB_PATH` | `./composio-broker.sqlite` | SQLite file. The parent directory must exist. |
| `BROKER_REGISTRATION_MODE` | `open` | Set to `closed` to reject registration and keep existing tokens active. |
| `BROKER_REGISTRATION_TOKEN` | Unset | Optional shared secret required in `x-broker-registration-token` when registering. |
| `BROKER_CORS_ORIGINS` | Unset | Comma-separated exact browser origins. Requests without an Origin header are allowed. |

## Cloudflare Workers and D1

Install Wrangler and authenticate it with the Cloudflare account. From `apps/composio-broker`, create a D1 database with `npx wrangler d1 create hachimi-composio-broker`, then put its returned database ID in `wrangler.jsonc`. Apply the schema using `npx wrangler d1 migrations apply hachimi-composio-broker --remote`. Store the Composio key with `npx wrangler secret put COMPOSIO_API_KEY`; optionally store a registration secret with `npx wrangler secret put BROKER_REGISTRATION_TOKEN`. Set any non-secret `BROKER_CORS_ORIGINS` or `BROKER_REGISTRATION_MODE` under `vars` in the configuration. Deploy with `npx wrangler deploy` and check the deployed `/health` endpoint. The Worker uses D1 and does not need Node compatibility mode.

Set `HACHIMI_COMPOSIO_BROKER_URL` to the Worker HTTPS origin and, if configured, `HACHIMI_COMPOSIO_BROKER_REGISTRATION_TOKEN` to the same registration secret in the gateway environment, then restart the gateway. Configure `HACHIMI_OAUTH_REDIRECT_URI` for the gateway as usual. Changing the broker issuer invalidates the old installation: reconnect affected accounts. To roll back, restore the previous broker URL and its registration configuration, or authorize the accounts again if the old installation can no longer be recovered.

To rotate the registration secret, change the Worker secret and update each gateway's registration token. Existing installations remain usable; gateways need the new secret to register or recover an installation. Set `BROKER_REGISTRATION_MODE=closed` and redeploy to revoke new registration entirely, or remove the secret to return to open registration. To revoke a single abusive installation without affecting other devices, set `disabled_at_ms` in D1 (`UPDATE installations SET disabled_at_ms = unixepoch('subsec') * 1000 WHERE id = '<installation-id>';`). The Worker also binds Cloudflare's native rate limiters (`REGISTRATION_LIMITER` 10/60s per IP, `API_LIMITER` 60/60s per installation, `UPSTREAM_GLOBAL_LIMITER` 120/60s globally) and caches public `/v1/toolkits` responses for 30 minutes in the isolate and Cloudflare edge cache. After VPS cutover, run `sudo systemctl start hachimi-worker-smoke.service` and `pnpm smoke:vps` in the isolated VPS acceptance environment.

## VPS installation

For a Hachimi VPS, create `/etc/hachimi/composio-broker.env` as root with mode 0600 and set `COMPOSIO_API_KEY` there. Run `deploy/setup-vps.sh` with your existing deployment arguments. The script installs the unit. When the broker environment file exists, it starts the service and sets `HACHIMI_COMPOSIO_BROKER_URL=http://127.0.0.1:18790` if the gateway has no explicit value. Configure `HACHIMI_OAUTH_REDIRECT_URI` with the gateway’s public HTTPS callback URL so authorization can return to Hachimi. Keep registration open for gateways that need to register or recover a lost installation.

For standalone installation, place the `src/` files under `/opt/hachimi/apps/composio-broker/`. Create `/etc/hachimi/composio-broker.env` as root with mode 0600, and set `COMPOSIO_API_KEY` there. The unit creates its own unprivileged systemd user and private SQLite state directory.

```sh
sudo install -m 0644 deploy/composio-broker.service /etc/systemd/system/composio-broker.service
sudo systemd-analyze verify /etc/systemd/system/composio-broker.service
sudo systemctl daemon-reload
sudo systemctl enable --now composio-broker.service
curl -fsS http://127.0.0.1:18790/health
```

A healthy instance with a key responds with `{"status":"ok","configured":true}`. This indicates that the key is present. An authenticated catalog request checks its upstream permissions.

## HTTP contract

Use `Authorization: Bearer <token>` for all `/v1` routes after registration. Send JSON request bodies with `Content-Type: application/json`. The body limit is 64 KiB. The registration response is the only response that contains the installation token.

| Method and path | Request | Success |
| --- | --- | --- |
| `GET /health` | | 200 with `status` and `configured` |
| `POST /v1/installations` | Empty body or JSON object | 201 with `installationId` and `token` |
| `GET /v1/me` | | 200 with `installationId` and `userDigest` |
| `GET /v1/toolkits` | Optional `q` and `limit` from 1 to 100, default 30 | 200 with `toolkits`, ordered by upstream usage |
| `GET /v1/accounts` | | 200 with `accounts` for the installation |
| `POST /v1/accounts/connect` | `toolkit` and optional `callbackUrl` and `alias` | 201 with `redirectUrl`, `status` and optional `accountId` |
| `DELETE /v1/accounts/:id` | | 204 |
| `GET /v1/accounts/:id/tools` | | 200 with `tools` for the account's toolkit |
| `POST /v1/tools/execute` | `connectedAccountId`, `toolSlug`, an `arguments` object and optional `version` from tool discovery | 200 with `successful` and `data` |

Composio hosts OAuth and expires Connect Links after ten minutes. The callback may use HTTPS or loopback HTTP. [Composio Connect Link lifetime](https://docs.composio.dev/kb/guide/platform-connected-accounts)

Listing tools and execution require an active account. The broker looks up the account's owner on each sensitive request. It verifies the tool's toolkit before executing. If a supplied discovery version differs from the current tool version, it returns 409 and the gateway can resync tools. The handler and upstream client use Fetch APIs; the Node entry point supplies HTTP transport and SQLite, while the Worker uses D1.

Run `node --test apps/composio-broker/tests/broker.test.ts` from the repository root.
