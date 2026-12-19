# Dedicated Linux Audit VM Setup

This guide provisions a dedicated small Linux VM for CI live-agent fuzzing and real-Router audits. Keeping audits on a separate VM gives zero production blast radius while preserving 100% fidelity with the canonical `deploy/setup-vps.sh` topology (`hachimi-router` on `/run/hachimi-acp/router.sock`, `hachimi-agent`, `hachimi-desktop`, `hachimi-tools.socket`, and `hachimi-development.socket`).

## 1. Prerequisites

- **OS & systemd**: Linux host running **systemd >= 257** (required for `PrivatePIDs` on `hachimi-development@.service` and `hachimi-tools@.service`, e.g., Debian 13 / Ubuntu 25.04+ / Enterprise Linux 10).
- **Runtime**: Node.js `v24.x`, `pnpm`, and the `agy` CLI installed at `/usr/local/bin/agy`.
- **Network**: SSH reachable from GitHub Actions runners (default port `22` or a custom port).
- **Zero production data**: Do **not** copy your production SQLite database, vault keys, or external connector tokens onto the audit VM. Each CI lease provisions a fresh synthetic database, ephemeral vault key, ephemeral random tokens, loopback-only Composio Mock (`127.0.0.1:28791` / `127.0.0.1:28792`), `HACHIMI_OAUTH_REDIRECT_URI=https://audit-mock.hachimi.invalid/mcp-oauth/callback` (isolating only the OAuth callback URI inside the audit mock; browser OAuth link navigation is driven separately through `composio_event` / `/__mock/oauth/complete`), and `HACHIMI_PUSH_RELAY_URL=off`.

## 2. Generate a Dedicated CI Audit SSH Keypair

Generate a dedicated `ed25519` keypair for GitHub Actions on a trusted workstation (without passphrase so non-interactive `BatchMode=yes` SSH works):

```bash
ssh-keygen -t ed25519 -N "" -C "hachimi-ci-audit" -f ./hachimi-ci-audit-key
```

Copy only the public key (`./hachimi-ci-audit-key.pub`) to the audit VM (for example, `~/ci-audit.pub`). Keep the private key solely for the GitHub Environment secret below, then shred/delete the local copy.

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

## 6. Configure the GitHub `vps-live-fuzz` Environment

In your GitHub repository: **Settings -> Environments -> New environment -> `vps-live-fuzz`**.

1. **Deployment protection rules & default trust policy**:
   - Enable **Required reviewers** and add yourself so untrusted PRs cannot trigger live audit VM runs without explicit manual approval.
   - **Important (solo-owner repositories)**: Make sure **Prevent self-review** is **unchecked**! Otherwise GitHub will block you from approving your own workflow runs.
   - By default, `vps-live` restricts candidate SHAs to commits already merged into `main` (`git merge-base --is-ancestor "$TARGET_SHA" origin/main`). To audit an unmerged same-repo branch/PR on demand, explicitly set `allow_unmerged_vps_sha: true` when dispatching `live-agent-fuzz.yml`.
2. **Environment secrets** (scoped to `vps-live-fuzz` only, never repository-wide):
   - **Static host mode**: `AUDIT_VM_HOST`, `AUDIT_VM_PORT` (default `22`), `AUDIT_VM_SSH_KEY`, and `AUDIT_VM_KNOWN_HOSTS` (or `AUDIT_VM_HOST_KEY_PUB`).
   - **On-demand GCE OIDC mode** (when `GCP_WIF_PROVIDER` + `GCP_VM_NAME` are configured): `GCP_WIF_PROVIDER`, `GCP_SERVICE_ACCOUNT`, `GCP_PROJECT_ID`, `GCP_VM_ZONE`, `GCP_VM_NAME`, `AUDIT_VM_SSH_KEY`, and pinned `AUDIT_VM_HOST_KEY_PUB`. The workflow authenticates via GitHub OIDC, boots the GCE VM for the run, resolves its NAT IP dynamically, and stops the VM in an `if: always()` teardown step. (A `150m` GCE boot auto-poweroff safeguard may be provisioned as an optional host-side systemd timer on the GCE VM itself; it is not bundled inside `deploy/setup-audit-vm.sh`.)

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
