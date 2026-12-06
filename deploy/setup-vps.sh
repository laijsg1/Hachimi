#!/usr/bin/env bash

setup_usage() {
    printf '%s\n' '用法：sudo deploy/setup-vps.sh dot.example.com [--desktop]' \
        '      sudo deploy/setup-vps.sh --tailscale [--funnel] [--desktop]' \
        '      sudo deploy/setup-vps.sh --public-ip IP [--desktop]' >&2
}

parse_setup_args() {
    domain=
    public_ip=
    tailscale_mode=
    desktop=
    case "${1:-}" in
        --tailscale) tailscale_mode=serve ;;
        --public-ip) shift
                     domain=$(node --input-type=module -e '
                       import { isIP } from "node:net"
                       const value = process.argv[1]
                       const version = isIP(value)
                       if (!version) process.exit(2)
                       process.stdout.write(new URL("https://" + (version === 6 ? "[" + value + "]" : value)).hostname)
                     ' "${1:-}") || return 2
                     public_ip=1 ;;
        *) domain=${1:-}
           [[ "$domain" =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]*[a-zA-Z0-9])?$ ]] || return 2 ;;
    esac
    shift
    for option in "$@"; do
        case "$option" in
            --desktop) [[ ! "$desktop" ]] || return 2
                       desktop=$option ;;
            --funnel) [[ "$tailscale_mode" == serve ]] || return 2
                      tailscale_mode=funnel ;;
            *) return 2 ;;
        esac
    done
}

install_missing_packages() {
    local package
    local -a missing=()
    for package in "$@"; do
        if [[ "$(dpkg-query -W -f='${Status}' "$package" 2>/dev/null)" != 'install ok installed' ]]; then
            missing+=("$package")
        fi
    done
    if [[ ${missing[0]-} ]]; then
        apt-get update
        apt-get install -y "${missing[@]}"
    fi
}

install_tailscale() {
    if ! command -v tailscale >/dev/null; then
        . /etc/os-release
        local distribution=${ID:-} codename=${VERSION_CODENAME:-}
        if [[ ! "$distribution" =~ ^(debian|ubuntu)$ || ! "$codename" =~ ^[a-z]+$ ]]; then
            printf '%s\n' '请先安装适用于当前系统的官方 Tailscale 软件包。' >&2
            return 1
        fi
        local repo="https://pkgs.tailscale.com/stable/$distribution/$codename"
        curl -fsSL "$repo.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
        local source_list=/etc/apt/sources.list.d/tailscale.list
        curl -fsSL "$repo.tailscale-keyring.list" -o "$source_list"
        apt-get update -o "Dir::Etc::sourcelist=$source_list" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=false
        apt-get install -y tailscale
    fi
    systemctl enable --now tailscaled.service
}

finish_tailscale_setup() {
    local mode=$1 local_url=http://127.0.0.1:8080 health html status state
    local -a probe=(curl -fsS --noproxy '*' --max-time 4 --retry 8 --retry-connrefused --retry-max-time 15)
    if ! health=$("${probe[@]}" "$local_url/health") || [[ "$health" != '{"status":"ok"}' ]] \
        || ! html=$("${probe[@]}" "$local_url/") || [[ "$html" != *'<div id="root">'* ]]; then
        printf '%s\n' 'Caddy 环回验收失败。请检查 127.0.0.1:8080 的 /health 和 SPA 首页。' >&2
        return 1
    fi
    status=$(timeout 10s tailscale status --json) || [[ -n "$status" ]] || return 1
    state=$(node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).BackendState' <<< "$status")
    case "$state" in
        Running) /opt/hachimi/deploy/enable-tailscale.sh "$mode" ;;
        NeedsLogin|Stopped|NeedsMachineAuth|Starting|NoState)
            printf 'Tailscale 状态 %s。登录或批准此设备后运行：\n' "$state"
            printf 'sudo tailscale up\nsudo /opt/hachimi/deploy/enable-tailscale.sh %s\n' "$mode"
            ;;
        *) printf '无法识别 Tailscale 状态 %s。请检查 tailscale status。\n' "$state" >&2
           return 1 ;;
    esac
}

backfill_gateway_setting() {
    local file=$1 key=$2 value=$3
    if ! grep -Eq "^[[:space:]]*$key[[:space:]]*=" "$file"; then
        printf '\n%s=%s\n' "$key" "$value" >> "$file"
    fi
}

