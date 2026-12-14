---
name: hachimi-deploy
description: Deploy or upgrade Hachimi on a public Linux VPS (defaulting to domain-free public IP HTTPS, or custom domain HTTPS), set up a local Linux machine with Tailscale HTTPS reverse proxy, direct macOS users to the native Mac app, check Google/Gemini/Antigravity reachability, or issue device pairing codes.
---

Deploy Hachimi to the user's chosen host, verify Google/Antigravity/Gemini network reachability before installing, run the official `deploy/setup-vps.sh` installer, and hand back a working HTTPS gateway URL plus a device pairing code.

Read [`REFERENCE.md`](REFERENCE.md) when you hit upgrades, extra device pairing, firewall/Caddy/Tailscale failures, or custom-domain DNS troubleshooting.

## Step 1: Recommend VPS first, then route by environment

Always **recommend deploying to a public Linux VPS first** so Hachimi stays online 24/7 for phone and desktop access—do not stop just because the agent is currently running on a Mac.

- **Recommended OS & sizing**: **Ubuntu 22.04 / 24.04 / 26.04 LTS**, **Debian 12 / 13**, or **CentOS Stream 9** (and compatible RHEL / Rocky / AlmaLinux 9), `x86_64` preferred (`2 vCPU / 4 GB RAM / 10+ GB disk`).
- **Avoid CentOS Stream 10 / RHEL 10**: Do **NOT** recommend CentOS Stream 10 / RHEL 10—EL10 removed Xorg/TigerVNC so the `--desktop` cloud desktop is unavailable on EL10 (`setup-vps.sh` degrades to headless mode). Recommend **Ubuntu 24.04 / 26.04 LTS**, **Debian 12 / 13**, or **CentOS Stream 9** instead.

Ask whether the user has a Linux VPS to deploy to (unless they already gave SSH details or explicitly asked for local-only setup):

- **Has a public Linux VPS (preferred path)**: Recommend **domain-free public IP HTTPS** (`--public-ip <IP>`) by default—Caddy issues and renews a trusted Let's Encrypt short-lived IP certificate with zero DNS setup. If the user provides their own domain, use custom-domain HTTPS instead. Proceed to the preflight checks below.
- **No VPS / wants to try locally first**: Detect the local OS and branch:
  - **Local macOS**: Direct the user to install the native macOS app (`https://hachimi-agent.com/download/mac`) to try Hachimi locally right away (bundled local gateway, one-click `agy` install, and remote VPS pairing anytime later). Only run from source (`pnpm --filter @hachimi/desktop dev`) if they explicitly ask for a developer build. Stop here once answered.
  - **Local Linux (Ubuntu, Debian, or CentOS Stream 9 / RHEL 9)**: Install locally on this machine with **Tailscale HTTPS reverse proxy** (`--tailscale` for private tailnet access, or `--tailscale --funnel` for public HTTPS without Tailscale on client devices). Proceed to the preflight checks below.

Before installing anything on Linux, collect the minimal inputs (local shell or SSH host/user/key, mode, and whether to include the cloud desktop—enabled by default unless RAM is tight) and run two preflight checks on the target machine:

1. **Host check**: Confirm Ubuntu 22.04/24.04/26.04 LTS, Debian 12/13, or CentOS Stream 9 / RHEL 9 / Rocky 9 / AlmaLinux 9 (`x86_64` preferred, `aarch64` also supported), passwordless `sudo`, and systemd (`command -v systemctl`). Warn and recommend switching OS if the user provisions CentOS Stream 10 / RHEL 10 and expects `--desktop`.
   - If using a **custom domain**, verify its DNS A/AAAA record already resolves to the VPS public IP. If not, tell the user the exact record to add and wait for confirmation.
   - If using **public IP or custom domain**, remind the user that inbound TCP ports `80` and `443` must be open in the cloud firewall/security group.
