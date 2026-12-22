# Dedicated Linux Audit VM Setup

This guide provisions a dedicated small Linux VM (such as a GCE `hachimi-review` instance) for local-first live-agent fuzzing (`pnpm fuzz:live`) and real-Router audits. Keeping audits on a separate VM gives zero production blast radius while preserving 100% fidelity with the canonical `deploy/setup-vps.sh` topology (`hachimi-router` on `/run/hachimi-acp/router.sock`, `hachimi-agent`, `hachimi-desktop`, `hachimi-tools.socket`, and `hachimi-development.socket`).

## 1. Prerequisites

- **OS & systemd**: Linux host running **systemd >= 257** (required for `PrivatePIDs` on `hachimi-development@.service` and `hachimi-tools@.service`, e.g., Debian 13 / Ubuntu 25.04+ / Enterprise Linux 10).
- **Runtime**: Node.js `v24.x`, `pnpm`, and the `agy` CLI installed at `/usr/local/bin/agy`.
- **Network**: SSH reachable from your trusted operator workstation (default port `22` or a custom port).
- **Zero production data**: Do **not** copy your production SQLite database, vault keys, or external connector tokens onto the audit VM. Each CI lease provisions a fresh synthetic database, ephemeral vault key, ephemeral random tokens, loopback-only Composio Mock (`127.0.0.1:28791` / `127.0.0.1:28792`), `HACHIMI_OAUTH_REDIRECT_URI=https://audit-mock.hachimi.invalid/mcp-oauth/callback` (isolating only the OAuth callback URI inside the audit mock; browser OAuth link navigation is driven separately through `composio_event` / `/__mock/oauth/complete`), and `HACHIMI_PUSH_RELAY_URL=off`.

## 2. Generate a Dedicated CI Audit SSH Keypair

Generate a dedicated `ed25519` keypair for the audit VM on a trusted workstation (without passphrase so non-interactive `BatchMode=yes` SSH works):

```bash
ssh-keygen -t ed25519 -N "" -C "hachimi-ci-audit" -f ./hachimi-ci-audit-key
```

Copy only the public key (`./hachimi-ci-audit-key.pub`) to the audit VM (for example, `~/ci-audit.pub`). Keep the private key solely on the trusted workstation (with `0600` permissions) for opening SSH audit tunnels.

## 3. Provision the Audit VM

