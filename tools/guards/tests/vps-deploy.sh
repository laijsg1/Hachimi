#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../../.."

for script in deploy/pair-vps.sh deploy/setup-vps.sh deploy/start-desktop.sh deploy/enable-tailscale.sh deploy/setup-broker-firewall.sh deploy/rotate-vault-key.sh deploy/backup-sqlite.sh deploy/backup-vault.sh deploy/restore-paired-backup.sh; do
    bash -n "$script"
    test -x "$script"
done
bash -n deploy/setup-agy-sandbox.sh
grep -Fq -- '--chmod=go-w' deploy/setup-vps.sh
grep -Fq 'chmod -R go-w /opt/hachimi/deploy' deploy/setup-vps.sh
grep -Fq '/var/lib/hachimi/workspace/.hachimi-worker' deploy/systemd/hachimi-gw.service
grep -Fq 'hachimi-worker-smoke.service' deploy/setup-vps.sh
grep -Fq 'User=hachimi-gw' deploy/systemd/hachimi-worker-smoke.service
grep -Fq 'SupplementaryGroups=hachimi-workspace' deploy/systemd/hachimi-worker-smoke.service
grep -Fq 'ProtectSystem=strict' deploy/systemd/hachimi-worker-smoke.service
grep -Fq 'RestrictSUIDSGID=true' deploy/systemd/hachimi-worker-smoke.service
grep -Fq 'ReadWritePaths=/var/lib/hachimi/workspace/.hachimi-worker' deploy/systemd/hachimi-worker-smoke.service

