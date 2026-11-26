#!/usr/bin/env bash
set -euo pipefail

database=${1:-/var/lib/hachimi/gateway/hachimi.sqlite}
directory=${2:-/var/lib/hachimi/gateway/backups}
umask 077
install -d -m 0700 -- "$directory"
directory=$(realpath -- "$directory")
snapshot=$(mktemp "$directory/.hachimi.XXXXXXXX")
trap 'rm -f -- "$snapshot"' EXIT
if [[ "$snapshot" == *'"'* || "$snapshot" == *'\'* || "$snapshot" == *$'\n'* || "$snapshot" == *$'\r'* ]]; then
    printf '%s\n' '备份目录包含 SQLite 命令无法安全解析的字符' >&2
    exit 1
fi
sqlite3 -readonly -batch -bail "$database" -cmd '.timeout 5000' ".backup \"$snapshot\""
[[ "$(sqlite3 -readonly -batch -bail "$snapshot" 'PRAGMA quick_check')" == 'ok' ]]
output="$directory/hachimi-$(date -u +%Y%m%dT%H%M%SZ)-${snapshot##*.}.sqlite"
mv -- "$snapshot" "$output"
printf '%s\n' "$output"
