#!/usr/bin/env bash
set -euo pipefail

directory=$(cd -- "$(dirname -- "$0")" && pwd)
test "$(cat /sys/module/apparmor/parameters/enabled)" = Y
apparmor_parser --skip-kernel-load "$directory/hachimi-agy.apparmor"
install -m 0644 "$directory/hachimi-agy.apparmor" /etc/apparmor.d/hachimi-agy
systemctl enable --now apparmor.service
apparmor_parser --replace /etc/apparmor.d/hachimi-agy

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
if [[ ! -e "$workbench_home" && ! -L "$workbench_home" ]]; then
    (
        stage=$(mktemp -d /var/lib/hachimi/.workbench-home.XXXXXX)
        trap 'rm -rf -- "$stage"' EXIT
        install -d -o root -g hachimi-agent -m 0750 "$stage/.gemini" "$stage/.gemini/config" "$stage/.gemini/config/agents"
        ln -s /etc/hachimi/agent/profiles/hooks.json "$stage/.gemini/config/hooks.json"
        ln -s /etc/hachimi/agent/profiles/hachimi-workbench.md "$stage/.gemini/config/agents/hachimi-workbench.md"
        ln -s /var/lib/hachimi/agent/.gemini/antigravity-cli "$stage/.gemini/antigravity-cli"
        chown hachimi-agent:hachimi-agent "$stage"
        mv -T --no-clobber -- "$stage" "$workbench_home"
    )
fi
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
if (settings.toolPermission !== 'proceed-in-sandbox') {
  settings.toolPermission = 'proceed-in-sandbox'
  const temporary = path + '.' + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}
JS
