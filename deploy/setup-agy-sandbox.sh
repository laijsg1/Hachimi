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

detect_apparmor_abi() {
    local abi_dir=${1:-/etc/apparmor.d/abi}
    local version
    for version in 5.0 4.0 3.0; do
        if [[ -e "$abi_dir/$version" ]]; then
            printf '%s\n' "$version"
            return 0
        fi
    done
    printf '%s\n' '3.0'
}

detect_apparmor_parser_version() {
    local raw
    raw=$(apparmor_parser --version 2>/dev/null || true)
    if [[ "$raw" =~ ([0-9]+\.[0-9]+) ]]; then
        printf '%s\n' "${BASH_REMATCH[1]}"
    fi
}

version_lt() {
    local a_maj=${1%%.*} a_min=${1#*.} b_maj=${2%%.*} b_min=${2#*.}
    a_min=${a_min%%.*}
    b_min=${b_min%%.*}
    (( 10#$a_maj < 10#$b_maj || (10#$a_maj == 10#$b_maj && 10#$a_min < 10#$b_min) ))
}

render_hachimi_apparmor() {
    local template=$1
    local abi=${2:-$(detect_apparmor_abi)}
    local parser_version=${3:-$(detect_apparmor_parser_version)}
    node --input-type=module - "$template" "$abi" "$parser_version" <<'JS'
import { readFileSync } from 'node:fs'

const [templatePath, abi, parserRaw] = process.argv.slice(2)
const raw = readFileSync(templatePath, 'utf8')
const [majStr = '5', minStr = '0'] = (parserRaw || '5.0').split('.')
const maj = Number(majStr)
const min = Number(minStr)
const isAtLeast41 = maj > 4 || (maj === 4 && min >= 1)
const isAtLeast40 = maj >= 4

let out = raw.replace(/^abi <abi\/[^>]+>,/mu, `abi <abi/${abi}>,`)
if (isAtLeast41) {
  process.stdout.write(out)
  process.exit(0)
}

out = out.replace(/priority=10 /gu, '')

const allow40Executor = [
  '    allow capability,',
  '    allow network,',
  '    allow mount,',
  '    allow remount,',
  '    allow umount,',
  '    allow pivot_root,',
  '    allow ptrace,',
  '    allow signal,',
  '    allow dbus,',
  '    allow unix,',
  '    allow mqueue,',
  '    allow io_uring,',
  '    allow userns,',
  '    allow file rwlkm /{,**},',
  '    @{HACHIMI_AGY} px -> hachimi-executor//&hachimi-agy,',
  '    /** ix,',
].join('\n')

const allow40Agy = [
  '    allow capability,',
  '    allow network,',
  '    allow mount,',
  '    allow remount,',
  '    allow umount,',
  '    allow pivot_root,',
  '    allow ptrace,',
  '    allow signal,',
  '    allow dbus,',
  '    allow unix,',
  '    allow mqueue,',
  '    allow io_uring,',
  '    allow userns,',
  '    allow file rwlkm /{,**},',
].join('\n')

const allow40Tool = [
  '    allow network,',
  '    allow mount,',
  '    allow remount,',
  '    allow umount,',
  '    allow pivot_root,',
  '    allow ptrace,',
  '    allow signal,',
  '    allow dbus,',
  '    allow unix,',
  '    allow mqueue,',
  '    allow io_uring,',
  '    allow file rwlkm /{,**},',
  '    /** ix,',
].join('\n')

const allow40RouterSupervisor = [
  '    allow network,',
  '    allow mount,',
  '    allow remount,',
  '    allow umount,',
  '    allow pivot_root,',
  '    allow ptrace,',
  '    allow signal,',
  '    allow dbus,',
  '    allow unix,',
  '    allow mqueue,',
  '    allow io_uring,',
  '    allow userns,',
  '    allow file rwlkm /{,**},',
  '    /** ix,',
].join('\n')

const allow30WithCap = [
  '    capability,',
  '    network,',
  '    mount,',
  '    umount,',
  '    pivot_root,',
  '    ptrace,',
  '    signal,',
  '    dbus,',
  '    unix,',
  '    /{,**} rwlkm,',
].join('\n')

const allow30NoCap = [
  '    network,',
  '    mount,',
  '    umount,',
  '    pivot_root,',
  '    ptrace,',
  '    signal,',
  '    dbus,',
  '    unix,',
  '    /{,**} rwlkm,',
  '    /** ix,',
].join('\n')

const replacements40 = {
  'hachimi-executor': allow40Executor,
  'hachimi-agy': allow40Agy,
  'hachimi-agy-tool': allow40Tool,
  'hachimi-router-supervisor': allow40RouterSupervisor,
}

const replacements30 = {
  'hachimi-executor': `${allow30WithCap}\n    @{HACHIMI_AGY} px -> hachimi-executor//&hachimi-agy,\n    /** ix,`,
  'hachimi-agy': allow30WithCap,
  'hachimi-agy-tool': allow30NoCap,
  'hachimi-router-supervisor': allow30NoCap,
}

const lines = out.split(/\r?\n/u)
const rendered = []
let currentProfile = ''
for (const line of lines) {
  const profileMatch = /^profile\s+(\S+)/u.exec(line)
  if (profileMatch) currentProfile = profileMatch[1]
  else if (/^\}/u.test(line)) currentProfile = ''

  if (/^\s*allow all,\s*$/u.test(line)) {
    const map = isAtLeast40 ? replacements40 : replacements30
    const replacement = map[currentProfile]
    if (!replacement) throw new Error(`Unsupported allow all in profile: ${currentProfile}`)
    rendered.push(replacement)
    continue
  }
  if (/^\s*userns,\s*$/u.test(line)) continue
  if (!isAtLeast40 && /^\s*deny userns,\s*$/u.test(line)) continue
  rendered.push(line)
}

process.stdout.write(rendered.join('\n'))
JS
}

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

    local parser_version strip_priority=0
    parser_version=$(detect_apparmor_parser_version || true)
    if [[ -n "$parser_version" ]] && version_lt "$parser_version" "4.1"; then
        strip_priority=1
    fi

    if ! node --input-type=module - "$template" "$local_bwrap" "$stage" "$agy_paths" "$strip_priority" <<'JS'; then
import { readFileSync, writeFileSync } from 'node:fs'
const [templatePath, localBwrap, stagePath, rawPaths, stripPriority] = process.argv.slice(2)
let template = readFileSync(templatePath, 'utf8').trimEnd()
if (stripPriority === '1') template = template.replace(/priority=10 /gu, '')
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

write_isolation_manifest() {
    local backend=$1 policy_version=${2:-v2}
    local stage
    stage=$(mktemp /etc/hachimi/.isolation-backend.XXXXXX)
    trap 'rm -f -- "$stage"' RETURN
    node --input-type=module - "$backend" "$policy_version" > "$stage" <<'JS'
const [backend, policyVersion] = process.argv.slice(2)
process.stdout.write(JSON.stringify({ version: 1, backend, policyVersion }, null, 2) + '\n')
JS
    chown root:root "$stage"
    chmod 0644 "$stage"
    mv -T -- "$stage" /etc/hachimi/isolation-backend.json
    trap - RETURN
}

manage_apparmor_dropins() {
    local mode=$1 unit dir dropin
    for unit in hachimi-agent.service hachimi-router.service hachimi-smoke.service; do
        dir="/etc/systemd/system/${unit}.d"
        dropin="$dir/10-apparmor.conf"
        if [[ "$mode" == enable ]]; then
            install -d -o root -g root -m 0755 "$dir"
            printf '[Unit]\nRequires=apparmor.service\nAfter=apparmor.service\n' > "$dropin"
            chown root:root "$dropin"
            chmod 0644 "$dropin"
        else
            rm -f -- "$dropin"
            rmdir "$dir" 2>/dev/null || true
        fi
    done
}

probe_bwrap_sandbox() {
    local bwrap_bin=/usr/bin/bwrap
    local -a disable_userns_flag=()
    test -x "$bwrap_bin" && test ! -L "$bwrap_bin" && test "$(stat -c '%u' "$bwrap_bin")" = 0
    local bwrap_help
    bwrap_help=$("$bwrap_bin" --help 2>/dev/null || true)
    if [[ "$bwrap_help" == *--disable-userns* ]]; then
        disable_userns_flag=(--disable-userns)
    fi
    local -a os_binds=() dir
    for dir in /usr /lib /lib64 /bin /sbin /etc/ssl /etc/pki /etc/crypto-policies; do
        os_binds+=(--ro-bind-try "$dir" "$dir")
    done

    # Probe Worker leaf bwrap as hachimi-agent
    runuser -u hachimi-agent -- "$bwrap_bin" \
        --unshare-user --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session \
        "${disable_userns_flag[@]}" \
        --tmpfs / --proc /proc --dev /dev --tmpfs /tmp \
        "${os_binds[@]}" \
        -- /usr/bin/true

    # Probe Router outer bwrap (without --disable-userns) spawning inner Hook --unshare-net bwrap as hachimi-router
    runuser -u hachimi-router -- "$bwrap_bin" \
        --unshare-user --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session \
        --tmpfs / --proc /proc --dev /dev --tmpfs /tmp \
        "${os_binds[@]}" \
        -- \
        "$bwrap_bin" --unshare-user --unshare-net --unshare-pid --die-with-parent --new-session \
        "${disable_userns_flag[@]}" \
        --tmpfs / --proc /proc --dev /dev --tmpfs /tmp \
        "${os_binds[@]}" \
        -- /usr/bin/true
}

if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
    return 0
fi

directory=$(cd -- "$(dirname -- "$0")" && pwd)
aa_param=/sys/module/apparmor/parameters/enabled
aa_state=indeterminate
if [[ ! -e "$aa_param" ]]; then
    aa_state=absent
elif [[ -r "$aa_param" ]]; then
    raw_aa=$(tr -d '[:space:]' < "$aa_param" 2>/dev/null || true)
    case "$raw_aa" in
        Y) aa_state=enabled ;;
        N) aa_state=disabled ;;
        *) aa_state=indeterminate ;;
    esac