check_systemd_readwrite_paths() {
    local pair user unit rw_line dir allowed covered
    for pair in hachimi-gw:deploy/systemd/hachimi-gw.service hachimi-agent:deploy/systemd/hachimi-agent.service; do
        user=${pair%%:*}
        unit=${pair#*:}
        grep -Fxq 'ProtectSystem=strict' "$unit"
        rw_line=$(awk -F= '/^ReadWritePaths=/ { sub(/^ReadWritePaths=/, ""); print }' "$unit")
        test -n "$rw_line"
        while IFS= read -r dir; do
            covered=0
            for allowed in $rw_line; do
                allowed=${allowed#-}
                if [[ "$dir" == "$allowed" || "$dir" == "$allowed/"* ]]; then
                    covered=1
                    break
                fi
            done
            if (( ! covered )); then
                printf 'Missing ReadWritePaths entry in %s for %s dir %s\n' "$unit" "$user" "$dir" >&2
                exit 1
            fi
        done < <(awk -v u="$user" '$1 == "install" && $2 == "-d" && $3 == "-o" && $4 == u { print $NF }' deploy/setup-vps.sh)
    done
}
check_systemd_readwrite_paths

source deploy/setup-vps.sh

expect_setup() {
    local expected=$1
    shift
    parse_setup_args "$@"
    test "$domain/$tailscale_mode/$desktop" = "$expected"
}

reject_setup() {
    local status=0
    parse_setup_args "$@" || status=$?
    test "$status" = 2
}

reject_match() {
    local status=0
    grep "$@" || status=$?
    test "$status" = 1
}

expect_setup 'dot.example.com//' dot.example.com
expect_setup 'dot.example.com//--desktop' dot.example.com --desktop
expect_setup '/serve/' --tailscale
expect_setup '/serve/--desktop' --tailscale --desktop
expect_setup '/funnel/' --tailscale --funnel
expect_setup '/funnel/--desktop' --tailscale --funnel --desktop
expect_setup '/funnel/--desktop' --tailscale --desktop --funnel
expect_setup '203.0.113.5//--desktop' --public-ip 203.0.113.5 --desktop
expect_setup '[2001:db8::1]//--desktop' --public-ip 2001:0db8::1 --desktop
reject_setup --public-ip example.com --desktop
reject_setup --public-ip '203.0.113.5;id'
ipv4_caddy=$(gateway_caddy_config 203.0.113.5 '' 1 deploy)
test "$(grep -Fxc '{' <<< "$ipv4_caddy")" = 1
grep -Fxq $'\tdefault_sni 203.0.113.5' <<< "$ipv4_caddy"
grep -Fq '203.0.113.5 {' <<< "$ipv4_caddy"
grep -Fq 'profile shortlived' <<< "$ipv4_caddy"
grep -Fq 'dir https://acme-v02.api.letsencrypt.org/directory' <<< "$ipv4_caddy"
ipv6_caddy=$(gateway_caddy_config '[2001:db8::1]' '' 1 deploy)
test "$(grep -Fxc '{' <<< "$ipv6_caddy")" = 1
grep -Fxq $'\tdefault_sni 2001:db8::1' <<< "$ipv6_caddy"
grep -Fq '[2001:db8::1] {' <<< "$ipv6_caddy"
domain_caddy=$(gateway_caddy_config dot.example.com '' '' deploy)
reject_match -F 'profile shortlived' <<< "$domain_caddy"
reject_match -F 'default_sni' <<< "$domain_caddy"
loopback_caddy=$(gateway_caddy_config '' serve '' deploy)
test "$loopback_caddy" = "$(cat deploy/Caddyfile.loopback)"
reject_match -F 'default_sni' <<< "$loopback_caddy"

check_distro_and_caddy_helpers() (
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    for spec in \
        'ubuntu:22.04:jammy:debian' \
        'ubuntu:24.04:noble:debian' \
        'ubuntu:26.04:resolute:debian' \
        'debian:12:bookworm:debian' \
        'debian:13:trixie:debian' \
        'centos:9::rhel' \
        'centos:10::rhel' \
        'rocky:9.4::rhel' \
        'almalinux:9.5::rhel'
    do
        IFS=: read -r id ver codename expected_family <<< "$spec"
        printf 'ID="%s"\nVERSION_ID="%s"\nVERSION_CODENAME="%s"\n' "$id" "$ver" "$codename" > "$sample_dir/os-release"
        detect_distro "$sample_dir/os-release"
        test "$distro_family" = "$expected_family"
    done
    printf 'ID="centos"\nVERSION_ID="8"\n' > "$sample_dir/os-release"
    if detect_distro "$sample_dir/os-release" 2>/dev/null; then exit 1; fi

    caddy_version_ge_2101 'v2.10.1'
    caddy_version_ge_2101 'v2.10.2 h1:abc'
    caddy_version_ge_2101 'v2.11.9'
    if caddy_version_ge_2101 '2.10.0'; then exit 1; fi
    if caddy_version_ge_2101 'v2.10.0'; then exit 1; fi
    if caddy_version_ge_2101 'v2.6.4'; then exit 1; fi
    if caddy_version_ge_2101 '2.9.1'; then exit 1; fi

    caddy_file=$sample_dir/Caddyfile
    saved_file=$sample_dir/saved
    printf 'custom\n' > "$caddy_file"
    printf 'saved\n' > "$saved_file"
    # Saved match -> not custom
    cp "$caddy_file" "$saved_file"
    if is_custom_caddyfile_rhel "$caddy_file" "$saved_file" 1 1 ""; then exit 1; fi
    printf 'saved\n' > "$saved_file"
    # RPM clean -> not custom
    if is_custom_caddyfile_rhel "$caddy_file" "$saved_file" 0 0 ""; then exit 1; fi
    # RPM diff only on another file -> not custom
    if is_custom_caddyfile_rhel "$caddy_file" "$saved_file" 0 1 $'S.5....T.    /usr/share/doc/caddy/README'; then exit 1; fi
    # RPM digest mismatch on Caddyfile -> custom
    is_custom_caddyfile_rhel "$caddy_file" "$saved_file" 0 1 $'S.5....T.  c /etc/caddy/Caddyfile'
    # RPM not installed -> custom (preserve)
    is_custom_caddyfile_rhel "$caddy_file" "$saved_file" 1 0 ""
    # Symlinked Caddyfile (even if RPM reports clean) -> custom (preserve)
    ln -s "$caddy_file" "$sample_dir/symlink-caddy"
    is_custom_caddyfile_rhel "$sample_dir/symlink-caddy" "$saved_file" 0 0 ""
)
check_distro_and_caddy_helpers
grep -Fq 'CPUWeight=1' deploy/hachimi-updater.mjs
reject_match -Fq 'CPUWeight=idle' deploy/hachimi-updater.mjs
grep -Eq '^RestrictAddressFamilies=([^[:space:]]+[[:space:]]+)*AF_NETLINK([[:space:]]|$)' deploy/systemd/hachimi-router.service
grep -Fxq 'ReadOnlyPaths=/sys' deploy/systemd/hachimi-router.service
reject_match -Fxq 'ProtectKernelTunables=true' deploy/systemd/hachimi-router.service
grep -Fxq 'ExecStart=/usr/bin/env /usr/sbin/nft -f /etc/hachimi/desktop.nft' deploy/systemd/hachimi-desktop-network.service
reject_match -Fq 'grep -q' deploy/setup-vps.sh
reject_match -Fq '{ print $2; exit }' deploy/setup-vps.sh
test "$(grep -n '^export PATH=' deploy/setup-vps.sh | cut -d: -f1)" -lt "$(grep -n 'parse_setup_args "\$@"' deploy/setup-vps.sh | tail -n1 | cut -d: -f1)"
reject_setup
reject_setup https://dot.example.com
reject_setup dot.example.com --funnel
reject_setup --funnel
reject_setup --tailscale dot.example.com
reject_setup --tailscale --desktop --desktop
reject_setup --tailscale --funnel --funnel
reject_setup --tailscale --unknown

check_workbench_defaults() (
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    sample_env=$sample_dir/gateway.env
    configure_gateway_env "$sample_env" '' serve
    grep -Fxq 'HACHIMI_WORKBENCH_WORKER_VERIFIED=true' "$sample_env"
    grep -Fxq 'HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED=true' "$sample_env"
    reject_match -E '^HACHIMI_WORKBENCH_MULTISLOT_VERIFIED=' < "$sample_env"
    reject_match -E '^HACHIMI_MAX_WORKER_SLOTS=' < "$sample_env"
    test "$(find "$sample_env" -perm 0600)" = "$sample_env"
    printf '%s\n' HACHIMI_WORKBENCH_WORKER_VERIFIED=false HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED=false HACHIMI_MAX_WORKER_SLOTS=4 > "$sample_env"
    configure_gateway_env "$sample_env" '' serve
    configure_gateway_env "$sample_env" '' serve
    grep -Fxq 'HACHIMI_WORKBENCH_WORKER_VERIFIED=false' "$sample_env"
    grep -Fxq 'HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED=false' "$sample_env"
    reject_match -E '^HACHIMI_WORKBENCH_MULTISLOT_VERIFIED=' < "$sample_env"
    test "$(grep -c '^HACHIMI_MAX_WORKER_SLOTS=4$' "$sample_env")" = 1
)
check_workbench_defaults

check_composio_defaults() (
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    gateway_env=$sample_dir/gateway.env
    broker_env=$sample_dir/composio-broker.env
    touch "$gateway_env"
    configure_composio_env "$gateway_env" "$broker_env"
    test ! -s "$gateway_env"
    touch "$broker_env"
    configure_composio_env "$gateway_env" "$broker_env"
    configure_composio_env "$gateway_env" "$broker_env"
    test "$(grep -c '^HACHIMI_COMPOSIO_BROKER_URL=http://127.0.0.1:18790$' "$gateway_env")" = 1
    printf '%s\n' 'HACHIMI_COMPOSIO_BROKER_URL=https://composio.example.com' > "$gateway_env"
    configure_composio_env "$gateway_env" "$broker_env"
    test "$(cat "$gateway_env")" = 'HACHIMI_COMPOSIO_BROKER_URL=https://composio.example.com'
)
check_composio_defaults
grep -Fxq 'EnvironmentFile=/etc/hachimi/composio-broker.env' deploy/composio-broker.service
grep -Fq 'install -m 0644 /opt/hachimi/deploy/composio-broker.service /etc/systemd/system/' deploy/setup-vps.sh
grep -Fxq '    systemctl restart composio-broker.service' deploy/setup-vps.sh

check_desktop_defaults() (
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    sample_env=$sample_dir/gateway.env
    configure_gateway_env "$sample_env" '' serve
    grep -Fxq 'HACHIMI_DESKTOP_ENABLED=false' "$sample_env"
    reject_match -Eq '^HACHIMI_(WORKBENCH_DESKTOP_VERIFIED|DESKTOP_MCP_URL)=' "$sample_env"
    printf '%s\n' 'HACHIMI_AUTH_TOKEN="synthetic-token"' 'HACHIMI_VAULT_OPS_TOKEN=$(exit 99)' \
        'UNRELATED="value with spaces"' 'HACHIMI_WORKBENCH_DESKTOP_VERIFIED=false' >> "$sample_env"
    configure_gateway_env "$sample_env" '' serve --desktop
    cp "$sample_env" "$sample_dir/first"
    configure_gateway_env "$sample_env" '' serve --desktop
    cmp "$sample_env" "$sample_dir/first"
    grep -Fxq 'HACHIMI_DESKTOP_ENABLED=true' "$sample_env"
    grep -Fxq 'HACHIMI_WORKBENCH_DESKTOP_VERIFIED=true' "$sample_env"
    grep -Fxq 'HACHIMI_DESKTOP_MCP_URL=http://127.0.0.1:9223/mcp' "$sample_env"
    grep -Fxq 'HACHIMI_AUTH_TOKEN="synthetic-token"' "$sample_env"
    grep -Fxq 'HACHIMI_VAULT_OPS_TOKEN=$(exit 99)' "$sample_env"
    grep -Fxq 'UNRELATED="value with spaces"' "$sample_env"
    test "$(find "$sample_env" -perm 0600)" = "$sample_env"
    configure_gateway_env "$sample_env" '' serve
    cmp "$sample_env" "$sample_dir/first"
)
check_desktop_defaults

check_domain_and_oauth_drift() (
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    sample_env=$sample_dir/gateway.env

    # 1. Switching from --tailscale (*.ts.net OAuth callback) to --public-ip 203.0.113.5
    configure_gateway_env "$sample_env" '' serve
    printf '%s\n' 'HACHIMI_OAUTH_REDIRECT_URI=https://node-fixture.tailnet-fixture.ts.net/mcp-oauth/callback' >> "$sample_env"
    configure_gateway_env "$sample_env" '203.0.113.5' ''
    grep -Fxq 'HACHIMI_DOMAIN=203.0.113.5' "$sample_env"
    grep -Fxq 'HACHIMI_OAUTH_REDIRECT_URI=https://203.0.113.5/mcp-oauth/callback' "$sample_env"
    test "$(grep -c '^HACHIMI_DOMAIN=' "$sample_env")" = 1
    test "$(grep -c '^HACHIMI_OAUTH_REDIRECT_URI=' "$sample_env")" = 1
    test "$(find "$sample_env" -perm 0600)" = "$sample_env"

    # 2. Switching domainA -> domainB updates both HACHIMI_DOMAIN and HACHIMI_OAUTH_REDIRECT_URI
    configure_gateway_env "$sample_env" 'alpha.example.com' ''
    grep -Fxq 'HACHIMI_DOMAIN=alpha.example.com' "$sample_env"
    grep -Fxq 'HACHIMI_OAUTH_REDIRECT_URI=https://alpha.example.com/mcp-oauth/callback' "$sample_env"
    configure_gateway_env "$sample_env" 'beta.example.com' ''
    grep -Fxq 'HACHIMI_DOMAIN=beta.example.com' "$sample_env"
    grep -Fxq 'HACHIMI_OAUTH_REDIRECT_URI=https://beta.example.com/mcp-oauth/callback' "$sample_env"
    test "$(grep -c '^HACHIMI_DOMAIN=' "$sample_env")" = 1
    test "$(grep -c '^HACHIMI_OAUTH_REDIRECT_URI=' "$sample_env")" = 1
    cp "$sample_env" "$sample_dir/idempotent"
    configure_gateway_env "$sample_env" 'beta.example.com' ''
    cmp "$sample_env" "$sample_dir/idempotent"
    test "$(find "$sample_env" -perm 0600)" = "$sample_env"

    # 3. Explicitly configured custom OAuth callback is preserved across domain switches
    upsert_gateway_setting "$sample_env" HACHIMI_OAUTH_REDIRECT_URI 'https://custom.example/mcp-oauth/callback'
    configure_gateway_env "$sample_env" 'gamma.example.com' ''
    grep -Fxq 'HACHIMI_DOMAIN=gamma.example.com' "$sample_env"
    grep -Fxq 'HACHIMI_OAUTH_REDIRECT_URI=https://custom.example/mcp-oauth/callback' "$sample_env"
    test "$(find "$sample_env" -perm 0600)" = "$sample_env"
)
check_domain_and_oauth_drift
grep -Fq 'oifname "lo" tcp dport { 5901, 9223 } meta skuid != $(id -u hachimi-gw) reject with tcp reset' deploy/setup-vps.sh
grep -Fq 'oifname "lo" tcp dport 9222 meta skuid != $(id -u hachimi-desk) reject with tcp reset' deploy/setup-vps.sh
grep -Fq 'http://127.0.0.1:9222/json/version' deploy/start-desktop.sh
grep -Fq '"${HACHIMI_PLAYWRIGHT_MCP:-playwright-mcp}" --host 127.0.0.1 --port "${HACHIMI_PLAYWRIGHT_MCP_PORT:-9223}"' deploy/start-desktop.sh
grep -Fq -- '--cdp-endpoint http://127.0.0.1:9222' deploy/start-desktop.sh
grep -Fxq 'wait -n "$vnc_pid" "$wm_pid" "$chrome_pid" "$mcp_pid" || true' deploy/start-desktop.sh
reject_match -Fq -- '--no-sandbox' deploy/start-desktop.sh
reject_match -Fxq 'RestrictSUIDSGID=true' deploy/systemd/hachimi-agent.service
grep -Fxq 'UMask=0022' deploy/systemd/hachimi-agent.service
grep -Fxq 'UMask=0022' deploy/systemd/hachimi-tools@.service
grep -Fxq 'UMask=0022' deploy/systemd/hachimi-smoke.service
node --input-type=module - apps/server/src/acp/scoped-executor.ts <<'JS'
import { readFileSync } from 'node:fs'

const source = readFileSync(process.argv[2], 'utf8')
if (/\bmkdir\s*\([^,]+,\s*\{[^}]*\bmode\s*:\s*0[oO]0*[2367][0-7]{3}\b/u.test(source)) {
  throw new Error('Worker mkdir must inherit SGID from the parent directory under RestrictSUIDSGID')
}
JS
grep -Fxq 'commandExecutionPolicy: "sandbox"' deploy/hachimi-workbench.md
grep -Fxq 'excludeDefaultComponents: false' deploy/hachimi-workbench.md
grep -Fxq 'inheritMcp: true' deploy/hachimi-workbench.md
grep -Fxq 'inheritCustomizations: false' deploy/hachimi-workbench.md
diff -u <(printf '%s\n' tools:; printf '  - %s\n' read_file list_dir grep_search find_by_name write_file edit_file run_command search_web read_url_content) \
    <(sed -n '/^tools:/,/^---$/{ /^---$/d; p; }' deploy/hachimi-workbench.md)
grep -Fxq 'install -m 0644 "$directory/hachimi-workbench.md" /etc/hachimi/agent/profiles/hachimi-workbench.md' deploy/setup-agy-sandbox.sh
grep -Fxq "await symlink('/etc/hachimi/agent/profiles/hachimi-workbench.md', profile)" deploy/setup-agy-sandbox.sh
grep -Fxq 'bash /opt/hachimi/deploy/setup-agy-sandbox.sh' deploy/setup-vps.sh

grep -Fxq $'\tauto_https off' deploy/Caddyfile.loopback
grep -Fxq 'http://:8080 {' deploy/Caddyfile.loopback
grep -Fxq $'\tbind 127.0.0.1' deploy/Caddyfile.loopback
for caddyfile in deploy/Caddyfile deploy/Caddyfile.loopback; do
    grep -Fxq $'	@gateway path /health /api/* /ws /ws/vnc /mcp-oauth/callback' "$caddyfile"
    grep -Eq $'^		reverse_proxy 127\.0\.0\.1:8787( \{)?$' "$caddyfile"
done
diff -u deploy/Caddyfile <(sed '/^[[:space:]]*auto_https off$/d; /^[[:space:]]*bind 127\.0\.0\.1$/d; /^[[:space:]]*header_up X-Forwarded-Proto https$/d; /^		}$/d; s|reverse_proxy 127.0.0.1:8787 {$|reverse_proxy 127.0.0.1:8787|; s|^http://:8080 {|{$HACHIMI_DOMAIN:dot.example.com} {|' deploy/Caddyfile.loopback)

dpkg-query() {
    case "${@: -1}" in
        caddy) printf '%s' 'install ok installed' ;;
        sqlite3) printf '%s' 'deinstall ok config-files' ;;
        *) return 1 ;;
    esac
}