Clone the repository onto the audit VM and run `deploy/setup-audit-vm.sh` as `root` (replace `203.0.113.10` with your audit VM's address, or pass `--tailscale` / a hostname; pass `--no-desktop` for headless VMs):

```bash
sudo deploy/setup-audit-vm.sh --confirm-dedicated-audit-vm --ssh-pubkey ~/ci-audit.pub --public-ip 203.0.113.10
```

`--confirm-dedicated-audit-vm` is mandatory, and the script refuses to run if an existing `/var/lib/hachimi/gateway/hachimi.sqlite` is present without `/etc/hachimi/audit-vm.marker` so it can never accidentally wipe a production VPS.

What this script installs and hardens:

1. **Canonical VPS stack + disabled updater**: Invokes `deploy/setup-vps.sh ... --desktop` (unless `--no-desktop` is set) so AppArmor profiles, `nftables` broker/desktop firewalls, `hachimi-router`, `hachimi-agent`, `hachimi-desktop`, and `Accept=yes` tool/development sockets match production, and disables `hachimi-updater.socket` / `hachimi-updater-recover.service` so candidate code never runs via updater hooks.
2. **Root-owned audit VM marker (`/etc/hachimi/audit-vm.marker`)**: Records `HACHIMI_AUDIT_VM=1` and `desktopEnabled=0|1`; `hachimi-ci-audit` refuses `start` and `force-stop` unless this root-owned marker exists.
3. **Restricted SSH identity (`hachimi-ci-audit`)**:
   - Locked password, `/bin/bash` shell solely for OpenSSH forced-command dispatch.
   - `~/.ssh/authorized_keys` pinned to `restrict,port-forwarding,permitopen=...` + `command="/usr/bin/sudo -n /usr/local/libexec/hachimi-ci-audit"`.
   - `/etc/ssh/sshd_config.d/90-hachimi-ci-audit.conf` enforces key-only auth, `AllowTcpForwarding local`, `AllowStreamLocalForwarding no`, `PermitListen none`, `PermitTunnel no`, and explicit `PermitOpen 127.0.0.1:8787 127.0.0.1:18789 127.0.0.1:28791 127.0.0.1:28792`.
4. **Unprivileged builder (`hachimi-audit-builder`)**: Performs `git init` + shallow `git fetch --depth=1` strictly from `https://github.com/laijsg1/Hachimi.git`, detached SHA checkout, `pnpm install --frozen-lockfile`, and web build inside a per-run directory under root-owned `/var/lib/hachimi-audit-build/runs`. Candidate PR code is **never** executed as `root`, and publishing into `/opt/hachimi` excludes `/deploy/` and strips special permissions.
5. **Root helper outside `/opt/hachimi/deploy`**: Installed at `/usr/local/libexec/hachimi-ci-audit` (`root:root`, `0755`), paired with a minimal `/etc/sudoers.d/hachimi-ci-audit` (`0440`, validated via `visudo -cf`) that preserves `SSH_ORIGINAL_COMMAND`, `SSH_CONNECTION`, and `SSH_CLIENT` and permits zero extra CLI arguments.
6. **Loopback-only Composio Mock**: Installs `/etc/systemd/system/hachimi-audit-composio-mock.service` (`ProtectSystem=strict`, `NoNewPrivileges=true`, `PrivateTmp=true`, `DynamicUser=yes`) with a single Bearer-authenticated control plane on `127.0.0.1:28792`.

## 4. Independent `agy` Login on the Audit VM

Sign in an independent `agy` account on the audit VM for `hachimi-agent` (and sync credentials for `hachimi-router` via the standard VPS auth flow):

```bash
sudo -u hachimi-agent HOME=/var/lib/hachimi/agent /usr/local/bin/agy auth login
```

Verify the Router credentials directory (`/var/lib/hachimi/router-credentials`) is populated and `hachimi-router.socket` starts cleanly.

## 5. Out-of-Band SSH Host Key Pinning

Never trust-on-first-use (TOFU) from a CI runner. Instead, read the host's public key fingerprint directly inside the audit VM (via your cloud provider's serial/web console or verified admin session):

