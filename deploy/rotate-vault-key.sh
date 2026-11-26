#!/usr/bin/env bash
vault_kill_scope() {
    if [[ "$1" == *--kill-whom=* ]]; then
        printf '%s\n' '--kill-whom=main'
    else
        printf '%s\n' '--kill-who=main'
    fi
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
set -euo pipefail

[[ $EUID = 0 ]] || exit 1
mode=${1:---rotate}
[[ $# -le 1 && ( "$mode" = --rotate || "$mode" = --provision ) ]] || exit 2
directory=$(cd -- "$(dirname -- "$0")" && pwd)
exec 9>/etc/hachimi/gateway/.vault-rotation.lock
flock -x 9
gateway_gid=$(id -g hachimi-gw)
if [[ "$mode" = --provision ]]; then
    node "$directory/vault-key-ops.mjs" --provision "$gateway_gid"
else
    systemctl is-active --quiet hachimi-gw.service
    node "$directory/vault-key-ops.mjs" --stage "$gateway_gid"
    kill_scope=$(vault_kill_scope "$(LC_ALL=C systemctl --help)")
    systemctl kill --signal=SIGUSR2 "$kill_scope" hachimi-gw.service
    node "$directory/vault-key-ops.mjs" --retire "$gateway_gid"
fi