apt-get() {
    printf '%s\n' "$*"
}

output=$(install_missing_packages caddy)
test -z "$output"
output=$(install_missing_packages caddy sqlite3 curl)
test "$output" = $'update\ninstall -y sqlite3 curl'

curl() {
    case "${@: -1}" in
        http://127.0.0.1:8080/health) printf '%s' "$local_health" ;;
        http://127.0.0.1:8080/) printf '%s' "$local_html" ;;
        *) return 1 ;;
    esac
}

timeout() {
    test "$*" = '10s tailscale status --json' || return 2
    printf '{"BackendState":"%s"}\n' "$backend_state"
    return 1
}

local_health='{"status":"ok"}'
local_html='<div id="root"></div>'
backend_state=NeedsLogin
output=$(finish_tailscale_setup serve)
[[ "$output" == *NeedsLogin*$'sudo tailscale up\nsudo /opt/hachimi/deploy/enable-tailscale.sh serve' ]] || exit 1
backend_state=Stopped
output=$(finish_tailscale_setup funnel)
[[ "$output" == *Stopped*$'sudo tailscale up\nsudo /opt/hachimi/deploy/enable-tailscale.sh funnel' ]] || exit 1
local_html='not the SPA'
if finish_tailscale_setup serve 2>/dev/null; then exit 1; fi
local_html='<div id="root"></div>'
local_health='{"status":"failed"}'
if finish_tailscale_setup serve 2>/dev/null; then exit 1; fi

