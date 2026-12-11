#!/usr/bin/env bash
set -euo pipefail

apply_broker_firewall() {
    local port=$1 router_port=$2 state_dir=$3 action=$4
    local agent_uid router_uid state receipt digest candidate agent_denied_csv="" seen_ports=" "
    local -a agent_denied_ports=()
    [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || return 1
    [[ "$router_port" =~ ^[1-9][0-9]{0,4}$ ]] && (( router_port <= 65535 && router_port != port && router_port != 443 && router_port != 18788 && router_port != 9222 && router_port != 9223 && router_port != 5901 )) || return 1
    for candidate in "${HACHIMI_PORT:-8787}" "${HACHIMI_OPS_PORT:-18789}" "${HACHIMI_COMPOSIO_BROKER_PORT:-18790}" "$router_port"; do
        [[ "$candidate" =~ ^[1-9][0-9]{0,4}$ ]] && (( candidate <= 65535 )) || return 1
        if (( candidate == port )) || [[ "$seen_ports" == *" $candidate "* ]]; then
            continue
        fi
        seen_ports="${seen_ports}${candidate} "
        agent_denied_ports+=("$candidate")
    done
    agent_denied_csv=$(IFS=,; printf '%s' "${agent_denied_ports[*]}")
    agent_denied_csv=${agent_denied_csv//,/, }
    agent_uid=$(id -u hachimi-agent)
    router_uid=$(id -u hachimi-router)
    [[ "$agent_uid" != "$router_uid" && "$router_uid" != 0 ]] || return 1
    state=$state_dir/hachimi-router-firewall
    if [[ "$action" == --check-router || "$action" == --refresh-router ]]; then
        if digest=$(broker_rules_digest "$router_port") && [[ "$(cat "$state" 2>/dev/null)" == "$router_port $router_uid $digest proxy-only-v1" ]]; then
            if [[ "$action" == --refresh-router ]]; then
                touch -c -- "$state"
            fi
            return 0
        fi
        if [[ "$action" == --refresh-router ]]; then
            rm -f -- "$state"
        fi
        return 1
    fi
    rm -f -- "$state"

    nft -f - <<NFT
add table inet hachimi_broker
flush table inet hachimi_broker
table inet hachimi_broker {
    chain output {
        type filter hook output priority filter; policy accept;
        ip daddr 127.0.0.1 tcp dport $port meta skuid != $agent_uid reject with tcp reset
        ip daddr 127.0.0.1 tcp dport { $agent_denied_csv } meta skuid $agent_uid reject with tcp reset
        ip6 daddr ::1 tcp dport { $agent_denied_csv } meta skuid $agent_uid reject with tcp reset
        meta skuid $router_uid jump router_output
    }
    chain router_output {
        tcp dport { 18788, 9222, 9223, 5901 } reject with tcp reset
        tcp dport $port reject with tcp reset
        ip daddr 127.0.0.1 tcp dport $router_port accept
        fib daddr type local reject
        ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 } reject
        ip6 daddr != 2000::/3 reject
        reject
    }
}
NFT

    printf '%s\n' "$port" > "$state_dir/hachimi-broker-port"
    digest=$(broker_rules_digest "$router_port") || return 1
    receipt=$(mktemp "$state.XXXXXX")
    trap 'rm -f -- "$receipt"' RETURN
    printf '%s %s %s proxy-only-v1\n' "$router_port" "$router_uid" "$digest" > "$receipt"
    chmod 0644 "$receipt"
    mv -f -- "$receipt" "$state"
    trap - RETURN
}

broker_rules_digest() {
    local rules
    rules=$(nft -s -n list table inet hachimi_broker) || return
    awk -v port="$1" '
        $1 == "chain" && $2 == "router_output" { in_router = 1; next }
        in_router && $1 == "}" { in_router = 0 }
        in_router && $NF == "accept" {
            if (NF != 7 || $1 != "ip" || $2 != "daddr" || $3 != "127.0.0.1" || $4 != "tcp" || $5 != "dport" || $6 != port) bad = 1
            accepts++
        }
        END { exit (bad || accepts != 1) }
    ' <<< "$rules" || return 1
    printf '%s' "$rules" | sha256sum | cut -d ' ' -f 1
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    export PATH="$PATH:/usr/sbin:/sbin"
    apply_broker_firewall "${HACHIMI_BROKER_PORT:-18788}" "${HACHIMI_ROUTER_COORD_PORT:-18791}" /run "${1:-}"
fi
