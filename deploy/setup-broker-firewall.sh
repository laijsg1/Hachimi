#!/usr/bin/env bash
set -euo pipefail

port=${HACHIMI_BROKER_PORT:-18788}
[[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 ))
agent_uid=$(id -u hachimi-agent)

nft -f - <<NFT
add table inet hachimi_broker
flush table inet hachimi_broker
table inet hachimi_broker {
    chain output {
        type filter hook output priority filter; policy accept;
        ip daddr 127.0.0.1 tcp dport $port meta skuid != $agent_uid reject with tcp reset
    }
}
NFT

printf '%s\n' "$port" > /run/hachimi-broker-port