grep -Fxq 'Requires=hachimi-agent.socket hachimi-broker-firewall.service' deploy/systemd/hachimi-gw.service
grep -Fxq 'Before=hachimi-gw.service' deploy/systemd/hachimi-broker-firewall.service
grep -Fxq 'ExecStart=/opt/hachimi/deploy/setup-broker-firewall.sh' deploy/systemd/hachimi-broker-firewall.service
grep -Fxq 'EnvironmentFile=/etc/hachimi/broker.env' deploy/systemd/hachimi-gw.service
grep -Fq 'ip daddr 127.0.0.1 tcp dport $port meta skuid != $agent_uid reject' deploy/setup-broker-firewall.sh
grep -Fq 'rotate-vault-key.sh --provision' deploy/setup-vps.sh
grep -Fq 'fchownSync(fd, 0, group)' deploy/vault-key-ops.mjs
grep -Fq 'fchmodSync(fd, 0o640)' deploy/vault-key-ops.mjs
source deploy/rotate-vault-key.sh
test "$(vault_kill_scope ' --kill-who=WHO ')" = '--kill-who=main'
test "$(vault_kill_scope ' --kill-whom=WHO ')" = '--kill-whom=main'
grep -Fq 'systemctl kill --signal=SIGUSR2 "$kill_scope" hachimi-gw.service' deploy/rotate-vault-key.sh
grep -Fq 'syncParent(ciphertext)' deploy/vault-key-ops.mjs
grep -Fq 'HACHIMI_BROKER_FIREWALL_STATE=/run/hachimi-broker-port' deploy/systemd/hachimi-gw.service
grep -Fq 'backup_restore_pending = 1' deploy/backup-sqlite.sh
reject_match -Eq '18788|/mcp([[:space:]]|$)' deploy/Caddyfile deploy/Caddyfile.loopback
grep -Fxq 'ListenStream=/run/hachimi-acp/auth.sock' deploy/systemd/hachimi-agent.socket
grep -Fq 'deny /run/hachimi-acp/{worker,workbench,auth}.sock w,' deploy/hachimi-agy.apparmor
grep -Fq -- '--exclude=ios/App/App/public' deploy/setup-vps.sh
reject_match -Eq -- '--exclude=public([[:space:]]|$)' deploy/setup-vps.sh
grep -Fq -- 'HACHIMI_AUTH_EXECUTOR_SOCKET /run/hachimi-acp/auth.sock' deploy/setup-vps.sh
grep -Fq -- 'HACHIMI_OPS_PORT 18789' deploy/setup-vps.sh
grep -Fxq 'systemctl stop hachimi-gw.service hachimi-agent.service hachimi-agent.socket' deploy/setup-vps.sh
grep -Fxq 'systemctl restart hachimi-agent.socket' deploy/setup-vps.sh
grep -Fxq 'systemctl restart hachimi-agent.service' deploy/setup-vps.sh
reject_match -Eq '18789' deploy/Caddyfile deploy/Caddyfile.loopback
grep -Eq '^RestrictAddressFamilies=([^[:space:]]+[[:space:]]+)*AF_NETLINK([[:space:]]|$)' deploy/systemd/hachimi-gw.service
reject_match -Fq 'HACHIMI_HEARTBEAT_ENABLED=false' deploy/setup-vps.sh
reject_match -Fq -- '--worker-only' deploy/systemd/hachimi-smoke.service

