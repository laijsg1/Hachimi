#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../../.."

for script in deploy/setup-vps.sh deploy/enable-tailscale.sh deploy/setup-broker-firewall.sh deploy/rotate-vault-key.sh deploy/backup-sqlite.sh; do
    bash -n "$script"
    test -x "$script"
done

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

expect_setup 'dot.example.com//' dot.example.com
expect_setup 'dot.example.com//--desktop' dot.example.com --desktop
expect_setup '/serve/' --tailscale
expect_setup '/serve/--desktop' --tailscale --desktop
expect_setup '/funnel/' --tailscale --funnel
expect_setup '/funnel/--desktop' --tailscale --funnel --desktop
expect_setup '/funnel/--desktop' --tailscale --desktop --funnel
reject_setup
reject_setup https://dot.example.com
reject_setup dot.example.com --funnel
reject_setup --funnel
reject_setup --tailscale dot.example.com
reject_setup --tailscale --desktop --desktop
reject_setup --tailscale --funnel --funnel
reject_setup --tailscale --unknown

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
if rg -q '18788|/mcp([[:space:]]|$)' deploy/Caddyfile deploy/Caddyfile.loopback; then exit 1; fi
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
    if rg -a -q 'vault-only-ciphertext-sentinel' "$snapshot"; then exit 1; fi
)
if command -v sqlite3 >/dev/null; then check_sqlite_backup; fi
printf '%s\n' 'VPS deployment checks passed'