read_gateway_setting() {
    local file=$1 key=$2
    [[ -f "$file" ]] || return 0
    HACHIMI_READ_KEY="$key" awk '
        BEGIN { key = ENVIRON["HACHIMI_READ_KEY"]; val = ""; q = sprintf("%c", 39) }
        /^[[:space:]]*#/ { next }
        {
            eq = index($0, "=")
            if (eq > 0) {
                k = substr($0, 1, eq - 1)
                gsub(/^[[:space:]]+|[[:space:]]+$/, "", k)
                if (k == key) {
                    v = substr($0, eq + 1)
                    gsub(/^[[:space:]]+|[[:space:]]+$/, "", v)
                    if (length(v) >= 2 && ((substr(v, 1, 1) == "\"" && substr(v, length(v), 1) == "\"") ||
                        (substr(v, 1, 1) == q && substr(v, length(v), 1) == q))) {
                        v = substr(v, 2, length(v) - 2)
                    }
                    val = v
                }
            }
        }
        END { printf "%s", val }
    ' "$file"
}

upsert_gateway_setting() {
    local file=$1 key=$2 value=$3 candidate
    candidate=$(
        umask 077
        mktemp "$file.XXXXXX"
    ) || return 1
    if HACHIMI_UPSERT_KEY="$key" HACHIMI_UPSERT_VAL="$value" awk '
        BEGIN {
            key = ENVIRON["HACHIMI_UPSERT_KEY"]
            val = ENVIRON["HACHIMI_UPSERT_VAL"]
            updated = 0
        }
        {
            eq = index($0, "=")
            if (eq > 0) {
                k = substr($0, 1, eq - 1)
                gsub(/^[[:space:]]+|[[:space:]]+$/, "", k)
                if (k == key) {
                    if (!updated) {
                        print key "=" val
                        updated = 1
                    }
                    next
                }
            }
            print
        }
        END {
            if (!updated) {
                print key "=" val
            }
        }
    ' "$file" > "$candidate" \
        && chmod 0600 "$candidate" \
        && mv -f -- "$candidate" "$file"; then
        return
    fi
    rm -f -- "$candidate"
    return 1
}

configure_desktop_env() {
    local file=$1 desktop=$2 candidate
    if [[ -z "$desktop" ]]; then
        backfill_gateway_setting "$file" HACHIMI_DESKTOP_ENABLED false
        return
    fi
    candidate=$(mktemp "$file.XXXXXX")
    if awk '!/^[[:space:]]*(HACHIMI_DESKTOP_ENABLED|HACHIMI_WORKBENCH_DESKTOP_VERIFIED|HACHIMI_DESKTOP_MCP_URL)[[:space:]]*=/' "$file" > "$candidate" \
        && printf '%s\n' HACHIMI_DESKTOP_ENABLED=true HACHIMI_WORKBENCH_DESKTOP_VERIFIED=true \
            HACHIMI_DESKTOP_MCP_URL=http://127.0.0.1:9223/mcp >> "$candidate" \
        && mv -f -- "$candidate" "$file"; then
        return
    fi
    rm -f -- "$candidate"
    return 1
}

configure_desktop_service_env() (
    set -eu
    local file=$1 chrome=$2 candidate
    candidate=$(mktemp "$file.XXXXXX")
    trap 'rm -f -- "$candidate"' EXIT
    if [[ -f "$file" ]]; then
        awk '!/^[[:space:]]*HACHIMI_(CHROME|PLAYWRIGHT_MCP|PLAYWRIGHT_MCP_PORT)[[:space:]]*=/' "$file" > "$candidate"
    fi
    printf '%s\n' "HACHIMI_CHROME=$chrome" HACHIMI_PLAYWRIGHT_MCP=/opt/hachimi/deploy/hachimi-desktop-daemon.sh \
        HACHIMI_PLAYWRIGHT_MCP_PORT=9223 >> "$candidate"
    mv -f -- "$candidate" "$file"
)