check_pair_vps() (
    source deploy/pair-vps.sh
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    sample_env=$sample_dir/gateway.env
    printf '%s' 'HACHIMI_OAUTH_REDIRECT_URI=https://paired.example.com/mcp-oauth/callback
HACHIMI_VAULT_OPS_TOKEN="synthetic-ops-token"
HACHIMI_AUTH_TOKEN=$(exit 99)' > "$sample_env"
    backfill_gateway_setting "$sample_env" HACHIMI_OPS_PORT 18789
    backfill_gateway_setting "$sample_env" HACHIMI_OPS_PORT 18789
    test "$(grep -c '^HACHIMI_OPS_PORT=18789$' "$sample_env")" = 1
    curl() {
        test "$1 $2 $3" = '-q -K -' || return 1
        [[ " $* " == *" --noproxy * --max-redirs 0 "* ]] || return 1
        [[ "$*" != *synthetic-ops-token* ]] || return 1
        test "${@: -1}" = 'http://127.0.0.1:18789/api/pairing/create' || return 1
        test "$(cat)" = 'header = "Authorization: Bearer synthetic-ops-token"' || return 1
        [[ "$*" == *"$expected_body"* ]] || return 1
        printf '%s' '{"pairing":"hachimi-pair-v1:ZmFrZQ","expiresAtMs":1893456000000}'
    }
    qrencode() {
        test "$*" = '-t ASCII' || return 1
        test "$(cat)" = 'hachimi-pair-v1:ZmFrZQ' || return 1
        printf '%s\n' 'synthetic QR'
    }
    expected_body='{"url":"https://paired.example.com","role":"device"}'
    output=$(pair_vps "$sample_env")
    [[ "$output" == $'hachimi-pair-v1:ZmFrZQ\nExpires (UTC): 2030-01-01T00:00:00.000Z'* ]]
    [[ "$output" == *'synthetic QR' ]]
    expected_body='{"url":"https://explicit.example.com","role":"owner"}'
    pair_vps "$sample_env" --owner https://explicit.example.com >/dev/null
    if pair_vps "$sample_env" http://example.com >/dev/null; then exit 1; fi
    printf '%s\n' 'HACHIMI_VAULT_OPS_TOKEN=synthetic-ops-token' 'HACHIMI_DOMAIN=domain.example.com' > "$sample_env"
    tailscale() { return 1; }
    timeout() {
        test "$*" = '5s tailscale status --json'
        printf '{"Self":{"DNSName":"%s"}}\n' "$pair_dns"
    }
    pair_dns='host.tailnet.ts.net.'
    expected_body='{"url":"https://host.tailnet.ts.net","role":"device"}'
    pair_vps "$sample_env" >/dev/null
    pair_dns=
    expected_body='{"url":"https://domain.example.com","role":"device"}'
    pair_vps "$sample_env" >/dev/null
)
check_pair_vps

