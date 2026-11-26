#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID != 0 || $# -lt 1 || $# -gt 2 || ( $# == 2 && $2 != --desktop ) ]]; then
    printf '%s\n' '用法：sudo deploy/setup-vps.sh dot.example.com [--desktop]' >&2
    exit 2
fi
domain=$1
[[ "$domain" =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]*[a-zA-Z0-9])?$ ]]
desktop=${2:-}
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
node -e 'if (!/^v24\./.test(process.version)) process.exit(1)'
pnpm --version
command -v systemctl >/dev/null

source_dir=$(cd -- "$(dirname -- "$0")/.." && pwd)
apt-get update
apt-get install -y apparmor ca-certificates caddy logrotate openssl rsync sqlite3
if [[ "$desktop" ]]; then
    apt-get install -y tigervnc-standalone-server openbox xauth x11-utils nftables
    if command -v google-chrome-stable >/dev/null; then
        chrome=$(command -v google-chrome-stable)
    elif apt-cache show chromium 2>/dev/null | grep '^Package: chromium$' >/dev/null; then
        apt-get install -y chromium
        chrome=$(command -v chromium)
    else
        printf '%s\n' '在 Ubuntu 先安装系统级 Google Chrome，再重新运行 --desktop。' >&2
        exit 1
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
getent group hachimi-workspace >/dev/null || groupadd --system hachimi-workspace
install -d -m 0755 /var/lib/hachimi /etc/hachimi /opt/hachimi
install -d -o hachimi-agent -g hachimi-workspace -m 2750 /var/lib/hachimi/workspace
install -d -o hachimi-agent -g hachimi-workspace -m 2750 /var/lib/hachimi/workspace/reports
install -d -o root -g hachimi-gw -m 0750 /etc/hachimi/gateway
install -d -o root -g hachimi-agent -m 0750 /etc/hachimi/agent
install -d -o hachimi-gw -g hachimi-gw -m 0700 /var/lib/hachimi/gateway/backups
if [[ ! -e /etc/hachimi/gateway/permission-probe ]]; then
    install -o root -g hachimi-gw -m 0640 /dev/null /etc/hachimi/gateway/permission-probe
fi

umask 022
if [[ "$source_dir" != /opt/hachimi ]]; then
    rsync -a --chown=root:root --exclude=node_modules --exclude=dist --exclude=target --exclude=public \
        --exclude='.env*' --exclude=xcuserdata \
        "$source_dir"/{apps,packages,tools,deploy,docs,package.json,pnpm-lock.yaml,pnpm-workspace.yaml,tsconfig.json,tsconfig.base.json} /opt/hachimi/
fi
(
    cd /opt/hachimi
    pnpm install --frozen-lockfile
    pnpm --filter @hachimi/web build
)

if [[ ! -e /etc/hachimi/gateway/gateway.env ]]; then
    (
        umask 077
        {
            printf 'HACHIMI_AUTH_TOKEN=%s\n' "$(openssl rand -hex 32)"
            cat <<'ENV'
HACHIMI_PORT=8787
HACHIMI_DATABASE=/var/lib/hachimi/gateway/hachimi.sqlite
HACHIMI_WORKSPACE=/var/lib/hachimi/workspace
HACHIMI_EXECUTOR_SOCKET=/run/hachimi-acp/worker.sock
HACHIMI_DESKTOP_ENABLED=false
HACHIMI_HEARTBEAT_ENABLED=false
ENV
        } > /etc/hachimi/gateway/gateway.env
    )
fi
if [[ ! -e /etc/hachimi/agent.env ]]; then
    cat > /etc/hachimi/agent.env <<'ENV'
HACHIMI_AGY=/usr/local/bin/agy
HACHIMI_WORKSPACE=/var/lib/hachimi/workspace
ENV
fi

bash /opt/hachimi/deploy/setup-agy-sandbox.sh
install -m 0644 /opt/hachimi/deploy/agy.logrotate /etc/logrotate.d/hachimi-agy
install -m 0644 /opt/hachimi/deploy/agy.tmpfiles /etc/tmpfiles.d/hachimi-agy.conf

for unit in hachimi-gw.service hachimi-agent.socket hachimi-agent.service hachimi-smoke.service; do
    install -m 0644 "/opt/hachimi/deploy/systemd/$unit" /etc/systemd/system/
done
if [[ "$desktop" ]]; then
    printf 'HACHIMI_CHROME=%s\n' "$chrome" > /etc/hachimi/desktop.env
    cat > /etc/hachimi/desktop.nft <<NFT
add table inet hachimi_desktop
flush table inet hachimi_desktop
table inet hachimi_desktop {
    chain loopback {
        type filter hook output priority filter; policy accept;
        oifname "lo" tcp dport 5901 meta skuid != $(id -u hachimi-gw) reject with tcp reset
        oifname "lo" tcp dport 9222 meta skuid != $(id -u hachimi-desk) reject with tcp reset
    }
}
NFT
    for unit in hachimi-desktop.service hachimi-desktop-network.service; do
        install -m 0644 "/opt/hachimi/deploy/systemd/$unit" /etc/systemd/system/
    done
    nft -c -f /etc/hachimi/desktop.nft
fi

candidate=$(mktemp)
trap 'rm -f -- "$candidate"' EXIT
sed "s/{\$HACHIMI_DOMAIN:dot.example.com}/$domain/" /opt/hachimi/deploy/Caddyfile > "$candidate"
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
systemctl enable --now hachimi-agent.socket hachimi-gw.service
systemctl restart hachimi-gw.service
swap_kib=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
if (( swap_kib < 4194304 )); then
    printf '%s\n' '建议预留 4 GB Swap，启用前请核对磁盘空间。'
fi
printf '网关地址 https://%s，Bearer 文件 /etc/hachimi/gateway/gateway.env\n' "$domain"