2. **Google / Antigravity / Gemini reachability & region check** (run on the target Linux host):
   ```sh
   printf 'antigravity: ' && curl -sS -o /dev/null -w '%{http_code}\n' --connect-timeout 8 --max-time 12 https://antigravity.google/cli/install.sh
   printf 'accounts:    ' && curl -sS -o /dev/null -w '%{http_code}\n' --connect-timeout 8 --max-time 12 https://accounts.google.com
   printf 'gemini:      ' && curl -sS -o /dev/null -w '%{http_code}\n' --connect-timeout 8 --max-time 12 https://generativelanguage.googleapis.com
   curl -fsS --max-time 6 https://www.cloudflare.com/cdn-cgi/trace | grep '^loc=' || true
   ```
   - Healthy signals: `antigravity` returns `200`, `accounts` returns `200` or `302`, `gemini` returns `404` or `200` (reachable API edge without an API key), and `loc=` is in a Gemini-supported region (e.g., `US`, `JP`, `SG`, `DE`, `GB`).
   - If any endpoint times out (`000`), returns `403`/`451`, or `loc=` is an unsupported region (such as `CN`, `HK`, `RU`), **stop and inform the user before installing**: `agy` login and Gemini inference will fail on this host unless they switch to a supported-region VPS or configure working outbound routing first.

**Completion criterion**: Target OS/arch/sudo verified, DNS confirmed (custom domain only), and Google/Antigravity/Gemini reachability passed (or the user explicitly acknowledged a region/network caveat and asked to proceed).

## Step 2: Prepare base runtime (idempotent)

Run on the target Linux host with `sudo`. Skip any component already installed at the required version:

1. **Base tools**:
   - Ubuntu / Debian:
     ```sh
     sudo DEBIAN_FRONTEND=noninteractive apt-get update
     sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl xz-utils tar
     ```
   - CentOS Stream 9 / RHEL 9 / Rocky 9 / AlmaLinux 9:
     ```sh
     sudo dnf install -y ca-certificates curl xz tar
     ```
2. **Node.js 24 (`^24.11.0`)** (verified with SHA-256):
   ```sh
   if ! node -e 'process.exit(/^v24\./.test(process.version) ? 0 : 1)' 2>/dev/null; then
     case "$(uname -m)" in
       x86_64) arch=x64 ;;
       aarch64) arch=arm64 ;;
       *) echo "Unsupported arch: $(uname -m)" >&2; exit 2 ;;
     esac
     tmp=$(mktemp -d)
     (
       cd "$tmp"
       base=https://nodejs.org/dist/latest-v24.x
       curl -fsS --retry 2 "$base/SHASUMS256.txt" -o checksums
       grep -E "  node-v24\.[0-9]+\.[0-9]+-linux-$arch\.tar\.xz$" checksums > checksum
       read -r _ archive < checksum
       curl -fsS --retry 2 "$base/$archive" -o "$archive"
       sha256sum -c checksum
       mkdir stage
       tar --no-same-owner -xJf "$archive" --strip-components=1 -C stage
       sudo chown -R root:root stage
       sudo cp -a stage/. /usr/local/
     )
     rm -rf "$tmp"
   fi
   ```
3. **pnpm `10.33.2`**:
   ```sh
   sudo npm install --global pnpm@10.33.2
   ```
4. **Antigravity CLI (`agy`)**:
   ```sh
   if ! command -v agy >/dev/null; then
     tmp=$(mktemp -d)
     curl -fsS --retry 2 https://antigravity.google/cli/install.sh -o "$tmp/install-agy.sh"
     sudo HOME=/root bash "$tmp/install-agy.sh"
     sudo install -m 0755 /root/.local/bin/agy /usr/local/bin/agy.new
     sudo mv -f /usr/local/bin/agy.new /usr/local/bin/agy
     rm -rf "$tmp"
   fi
   ```
5. **Caddy >= 2.10.1 (handled automatically by `setup-vps.sh`)**: `deploy/setup-vps.sh` automatically configures Caddy's official signed Cloudsmith apt repo (Debian/Ubuntu) or `@caddy/caddy` COPR (RHEL/CentOS) whenever `caddy` is missing or older than `2.10.1` (`2.10.0` lacks Let's Encrypt IP cert support) under `--public-ip` (while reusing any pre-installed `caddy >= 2.10.1` untouched).