```bash
# Run on the audit VM:
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Then collect the `known_hosts` entry from a workstation and verify its fingerprint matches the out-of-band value byte-for-byte:

```bash
ssh-keyscan -p 22 -t ed25519 203.0.113.10 > ./audit-vm-known-hosts
ssh-keygen -lf ./audit-vm-known-hosts
```

If using a non-standard SSH port (for example `2222`), pass `-p 2222` to `ssh-keyscan` so the host key entry uses `[203.0.113.10]:2222` notation.

## 6. Live UI fuzzing with the GCE audit VM

### Nightly GitHub Actions run

At 18:17 UTC daily (02:17 the following day in Asia/Shanghai), GitHub schedules
`fuzz-live` on the protected default branch `main`. The build pins that commit
and creates one web bundle. Three independent jobs run serially, each with a
fresh audit lease, browser profile, streaming race and seeded 50-action walk.
One failed round does not cancel the others. Each round uploads its own
`fuzz-live-report-<run>-<attempt>-round-<n>` artifact for seven days.
The shared concurrency group prevents overlap with a running manual audit.
GitHub may delay scheduled starts. Check **Actions → fuzz-live** for results.

### Manual GitHub Actions run

In **Actions → fuzz-live → Run workflow**, keep the workflow branch on **main**.
Leave `pr_number` blank to test the dispatch commit or enter the number of a PR
opened by `laijsg1` from this repository. The walk targets 25 actions by default
(1–100). The equivalent CLI command for PR 15 is

```bash
gh workflow run fuzz-live.yml --ref main -f pr_number=15 -f steps=25
```

Review the resolved commit in the build summary, then approve **vps-live-fuzz-approval**
under **Review deployments**. Only approve trusted code. The first job builds the
web bundle without environment secrets. The VM builds the server from the same
commit. The harness from protected main runs Pi and Chromium under a separate
account on the Actions runner and uses `--mode external` over a pinned SSH tunnel.
The dedicated `hachimi-review` machine uses the real agy Router and workers with
a disposable database. Composio stays mocked. There is no fallback to fake-agy.
The job releases its lease and shuts down the VM if it started it.

Manual dispatch requires `laijsg1` (ID `40066659`) as both original and
triggering actor. Only that account may re-run a manual or scheduled job.
Keep `main` protected and allow only the `main` branch in both environments.
The manual gate `vps-live-fuzz-approval` has no secrets and requires `laijsg1`
as sole reviewer with self-review allowed. The scheduled event skips this gate.
The execution environment `vps-live-fuzz` has no reviewer so cron can proceed
unattended. Review changes to workflows on main carefully because other workflows
on that branch could also request this environment.
The execution environment uses secrets `GCP_PROJECT_ID`, `GCP_VM_ZONE`, `GCP_VM_NAME`,
`GCP_WIF_PROVIDER`, `GCP_SERVICE_ACCOUNT`, `AUDIT_VM_SSH_KEY`,
`AUDIT_VM_HOST_KEY_PUB` (verified key type and public key from section 5),
`AUDIT_VM_PORT` (default 22) and `FUZZ_LLM_API_KEY`. Set `FUZZ_LLM_BASE_URL`
and `FUZZ_LLM_MODEL` as environment variables. Scope the cloud identity to this
repository, main and this environment. Both model and VM usage can incur charges.
Pushes and PRs still use the separate deterministic `stateful-fuzz` check.

Each CI run first pairs in Chromium, verifies a reply, then forks a worker and
holds WebSocket delivery after the first streamed text. It clicks Stop for that
turn and submits a new message in the same thread within three seconds of the
202 response. The proxy must release buffered frames manually after acceptance.
The cancelled turn and the rendered new reply must both be observed. Failure
blocks a successful run. The runner saves only timings and frame counts in the
public `race` record. The model starts with a fresh proxy, reusing the paired
browser state. The directed phase contributes no actions or draws to the walk.

The proxy generates a public 32-bit seed for each walk. Once paired, the agent
uses `window.__uiFuzzDraw()` via Playwright to sample a visible, enabled control
at the start of each batch, then clicks it with a real browser gesture if safe.
The CI report requires at least the requested number of DOM actions (only
trusted clicks count for click accounting), one matched draw per five requested
actions (rounded up), at least `ceil(steps * 0.3)` narrow-viewport actions
(`width <= 430`) when `steps >= 10`, at least two completed assistant replies
and tasks when `steps >= 30` (one otherwise), `audit-response.png`, and
`audit-zh.png` when `steps >= 10`. Standalone `console_error` entries are
advisory, while all other hard errors (`pageerror`, `unhandledrejection`,
`resource_error`, `http_5xx`, `proxy_html_error`, `upstream_error`,
`ws_handshake_5xx`, `ws_upstream_error`, `ws_abnormal_close`) block the CI
report in both the random walk and the separate streaming race
(`blockingHardErrors`). The system prompt asks for a telemetry check every 3–5
recorded actions. This cadence is advisory and visible in
`sampling.checkpoints`.
In `repro-trace.json`, `sampling.draws` records the candidate count, zero-based
Mulberry32 index, and one-based action number (null if unmatched). Replaying the
seed with the same counts reproduces the indices. UI state and model replies can
change between runs. The report also shows narrow viewport coverage, distinct
clicked controls, narrow matched draws, and records the action counts at which
the agent checked telemetry.

Findings appear in the job summary. Download **fuzz-live-report-…** within seven
days for `report.md`, PNG evidence and `repro-trace.json` with UI actions, holds
and errors. Reports are public and unencrypted. Use synthetic test data only.
Never sign in to private services or include credentials in screenshots.
Confirmed or reproduced `P0`/`P1` findings fail the CI job so regressions alert
immediately; `suspected`, `expected_behavior`, `infrastructure_issue`, `P2`, and
`P3` findings remain advisory (while still requiring complete evidence). A
timeout, unsuccessful walk, failed authoritative trace export, missing UI
activity, missing assistant reply or completed task, blocking hard error (in
the walk or streaming race), missing required checkpoint PNG, or incomplete bug
evidence fails the job; all independent failure reasons are accumulated in
`failures` before sanitized evidence is written. Only findings explicitly ruled
out as `expected_behavior` may omit a PNG.
They still need all textual fields, including evidence explaining the dismissal.
Partial findings are published when available.

### Local and SSH runs

Run live UI stateful fuzzing locally on Mac (`~/.agents/skills/ui-stateful-fuzzer` + `@playwright/mcp` + Pi) either against the local sandbox (`--mode fake-agy` / `--mode real-agy`) or against the SSH-tunneled GCE `hachimi-review` Audit VM (`--mode external`):

1. **Local sandbox modes** (zero remote setup):
   ```bash
   pnpm build:web
   FUZZ_LLM_API_KEY=... pnpm fuzz:live --mode fake-agy
   # Or with local real agy:
   FUZZ_LLM_API_KEY=... pnpm fuzz:live --mode real-agy
   ```
2. **Remote GCE `hachimi-review` Audit VM (`--mode external`)**:
   - Boot the `hachimi-review` GCE VM on demand (a `150m` host-side boot auto-poweroff safeguard may be provisioned as a systemd timer on the VM itself; it is not bundled inside `deploy/setup-audit-vm.sh`).
   - Acquire a single-lease audit stack over SSH (or programmatically via helper functions exported by `tools/hachimi-ctl/src/audit-vm-client.ts`) and keep the `RUN_ID`, `ATTEMPT`, and `LEASE_ID` values for teardown:
     ```bash
     RUN_ID="$(date +%s)"; ATTEMPT="1"; LEASE_ID="$(openssl rand -hex 16)"
     # 1. Start the isolated audit stack (returns JSON with ownerPairingBundle and exits):
     ssh -i ./hachimi-ci-audit-key -o StrictHostKeyChecking=yes -o UserKnownHostsFile=./audit-vm-known-hosts \
       hachimi-ci-audit@203.0.113.10 start "$(git rev-parse HEAD)" "$RUN_ID" "$ATTEMPT" "$LEASE_ID"
     # 2. In a second terminal, open the bounded SSH tunnel (stays open until stopped):
     ssh -i ./hachimi-ci-audit-key -o StrictHostKeyChecking=yes -o UserKnownHostsFile=./audit-vm-known-hosts \
       -L 127.0.0.1:8787:127.0.0.1:8787 \
       hachimi-ci-audit@203.0.113.10 tunnel "$LEASE_ID"
     ```
   - Point `pnpm fuzz:live` at the forwarded loopback gateway (in `--mode external`, `live-ui-fuzz.ts` automatically rewrites the pairing bundle's origin to its local fuzz proxy so paired API/WS traffic passes through the proxy):
     ```bash
     FUZZ_LLM_API_KEY=... pnpm fuzz:live \
       --mode external \
       --target-url http://127.0.0.1:8787 \
       --pairing-code "hachimi-pair-v1:..."
     ```
   - Stop the audit lease (`ssh ... hachimi-ci-audit@203.0.113.10 stop "$RUN_ID" "$ATTEMPT" "$LEASE_ID"`) and power off `hachimi-review` when finished.

## 7. Lease Lifecycle & Emergency Recovery

- Each CI run acquires an atomic persistent lease under `/run/hachimi-ci-audit/lease.json` (`runId`, `runAttempt`, `leaseId`, `sha`, `startedAt`), arms a run-scoped **135-minute** watchdog timer (`hachimi-audit-watchdog-<lease_id>.timer`), and caps SSH tunnel lifetimes at **7500 seconds** (`125m`). Optional host-side **150-minute** GCE boot auto-poweroff timers provide an extra backstop if a workflow runner is abruptly lost.
- Overlapping `start` calls are refused cleanly without disturbing the active run. Delayed `stop` or `--watchdog` triggers from a previous lease are rejected by lease ownership verification.
- Inspect active lease state (sanitized, no tokens):
  ```bash
  ssh -i ./hachimi-ci-audit-key -o StrictHostKeyChecking=yes -o UserKnownHostsFile=./audit-vm-known-hosts hachimi-ci-audit@203.0.113.10 status
  ```
- **Emergency local-only teardown** (rejected over SSH; must be run from a local/admin shell on the VM):
  ```bash
  sudo /usr/local/libexec/hachimi-ci-audit force-stop
  ```