check_sqlite_backup() (
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    database="$sample_dir/hachimi.sqlite"
    sqlite3 -batch -bail "$database" 'PRAGMA journal_mode=WAL;
        CREATE TABLE vault_state(id INTEGER PRIMARY KEY, backup_restore_pending INTEGER);
        INSERT INTO vault_state VALUES (1, 0);
        PRAGMA user_version=5;' >/dev/null
    printf '%s\n' 'vault-only-ciphertext-sentinel' > "$sample_dir/vault.enc"
    snapshot=$(bash deploy/backup-sqlite.sh "$database" "$sample_dir/backups")
    test "$(sqlite3 -readonly -batch -bail "$snapshot" 'SELECT backup_restore_pending FROM vault_state')" = 1
    test "$(sqlite3 -batch -bail "$database" 'SELECT backup_restore_pending FROM vault_state')" = 0
    shopt -s dotglob nullglob
    backup_files=("$sample_dir/backups/"*)
    test "${#backup_files[@]}" = 1
    reject_match -aEq 'vault-only-ciphertext-sentinel' "$snapshot"
)
check_paired_backup() (
    sample_dir=$(mktemp -d)
    trap 'rm -rf -- "$sample_dir"' EXIT
    live="$sample_dir/live"
    mkdir -m 0700 "$live"
    database="$live/hachimi.sqlite"
    sqlite="$sample_dir/sqlite"
    vaults="$sample_dir/vaults"
    sqlite3 -batch -bail "$database" 'PRAGMA journal_mode=WAL;
        CREATE TABLE vault_state(id INTEGER PRIMARY KEY, backup_restore_pending INTEGER);
        INSERT INTO vault_state VALUES (1, 0);
        CREATE TABLE kv_state(key TEXT PRIMARY KEY, value TEXT);
        INSERT INTO kv_state VALUES ("data", "before");
        PRAGMA user_version=6;' >/dev/null
    node --input-type=module - "$live" <<'JS'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createVaultStore } from './apps/server/src/security/vault-store.ts'
