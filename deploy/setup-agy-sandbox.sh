#!/usr/bin/env bash
set -euo pipefail

repair_workbench_home() (
    local home=$1 profiles=$2 cli=$3 path
    test ! -L "$home"
    mkdir -p -- "$home"
    chown root:hachimi-agent "$home"
    chmod 0700 "$home"
    trap 'chown hachimi-agent:hachimi-agent "$home"' EXIT
    for path in .gemini .gemini/config .gemini/config/agents; do
        test ! -L "$home/$path"
        mkdir -p -- "$home/$path"
        chown root:hachimi-agent "$home/$path"
        chmod 0750 "$home/$path"
    done
    node --input-type=module - "$home" "$profiles" "$cli" <<'JS'
import { randomUUID } from 'node:crypto'
import { lstat, readlink, realpath, rename, rm, symlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const [home, profiles, cli] = process.argv.slice(2)
const root = await realpath(home)
for (const [path, target] of [
  ['.gemini/config/hooks.json', join(profiles, 'hooks.json')],
  ['.gemini/config/agents/hachimi-workbench.md', join(profiles, 'hachimi-workbench.md')],
  ['.gemini/antigravity-cli', cli],
]) {
  const destination = join(home, path)
  const info = await lstat(destination).catch((error) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (info?.isSymbolicLink() && await readlink(destination) === target) continue
  if (info && !info.isSymbolicLink()) {
    const parent = await realpath(dirname(destination))
    const rel = relative(root, resolve(parent, basename(destination)))
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error('Invalid workbench link destination: ' + destination)
    }
    await rm(destination, { recursive: true, force: true })
  }
  const stage = destination + '.' + randomUUID()
  await symlink(target, stage)
  try { await rename(stage, destination) }
  finally { await rm(stage, { force: true }) }
}
JS
)

resolve_hachimi_agy_paths() {
    local local_agy=${1:-/etc/apparmor.d/local/hachimi-agy}
    local default_agy=${2:-/usr/local/bin/agy}
    node --input-type=module - "$local_agy" "$default_agy" <<'JS'
import { readFileSync } from 'node:fs'
const [localAgy, defaultAgy] = process.argv.slice(2)
let paths = [defaultAgy]
try {
  const raw = readFileSync(localAgy, 'utf8')
  for (const line of raw.split(/\r?\n/u)) {
    const clean = line.replace(/#.*$/u, '').trim()
    const match = /^@\{HACHIMI_AGY\}\s*(\+?=)\s*(.+)$/u.exec(clean)
    if (!match) continue
    const op = match[1]
    const values = match[2].trim().split(/\s+/u).filter(Boolean)
    if (op === '+=') paths = [...paths, ...values]
    else if (values.length) paths = values
  }
} catch (error) {
  if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
}
const unique = [...new Set(paths)]
for (const entry of unique) {
  if (!entry.startsWith('/') || /[\n\r\t,;{}]/u.test(entry)) {
    throw new Error('Invalid @{HACHIMI_AGY} path: ' + entry)
  }
}
process.stdout.write(unique.join('\n') + '\n')
JS
}

install_bwrap_local_apparmor() {
    local template=$1
    local bwrap_profile=${2:-/etc/apparmor.d/bwrap-userns-restrict}
    local local_bwrap=${3:-/etc/apparmor.d/local/bwrap-userns-restrict}
    local local_agy=${4:-/etc/apparmor.d/local/hachimi-agy}
    local bwrap_bin=${5:-bwrap}

    if [[ ! -f "$bwrap_profile" ]]; then
        return 0
    fi

    local local_dir
    local_dir=$(dirname "$local_bwrap")
    install -d -m 0755 "$local_dir"

    local had_local=0 backup="" stage=""
    if [[ -e "$local_bwrap" ]]; then
        had_local=1
        backup=$(mktemp "${local_bwrap}.bak.XXXXXX")
        cp -p "$local_bwrap" "$backup"
    fi
    stage=$(mktemp "${local_bwrap}.stage.XXXXXX")

    rollback_bwrap_local() {
        rm -f "$stage"
        if [[ "$had_local" -eq 1 && -n "$backup" && -e "$backup" ]]; then
            mv -f "$backup" "$local_bwrap"
        else
            rm -f "$local_bwrap"
        fi
        apparmor_parser --replace "$bwrap_profile" >/dev/null 2>&1 || true
    }

    local agy_paths
    if ! agy_paths=$(resolve_hachimi_agy_paths "$local_agy" /usr/local/bin/agy); then
        rollback_bwrap_local
        return 1
    fi

    if ! node --input-type=module - "$template" "$local_bwrap" "$stage" "$agy_paths" <<'JS'; then
import { readFileSync, writeFileSync } from 'node:fs'
const [templatePath, localBwrap, stagePath, rawPaths] = process.argv.slice(2)
const template = readFileSync(templatePath, 'utf8').trimEnd()
const paths = rawPaths.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean)
const rules = (paths.length === 1 && paths[0] === '/usr/local/bin/agy')
  ? template
  : paths.map((entry) => template.replaceAll('/usr/local/bin/agy', entry)).join('\n')
let existing = ''
try {
  existing = readFileSync(localBwrap, 'utf8')
} catch (error) {
  if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
}
const begin = '# BEGIN HACHIMI MANAGED BLOCK'
const end = '# END HACHIMI MANAGED BLOCK'
const escapedBegin = begin.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const escapedEnd = end.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const stripped = existing.replace(new RegExp(`(?:^|\\r?\\n)${escapedBegin}[\\s\\S]*?${escapedEnd}(?:\\r?\\n)?`, 'gu'), '\n').trimEnd()
const managed = `${begin}\n${rules}\n${end}\n`
const next = stripped ? `${stripped}\n\n${managed}` : managed
writeFileSync(stagePath, next, { mode: 0o644 })
JS
        rollback_bwrap_local
        return 1
    fi

    chmod 0644 "$stage"
    if [[ "$(id -u)" -eq 0 ]]; then
        chown root:root "$stage"
    fi
    mv -f "$stage" "$local_bwrap"

    if ! apparmor_parser --skip-kernel-load "$bwrap_profile"; then
        rollback_bwrap_local
        return 1
    fi
    if ! apparmor_parser --replace "$bwrap_profile"; then
        rollback_bwrap_local
        return 1
    fi
    if ! "$bwrap_bin" --unshare-user --ro-bind / / -- /usr/bin/true; then
        rollback_bwrap_local
        return 1
    fi

    if [[ -n "$backup" ]]; then
        rm -f "$backup"
    fi
}

if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
    return 0
fi

directory=$(cd -- "$(dirname -- "$0")" && pwd)
test "$(cat /sys/module/apparmor/parameters/enabled)" = Y
apparmor_parser --skip-kernel-load "$directory/hachimi-agy.apparmor"
install -m 0644 "$directory/hachimi-agy.apparmor" /etc/apparmor.d/hachimi-agy
systemctl enable --now apparmor.service
apparmor_parser --replace /etc/apparmor.d/hachimi-agy
install_bwrap_local_apparmor "$directory/hachimi-bwrap-local.apparmor"

install -d -o root -g root -m 0755 /etc/hachimi/router
install -o root -g root -m 0644 "$directory/hachimi-router.md" /etc/hachimi/router/hachimi-router.md
install -o root -g root -m 0444 "$directory/hachimi-router-gate.mjs" /etc/hachimi/router/tool-gate.mjs
install -d -o root -g hachimi-agent -m 0750 /etc/hachimi/agent/profiles
install -m 0644 "$directory/hachimi-workbench.md" /etc/hachimi/agent/profiles/hachimi-workbench.md
install -o root -g hachimi-agent -m 0440 "$directory/hachimi-workbench-gate.mjs" /etc/hachimi/agent/profiles/tool-gate.mjs

node_path=$(realpath "$(command -v node)")
hooks=$(mktemp /etc/hachimi/agent/profiles/.hooks.XXXXXX)
trap 'rm -f -- "$hooks"' EXIT
node --input-type=module - "$node_path" "$directory" > "$hooks" <<'JS'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [nodePath, deploy] = process.argv.slice(2)
const { toolHooksConfig } = await import(pathToFileURL(join(deploy, '../apps/server/src/acp/tool-hooks.ts')).href)
process.stdout.write(toolHooksConfig(nodePath, '/etc/hachimi/agent/profiles/tool-gate.mjs'))
JS
chown root:root "$hooks"
chmod 0644 "$hooks"
mv -T -- "$hooks" /etc/hachimi/agent/profiles/hooks.json
trap - EXIT

workbench_home=/var/lib/hachimi/workbench-home
repair_workbench_home "$workbench_home" /etc/hachimi/agent/profiles /var/lib/hachimi/agent/.gemini/antigravity-cli
test "$(stat -c '%U:%G:%a:%F' "$workbench_home")" = 'hachimi-agent:hachimi-agent:700:directory'
for config_path in .gemini .gemini/config .gemini/config/agents; do
    test "$(stat -c '%U:%G:%a:%F' "$workbench_home/$config_path")" = 'root:hachimi-agent:750:directory'
done
test "$(readlink "$workbench_home/.gemini/config/hooks.json")" = /etc/hachimi/agent/profiles/hooks.json
test "$(readlink "$workbench_home/.gemini/config/agents/hachimi-workbench.md")" = /etc/hachimi/agent/profiles/hachimi-workbench.md
test "$(readlink "$workbench_home/.gemini/antigravity-cli")" = /var/lib/hachimi/agent/.gemini/antigravity-cli

runuser -u hachimi-agent -- /usr/bin/env HOME=/var/lib/hachimi/agent node --input-type=module <<'JS'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const profiles = join(process.env.HOME, '.gemini', 'config', 'agents')
await mkdir(profiles, { recursive: true, mode: 0o700 })
const profile = join(profiles, 'hachimi-workbench.md')
await rm(profile, { force: true })
await symlink('/etc/hachimi/agent/profiles/hachimi-workbench.md', profile)
const directory = join(process.env.HOME, '.gemini', 'antigravity-cli')
const path = join(directory, 'settings.json')
await mkdir(directory, { recursive: true, mode: 0o700 })
const existing = await readFile(path, 'utf8').catch((error) => {
  if (error.code !== 'ENOENT') throw error
  return '{}'
})
const settings = JSON.parse(existing)
if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid agy settings')
const permissions = settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions)
  ? { ...settings.permissions } : {}
const allow = Array.isArray(permissions.allow)
  ? permissions.allow.filter((item) => typeof item === 'string') : []
const missingReadUrl = !allow.includes('read_url(*)')
if (settings.toolPermission !== 'proceed-in-sandbox' || missingReadUrl) {
  settings.toolPermission = 'proceed-in-sandbox'
  settings.permissions = { ...permissions, allow: missingReadUrl ? [...allow, 'read_url(*)'] : allow }
  const temporary = path + '.' + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}
JS
