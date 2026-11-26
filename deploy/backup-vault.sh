#!/usr/bin/env bash
set -euo pipefail

[[ $# -le 4 ]] || exit 2
database=${1:-/var/lib/hachimi/gateway/hachimi.sqlite}
sqlite_directory=${2:-/var/lib/hachimi/gateway/backups}
vault_directory=${3:-/var/lib/hachimi/gateway/vault-backups}
vault=${4:-$(dirname -- "$database")/vault.enc}
scripts=$(cd -- "$(dirname -- "$0")" && pwd)
umask 077
before=$(node "$scripts/vault-backup-files.mjs" hash "$vault")
snapshot=$(bash "$scripts/backup-sqlite.sh" "$database" "$sqlite_directory")
node "$scripts/vault-backup-files.mjs" pair "$vault_directory" "$snapshot" "$vault" "$before"
