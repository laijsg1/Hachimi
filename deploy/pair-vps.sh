#!/usr/bin/env bash
set +x
set -euo pipefail

gateway_setting() {
    node --input-type=module -e '
      import { readFileSync } from "node:fs"
      import { parseEnv } from "node:util"
      const [, file, key] = process.argv
      process.stdout.write(parseEnv(readFileSync(file, "utf8"))[key] ?? "")
    ' "$1" "$2"
}

https_origin() {
    printf '%s' "$1" | node --input-type=module -e '
      import { readFileSync } from "node:fs"
      const uri = URL.parse(readFileSync(0, "utf8"))
      if (uri?.protocol !== "https:" || uri.username || uri.password) process.exit(1)
      if (process.argv[1] === "origin" && (uri.pathname !== "/" || uri.href !== uri.origin + "/")) process.exit(1)
      process.stdout.write(uri.origin)
    ' "$2"
}

pair_usage() {
    printf '%s\n' '用法：sudo deploy/pair-vps.sh [--owner] [--ttl-hours <1..720> | --ttl-days <1..30>] [--max-uses <1..20>] [HTTPS_ORIGIN]' >&2
}

parse_decimal_range() {
    local value=$1 min=$2 max=$3
    [[ "$value" =~ ^[1-9][0-9]*$ ]] || return 1
    (( ${#value} <= 4 )) || return 1
    (( 10#$value >= min && 10#$value <= max )) || return 1
}

pair_vps() {
    local env_file=$1
    shift
    local url= role=device token redirect dns domain body result bundle
    local ttl_seconds= ttl_unit= max_uses=
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --owner)
                role=owner
                shift
                ;;
            --ttl-hours)
                if [[ $# -lt 2 || -n "$ttl_unit" ]] || ! parse_decimal_range "$2" 1 720; then
                    pair_usage
                    return 2
                fi
                ttl_unit=hours
                ttl_seconds=$(( 10#$2 * 3600 ))
                shift 2
                ;;
            --ttl-days)
                if [[ $# -lt 2 || -n "$ttl_unit" ]] || ! parse_decimal_range "$2" 1 30; then
                    pair_usage
                    return 2
                fi
                ttl_unit=days
                ttl_seconds=$(( 10#$2 * 86400 ))
                shift 2
                ;;
            --max-uses)
                if [[ $# -lt 2 || -n "$max_uses" ]] || ! parse_decimal_range "$2" 1 20; then
                    pair_usage
                    return 2
                fi
                max_uses=$(( 10#$2 ))
                shift 2
                ;;
            -*)
                pair_usage
                return 2
                ;;
            *)
                break
                ;;
        esac
    done
    if [[ $# -gt 1 || ${1:-} == -* ]]; then
        pair_usage
        return 2
    fi
    if [[ "$role" == "owner" && ( -n "$ttl_seconds" || ( -n "$max_uses" && "$max_uses" -gt 1 ) ) ]]; then
        printf '%s\n' '--owner 不能与 --ttl-hours、--ttl-days 或 --max-uses > 1 同时使用。' >&2
        return 2
    fi
    if [[ $# == 1 ]]; then
        url=$(https_origin "$1" origin) || return 2
    else
        redirect=$(gateway_setting "$env_file" HACHIMI_OAUTH_REDIRECT_URI)
        url=$(https_origin "$(gateway_setting "$env_file" HACHIMI_PUBLIC_ORIGIN)" origin) \
            || url=$(https_origin "$redirect" redirect) || url=
        if [[ -z "$url" ]] && command -v tailscale >/dev/null; then
            dns=$(timeout 5s tailscale status --json 2>/dev/null | node -pe '
              JSON.parse(require("node:fs").readFileSync(0, "utf8")).Self?.DNSName?.replace(/\.$/, "") ?? ""
            ' 2>/dev/null) || dns=
            if [[ "$dns" =~ ^[a-zA-Z0-9-]+\.[a-zA-Z0-9-]+\.ts\.net$ ]]; then
                url=$(https_origin "https://$dns" origin) || url=
            fi
        fi
        if [[ -z "$url" ]]; then
            domain=${HACHIMI_DOMAIN:-$(gateway_setting "$env_file" HACHIMI_DOMAIN)}
            url=$(https_origin "https://$domain" origin) || url=
        fi
    fi
    if [[ -z "$url" ]]; then
        printf '%s\n' '请指定网关的 HTTPS origin。' >&2
        return 2
    fi

    token=$(gateway_setting "$env_file" HACHIMI_VAULT_OPS_TOKEN)
    if [[ ! "$token" =~ ^[a-zA-Z0-9._~-]+$ ]]; then
        printf '%s\n' '运维 Bearer Token 缺失或格式无效。' >&2
        return 1
    fi
    body=$(node -pe '
      const payload = { url: process.argv[1], role: process.argv[2] }
      if (process.argv[3]) payload.ttlSeconds = Number(process.argv[3])
      if (process.argv[4]) payload.maxUses = Number(process.argv[4])
      JSON.stringify(payload)
    ' "$url" "$role" "${ttl_seconds:-}" "${max_uses:-}")
    result=$(printf 'header = "Authorization: Bearer %s"\n' "$token" |
        curl -q -K - --noproxy '*' --max-redirs 0 --fail --silent --show-error --max-time 10 \
            --header 'Content-Type: application/json' --data-binary "$body" http://127.0.0.1:18789/api/pairing/create) || return 1
    unset token
    bundle=$(node -pe '
      const value = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
      if (!/^hachimi-pair-v1:[A-Za-z0-9_-]+$/.test(value.pairing) || value.pairing.length > 2048) process.exit(1)
      value.pairing
    ' <<< "$result")
    printf '%s\n' "$bundle"
    node -pe '
      const value = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
      "Expires (UTC): " + new Date(value.expiresAtMs).toISOString()
    ' <<< "$result"
    if [[ -n "$max_uses" && "$max_uses" -gt 1 ]]; then
        printf 'Max uses: %s\n' "$max_uses"
    fi
    if command -v qrencode >/dev/null; then
        printf '%s' "$bundle" | qrencode -t ASCII
    fi
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
pair_vps /etc/hachimi/gateway/gateway.env "$@"