configure_gateway_env() {
    local gateway_env=$1 domain=$2 tailscale_mode=$3 desktop=${4:-}
    if [[ ! -e "$gateway_env" ]]; then
        (
            umask 077
            {
                printf 'HACHIMI_AUTH_TOKEN=%s\n' "$(openssl rand -hex 32)"
                cat <<'ENV'
HACHIMI_PORT=8787
HACHIMI_DATABASE=/var/lib/hachimi/gateway/hachimi.sqlite
HACHIMI_VAULT_KEYS_PATH=/etc/hachimi/gateway/vault.keys.json
HACHIMI_WORKSPACE=/var/lib/hachimi/workspace
HACHIMI_EXECUTOR_SOCKET=/run/hachimi-acp/worker.sock
HACHIMI_WORKBENCH_EXECUTOR_SOCKET=/run/hachimi-acp/workbench.sock
HACHIMI_WORKBENCH_WORKER_VERIFIED=true
HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED=true
HACHIMI_WORKBENCH_MULTISLOT_VERIFIED=true
HACHIMI_MAX_WORKER_SLOTS=2
HACHIMI_ROUTER_VERIFIED=true
ENV
                if [[ -n "$domain" && -z "$tailscale_mode" ]]; then
                    printf 'HACHIMI_OAUTH_REDIRECT_URI=https://%s/mcp-oauth/callback\n' "$domain"
                fi
            } > "$gateway_env"
        )
    else
        backfill_gateway_setting "$gateway_env" HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED true
        backfill_gateway_setting "$gateway_env" HACHIMI_WORKBENCH_MULTISLOT_VERIFIED true
        backfill_gateway_setting "$gateway_env" HACHIMI_MAX_WORKER_SLOTS 2
    fi
    backfill_gateway_setting "$gateway_env" HACHIMI_AUTH_EXECUTOR_SOCKET /run/hachimi-acp/auth.sock
    if grep -Fxq HACHIMI_ROUTER_VERIFIED=false "$gateway_env" \
        && ! grep -Eq '^[[:space:]]*HACHIMI_ROUTER_(MODEL_COORDINATION|VERIFIED_FINGERPRINT)[[:space:]]*=' "$gateway_env" \
        && ! grep -Eq '^[[:space:]]*HACHIMI_PROJECT_EXECUTION_VERIFIED[[:space:]]*=' "$gateway_env" \
        && grep -Fxq HACHIMI_ROUTER_ACP_SOCKET=/run/hachimi-acp/router.sock "$gateway_env"; then
        local migrated
        migrated=$(mktemp "$gateway_env.XXXXXX")
        sed 's/^HACHIMI_ROUTER_VERIFIED=false$/HACHIMI_ROUTER_VERIFIED=true/' "$gateway_env" > "$migrated"
        mv -f -- "$migrated" "$gateway_env"
        printf '%s\n' '已迁移旧版默认 Router 配置。可设置 HACHIMI_ROUTER_MODEL_COORDINATION=false 关闭。'
    fi
    backfill_gateway_setting "$gateway_env" HACHIMI_ROUTER_VERIFIED true
    backfill_gateway_setting "$gateway_env" HACHIMI_PROJECT_EXECUTION_VERIFIED true
    backfill_gateway_setting "$gateway_env" HACHIMI_PROJECT_EXECUTOR_SOCKET /run/hachimi-acp/project.sock
    backfill_gateway_setting "$gateway_env" HACHIMI_ROUTER_ACP_SOCKET /run/hachimi-acp/router.sock
    backfill_gateway_setting "$gateway_env" HACHIMI_UPDATER_SOCKET /run/hachimi-updater/updater.sock
    backfill_gateway_setting "$gateway_env" HACHIMI_OPS_PORT 18789
    local previous_domain current_oauth ts_oauth_re='^https://[^/]+\.ts\.net/mcp-oauth/callback$'
    if [[ -n "$domain" ]]; then
        previous_domain=$(read_gateway_setting "$gateway_env" HACHIMI_DOMAIN)
        upsert_gateway_setting "$gateway_env" HACHIMI_DOMAIN "$domain"
        if [[ -z "$tailscale_mode" ]]; then
            current_oauth=$(read_gateway_setting "$gateway_env" HACHIMI_OAUTH_REDIRECT_URI)
            if [[ -z "$current_oauth" \
                || "$current_oauth" =~ $ts_oauth_re \
                || ( -n "$previous_domain" && "$current_oauth" == "https://$previous_domain/mcp-oauth/callback" ) ]]; then
                upsert_gateway_setting "$gateway_env" HACHIMI_OAUTH_REDIRECT_URI "https://$domain/mcp-oauth/callback"
            fi
        fi
    fi
    configure_desktop_env "$gateway_env" "$desktop"
}

configure_composio_env() {
    local gateway_env=$1 broker_env=$2
    [[ ! -f "$broker_env" ]] || backfill_gateway_setting "$gateway_env" HACHIMI_COMPOSIO_BROKER_URL http://127.0.0.1:18790
}

