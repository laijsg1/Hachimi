#!/usr/bin/env bash
set -euo pipefail

pin_production_defaults() {
    AUDIT_REPO_URL='https://github.com/laijsg1/Hachimi.git'
    AUDIT_HELPER_BIN='/usr/local/libexec/hachimi-ci-audit'
    AUDIT_MARKER_FILE='/etc/hachimi/audit-vm.marker'
    AUDIT_SSH_USER='hachimi-ci-audit'
    AUDIT_BUILD_USER='hachimi-audit-builder'
    AUDIT_RUN_DIR='/run/hachimi-ci-audit'
    AUDIT_BUILD_ROOT='/var/lib/hachimi-audit-build'
    AUDIT_OPT_DIR='/opt/hachimi'
    AUDIT_ETC_DIR='/etc/hachimi'
    AUDIT_VAR_DIR='/var/lib/hachimi'
    AUDIT_ROUTER_SOCKET='/run/hachimi-acp/router.sock'
    AUDIT_GATEWAY_PORT=8787
    AUDIT_OPS_PORT=18789
    AUDIT_COMPOSIO_BROKER_PORT=28791
    AUDIT_COMPOSIO_CONTROL_PORT=28792
    AUDIT_WATCHDOG_MINUTES=135
    AUDIT_TUNNEL_MAX_SECONDS=7500
    AUDIT_TUNNEL_POLL_SECONDS=5
    AUDIT_HEALTH_MAX_ATTEMPTS=40
    AUDIT_HEALTH_POLL_SECONDS=1
    AUDIT_SKIP_CHOWN=0
    AUDIT_SKIP_SOCKET_CHECK=0
    AUDIT_SKIP_WORKER_SMOKE=0
    AUDIT_SKIP_BUILD_INSTALL=0
    AUDIT_ALLOW_LOCK_FALLBACK=0
    _AUDIT_LOCK_HELD=0
    _AUDIT_LOCK_MODE=''
}

pin_production_defaults

audit_err() { printf 'hachimi-ci-audit: %s\n' "$*" >&2; }
validate_sha() { [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]]; }
validate_run_id() { [[ "${1:-}" =~ ^[0-9]{1,20}$ ]]; }
validate_run_attempt() { [[ "${1:-}" =~ ^[0-9]{1,6}$ ]]; }
validate_lease_id() { [[ "${1:-}" =~ ^[a-f0-9]{16,64}$ ]]; }
is_remote_invocation() {
    [[ -n "${SSH_ORIGINAL_COMMAND:-}" || -n "${SSH_CONNECTION:-}" || -n "${SSH_CLIENT:-}" || "${SUDO_USER:-}" == "$AUDIT_SSH_USER" ]]
}

