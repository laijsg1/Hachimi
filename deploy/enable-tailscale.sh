#!/usr/bin/env bash
set -euo pipefail
backfill_tailscale_oauth() {
    local file=$1 url=$2
    if ! grep -Eq '^[[:space:]]*HACHIMI_OAUTH_REDIRECT_URI[[:space:]]*=' "$file"; then
        printf '\nHACHIMI_OAUTH_REDIRECT_URI=%s/mcp-oauth/callback\n' "$url" >> "$file"
        if ! systemctl restart hachimi-gw.service; then
            printf '%s\n' '已写入 OAuth 回调，网关重启失败。请检查 hachimi-gw.service。' >&2
            return 1
        fi
    fi
}

if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
    return 0
fi

export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin

mode=${1-serve}
if [[ $EUID != 0 || $# -gt 1 || ( "$mode" != serve && "$mode" != funnel ) ]]; then
    printf '%s\n' '用法：sudo deploy/enable-tailscale.sh [serve|funnel]' >&2
    exit 2
fi

if ! systemctl is-active --quiet tailscaled.service; then
    printf '%s\n' 'tailscaled 未运行。请运行 sudo systemctl enable --now tailscaled.service。' >&2
    exit 1
fi
status=$(timeout 10s tailscale status --json) || [[ -n "$status" ]]
state=$(node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).BackendState' <<< "$status")
if [[ "$state" != Running ]]; then
    printf 'Tailscale 状态 %s。请先运行 sudo tailscale up 并登录。\n' "$state" >&2
    exit 1
fi
local_url=http://127.0.0.1:8080
if ! health=$(curl -fsS --noproxy '*' --max-time 5 "$local_url/health") || [[ "$health" != '{"status":"ok"}' ]]; then
    printf '%s\n' 'Caddy 环回健康检查失败。请确认 127.0.0.1:8080/health 返回 {"status":"ok"}。' >&2
    exit 1
fi
dns_name=$(node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).Self?.DNSName?.replace(/\.$/, "") ?? ""' <<< "$status")
if [[ ! "$dns_name" =~ ^[a-zA-Z0-9-]+\.[a-zA-Z0-9-]+\.ts\.net$ ]]; then
    printf '%s\n' '设备缺少有效的 ts.net DNSName。请在 https://login.tailscale.com/admin/dns 启用 MagicDNS。' >&2
    exit 1
fi

https_help() {
    printf '%s\n' '请在 https://login.tailscale.com/admin/dns 启用 MagicDNS 和 HTTPS Certificates（Enable HTTPS）。' >&2
    if [[ "$mode" == funnel ]]; then
        printf '%s\n' '请在 https://login.tailscale.com/admin/acls 的 Funnel 区域选择 Add Funnel to policy，允许此设备。' >&2
    fi
    printf '完成后运行 sudo /opt/hachimi/deploy/enable-tailscale.sh %s。\n' "$mode" >&2
}

url=https://$dns_name
timeout 10s tailscale "$mode" reset
if ! timeout 30s tailscale "$mode" --bg --https=443 "$local_url" </dev/null; then
    printf 'Tailscale %s 配置未完成，目标地址 %s。\n' "$mode" "$url" >&2
    https_help
    exit 1
fi
backfill_tailscale_oauth /etc/hachimi/gateway/gateway.env "$url"
if health=$(curl -fsS --noproxy '*' --connect-timeout 5 --max-time 15 "$url/health") && [[ "$health" == '{"status":"ok"}' ]]; then
    printf '%s\n' 'HTTPS 健康检查通过。'
else
    printf '当前主机无法确认 %s/health。\n' "$url" >&2
    if [[ "$mode" == serve ]]; then
        printf '%s\n' '请用已连接同一 tailnet 的设备验证该地址。' >&2
    fi
    https_help
fi
printf '永久 HTTPS 网关地址 %s\n' "$url"
