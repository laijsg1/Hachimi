#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
source deploy/setup-vps.sh
source deploy/hachimi-desktop-daemon.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
env_file=$work/desktop.env
configure_desktop_service_env "$env_file" /usr/bin/chromium
cp "$env_file" "$work/clean"
printf '%s\n' ' HACHIMI_PLAYWRIGHT_MCP=/usr/local/bin/playwright-mcp' HACHIMI_PLAYWRIGHT_MCP_PORT=9999 HACHIMI_CHROME=/old/chrome >> "$env_file"
printf '%s\n' 'UNRELATED="keep me"' >> "$env_file"
configure_desktop_service_env "$env_file" /usr/bin/chromium
configure_desktop_service_env "$env_file" /usr/bin/chromium
diff -u <(printf '%s\n' 'UNRELATED="keep me"'; cat "$work/clean") "$env_file"
grep -Fxq HACHIMI_PLAYWRIGHT_MCP=/opt/hachimi/deploy/hachimi-desktop-daemon.sh "$env_file"
grep -Fxq HACHIMI_PLAYWRIGHT_MCP_PORT=9223 "$env_file"

# Exercise candidate ordering and rejection without replacing the host's Node installations.
mkdir -p "$work"/{usr/bin,usr/local/bin,user/bin,app/apps/server/src/desktop-daemon}
ln -s "$(command -v node)" "$work/usr/bin/node"
ln -s "$(command -v node)" "$work/user/bin/node"
# Model the two owners for the isolated candidates, including on macOS.
stat() { if [[ "${*: -1}" = "$work/user/bin/node" ]]; then echo 1000; else echo 0; fi; }
cat > "$work/usr/local/bin/node" <<'OLD'
#!/usr/bin/env bash
exit 1
OLD
chmod 0755 "$work/usr/local/bin/node"
test "$(resolve_desktop_node "$work/usr/local/bin/node" "$work/user/bin/node" "$work/usr/bin/node")" = "$work/usr/bin/node"
if resolve_desktop_node "$work/user/bin/node" >/dev/null 2>&1; then exit 1; fi
# Where the distribution supplies a suitable system Node, check its real ownership.
if [[ -x /usr/bin/node ]] && /usr/bin/node -e 'process.exit(parseInt(process.versions.node) >= 22 ? 0 : 1)'; then
    (unset -f stat; test "$(resolve_desktop_node /usr/bin/node)" = /usr/bin/node)
fi
# Run the real executable via the installed entry point and model root ownership only
# for the synthetic distro path. This also covers a developer machine with only NVM.
cat > "$work/usr/bin/stat" <<'STAT'
#!/usr/bin/env bash
if [[ "${*: -1}" = "$fixture_node" ]]; then echo 0; else /usr/bin/stat "$@"; fi
STAT
chmod 0755 "$work/usr/bin/stat"
printf '%s\n' 'console.log(JSON.stringify(process.argv.slice(2)))' > "$work/app/apps/server/src/desktop-daemon/cli.ts"
result=$(PATH="$work/usr/bin:$PATH" fixture_node="$work/usr/bin/node" HACHIMI_APP_DIR="$work/app" deploy/hachimi-desktop-daemon.sh \
    --host localhost --port 9876 --cdp-endpoint "test endpoint")
test "$result" = '["--host","localhost","--port","9876","--cdp-endpoint","test endpoint"]'
