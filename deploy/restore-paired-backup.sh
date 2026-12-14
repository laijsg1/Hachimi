#!/usr/bin/env bash
set -euo pipefail

[[ $# -ge 1 && $# -le 4 ]] || exit 2
manifest=$1
sqlite_directory=${2:-/var/lib/hachimi/gateway/backups}
database=${3:-/var/lib/hachimi/gateway/hachimi.sqlite}
vault_directory=${4:-$(dirname -- "$database")}
scripts=$(cd -- "$(dirname -- "$0")" && pwd)
umask 077
helper="$scripts/vault-backup-files.mjs"
snapshot=$(node "$helper" snapshot "$manifest" "$sqlite_directory")
[[ "$(sqlite3 -readonly -batch -bail "$snapshot" 'PRAGMA quick_check')" == 'ok' ]]
[[ "$(sqlite3 -readonly -batch -bail "$snapshot" 'SELECT backup_restore_pending FROM vault_state WHERE id = 1')" == 1 ]]
lock="$vault_directory/.vault-maintenance"
mkdir -m 0700 -- "$lock"
trap 'rmdir -- "$lock"' EXIT
if [[ -f "$database" ]]; then
    state=$(sqlite3 -batch -bail "$database" <<'SQL'
PRAGMA query_only=ON;
SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv_state';
SQL
)
    if [[ "$state" == kv_state ]]; then
        pid=$(sqlite3 -batch -bail "$database" <<'SQL'
PRAGMA query_only=ON;
SELECT value FROM kv_state WHERE key = 'gateway.pid';
SQL
)
        if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && { kill -0 "$pid" 2>/dev/null || ps -p "$pid" -o pid= >/dev/null 2>&1; }; then
            printf '%s\n' 'gateway_must_be_stopped' >&2
            exit 1
        fi
    fi
fi
node "$helper" restore "$database" "$vault_directory" "$manifest" "$sqlite_directory"
printf '%s\n' 'Paired SQLite and vault backup restored.'

