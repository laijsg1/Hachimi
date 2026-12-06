#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
source deploy/pair-vps.sh

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
env_file=$work/gateway.env
curl_count_file=$work/curl-calls
printf '0' > "$curl_count_file"
printf '%s\n' \
    'HACHIMI_PUBLIC_ORIGIN=https://paired.example.com' \
    'HACHIMI_VAULT_OPS_TOKEN="synthetic-ops-token"' > "$env_file"

expected_body=''
curl() {
    local count
    count=$(cat "$curl_count_file")
    printf '%s' "$((count + 1))" > "$curl_count_file"
    test "$1 $2 $3" = '-q -K -' || return 1
    [[ " $* " == *" --noproxy * --max-redirs 0 "* ]] || return 1
    [[ "$*" != *synthetic-ops-token* ]] || return 1
    test "${@: -1}" = 'http://127.0.0.1:18789/api/pairing/create' || return 1
    test "$(cat)" = 'header = "Authorization: Bearer synthetic-ops-token"' || return 1
    local body='' prev=''
    for arg in "$@"; do
        if [[ "$prev" == '--data-binary' ]]; then
            body=$arg
            break
        fi
        prev=$arg
    done
    test "$body" = "$expected_body" || {
        printf 'Expected body %s, got %s\n' "$expected_body" "$body" >&2
        return 1
    }
    printf '%s' '{"pairing":"hachimi-pair-v1:ZmFrZQ","expiresAtMs":1893456000000}'
}
qrencode() {
    printf '%s\n' 'synthetic QR'
}

expect_reject() {
    local before status=0
    before=$(cat "$curl_count_file")
    set +e
    pair_vps "$env_file" "$@" >/dev/null 2>&1
    status=$?
    set -e
    test "$status" = 2 || {
        printf 'Expected exit 2 for (%s), got %s\n' "$*" "$status" >&2
        return 1
    }
    test "$(cat "$curl_count_file")" = "$before" || {
        printf 'Expected zero curl calls for (%s)\n' "$*" >&2
        return 1
    }
}

# Default backward-compatible payload (no ttlSeconds or maxUses)
expected_body='{"url":"https://paired.example.com","role":"device"}'
out=$(pair_vps "$env_file")
[[ "$out" == $'hachimi-pair-v1:ZmFrZQ\nExpires (UTC): 2030-01-01T00:00:00.000Z\nsynthetic QR' ]]
[[ "$out" != *"Max uses:"* ]]

# Default with --owner
expected_body='{"url":"https://explicit.example.com","role":"owner"}'
pair_vps "$env_file" --owner https://explicit.example.com >/dev/null

# --ttl-hours and --max-uses (boundaries + output line)
expected_body='{"url":"https://paired.example.com","role":"device","ttlSeconds":3600,"maxUses":5}'
out=$(pair_vps "$env_file" --ttl-hours 1 --max-uses 5)
[[ "$out" == $'hachimi-pair-v1:ZmFrZQ\nExpires (UTC): 2030-01-01T00:00:00.000Z\nMax uses: 5\nsynthetic QR' ]]

expected_body='{"url":"https://paired.example.com","role":"device","ttlSeconds":2592000}'
out=$(pair_vps "$env_file" --ttl-hours 720)
[[ "$out" != *"Max uses:"* ]]

# --ttl-days and --max-uses=1 / --max-uses=20
expected_body='{"url":"https://explicit.example.com","role":"device","ttlSeconds":604800,"maxUses":20}'
out=$(pair_vps "$env_file" --ttl-days 7 --max-uses 20 https://explicit.example.com)
[[ "$out" == $'hachimi-pair-v1:ZmFrZQ\nExpires (UTC): 2030-01-01T00:00:00.000Z\nMax uses: 20\nsynthetic QR' ]]

expected_body='{"url":"https://paired.example.com","role":"device","ttlSeconds":2592000,"maxUses":1}'
out=$(pair_vps "$env_file" --ttl-days 30 --max-uses 1)
[[ "$out" != *"Max uses:"* ]]

# --owner with --max-uses 1 is still allowed as single-use owner code without extended TTL
expected_body='{"url":"https://paired.example.com","role":"owner","maxUses":1}'
pair_vps "$env_file" --owner --max-uses 1 >/dev/null

# Invalid / missing / out-of-range / 64-bit overflow / conflicting flags must exit 2 before calling curl
expect_reject --ttl-hours
expect_reject --ttl-days
expect_reject --max-uses
expect_reject --ttl-hours 0
expect_reject --ttl-hours 01
expect_reject --ttl-hours 721
expect_reject --ttl-hours 9999999999999999999999999
expect_reject --ttl-hours abc
expect_reject --ttl-hours 12h
expect_reject --ttl-days 0
expect_reject --ttl-days 07
expect_reject --ttl-days 31
expect_reject --ttl-days 9999999999999999999999999
expect_reject --max-uses 0
expect_reject --max-uses 02
expect_reject --max-uses 21
expect_reject --max-uses 9999999999999999999999999
expect_reject --ttl-hours 2 --ttl-days 1
expect_reject --ttl-hours 2 --ttl-hours 3
expect_reject --max-uses 2 --max-uses 3
expect_reject --owner --ttl-hours 1
expect_reject --owner --ttl-days 1
expect_reject --owner --max-uses 2
expect_reject --max-uses 2 --owner
expect_reject --unknown-flag
expect_reject https://a.example.com https://b.example.com
