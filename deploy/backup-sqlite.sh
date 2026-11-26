#!/usr/bin/env bash
set -euo pipefail

database=${1:-/var/lib/hachimi/gateway/hachimi.sqlite}
directory=${2:-/var/lib/hachimi/gateway/backups}
[[ -f "$database" ]]
database=$(realpath -- "$database")
umask 077
install -d -m 0700 -- "$directory"
directory=$(realpath -- "$directory")
snapshot=$(mktemp "$directory/.hachimi.XXXXXXXX")
trap 'rm -f -- "$snapshot" "${snapshot}-shm" "${snapshot}-wal" "${snapshot}-journal"' EXIT
if [[ "$snapshot" == *'"'* || "$snapshot" == *'\'* || "$snapshot" == *$'\n'* || "$snapshot" == *$'\r'* ]]; then
    printf '%s\n' '备份目录包含 SQLite 命令无法安全解析的字符' >&2
    exit 1
fi
sqlite3 -batch -bail "$database" -cmd '.timeout 5000' -cmd 'PRAGMA query_only=ON;' ".backup \"$snapshot\""
sqlite3 -batch -bail "$snapshot" 'PRAGMA journal_mode=DELETE;' >/dev/null
if [[ "$(sqlite3 -readonly -batch -bail "$snapshot" 'PRAGMA user_version')" -ge 4 ]]; then
    sqlite3 -batch -bail "$snapshot" 'UPDATE vault_state SET backup_restore_pending = 1 WHERE id = 1;' >/dev/null
fi
if [[ "$(sqlite3 -readonly -batch -bail "$snapshot" "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv_state'")" == 'kv_state' ]]; then
    sqlite3 -batch -bail "$snapshot" "DELETE FROM kv_state WHERE key = 'gateway.pid';"
fi
[[ "$(sqlite3 -readonly -batch -bail "$snapshot" 'PRAGMA quick_check')" == 'ok' ]]
output="$directory/hachimi-$(date -u +%Y%m%dT%H%M%SZ)-${snapshot##*.}.sqlite"
mv -- "$snapshot" "$output"
printf '%s\n' "$output"
