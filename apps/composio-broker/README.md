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
| `BROKER_CORS_ORIGINS` | Unset | Comma-separated exact browser origins. Requests without an Origin header are allowed. |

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

Listing tools and execution require an active account. The broker looks up the account's owner on each sensitive request. It verifies the tool's toolkit before executing. If a supplied discovery version differs from the current tool version, it returns 409 and the gateway can resync tools. Its installation store interface supports async methods for a future D1 adapter. The handler and upstream client use Fetch APIs, and the Node entry point supplies environment, HTTP transport and SQLite.

Run `node --test apps/composio-broker/tests/broker.test.ts` from the repository root.