gateway_caddy_config() {
    local domain=$1 tailscale_mode=$2 public_ip=$3 directory=$4
    if [[ "$tailscale_mode" ]]; then
        cat "$directory/Caddyfile.loopback"
        return
    fi
    awk -v host="$domain" -v ip="$public_ip" '
        /^\{\$HACHIMI_DOMAIN:dot\.example\.com\} \{$/ {
            print host " {"
            if (ip) print "\ttls {\n\t\tissuer acme {\n\t\t\tdir https://acme-v02.api.letsencrypt.org/directory\n\t\t\tprofile shortlived\n\t\t}\n\t}"
            next
        }
        { print }
    ' "$directory/Caddyfile"
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
set -euo pipefail

if [[ $EUID != 0 ]] || ! parse_setup_args "$@"; then
    setup_usage
    exit 2
fi
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
node -e 'if (!/^v24\./.test(process.version)) process.exit(1)'
pnpm --version
command -v systemctl >/dev/null

source_dir=$(cd -- "$(dirname -- "$0")/.." && pwd)
base_packages=(bubblewrap apparmor ca-certificates caddy curl logrotate nftables openssl qrencode rsync sqlite3 util-linux)
if [[ "$tailscale_mode" ]]; then
    install_missing_packages "${base_packages[@]}"
    install_tailscale
else
    apt-get update
    apt-get install -y "${base_packages[@]}"
fi
if [[ "$desktop" ]]; then
    apt-get install -y tigervnc-standalone-server openbox xauth x11-utils
    if command -v google-chrome-stable >/dev/null; then
        chrome=$(command -v google-chrome-stable)
    elif command -v chromium >/dev/null; then
        chrome=$(command -v chromium)
    else
        chrome=
        arch=$(dpkg --print-architecture 2>/dev/null || uname -m)
        if [[ "$arch" == amd64 || "$arch" == x86_64 ]]; then
            chrome_deb=$(mktemp /tmp/google-chrome-XXXXXX.deb)
            if curl -fsSL --retry 2 https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o "$chrome_deb" \
                && apt-get install -y "$chrome_deb"; then
                chrome=$(command -v google-chrome-stable || true)
            fi
            rm -f -- "$chrome_deb"
        fi
        if [[ -z "$chrome" ]] && apt-cache show chromium 2>/dev/null | grep -q '^Package: chromium$'; then
            if apt-get install -y chromium; then
                chrome=$(command -v chromium || true)
            fi
        fi
        if [[ -z "$chrome" ]]; then
            printf '%s\n' '未能自动安装 Google Chrome 或 Chromium，已降级跳过远程桌面浏览器组件。' >&2
            desktop=
        fi
    fi
fi

for spec in hachimi-gw:gateway hachimi-agent:agent hachimi-desk:desktop; do
    user=${spec%%:*}
    home=/var/lib/hachimi/${spec##*:}
    if ! id "$user" >/dev/null 2>&1; then
        useradd --system --user-group --home-dir "$home" --shell /usr/sbin/nologin "$user"
    fi
    install -d -o "$user" -g "$user" -m 0700 -- "$home"
done
if ! id hachimi-router >/dev/null 2>&1; then
    useradd --system --user-group --home-dir /var/lib/hachimi/router-empty --shell /usr/sbin/nologin hachimi-router
fi
if [[ "$(id -u hachimi-router)" == "$(id -u hachimi-agent)" || " $(id -Gn hachimi-router) " == *' hachimi-workspace '* ]]; then
    printf '%s\n' 'hachimi-router 须使用独立身份且不得加入 hachimi-workspace。' >&2
    exit 1
fi
install -d -o root -g root -m 0555 /var/lib/hachimi/router-empty
install -d -o hachimi-agent -g hachimi-router -m 2750 /var/lib/hachimi/router-credentials
install -d -o hachimi-agent -g hachimi-agent -m 0755 /var/lib/hachimi/router-state
getent group hachimi-workspace >/dev/null || groupadd --system hachimi-workspace
if ! id hachimi-stage >/dev/null 2>&1; then
    useradd --system --gid hachimi-workspace --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin hachimi-stage
fi
if [[ "$(id -Gn hachimi-stage)" != 'hachimi-workspace' ]]; then
    printf '%s\n' 'hachimi-stage 只能属于 hachimi-workspace 组。' >&2
    exit 1
fi
install -d -m 0755 /var/lib/hachimi /etc/hachimi /opt/hachimi
install -d -o root -g root -m 0700 /var/lib/hachimi/updater
install -d -o hachimi-agent -g hachimi-workspace -m 2750 /var/lib/hachimi/workspace
install -d -o hachimi-agent -g hachimi-workspace -m 2750 /var/lib/hachimi/workspace/reports
install -d -o hachimi-gw -g hachimi-workspace -m 2770 /var/lib/hachimi/workspace/.hachimi-worker
install -d -o root -g hachimi-gw -m 0750 /etc/hachimi/gateway
install -d -o root -g hachimi-agent -m 0750 /etc/hachimi/agent
install -d -o hachimi-gw -g hachimi-gw -m 0700 /var/lib/hachimi/gateway/backups
if [[ ! -e /etc/hachimi/gateway/permission-probe ]]; then
    install -o root -g hachimi-gw -m 0640 /dev/null /etc/hachimi/gateway/permission-probe
fi

umask 022
if [[ "$source_dir" != /opt/hachimi ]]; then
    rsync -a --delete --chown=root:root --chmod=go-w --exclude=node_modules --exclude=dist --exclude=target --exclude=ios/App/App/public \
        --exclude='.env*' --exclude=xcuserdata \
        "$source_dir"/{apps,packages,tools,deploy,docs,package.json,pnpm-lock.yaml,pnpm-workspace.yaml,tsconfig.json,tsconfig.base.json} /opt/hachimi/
fi
chmod 0755 /opt/hachimi
chmod -R go-w /opt/hachimi/deploy
(
    cd /opt/hachimi
    pnpm install --frozen-lockfile
    pnpm --filter @hachimi/web build
    node --input-type=module - "$source_dir" <<'JS'
import { writeFileSync } from 'node:fs'
import { computeTreeSha256, readGitInfo, scanOptAllowedTree } from '/opt/hachimi/deploy/hachimi-updater-lib.mjs'

const sourceDir = process.argv[2]
const gitInfo = sourceDir && sourceDir !== '/opt/hachimi'
  ? readGitInfo(sourceDir, '/')
  : { branch: null, commit: null }
const treeSha256 = computeTreeSha256([...scanOptAllowedTree('/opt/hachimi').files.values()])
writeFileSync('/opt/hachimi/.release.json', JSON.stringify({
  jobId: null,
  source: 'ssh',
  commit: gitInfo.commit,
  branch: gitInfo.branch,
  treeSha256,
  deployedAtMs: Date.now(),
}, null, 2) + '\n', { mode: 0o644 })
JS
)

configure_gateway_env /etc/hachimi/gateway/gateway.env "$domain" "$tailscale_mode" "$desktop"
composio_broker_env=/etc/hachimi/composio-broker.env
configure_composio_env /etc/hachimi/gateway/gateway.env "$composio_broker_env"
install -m 0644 /opt/hachimi/deploy/composio-broker.service /etc/systemd/system/
if [[ ! -e /etc/hachimi/broker.env ]]; then
    printf 'HACHIMI_BROKER_PORT=18788\n' > /etc/hachimi/broker.env
fi
/opt/hachimi/deploy/rotate-vault-key.sh --provision
if [[ ! -e /etc/hachimi/agent.env ]]; then
    cat > /etc/hachimi/agent.env <<'ENV'
HACHIMI_AGY=/usr/local/bin/agy
HACHIMI_WORKSPACE=/var/lib/hachimi/workspace
ENV
fi

install -m 0644 /opt/hachimi/deploy/agy.logrotate /etc/logrotate.d/hachimi-agy
install -m 0644 /opt/hachimi/deploy/agy.tmpfiles /etc/tmpfiles.d/hachimi-agy.conf

for unit in hachimi-gw.service hachimi-broker-firewall.service hachimi-agent.socket hachimi-agent.service hachimi-router.socket hachimi-router.service hachimi-router-policy.service hachimi-router-policy.timer hachimi-router-smoke.service hachimi-smoke.service hachimi-worker-smoke.service hachimi-updater.socket hachimi-updater.service hachimi-updater-recover.service; do
    install -m 0644 "/opt/hachimi/deploy/systemd/$unit" /etc/systemd/system/
done
if [[ "$desktop" ]]; then
    chown root:root /opt/hachimi/deploy/hachimi-desktop-daemon.sh
    chmod 0755 /opt/hachimi/deploy/hachimi-desktop-daemon.sh
    install -d -o hachimi-desk -g hachimi-desk -m 0700 /var/lib/hachimi/desktop/.hachimi-desktop-daemon
    configure_desktop_service_env /etc/hachimi/desktop.env "$chrome"
    runuser -u hachimi-desk -- test -x /opt/hachimi/deploy/hachimi-desktop-daemon.sh
    source /opt/hachimi/deploy/hachimi-desktop-daemon.sh
    desktop_node=$(resolve_desktop_node)
    runuser -u hachimi-desk -- "$desktop_node" --input-type=module -e '
        import { createRequire } from "node:module"
        import { accessSync, constants } from "node:fs"
        const cli = "/opt/hachimi/apps/server/src/desktop-daemon/cli.ts"
        accessSync(cli, constants.R_OK)
        createRequire(cli)("playwright-core")
    '
    cat > /etc/hachimi/desktop.nft <<NFT
add table inet hachimi_desktop
flush table inet hachimi_desktop
table inet hachimi_desktop {
    chain loopback {
        type filter hook output priority filter; policy accept;
        oifname "lo" tcp dport { 5901, 9223 } meta skuid != $(id -u hachimi-gw) reject with tcp reset
        oifname "lo" tcp dport 9222 meta skuid != $(id -u hachimi-desk) reject with tcp reset
    }
}
NFT
    for unit in hachimi-desktop.service hachimi-desktop-network.service; do
        install -m 0644 "/opt/hachimi/deploy/systemd/$unit" /etc/systemd/system/
    done
    nft -c -f /etc/hachimi/desktop.nft
fi

setup_services_stopped=0
cleanup_setup() {
    rm -f -- "${candidate:-}"
    if (( setup_services_stopped )); then
        systemctl restart hachimi-broker-firewall.service || true
        systemctl start hachimi-router.socket || true
        systemctl restart hachimi-agent.socket || true
        systemctl restart hachimi-agent.service || true
        systemctl restart hachimi-gw.service || true
    fi
}
candidate=$(mktemp)
trap cleanup_setup EXIT
gateway_caddy_config "$domain" "$tailscale_mode" "$public_ip" /opt/hachimi/deploy > "$candidate"
caddy validate --config "$candidate" --adapter caddyfile
caddy_file=/etc/caddy/Caddyfile
package_hash=$(dpkg-query -W -f='${Conffiles}' caddy | awk '$1 == "/etc/caddy/Caddyfile" {print $2}')
if [[ -e "$caddy_file" ]] && ! cmp -s "$caddy_file" /etc/hachimi/Caddyfile \
    && [[ "$(md5sum "$caddy_file" | cut -d' ' -f1)" != "$package_hash" ]]; then
    install -m 0644 "$candidate" /etc/hachimi/Caddyfile.pending
    printf '%s\n' '保留自定义 Caddyfile。请合并 /etc/hachimi/Caddyfile.pending，并验证后 reload caddy。' >&2
else
    install -m 0644 "$candidate" /etc/hachimi/Caddyfile
    install -m 0644 "$candidate" "$caddy_file"
    systemctl enable --now caddy
    systemctl reload caddy
fi
systemctl daemon-reload
if [[ -f "$composio_broker_env" ]]; then
    systemctl enable composio-broker.service
    systemctl restart composio-broker.service
fi
if [[ "$desktop" ]]; then
    systemctl restart hachimi-desktop-network.service
    systemctl enable hachimi-desktop.service
    systemctl restart hachimi-desktop.service
fi
setup_services_stopped=1
systemctl stop hachimi-gw.service hachimi-agent.service hachimi-agent.socket
systemctl stop hachimi-router.service hachimi-router.socket
bash /opt/hachimi/deploy/setup-agy-sandbox.sh
systemctl restart hachimi-broker-firewall.service
systemctl enable --now hachimi-router.socket hachimi-router-policy.timer
systemctl enable --now hachimi-updater.socket
systemctl enable hachimi-updater-recover.service
systemctl enable hachimi-agent.socket hachimi-gw.service
systemctl restart hachimi-agent.socket
systemctl restart hachimi-agent.service
systemctl restart hachimi-gw.service
setup_services_stopped=0
if [[ "${HACHIMI_SKIP_POST_SMOKE:-0}" != 1 ]]; then
    (
        cd /opt/hachimi
        pnpm smoke:vps
    )
fi
swap_kib=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
if (( swap_kib < 4194304 )); then
    printf '%s\n' '建议预留 4 GB Swap，启用前请核对磁盘空间。'
fi
if [[ "$tailscale_mode" ]]; then
    printf '%s\n' 'Bearer 文件 /etc/hachimi/gateway/gateway.env'
    finish_tailscale_setup "$tailscale_mode"
else
    printf '网关地址 https://%s，Bearer 文件 /etc/hachimi/gateway/gateway.env\n' "$domain"
fi