const directory = process.argv[2]
const keys = join(directory, 'vault.keys.json')
writeFileSync(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: Buffer.alloc(32, 7).toString('base64') } }), { mode: 0o600 })
createVaultStore(directory, keys).write({ recordId: 'fixture', kind: 'api_credential', bindingHash: 'f'.repeat(64) }, Buffer.from('synthetic-vault-canary'))
JS
    cp "$live/vault.enc" "$sample_dir/original"
    cp "$live/vault.keys.json" "$sample_dir/keyring-original"
    if bash deploy/backup-vault.sh "$database" "$sqlite" "$vaults" "$live/vault.keys.json" 2>/dev/null; then exit 1; fi
    chmod 0644 "$live/vault.enc"
    if bash deploy/backup-vault.sh "$database" "$sqlite" "$vaults" 2>/dev/null; then exit 1; fi
    chmod 0600 "$live/vault.enc"
    manifest=$(bash deploy/backup-vault.sh "$database" "$sqlite" "$vaults")
    snapshot=$(node deploy/vault-backup-files.mjs snapshot "$manifest" "$sqlite")
    encrypted="${manifest%.manifest.json}"
    cmp "$encrypted" "$sample_dir/original"
    test "$(stat -c '%a' "$encrypted" 2>/dev/null || stat -f '%Lp' "$encrypted")" = 600
    test "$(find "$sqlite" "$vaults" -name '*keys*' | wc -l | tr -d ' ')" = 0
    test "$(find "$sqlite" -name '*.enc' | wc -l | tr -d ' ')" = 0
    reject_match -aEq 'synthetic-vault-canary|currentKeyId' "$snapshot"
    if bash deploy/backup-vault.sh "$database" "$sqlite" "$sqlite" 2>/dev/null; then exit 1; fi

    sqlite3 -batch -bail "$database" "UPDATE kv_state SET value = 'after' WHERE key = 'data';
        INSERT INTO kv_state VALUES ('gateway.pid', '$$');"
    printf '%s' 'new-encrypted-content' > "$live/vault.enc"
    if bash deploy/restore-paired-backup.sh "$manifest" "$sqlite" "$database" 2>/dev/null; then exit 1; fi
    sqlite3 -batch -bail "$database" "DELETE FROM kv_state WHERE key = 'gateway.pid';"
    cp "$encrypted" "$sample_dir/ciphertext-copy"
    printf '%s' tampered >> "$encrypted"
    if bash deploy/restore-paired-backup.sh "$manifest" "$sqlite" "$database" 2>/dev/null; then exit 1; fi
    cat "$sample_dir/ciphertext-copy" > "$encrypted"
    cp "$snapshot" "$sample_dir/database-copy"
    printf '%s' tampered >> "$snapshot"
    if bash deploy/restore-paired-backup.sh "$manifest" "$sqlite" "$database" 2>/dev/null; then exit 1; fi
    cat "$sample_dir/database-copy" > "$snapshot"
    test "$(cat "$live/vault.enc")" = 'new-encrypted-content'
    test "$(sqlite3 -readonly "$database" "SELECT value FROM kv_state WHERE key = 'data'")" = after
    test ! -e "$live/vault-restore.complete"
    node --input-type=module -e 'import { createHash } from "node:crypto"; import { readFileSync } from "node:fs"; process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"))' "$manifest" > "$live/vault-restore.pending"
    chmod 0600 "$live/vault-restore.pending"
    bash deploy/restore-paired-backup.sh "$manifest" "$sqlite" "$database" >/dev/null
    test "$(sqlite3 -readonly "$database" "SELECT value FROM kv_state WHERE key = 'data'")" = before
    test "$(sqlite3 -readonly "$database" "SELECT backup_restore_pending FROM vault_state")" = 1
    cmp "$live/vault.enc" "$sample_dir/original"
    cmp "$live/vault.keys.json" "$sample_dir/keyring-original"
    test -f "$live/vault-restore.complete"
    test ! -e "$live/vault-restore.pending"
)
if command -v sqlite3 >/dev/null; then
    check_sqlite_backup
    check_paired_backup
fi
printf '%s\n' 'VPS deployment checks passed'
