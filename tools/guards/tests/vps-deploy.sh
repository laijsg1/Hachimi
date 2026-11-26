#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../../.."

for script in deploy/setup-vps.sh deploy/enable-tailscale.sh; do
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
diff -u deploy/Caddyfile <(sed '/^[[:space:]]*auto_https off$/d; /^[[:space:]]*bind 127\.0\.0\.1$/d; s|^http://:8080 {|{$HACHIMI_DOMAIN:dot.example.com} {|' deploy/Caddyfile.loopback)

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

printf '%s\n' 'VPS deployment checks passed'
