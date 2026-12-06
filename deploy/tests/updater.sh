#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

bash -n deploy/setup-vps.sh
test -x deploy/hachimi-stage-reader.mjs
test -x deploy/hachimi-updater.mjs
node --check deploy/hachimi-updater-lib.mjs
node --check deploy/hachimi-stage-reader.mjs
node --check deploy/hachimi-updater.mjs

# Socket unit assertions
sock_unit=deploy/systemd/hachimi-updater.socket
grep -Fxq 'ListenStream=/run/hachimi-updater/updater.sock' "$sock_unit"
grep -Fxq 'SocketUser=hachimi-gw' "$sock_unit"
grep -Fxq 'SocketGroup=hachimi-gw' "$sock_unit"
grep -Fxq 'SocketMode=0600' "$sock_unit"
grep -Fxq 'DirectoryMode=0755' "$sock_unit"
grep -Fxq 'RemoveOnStop=true' "$sock_unit"
grep -Fxq 'WantedBy=sockets.target' "$sock_unit"

# Updater service assertions (no [Install] section; pure socket activation)
svc_unit=deploy/systemd/hachimi-updater.service
if grep -Fq '[Install]' "$svc_unit"; then
    printf 'hachimi-updater.service must not have [Install] section\n' >&2
    exit 1
fi
grep -Fxq 'ProtectSystem=strict' "$svc_unit"
grep -Fxq 'ReadWritePaths=/opt/hachimi /var/lib/hachimi/updater /var/lib/hachimi/gateway' "$svc_unit"
grep -Fxq 'ProtectHome=true' "$svc_unit"
grep -Fxq 'PrivateTmp=true' "$svc_unit"
grep -Fxq 'RestrictAddressFamilies=AF_UNIX AF_INET' "$svc_unit"
grep -Fxq 'IPAddressAllow=localhost' "$svc_unit"
grep -Fxq 'IPAddressDeny=any' "$svc_unit"

# Recovery service assertions
rec_unit=deploy/systemd/hachimi-updater-recover.service
grep -Fxq 'Type=oneshot' "$rec_unit"
grep -Fxq 'Before=hachimi-gw.service hachimi-agent.service' "$rec_unit"
grep -Fxq 'WantedBy=multi-user.target' "$rec_unit"
grep -Fxq 'ExecStart=/usr/bin/env node /opt/hachimi/deploy/hachimi-updater.mjs recover --boot' "$rec_unit"

# setup-vps.sh assertions + env backfill idempotency
grep -Fq 'hachimi-stage' deploy/setup-vps.sh
grep -Fq '/var/lib/hachimi/updater' deploy/setup-vps.sh
grep -Fq 'hachimi-updater.socket' deploy/setup-vps.sh
grep -Fq 'hachimi-updater-recover.service' deploy/setup-vps.sh
grep -Fq '/opt/hachimi/.release.json' deploy/setup-vps.sh

sample_dir=$(mktemp -d)
trap 'rm -rf -- "$sample_dir"' EXIT
sample_env=$sample_dir/gateway.env
source deploy/setup-vps.sh
configure_gateway_env "$sample_env" '' serve
grep -Fxq 'HACHIMI_UPDATER_SOCKET=/run/hachimi-updater/updater.sock' "$sample_env"
configure_gateway_env "$sample_env" '' serve
test "$(grep -c '^HACHIMI_UPDATER_SOCKET=/run/hachimi-updater/updater.sock$' "$sample_env")" = 1

printf '%s\n' 'Updater deployment checks passed'
