# Hachimi Deployment Reference

Consult this reference when handling upgrades, pairing additional devices, or diagnosing deployment errors.

## Upgrading an existing host

`deploy/setup-vps.sh` is idempotent and preserves `/var/lib/hachimi` SQLite state, Vault keys, and `/etc/hachimi/gateway/gateway.env`.

To upgrade:
1. Fetch the target commit or tag tarball into a temp directory (`SRC`).
2. Re-run `sudo bash "$SRC/deploy/setup-vps.sh"` with the same mode flags originally used on that host.
3. Verify `https://<host>/health` returns `{"status":"ok"}`.

## Pairing additional devices

- First (owner) device: `sudo /opt/hachimi/deploy/pair-vps.sh --owner`
- Additional phones/browsers: `sudo /opt/hachimi/deploy/pair-vps.sh`
- Extended multi-use reviewer/ops device codes (optional, `device` role only):
  `sudo /opt/hachimi/deploy/pair-vps.sh --ttl-days <1..30> --max-uses <1..20>` (or `--ttl-hours <1..720>`)

By default, pairing codes are single-use and expire after 5 minutes. Extended `--ttl-days`, `--ttl-hours`, and `--max-uses > 1` options are restricted to `pair-vps.sh` (ops listener) with `device` role and cannot be combined with `--owner`. If `qrencode` is installed, `pair-vps.sh` prints an ASCII QR code directly in the terminal.

## Common failures & fixes

### 1. Google / Antigravity / Gemini unreachable or region-blocked
- **Symptom**: `antigravity.google` or `generativelanguage.googleapis.com` times out (`000`) or returns `403`/`451`, or `loc=` is in an unsupported region (`CN`, `HK`, `RU`, etc.).
- **Fix**: Deploy on a VPS in a Gemini-supported region (e.g., `US`, `JP`, `SG`, `DE`, `GB`), or ensure the host has working outbound connectivity to Google endpoints before signing in to `agy`.

### 2. `--public-ip` fails Caddy validation or certificate issuance
- **Check Caddy version**: `caddy version` must be `>= 2.10.1` (supports Let's Encrypt `profile shortlived` IP certificates; `2.10.0` rejects IP certs). `setup-vps.sh` automatically configures Cloudsmith (Debian/Ubuntu) or `@caddy/caddy` COPR (CentOS/RHEL) when needed; if an older distro `caddy` remains, run `sudo apt-get update && sudo apt-get install -y caddy` (Debian/Ubuntu) or `sudo dnf upgrade -y caddy` (CentOS/RHEL).
- **Check ports 80 and 443**: Let's Encrypt HTTP-01 / TLS-ALPN-01 challenges require inbound TCP `80` and `443` open on both the cloud security group and host firewall (`sudo ufw status` on Ubuntu/Debian, `sudo firewall-cmd --list-services` on CentOS/RHEL).
- **SELinux on CentOS/RHEL**: `setup-vps.sh` enables `httpd_can_network_connect`, registers `http_port_t` for `tcp/2019` and `udp/80,443`, and runs `restorecon -RF /opt/hachimi/apps/web/dist`. If Caddy still hits permission denied, check `sudo ausearch -m avc -ts recent`.
- **Inspect Caddy logs**: `sudo journalctl -u caddy -n 50 --no-pager`.

### 2a. `--desktop` unavailable on CentOS Stream 10 / RHEL 10
- EL10 removed Xorg and TigerVNC packages (`tigervnc-server-minimal`, `openbox`), so `setup-vps.sh --desktop` prints a notice and degrades to headless mode on EL10 while keeping core gateway/agent/router services working. Use **Ubuntu 24.04/26.04 LTS**, **Debian 12/13**, or **CentOS Stream 9** when cloud desktop (`--desktop`) is required.

### 3. Custom domain HTTPS fails
- Verify DNS matches the VPS public IP from outside the host: `dig +short <domain> A` and `curl -fsS https://ifconfig.me`.
- Confirm TCP `80` and `443` are open and no other web server (nginx/apache) is bound to ports `80`/`443` (`sudo ss -tlnp | grep -E ':80|:443'`).

### 4. Tailscale HTTPS setup fails (`enable-tailscale.sh`)
- Ensure MagicDNS and **HTTPS Certificates** are enabled at `https://login.tailscale.com/admin/dns`.
- For `--funnel`, also grant Funnel permission for this node in `https://login.tailscale.com/admin/acls`.
- Re-run `sudo /opt/hachimi/deploy/enable-tailscale.sh serve` (or `funnel`).

### 5. Existing custom `/etc/caddy/Caddyfile`
- `setup-vps.sh` refuses to overwrite a user-customized `/etc/caddy/Caddyfile` and writes the generated block to `/etc/hachimi/Caddyfile.pending`.
- Merge the Hachimi site block from `/etc/hachimi/Caddyfile.pending` into `/etc/caddy/Caddyfile`, validate with `sudo caddy validate --config /etc/caddy/Caddyfile`, and reload with `sudo systemctl reload caddy`.

### 6. Low memory / Swap warning
- Running the cloud desktop (`--desktop`) plus sandboxed workers benefits from at least 2–4 GB RAM or 4 GB swap. If the VPS has <= 2 GB RAM and no swap, either add a swapfile or re-run `setup-vps.sh` without `--desktop`.

### 7. Service inspection commands
```sh
sudo systemctl status hachimi-gw.service hachimi-agent.service hachimi-router.service caddy --no-pager
sudo journalctl -u hachimi-gw.service -n 50 --no-pager
```