**Completion criterion**: `node -v` starts with `v24.`, `pnpm -v` prints `10.33.2`, and `command -v agy` succeeds.

## Step 3: Fetch Hachimi and run `deploy/setup-vps.sh`

Download the public Hachimi source archive to a temporary directory (no Git SSH key required on the host) and run the official installer:

```sh
REF="${HACHIMI_REF:-main}" # pass a release tag like v0.1.0 when pinned
SRC=$(mktemp -d)
curl -fsSL "https://github.com/laijsg1/Hachimi/archive/${REF}.tar.gz" \
  | tar -xz --strip-components=1 -C "$SRC"
```

Invoke `deploy/setup-vps.sh` from `"$SRC"` for the chosen mode (omit `--desktop` only if the user opts out of cloud desktop to save RAM):

- **Public VPS, domain-free IP HTTPS (default VPS path)**:
  ```sh
  sudo bash "$SRC/deploy/setup-vps.sh" --public-ip "<PUBLIC_IP>" --desktop
  ```
- **Public VPS, custom domain HTTPS**:
  ```sh
  sudo bash "$SRC/deploy/setup-vps.sh" "<YOUR_DOMAIN>" --desktop
  ```
- **Local Linux, Tailscale HTTPS reverse proxy**:
  ```sh
  sudo bash "$SRC/deploy/setup-vps.sh" --tailscale --desktop
  # or add --funnel if the user wants public HTTPS without Tailscale on client devices
  ```

Clean up `"$SRC"` afterward (`rm -rf "$SRC"`).

If Tailscale reports `NeedsLogin` / `Stopped` at the end of `setup-vps.sh`, guide the user to authorize the node via `sudo tailscale up`, then run:

```sh
sudo /opt/hachimi/deploy/enable-tailscale.sh serve   # or funnel
```

Verify HTTPS health:
- For `--public-ip` / custom domain: poll `curl -fsS --max-time 5 "https://<HOST>/health"` (up to 120s while Caddy fetches the certificate) until it returns `{"status":"ok"}`.
- For `--tailscale`: verify `enable-tailscale.sh` prints the permanent `https://<node>.<tailnet>.ts.net` URL and passes its health check (or `http://127.0.0.1:8080/health` returns `{"status":"ok"}` when testing from inside a non-loopback tailnet).

**Completion criterion**: `setup-vps.sh` exited `0`, services are active, and the gateway HTTPS `/health` endpoint returns `{"status":"ok"}`.

## Step 4: Mint an owner pairing code and hand off

Run the official pairing script on the host to generate a short-lived owner pairing bundle:

```sh
sudo /opt/hachimi/deploy/pair-vps.sh --owner
```

**Security boundary**: Keep raw secrets in `/etc/hachimi/gateway/gateway.env` untouched—never print or copy `HACHIMI_AUTH_TOKEN` or `HACHIMI_VAULT_OPS_TOKEN` into chat output. Only deliver the `hachimi-pair-v1:...` bundle printed by `pair-vps.sh`.

Present to the user:
1. The gateway HTTPS URL (`https://<host>`).
2. Both the **scannable QR code** printed by `pair-vps.sh` (preserve it verbatim inside a fenced monospace code block so the user can scan it directly with the iPhone app, even without a Mac) **and** the `hachimi-pair-v1:...` text pairing code as a copy-paste fallback (note it expires in 5 minutes; they can re-run `sudo /opt/hachimi/deploy/pair-vps.sh --owner` or `sudo /opt/hachimi/deploy/pair-vps.sh` anytime).
3. Two finishing steps in the Hachimi client (iPhone app, Mac app, or browser at the gateway URL—no Mac required):
   - Tap **Pair Now** (or open **Settings → Remote Pairing**) and scan the QR code or paste the pairing code.
   - Open **Settings → Account** and sign in with their Google Antigravity account.

**Completion criterion**: User has received the verified HTTPS URL, the verbatim QR code and fresh `hachimi-pair-v1:...` pairing code, and the two client sign-in steps, with zero raw gateway secrets exposed.