fi

lsm_list=""
if [[ -r /sys/kernel/security/lsm ]]; then
    lsm_list=$(tr -d '[:space:]' < /sys/kernel/security/lsm 2>/dev/null || true)
fi

if [[ "$aa_state" == enabled ]]; then
    if [[ -n "$lsm_list" && ",$lsm_list," != *",apparmor,"* ]]; then
        printf '%s\n' 'AppArmor 参数为 Y 但 /sys/kernel/security/lsm 未启用 apparmor，拒绝继续（fail-closed）。' >&2
        exit 1
    fi
    command -v apparmor_parser >/dev/null
    rendered_policy=$(mktemp /tmp/.hachimi-agy.apparmor.XXXXXX)
    trap 'rm -f -- "$rendered_policy"' EXIT
    render_hachimi_apparmor "$directory/hachimi-agy.apparmor" > "$rendered_policy"
    apparmor_parser --skip-kernel-load "$rendered_policy"
    install -o root -g root -m 0644 "$rendered_policy" /etc/apparmor.d/hachimi-agy
    rm -f -- "$rendered_policy"
    trap - EXIT
    systemctl enable --now apparmor.service
    apparmor_parser --replace /etc/apparmor.d/hachimi-agy
    install_bwrap_local_apparmor "$directory/hachimi-bwrap-local.apparmor"
    manage_apparmor_dropins enable
    write_isolation_manifest apparmor v2
elif [[ "$aa_state" == absent || "$aa_state" == disabled ]]; then
    if [[ -z "$lsm_list" || ",$lsm_list," == *",apparmor,"* ]]; then
        printf '%s\n' '内核 LSM 状态与 AppArmor 禁用状态不一致或不可读，拒绝回退至 bwrap-systemd（fail-closed）。' >&2
        exit 1
    fi
    probe_bwrap_sandbox
    manage_apparmor_dropins disable
    write_isolation_manifest bwrap-systemd v2
else
    printf '%s\n' '无法判定内核 AppArmor 状态，保持既有配置不变并中止（fail-closed）。' >&2
    exit 1
fi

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
