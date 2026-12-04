#!/usr/bin/env bash
set -euo pipefail

resolve_desktop_node() {
    local candidate
    if (( $# == 0 )); then
        set -- /usr/local/bin/node /usr/bin/node "$(command -v node || true)"
    fi
    for candidate in "$@"; do
        [[ "$candidate" = /* && -f "$candidate" && -x "$candidate" ]] || continue
        [[ "$(stat -Lc %u -- "$candidate")" = 0 ]] || continue
        if "$candidate" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    printf '%s\n' 'No root-owned Node.js 22+ executable found.' >&2
    return 1
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
node_bin=$(resolve_desktop_node)
exec "$node_bin" "${HACHIMI_APP_DIR:-/opt/hachimi}/apps/server/src/desktop-daemon/cli.ts" "$@"