check_systemd_version() {
    local raw major
    raw=$(systemctl --version 2>/dev/null || true)
    major=$(awk 'NR == 1 { print $2 }' <<< "$raw")
    if [[ ! "$major" =~ ^[0-9]+$ ]] || (( 10#$major < 257 )); then
        audit_err "systemd >= 257 is required for PrivatePIDs (detected: ${major:-unknown})"
        return 1
    fi
}

require_audit_vm_marker() {
    if [[ ! -f "$AUDIT_MARKER_FILE" || -L "$AUDIT_MARKER_FILE" ]]; then
        audit_err "missing required audit VM marker: $AUDIT_MARKER_FILE (refusing to modify non-audit host)"
        return 1
    fi
    if (( AUDIT_SKIP_CHOWN == 0 )); then
        local owner_uid
        owner_uid=$(stat -c '%u' "$AUDIT_MARKER_FILE" 2>/dev/null || stat -f '%u' "$AUDIT_MARKER_FILE" 2>/dev/null || printf '')
        if [[ "$owner_uid" != '0' ]]; then
            audit_err "audit VM marker must be owned by root: $AUDIT_MARKER_FILE"
            return 1
        fi
    fi
    if ! grep -Fxq 'HACHIMI_AUDIT_VM=1' "$AUDIT_MARKER_FILE"; then
        audit_err "invalid audit VM marker contents: $AUDIT_MARKER_FILE"
        return 1
    fi
}

audit_desktop_enabled() {
    [[ -f "$AUDIT_MARKER_FILE" ]] || return 1
    grep -Fxq 'desktopEnabled=1' "$AUDIT_MARKER_FILE" || return 1
    systemctl list-unit-files --no-legend --no-pager hachimi-desktop.service 2>/dev/null \
        | grep -Fq 'hachimi-desktop.service'
}

lease_file_path() { printf '%s/lease.json' "$AUDIT_RUN_DIR"; }
lease_lock_file() { printf '%s/audit.lock' "$AUDIT_RUN_DIR"; }
lease_fallback_lock_dir() { printf '%s/lock.d' "$AUDIT_RUN_DIR"; }
ensure_run_dir() {
    mkdir -p "$AUDIT_RUN_DIR" || return 1
    chmod 0700 "$AUDIT_RUN_DIR" 2>/dev/null || true
}

acquire_mutation_lock() {
    local mode=${1:-nonblock}
    if (( _AUDIT_LOCK_HELD == 1 )); then
        return 0
    fi
    ensure_run_dir || return 1
    if command -v flock >/dev/null 2>&1; then
        local lock_file
        lock_file=$(lease_lock_file)
        exec 9>"$lock_file" || return 1
        if [[ "$mode" == wait ]]; then
            if ! flock -w 10 9; then
                exec 9>&-
                audit_err 'timed out acquiring flock mutation lock'
                return 1
            fi
        else
            if ! flock -n 9; then
                exec 9>&-
                audit_err 'audit VM busy: mutation lock already held'
                return 17
            fi
        fi
        _AUDIT_LOCK_HELD=1
        _AUDIT_LOCK_MODE=flock
        return 0
    fi

    if (( AUDIT_ALLOW_LOCK_FALLBACK != 1 )); then
        audit_err 'flock is required for mutation serialization'
        return 1
    fi

    local lock_dir attempts=0 max_attempts=1
    [[ "$mode" == wait ]] && max_attempts=50
    lock_dir=$(lease_fallback_lock_dir)
    while ! mkdir "$lock_dir" 2>/dev/null; do
        attempts=$((attempts + 1))
        if (( attempts >= max_attempts )); then
            audit_err 'audit VM busy: fallback mutation lock already held'
            return 17
        fi
        sleep 0.1
    done
    _AUDIT_LOCK_HELD=1
    _AUDIT_LOCK_MODE=mkdir
}

release_mutation_lock() {
    if (( _AUDIT_LOCK_HELD != 1 )); then
        return 0
    fi
    if [[ "$_AUDIT_LOCK_MODE" == flock ]]; then
        exec 9>&- 2>/dev/null || true
    elif [[ "$_AUDIT_LOCK_MODE" == mkdir ]]; then
        local lock_dir
        lock_dir=$(lease_fallback_lock_dir)
        rmdir "$lock_dir" 2>/dev/null || true
    fi
    _AUDIT_LOCK_HELD=0
    _AUDIT_LOCK_MODE=''
}

read_lease_field() {
    local file=$1 field=$2
    [[ -f "$file" ]] || return 1
    node --input-type=module -e '
      import { readFileSync } from "node:fs"
      const [, path, key] = process.argv
      const data = JSON.parse(readFileSync(path, "utf8"))
      const val = data?.[key]
      if (typeof val !== "string") process.exit(1)
      process.stdout.write(val)
    ' "$file" "$field" 2>/dev/null
}

write_lease_file() {
    local run_id=$1 run_attempt=$2 lease_id=$3 sha=$4 started_at=$5
    local target candidate
    target=$(lease_file_path)
    candidate=$(
        umask 077
        mktemp "$AUDIT_RUN_DIR/lease.XXXXXX"
    ) || return 1
    if node --input-type=module -e '
      const [, runId, runAttempt, leaseId, sha, startedAt] = process.argv
      process.stdout.write(JSON.stringify({ runId, runAttempt, leaseId, sha, startedAt }) + "\n")
    ' "$run_id" "$run_attempt" "$lease_id" "$sha" "$started_at" > "$candidate" \
        && chmod 0600 "$candidate" \
        && mv -f -- "$candidate" "$target"; then
        return 0
    fi
    rm -f -- "$candidate"
    return 1
}

lease_matches() {
    local file=$1 run_id=$2 run_attempt=$3 lease_id=$4
    [[ -f "$file" ]] || return 1
    local cur_run cur_attempt cur_lease
    cur_run=$(read_lease_field "$file" runId) || return 1
    cur_attempt=$(read_lease_field "$file" runAttempt) || return 1
    cur_lease=$(read_lease_field "$file" leaseId) || return 1
    [[ "$cur_run" == "$run_id" && "$cur_attempt" == "$run_attempt" && "$cur_lease" == "$lease_id" ]]
}

arm_audit_watchdog() {
    local run_id=$1 run_attempt=$2 lease_id=$3
    local unit="hachimi-audit-watchdog-${lease_id}"
    systemd-run \
        --unit="$unit" \
        --description="Hachimi CI Audit Watchdog (${run_id}/${run_attempt}/${lease_id})" \
        --on-active="${AUDIT_WATCHDOG_MINUTES}m" \
        --timer-property=AccuracySec=15s \
        "$AUDIT_HELPER_BIN" --watchdog "$run_id" "$run_attempt" "$lease_id" >/dev/null
}

disarm_audit_watchdog() {
    local lease_id=$1
    [[ -n "$lease_id" ]] || return 0
    local unit="hachimi-audit-watchdog-${lease_id}"
    systemctl stop "${unit}.timer" "${unit}.service" >/dev/null 2>&1 || true
    systemctl reset-failed "${unit}.timer" "${unit}.service" >/dev/null 2>&1 || true
}

prepare_builder_run_dir() {
    local run_dir=$1
    if (( AUDIT_SKIP_CHOWN == 0 )); then
        install -d -o root -g root -m 0755 "$AUDIT_BUILD_ROOT" "$AUDIT_BUILD_ROOT/runs" || return 1
        if [[ -e "$run_dir" ]]; then
            cleanup_builder_run_dir "$run_dir" || return 1
        fi
        install -d -o "$AUDIT_BUILD_USER" -g "$AUDIT_BUILD_USER" -m 0700 "$run_dir" || return 1
    else
        mkdir -p "$AUDIT_BUILD_ROOT/runs" || return 1
        if [[ -e "$run_dir" ]]; then
            cleanup_builder_run_dir "$run_dir" || return 1
        fi
        mkdir -p "$run_dir" && chmod 0700 "$run_dir" || return 1
    fi
}

cleanup_builder_run_dir() {
    local run_dir=$1
    [[ -n "$run_dir" && -d "$run_dir" && ! -L "$run_dir" ]] || return 0
    # Perform recursive cleanup inside builder-owned directory as unprivileged builder, never as root.
    runuser -u "$AUDIT_BUILD_USER" -- bash -euo pipefail -c '
        target=$1
        if [[ -d "$target" && ! -L "$target" ]]; then
            find "$target" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
        fi
    ' _ "$run_dir" >/dev/null 2>&1 || true
    rmdir "$run_dir" 2>/dev/null || return 1
}

build_candidate_sha() {
    local sha=$1 lease_id=$2
    local run_dir="$AUDIT_BUILD_ROOT/runs/$lease_id"

    prepare_builder_run_dir "$run_dir" || return 1

    runuser -u "$AUDIT_BUILD_USER" -- bash -euo pipefail -c '
        repo_url=$1
        run_dir=$2
        sha=$3
        skip_install=$4
        mkdir -p "$run_dir/src"
        cd "$run_dir/src"
        git init -q
        git fetch --no-tags --depth=1 "$repo_url" "$sha" >/dev/null
        git checkout --detach FETCH_HEAD >/dev/null 2>&1
        actual_sha=$(git rev-parse HEAD)
        if [[ "$actual_sha" != "$sha" ]]; then
            printf "checked out sha mismatch: expected %s got %s\n" "$sha" "$actual_sha" >&2
            exit 1
        fi
        if [[ "$skip_install" != 1 ]]; then
            pnpm install --frozen-lockfile >/dev/null
            pnpm --filter @hachimi/web build >/dev/null
        fi
    ' _ "$AUDIT_REPO_URL" "$run_dir" "$sha" "$AUDIT_SKIP_BUILD_INSTALL" || return 1
}

publish_candidate_tree() {
    local lease_id=$1
    local src_dir="$AUDIT_BUILD_ROOT/runs/$lease_id/src"
    [[ -d "$src_dir" && ! -L "$src_dir" ]] || {
        audit_err "missing built candidate directory: $src_dir"
        return 1
    }

    # Hardened publish: NEVER overwrite or delete /opt/hachimi/deploy/, strip special perms, reject symlinks/devices.
    local -a rsync_args=(
        -a
        --delete
        --safe-links
        --no-specials
        --no-devices
        --no-perms
        --chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r
        --exclude=/deploy/
        --exclude=.git/
        --exclude=/target/
        --exclude=/ios/App/App/public/
        --exclude=.env*
        --exclude=xcuserdata
    )
    if (( AUDIT_SKIP_CHOWN == 0 )); then
        rsync_args+=(--chown=root:root)
    fi
    mkdir -p "$AUDIT_OPT_DIR" || return 1
    rsync "${rsync_args[@]}" "$src_dir/" "$AUDIT_OPT_DIR/" || return 1
    find "$AUDIT_OPT_DIR" -path "$AUDIT_OPT_DIR/deploy" -prune -o -type d -exec chmod 0755 {} + || return 1
    find "$AUDIT_OPT_DIR" -path "$AUDIT_OPT_DIR/deploy" -prune -o -type f -exec chmod 0644 {} + || return 1
}

provision_audit_ephemeral_state() {
    local auth_token=$1 ops_token=$2 composio_control_token=$3 desktop_enabled=${4:-0}
    local gw_var="$AUDIT_VAR_DIR/gateway"
    local ws_var="$AUDIT_VAR_DIR/workspace"
    local gw_etc="$AUDIT_ETC_DIR/gateway"
    local gw_env="$gw_etc/gateway.env"
    local vault_keys="$gw_etc/vault.keys.json"
    local mock_env="$AUDIT_RUN_DIR/composio-mock.env"

    mkdir -p "$gw_var" "$ws_var/reports" "$ws_var/.hachimi-worker" "$gw_etc" || return 1
    rm -f -- "$gw_var"/hachimi.sqlite "$gw_var"/hachimi.sqlite-wal "$gw_var"/hachimi.sqlite-shm \
        "$gw_var"/vault.enc "$gw_var"/vault.enc.* "$gw_var"/vault-restore.pending "$gw_var"/vault-restore.complete || return 1
    find "$ws_var" -mindepth 1 -maxdepth 1 ! -name reports ! -name .hachimi-worker -exec rm -rf -- {} + || return 1
    find "$ws_var/reports" -mindepth 1 -exec rm -rf -- {} + || return 1
    find "$ws_var/.hachimi-worker" -mindepth 1 -exec rm -rf -- {} + || return 1

    local vault_candidate
    vault_candidate=$(
        umask 077
        mktemp "$gw_etc/vault.keys.XXXXXX"
    ) || return 1
    node --input-type=module -e '
      import { randomBytes } from "node:crypto"
      process.stdout.write(JSON.stringify({
        currentKeyId: "audit1",
        keys: { audit1: randomBytes(32).toString("base64") },
      }) + "\n")
    ' > "$vault_candidate" || { rm -f -- "$vault_candidate"; return 1; }
    if (( AUDIT_SKIP_CHOWN == 0 )); then
        chown root:hachimi-gw "$vault_candidate" || { rm -f -- "$vault_candidate"; return 1; }
        chmod 0640 "$vault_candidate" || { rm -f -- "$vault_candidate"; return 1; }
    else
        chmod 0600 "$vault_candidate" || { rm -f -- "$vault_candidate"; return 1; }
    fi
    mv -f -- "$vault_candidate" "$vault_keys" || { rm -f -- "$vault_candidate"; return 1; }

    local mock_candidate
    mock_candidate=$(
        umask 077
        mktemp "$AUDIT_RUN_DIR/composio-mock.XXXXXX"
    ) || return 1
    {
        printf 'HACHIMI_COMPOSIO_BROKER_PORT=%s\n' "$AUDIT_COMPOSIO_BROKER_PORT"
        printf 'HACHIMI_COMPOSIO_CONTROL_PORT=%s\n' "$AUDIT_COMPOSIO_CONTROL_PORT"
        printf 'HACHIMI_COMPOSIO_CONTROL_TOKEN=%s\n' "$composio_control_token"
    } > "$mock_candidate" || { rm -f -- "$mock_candidate"; return 1; }
    chmod 0600 "$mock_candidate" || { rm -f -- "$mock_candidate"; return 1; }
    mv -f -- "$mock_candidate" "$mock_env" || { rm -f -- "$mock_candidate"; return 1; }

    local gw_candidate
    gw_candidate=$(
        umask 077
        mktemp "$gw_etc/gateway.env.XXXXXX"
    ) || return 1
    {
        printf 'HACHIMI_AUTH_TOKEN=%s\n' "$auth_token"
        printf 'HACHIMI_VAULT_OPS_TOKEN=%s\n' "$ops_token"
        printf 'HACHIMI_PORT=%s\n' "$AUDIT_GATEWAY_PORT"
        printf 'HACHIMI_OPS_PORT=%s\n' "$AUDIT_OPS_PORT"
        printf 'HACHIMI_PUBLIC_ORIGIN=http://127.0.0.1:%s\n' "$AUDIT_GATEWAY_PORT"
        printf 'HACHIMI_OAUTH_REDIRECT_URI=https://audit-mock.hachimi.invalid/mcp-oauth/callback\n'
        printf 'HACHIMI_DATABASE=%s/hachimi.sqlite\n' "$gw_var"
        printf 'HACHIMI_VAULT_KEYS_PATH=%s\n' "$vault_keys"
        printf 'HACHIMI_WORKSPACE=%s\n' "$ws_var"
        printf 'HACHIMI_EXECUTOR_SOCKET=/run/hachimi-acp/worker.sock\n'
        printf 'HACHIMI_WORKBENCH_EXECUTOR_SOCKET=/run/hachimi-acp/workbench.sock\n'
        printf 'HACHIMI_AUTH_EXECUTOR_SOCKET=/run/hachimi-acp/auth.sock\n'
        printf 'HACHIMI_PROJECT_EXECUTOR_SOCKET=/run/hachimi-acp/project.sock\n'
        printf 'HACHIMI_ROUTER_ACP_SOCKET=%s\n' "$AUDIT_ROUTER_SOCKET"
        printf 'HACHIMI_WORKBENCH_WORKER_VERIFIED=true\n'
        printf 'HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED=true\n'
        printf 'HACHIMI_PROJECT_EXECUTION_VERIFIED=true\n'
        printf 'HACHIMI_ROUTER_VERIFIED=true\n'
        if (( desktop_enabled == 1 )); then
            printf 'HACHIMI_DESKTOP_ENABLED=true\n'
            printf 'HACHIMI_WORKBENCH_DESKTOP_VERIFIED=true\n'
            printf 'HACHIMI_DESKTOP_MCP_URL=http://127.0.0.1:9223/mcp\n'
        else
            printf 'HACHIMI_DESKTOP_ENABLED=false\n'
        fi
        printf 'HACHIMI_COMPOSIO_BROKER_URL=http://127.0.0.1:%s\n' "$AUDIT_COMPOSIO_BROKER_PORT"
        printf 'HACHIMI_PUSH_RELAY_URL=off\n'
        printf 'HACHIMI_STT_BROKER_URL=\n'
    } > "$gw_candidate" || { rm -f -- "$gw_candidate"; return 1; }
    if (( AUDIT_SKIP_CHOWN == 0 )); then
        chown root:hachimi-gw "$gw_candidate" || { rm -f -- "$gw_candidate"; return 1; }
        chmod 0640 "$gw_candidate" || { rm -f -- "$gw_candidate"; return 1; }
    else
        chmod 0600 "$gw_candidate" || { rm -f -- "$gw_candidate"; return 1; }
    fi
    mv -f -- "$gw_candidate" "$gw_env" || { rm -f -- "$gw_candidate"; return 1; }

    [[ -s "$vault_keys" && -s "$mock_env" && -s "$gw_env" ]] || {
        audit_err 'ephemeral state verification failed: missing required state files'
        return 1
    }
}

boot_audit_services() {
    local desktop_enabled=${1:-0}
    systemctl daemon-reload || return 1
    systemctl restart hachimi-broker-firewall.service || return 1
    if (( desktop_enabled == 1 )); then
        if systemctl list-unit-files --no-legend --no-pager hachimi-desktop-network.service 2>/dev/null | grep -Fq 'hachimi-desktop-network.service'; then
            systemctl restart hachimi-desktop-network.service || return 1
        fi
        systemctl restart hachimi-desktop.service || return 1
    fi
    systemctl start hachimi-router.socket || return 1
    systemctl start hachimi-tools.socket hachimi-development.socket || return 1
    systemctl restart hachimi-agent.socket || return 1
    systemctl restart hachimi-agent.service || return 1
    systemctl restart hachimi-audit-composio-mock.service || return 1
    systemctl restart hachimi-gw.service || return 1
}

teardown_audit_services() {
    local lease_id=${1:-} skip_watchdog=${2:-0}
    local -a active_instances=()
    local unit req_unit

    # 1. Stop Accept=yes listening sockets FIRST so no new @.service instances spawn while draining.
    systemctl stop hachimi-tools.socket hachimi-development.socket >/dev/null 2>&1 || true

    # 2. Stop all active @.service instances AFTER sockets are closed.
    while IFS= read -r unit; do
        [[ -n "$unit" ]] && active_instances+=("$unit")
    done < <(systemctl list-units --type=service --plain --no-legend --no-pager 'hachimi-tools@*.service' 'hachimi-development@*.service' 2>/dev/null | awk '{ print $1 }')
    if (( ${#active_instances[@]} > 0 )); then
        systemctl stop "${active_instances[@]}" >/dev/null 2>&1 || true
    fi
    systemctl stop 'hachimi-tools@*.service' 'hachimi-development@*.service' >/dev/null 2>&1 || true

    # 3. Stop remaining canonical and audit services.
    systemctl stop \
        hachimi-gw.service \
        hachimi-audit-composio-mock.service \
        hachimi-agent.service \
        hachimi-agent.socket \
        hachimi-router.service \
        hachimi-router.socket >/dev/null 2>&1 || true
    if systemctl list-unit-files --no-legend --no-pager hachimi-desktop.service 2>/dev/null | grep -Fq 'hachimi-desktop.service'; then
        systemctl stop hachimi-desktop.service >/dev/null 2>&1 || true
    fi

    # 4. Explicitly verify all stopped services/sockets and dynamic @.service instances are inactive before releasing lease or watchdog.
    local -a verify_units=(
        hachimi-gw.service
        hachimi-audit-composio-mock.service
        hachimi-agent.service
        hachimi-agent.socket
        hachimi-router.service
        hachimi-router.socket
        hachimi-tools.socket
        hachimi-development.socket
    )
    if (( ${#active_instances[@]} > 0 )); then
        verify_units+=("${active_instances[@]}")
    fi
    if systemctl list-unit-files --no-legend --no-pager hachimi-desktop.service 2>/dev/null | grep -Fq 'hachimi-desktop.service'; then
        verify_units+=(hachimi-desktop.service)
    fi
    for req_unit in "${verify_units[@]}"; do
        local rc=0
        systemctl is-active --quiet "$req_unit" || rc=$?
        if (( rc != 3 && rc != 4 )); then
            audit_err "teardown failed: unit $req_unit did not verify inactive (rc=$rc)"
            return 1
        fi
    done

    local remaining_instances
    if ! remaining_instances=$(systemctl list-units --type=service --plain --no-legend --no-pager --state=active 'hachimi-tools@*.service' 'hachimi-development@*.service' 2>/dev/null | awk '{ print $1 }'); then
        audit_err 'teardown failed: unable to query remaining dynamic service instances'
        return 1
    fi
    if [[ -n "$remaining_instances" ]]; then
        audit_err "teardown failed: dynamic instances still active: $remaining_instances"
        return 1
    fi

    # 5. Disarm run-scoped watchdog unless called from within the watchdog itself.
    if (( skip_watchdog == 0 )) && [[ -n "$lease_id" ]]; then
        disarm_audit_watchdog "$lease_id"
    fi

    # 6. Clean ephemeral secrets (including gateway.env & composio-mock.env), synthetic DB, vault files, and build staging.
    rm -f -- "$AUDIT_RUN_DIR/composio-mock.env" "$AUDIT_ETC_DIR/gateway/gateway.env"
    rm -f -- "$AUDIT_VAR_DIR/gateway"/hachimi.sqlite "$AUDIT_VAR_DIR/gateway"/hachimi.sqlite-wal \
        "$AUDIT_VAR_DIR/gateway"/hachimi.sqlite-shm "$AUDIT_VAR_DIR/gateway"/vault.enc \
        "$AUDIT_VAR_DIR/gateway"/vault.enc.*
    rm -f -- "$AUDIT_ETC_DIR/gateway/vault.keys.json"
    if [[ -n "$lease_id" ]]; then
        cleanup_builder_run_dir "$AUDIT_BUILD_ROOT/runs/$lease_id" || true
    fi
}

verify_audit_readiness() {
    local auth_token=$1 composio_control_token=$2 started_at=$3 desktop_enabled=${4:-0}
    local attempt=0 health='' mock_health='' caps='' bootstrap='' logs=''
    local gw_env="$AUDIT_ETC_DIR/gateway/gateway.env"

    if [[ ! -f "$gw_env" ]] || grep -Eq '^[[:space:]]*HACHIMI_ISOLATED[[:space:]]*=' "$gw_env"; then
        audit_err 'gateway.env missing or sets HACHIMI_ISOLATED (refusing isolated/fixture mode)'
        return 1
    fi

    while (( attempt < AUDIT_HEALTH_MAX_ATTEMPTS )); do
        health=$(curl -fsS --noproxy '*' --max-time 3 "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/health" 2>/dev/null || true)
        if [[ "$health" == '{"status":"ok"}' ]]; then
            break
        fi
        attempt=$((attempt + 1))
        sleep "$AUDIT_HEALTH_POLL_SECONDS"
    done
    if [[ "$health" != '{"status":"ok"}' ]]; then
        audit_err "gateway /health failed readiness check (got: ${health:-empty})"
        return 1
    fi

    attempt=0
    while (( attempt < AUDIT_HEALTH_MAX_ATTEMPTS )); do
        mock_health=$(printf 'header = "Authorization: Bearer %s"\n' "$composio_control_token" \
            | curl -q -K - -fsS --noproxy '*' --max-redirs 0 --max-time 3 \
                "http://127.0.0.1:${AUDIT_COMPOSIO_CONTROL_PORT}/__mock/health" 2>/dev/null || true)
        if [[ -n "$mock_health" ]] && node --input-type=module -e '
          import { readFileSync } from "node:fs"
          const data = JSON.parse(readFileSync(0, "utf8"))
          if (data?.ok !== true) process.exit(1)
        ' <<< "$mock_health" 2>/dev/null; then
            break
        fi
        mock_health=''
        attempt=$((attempt + 1))
        sleep "$AUDIT_HEALTH_POLL_SECONDS"
    done
    if [[ -z "$mock_health" ]]; then
        audit_err 'composio mock control plane failed readiness check'
        return 1
    fi

    if (( AUDIT_SKIP_SOCKET_CHECK == 0 )) && [[ ! -S "$AUDIT_ROUTER_SOCKET" ]]; then
        audit_err "real router socket missing: $AUDIT_ROUTER_SOCKET"
        return 1
    fi
    if ! systemctl is-active --quiet hachimi-router.socket; then
        audit_err 'hachimi-router.socket is not active'
        return 1
    fi
    if ! systemctl is-active --quiet hachimi-gw.service; then
        audit_err 'hachimi-gw.service is not active'
        return 1
    fi
    if (( desktop_enabled == 1 )) && ! systemctl is-active --quiet hachimi-desktop.service; then
        audit_err 'hachimi-desktop.service is not active despite desktopEnabled=1'
        return 1
    fi

    caps=$(printf 'header = "Authorization: Bearer %s"\n' "$auth_token" \
        | curl -q -K - -fsS --noproxy '*' --max-redirs 0 --max-time 20 \
            "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/api/v2/capabilities?memoryConsolidationV1=1") || {
        audit_err 'gateway capabilities probe failed'
        return 1
    }

    if ! node --input-type=module -e '
      import { readFileSync } from "node:fs"
      const raw = readFileSync(0, "utf8")
      if (raw.includes("router_platform_unavailable")) {
        console.error("router_platform_unavailable detected in capabilities payload")
        process.exit(1)
      }
      const caps = JSON.parse(raw)
      if (caps?.routerModelCoordinationEnabled !== true) {
        console.error("routerModelCoordinationEnabled is not true")
        process.exit(1)
      }
      if (caps?.vaultStatus !== "ready") {
        console.error("vaultStatus is not ready: " + String(caps?.vaultStatus))
        process.exit(1)
      }
      if (typeof caps?.physicalWorkerSlots !== "number" || caps.physicalWorkerSlots < 1) {
        console.error("physicalWorkerSlots unavailable")
        process.exit(1)
      }
    ' <<< "$caps"; then
        audit_err 'real router and worker capability verification failed'
        return 1
    fi

    bootstrap=$(printf 'header = "Authorization: Bearer %s"\n' "$auth_token" \
        | curl -q -K - -fsS --noproxy '*' --max-redirs 0 --max-time 20 \
            "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/api/primary/bootstrap") || {
        audit_err 'gateway /api/primary/bootstrap probe failed'
        return 1
    }
    if ! node --input-type=module -e '
      import { readFileSync } from "node:fs"
      const raw = readFileSync(0, "utf8")
      if (raw.includes("router_platform_unavailable")) {
        console.error("router_platform_unavailable detected in bootstrap payload")
        process.exit(1)
      }
      const data = JSON.parse(raw)
      if (!data || typeof data !== "object" || typeof data.error === "string") {
        console.error("invalid bootstrap response")
        process.exit(1)
      }
    ' <<< "$bootstrap"; then
        audit_err 'gateway bootstrap verification failed'
        return 1
    fi

    if command -v journalctl >/dev/null 2>&1; then
        logs=$(journalctl -u hachimi-gw.service --since "$started_at" --no-pager 2>/dev/null || true)
        if grep -Fq 'router_platform_unavailable' <<< "$logs"; then
            audit_err 'router_platform_unavailable detected in hachimi-gw journal'
            return 1
        fi
    fi

    if (( AUDIT_SKIP_WORKER_SMOKE == 0 )) \
        && systemctl list-unit-files --no-legend --no-pager hachimi-worker-smoke.service 2>/dev/null \
            | grep -Fq 'hachimi-worker-smoke.service'; then
        if ! systemctl start hachimi-worker-smoke.service >/dev/null 2>&1; then
            audit_err 'hachimi-worker-smoke.service failed; real worker execution unverified'
            return 1
        fi
    fi
}

mint_owner_pairing_bundle() {
    local ops_token=$1
    local body result bundle
    body=$(printf '{"url":"http://127.0.0.1:%s","role":"owner"}' "$AUDIT_GATEWAY_PORT")
    result=$(printf 'header = "Authorization: Bearer %s"\n' "$ops_token" \
        | curl -q -K - --noproxy '*' --max-redirs 0 --fail --silent --show-error --max-time 10 \
            --header 'Content-Type: application/json' \
            --data-binary "$body" \
            "http://127.0.0.1:${AUDIT_OPS_PORT}/api/pairing/create") || return 1
    bundle=$(node --input-type=module -e '
      import { readFileSync } from "node:fs"
      const value = JSON.parse(readFileSync(0, "utf8"))
      if (typeof value?.pairing !== "string" || !/^hachimi-pair-v1:[A-Za-z0-9_-]+$/.test(value.pairing) || value.pairing.length > 2048) {
        process.exit(1)
      }
      process.stdout.write(value.pairing)
    ' <<< "$result") || return 1
    printf '%s' "$bundle"
}

cmd_start() {
    if [[ $# -ne 4 ]]; then
        audit_err 'usage: start <40-hex-sha> <run-id> <run-attempt> <lease-id>'
        return 2
    fi
    local sha=$1 run_id=$2 run_attempt=$3 lease_id=$4
    validate_sha "$sha" || { audit_err "invalid sha: $sha"; return 2; }
    validate_run_id "$run_id" || { audit_err "invalid run_id: $run_id"; return 2; }
    validate_run_attempt "$run_attempt" || { audit_err "invalid run_attempt: $run_attempt"; return 2; }
    validate_lease_id "$lease_id" || { audit_err "invalid lease_id: $lease_id"; return 2; }

    require_audit_vm_marker || return 1
    check_systemd_version || return 1

    local started_at lease_path desktop_enabled=0
    started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    lease_path=$(lease_file_path)
    if audit_desktop_enabled; then
        desktop_enabled=1
    fi

    # Phase 1: Acquire exclusive lock, reserve lease, and arm run-scoped watchdog.
    acquire_mutation_lock nonblock || return $?
    if [[ -f "$lease_path" ]]; then
        local existing_run existing_lease_prefix
        existing_run=$(read_lease_field "$lease_path" runId || printf 'unknown')
        existing_lease_prefix=$(read_lease_field "$lease_path" leaseId | cut -c1-8 || printf 'unknown')
        release_mutation_lock
        audit_err "audit VM busy: active lease owned by run=${existing_run} lease=${existing_lease_prefix}..."
        return 17
    fi
    if ! write_lease_file "$run_id" "$run_attempt" "$lease_id" "$sha" "$started_at"; then
        release_mutation_lock
        audit_err 'failed to persist lease file'
        return 1
    fi
    if ! arm_audit_watchdog "$run_id" "$run_attempt" "$lease_id"; then
        rm -f -- "$lease_path"
        release_mutation_lock
        audit_err 'failed to arm run-scoped watchdog timer'
        return 1
    fi
    release_mutation_lock

    rollback_owned_start() {
        local acquired_here=0
        if (( _AUDIT_LOCK_HELD == 0 )); then
            if acquire_mutation_lock wait; then
                acquired_here=1
            else
                return 0
            fi
        fi
        if lease_matches "$lease_path" "$run_id" "$run_attempt" "$lease_id"; then
            if teardown_audit_services "$lease_id" 0; then
                rm -f -- "$lease_path"
            fi
        else
            cleanup_builder_run_dir "$AUDIT_BUILD_ROOT/runs/$lease_id" || true
        fi
        if (( acquired_here == 1 )); then
            release_mutation_lock
        fi
    }

    # Phase 2: Build candidate SHA as unprivileged builder outside lock.
    if ! build_candidate_sha "$sha" "$lease_id"; then
        rollback_owned_start
        audit_err 'candidate build failed'
        return 1
    fi

    local auth_token ops_token composio_control_token owner_bundle
    auth_token=$(openssl rand -hex 32) || { rollback_owned_start; return 1; }
    ops_token=$(openssl rand -hex 32) || { rollback_owned_start; return 1; }
    composio_control_token=$(openssl rand -hex 32) || { rollback_owned_start; return 1; }

    # Phase 3: Re-acquire exclusive lock and re-verify lease ownership before publish/provision/boot.
    if ! acquire_mutation_lock wait; then
        cleanup_builder_run_dir "$AUDIT_BUILD_ROOT/runs/$lease_id" || true
        audit_err 'failed to re-acquire lock for publish'
        return 1
    fi
    if ! lease_matches "$lease_path" "$run_id" "$run_attempt" "$lease_id"; then
        cleanup_builder_run_dir "$AUDIT_BUILD_ROOT/runs/$lease_id" || true
        release_mutation_lock
        audit_err 'lease revoked or superseded during build; aborting publish'
        return 1
    fi
    if ! publish_candidate_tree "$lease_id"; then
        rollback_owned_start
        release_mutation_lock
        audit_err 'candidate publish failed'
        return 1
    fi
    cleanup_builder_run_dir "$AUDIT_BUILD_ROOT/runs/$lease_id" || true

    if ! provision_audit_ephemeral_state "$auth_token" "$ops_token" "$composio_control_token" "$desktop_enabled"; then
        rollback_owned_start
        release_mutation_lock
        audit_err 'ephemeral state provisioning failed'
        return 1
    fi
    if ! boot_audit_services "$desktop_enabled"; then
        rollback_owned_start
        release_mutation_lock
        audit_err 'service startup failed'
        return 1
    fi
    release_mutation_lock

    # Phase 4: Verify real Router & worker readiness and mint owner pairing bundle.
    if ! verify_audit_readiness "$auth_token" "$composio_control_token" "$started_at" "$desktop_enabled"; then
        rollback_owned_start
        return 1
    fi
    if ! owner_bundle=$(mint_owner_pairing_bundle "$ops_token"); then
        rollback_owned_start
        audit_err 'owner pairing bundle mint failed'
        return 1
    fi
    if ! lease_matches "$lease_path" "$run_id" "$run_attempt" "$lease_id"; then
        audit_err 'lease changed before start completion'
        return 1
    fi

    # Pass secrets to node via stdin (never CLI argv) to avoid /proc/<pid>/cmdline exposure.
    printf '%s\n%s\n%s\n' "$ops_token" "$composio_control_token" "$owner_bundle" | node --input-type=module -e '
      import { readFileSync } from "node:fs"
      const [, runId, runAttempt, leaseId, sha, gwPort, opsPort, brokerPort, controlPort] = process.argv
      const [opsToken, composioControlToken, ownerPairingBundle] = readFileSync(0, "utf8").split("\n")
      process.stdout.write(JSON.stringify({
        ok: true,
        runId,
        runAttempt,
        leaseId,
        sha,
        ports: {
          gateway: Number(gwPort),
          ops: Number(opsPort),
          composioBroker: Number(brokerPort),
          composioControl: Number(controlPort),
        },
        opsToken,
        composioControlToken,
        ownerPairingBundle,
        realRouterVerified: true,
      }) + "\n")
    ' "$run_id" "$run_attempt" "$lease_id" "$sha" \
      "$AUDIT_GATEWAY_PORT" "$AUDIT_OPS_PORT" "$AUDIT_COMPOSIO_BROKER_PORT" "$AUDIT_COMPOSIO_CONTROL_PORT"
}

cmd_status() {
    if [[ $# -ne 0 ]]; then
        audit_err 'usage: status'
        return 2
    fi
    local lease_path
    lease_path=$(lease_file_path)
    if [[ ! -f "$lease_path" ]]; then
        printf '{"active":false,"lease":null}\n'
        return 0
    fi
    node --input-type=module -e '
      import { readFileSync } from "node:fs"
      const data = JSON.parse(readFileSync(process.argv[1], "utf8"))
      const rawLeaseId = String(data.leaseId ?? "")
      process.stdout.write(JSON.stringify({
        active: true,
        lease: {
          runId: String(data.runId ?? ""),
          runAttempt: String(data.runAttempt ?? ""),
          leaseIdPrefix: rawLeaseId.slice(0, 8),
          sha: String(data.sha ?? ""),
          startedAt: String(data.startedAt ?? ""),
        },
      }) + "\n")
    ' "$lease_path"
}

cmd_tunnel() {
    if [[ $# -ne 1 ]]; then
        audit_err 'usage: tunnel <lease-id>'
        return 2
    fi
    local lease_id=$1
    validate_lease_id "$lease_id" || { audit_err "invalid lease_id: $lease_id"; return 2; }
    local lease_path current_lease elapsed=0
    lease_path=$(lease_file_path)
    current_lease=$(read_lease_field "$lease_path" leaseId || true)
    if [[ "$current_lease" != "$lease_id" ]]; then
        audit_err "tunnel rejected: lease mismatch"
        return 1
    fi

    # Emit explicit ready acknowledgement on stdout so SSH client probes only after lease verification.
    printf '{"ok":true,"tunnelReady":true,"leaseId":"%s"}\n' "$lease_id"

    trap 'exit 0' INT TERM HUP PIPE
    while (( elapsed < AUDIT_TUNNEL_MAX_SECONDS )); do
        current_lease=$(read_lease_field "$lease_path" leaseId || true)
        if [[ "$current_lease" != "$lease_id" ]]; then
            return 0
        fi
        sleep "$AUDIT_TUNNEL_POLL_SECONDS"
        elapsed=$((elapsed + AUDIT_TUNNEL_POLL_SECONDS))
    done
    return 0
}

stop_owned_lease() {
    local mode=$1 run_id=$2 run_attempt=$3 lease_id=$4
    validate_run_id "$run_id" || { audit_err "invalid run_id: $run_id"; return 2; }
    validate_run_attempt "$run_attempt" || { audit_err "invalid run_attempt: $run_attempt"; return 2; }
    validate_lease_id "$lease_id" || { audit_err "invalid lease_id: $lease_id"; return 2; }

    local lease_path skip_watchdog=0
    [[ "$mode" == watchdog ]] && skip_watchdog=1
    lease_path=$(lease_file_path)

    acquire_mutation_lock wait || return 1
    if [[ ! -f "$lease_path" ]]; then
        release_mutation_lock
        printf '{"ok":true,"alreadyStopped":true}\n'
        return 0
    fi
    if ! lease_matches "$lease_path" "$run_id" "$run_attempt" "$lease_id"; then
        local active_run active_attempt
        active_run=$(read_lease_field "$lease_path" runId || printf 'unknown')
        active_attempt=$(read_lease_field "$lease_path" runAttempt || printf 'unknown')
        release_mutation_lock
        audit_err "lease_mismatch: refusing ${mode} for run=${run_id}/${run_attempt}; active is run=${active_run}/${active_attempt}"
        return 1
    fi

    if ! teardown_audit_services "$lease_id" "$skip_watchdog"; then
        release_mutation_lock
        audit_err 'teardown incomplete; retaining lease and watchdog'
        return 1
    fi
    rm -f -- "$lease_path"
    release_mutation_lock
    printf '{"ok":true,"stopped":true,"leaseId":"%s"}\n' "$lease_id"
}

cmd_stop() {
    if [[ $# -ne 3 ]]; then
        audit_err 'usage: stop <run-id> <run-attempt> <lease-id>'
        return 2
    fi
    stop_owned_lease stop "$1" "$2" "$3"
}

cmd_watchdog() {
    if is_remote_invocation; then
        audit_err '--watchdog is local-only and forbidden over SSH'
        return 1
    fi
    if [[ $# -ne 3 ]]; then
        audit_err 'usage: --watchdog <run-id> <run-attempt> <lease-id>'
        return 2
    fi
    stop_owned_lease watchdog "$1" "$2" "$3"
}

cmd_force_stop() {
    if is_remote_invocation; then
        audit_err 'force-stop is local-only and forbidden over SSH'
        return 1
    fi
    if [[ $# -ne 0 ]]; then
        audit_err 'usage: force-stop'
        return 2
    fi
    require_audit_vm_marker || return 1

    local lease_path active_lease=''
    lease_path=$(lease_file_path)
    acquire_mutation_lock wait || return 1
    if [[ -f "$lease_path" ]]; then
        active_lease=$(read_lease_field "$lease_path" leaseId || true)
    fi
    if ! teardown_audit_services "$active_lease" 0; then
        release_mutation_lock
        audit_err 'force-stop teardown incomplete; retaining lease and watchdog'
        return 1
    fi
    rm -f -- "$lease_path"
    release_mutation_lock
    printf '{"ok":true,"forceStopped":true}\n'
}

dispatch_command() {
    local -a args=()
    if [[ -n "${SSH_ORIGINAL_COMMAND:-}" ]]; then
        if [[ $# -ne 0 ]]; then
            audit_err 'unexpected argv alongside SSH_ORIGINAL_COMMAND'
            return 2
        fi
        if [[ ! "$SSH_ORIGINAL_COMMAND" =~ ^[a-z0-9\ -]+$ ]]; then
            audit_err 'rejected SSH_ORIGINAL_COMMAND with forbidden characters'
            return 2
        fi
        set -f
        IFS=' ' read -r -a args <<< "$SSH_ORIGINAL_COMMAND"
        set +f
    else
        args=("$@")
    fi

    if (( ${#args[@]} == 0 )); then
        audit_err 'missing command'
        return 2
    fi

    local subcmd=${args[0]}
    local -a rest=()
    if (( ${#args[@]} > 1 )); then
        rest=("${args[@]:1}")
    fi
    case "$subcmd" in
        start)      cmd_start ${rest[@]+"${rest[@]}"} ;;
        status)     cmd_status ${rest[@]+"${rest[@]}"} ;;
        tunnel)     cmd_tunnel ${rest[@]+"${rest[@]}"} ;;
        stop)       cmd_stop ${rest[@]+"${rest[@]}"} ;;
        --watchdog) cmd_watchdog ${rest[@]+"${rest[@]}"} ;;
        force-stop) cmd_force_stop ${rest[@]+"${rest[@]}"} ;;
        *)
            audit_err "unknown command: $subcmd"
            return 2
            ;;
    esac
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
pin_production_defaults
if [[ $EUID != 0 ]]; then
    audit_err 'must be run as root'
    exit 1
fi
dispatch_command "$@"
