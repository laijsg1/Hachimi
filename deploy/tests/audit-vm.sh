#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."

# 1. Syntax & executable bit checks
for script in deploy/setup-audit-vm.sh deploy/ci-audit-vm-helper.sh deploy/tests/audit-vm.sh; do
    bash -n "$script"
    test -x "$script"
done

# 2. Hardened Composio Mock systemd unit assertions
unit_file=deploy/systemd/hachimi-audit-composio-mock.service
grep -Fxq 'ProtectSystem=strict' "$unit_file"
grep -Fxq 'NoNewPrivileges=true' "$unit_file"
grep -Fxq 'PrivateTmp=true' "$unit_file"
grep -Fxq 'DynamicUser=yes' "$unit_file"
grep -Fxq 'EnvironmentFile=/run/hachimi-ci-audit/composio-mock.env' "$unit_file"
grep -Fq 'HACHIMI_COMPOSIO_BROKER_PORT=28791' "$unit_file"
grep -Fq 'HACHIMI_COMPOSIO_CONTROL_PORT=28792' "$unit_file"
grep -Fxq 'RestrictAddressFamilies=AF_INET AF_INET6' "$unit_file"

# 3. Verify setup-audit-vm.sh config generators, safety guards, dynamic home lookup & visudo validation
check_setup_audit_vm() (
    source deploy/setup-audit-vm.sh

    # Dynamic home resolution (no hardcoded home directory paths)
    grep -Fq 'getent passwd "$AUDIT_SSH_USER" | cut -d: -f6' deploy/setup-audit-vm.sh
    grep -Fq "AUDIT_HELPER_PATH='/usr/local/libexec/hachimi-ci-audit'" deploy/setup-audit-vm.sh
    # Root-owned build parent dirs (P0-2)
    grep -Fq 'install -d -o root -g root -m 0755 "$AUDIT_BUILD_ROOT"' deploy/setup-audit-vm.sh
    grep -Fq 'install -d -o root -g root -m 0755 "$AUDIT_BUILD_ROOT/runs"' deploy/setup-audit-vm.sh
    # Updater units disabled (P0-1)
    grep -Fq 'systemctl disable --now hachimi-updater.socket hachimi-updater.service hachimi-updater-recover.service' deploy/setup-audit-vm.sh

    sshd_cfg=$(render_audit_sshd_config)
    grep -Fxq 'Match User hachimi-ci-audit' <<< "$sshd_cfg"
    grep -Fxq '    PasswordAuthentication no' <<< "$sshd_cfg"
    grep -Fxq '    KbdInteractiveAuthentication no' <<< "$sshd_cfg"
    grep -Fxq '    AllowAgentForwarding no' <<< "$sshd_cfg"
    grep -Fxq '    X11Forwarding no' <<< "$sshd_cfg"
    grep -Fxq '    AllowTcpForwarding local' <<< "$sshd_cfg"
    grep -Fxq '    AllowStreamLocalForwarding no' <<< "$sshd_cfg"
    grep -Fxq '    PermitListen none' <<< "$sshd_cfg"
    grep -Fxq '    PermitTunnel no' <<< "$sshd_cfg"
    grep -Fxq '    PermitOpen 127.0.0.1:8787 127.0.0.1:18789 127.0.0.1:28791 127.0.0.1:28792' <<< "$sshd_cfg"

    sudoers_cfg=$(render_audit_sudoers)
    grep -Fxq 'Defaults:hachimi-ci-audit env_keep += "SSH_ORIGINAL_COMMAND SSH_CONNECTION SSH_CLIENT"' <<< "$sudoers_cfg"
    grep -Fxq 'hachimi-ci-audit ALL=(root) NOPASSWD: /usr/local/libexec/hachimi-ci-audit ""' <<< "$sudoers_cfg"

    if command -v visudo >/dev/null 2>&1; then
        tmp_sudoers=$(mktemp)
        trap 'rm -f -- "$tmp_sudoers"' EXIT
        printf '%s\n' "$sudoers_cfg" > "$tmp_sudoers"
        visudo -cf "$tmp_sudoers" >/dev/null
    fi

    sample_key='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockAuditKeyMaterialForUnitTestingOnly ci-audit@example'
    auth_line=$(render_audit_authorized_key_line "$sample_key")
    [[ "$auth_line" == 'restrict,port-forwarding,permitopen="127.0.0.1:8787",permitopen="127.0.0.1:18789",permitopen="127.0.0.1:28791",permitopen="127.0.0.1:28792",command="/usr/bin/sudo -n /usr/local/libexec/hachimi-ci-audit" '"$sample_key" ]]

    # Reject keys with injected leading options or multiple lines
    if render_audit_authorized_key_line 'command="/bin/sh" '"$sample_key" 2>/dev/null; then exit 1; fi
    if render_audit_authorized_key_line $'ssh-ed25519 AAAAC3Nza\nssh-ed25519 AAAAC3Nzb' 2>/dev/null; then exit 1; fi

    # Argument parsing requires --confirm-dedicated-audit-vm (P1-3)
    if parse_audit_setup_args --ssh-pubkey /tmp/key.pub --public-ip 203.0.113.10 2>/dev/null; then exit 1; fi
    parse_audit_setup_args --confirm-dedicated-audit-vm --ssh-pubkey /tmp/key.pub --public-ip 203.0.113.10
    test "$audit_confirmed" = 1
    test "$audit_include_desktop" = 1
    test "$audit_pubkey_file" = '/tmp/key.pub'
    test "${audit_vps_args[*]}" = '--public-ip 203.0.113.10 --desktop'

    parse_audit_setup_args --confirm-dedicated-audit-vm --ssh-pubkey /tmp/key.pub --tailscale --no-desktop
    test "$audit_include_desktop" = 0
    test "${audit_vps_args[*]}" = '--tailscale'

    if parse_audit_setup_args --confirm-dedicated-audit-vm --public-ip 203.0.113.10 2>/dev/null; then exit 1; fi
    if parse_audit_setup_args --confirm-dedicated-audit-vm --ssh-pubkey /tmp/key.pub 2>/dev/null; then exit 1; fi

    # Safety guard refuses when existing DB has no audit marker (P1-3)
    guard_dir=$(mktemp -d)
    trap 'rm -rf -- "$guard_dir"' EXIT
    touch "$guard_dir/hachimi.sqlite"
    if check_audit_vm_safety_guard "$guard_dir/audit-vm.marker" "$guard_dir/hachimi.sqlite" 2>/dev/null; then exit 1; fi
    render_audit_vm_marker 1 > "$guard_dir/audit-vm.marker"
    check_audit_vm_safety_guard "$guard_dir/audit-vm.marker" "$guard_dir/hachimi.sqlite"
    rm -f -- "$guard_dir/hachimi.sqlite" "$guard_dir/audit-vm.marker"
    check_audit_vm_safety_guard "$guard_dir/audit-vm.marker" "$guard_dir/hachimi.sqlite"

    # Systemd >= 257 check
    systemctl() {
        printf 'systemd %s (%s.1-1)\n' "$mock_systemd_major" "$mock_systemd_major"
    }
    mock_systemd_major=255
    if check_audit_systemd_version 2>/dev/null; then exit 1; fi
    mock_systemd_major=256
    if check_audit_systemd_version 2>/dev/null; then exit 1; fi
    mock_systemd_major=257
    check_audit_systemd_version
    mock_systemd_major=258
    check_audit_systemd_version
)
check_setup_audit_vm

# 4. Real local git repo checkout + /opt/hachimi/deploy protection + hardened rsync perms test (P0-1, P0-2, P1-8)
check_real_git_checkout_and_publish() (
    source deploy/ci-audit-vm-helper.sh

    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT

    repo="$work/origin-repo"
    mkdir -p "$repo"
    (
        cd "$repo"
        git init -q
        git config user.name 'Audit Fixture'
        git config user.email 'audit@example.test'
        mkdir -p apps/server deploy
        printf 'console.log("candidate-ok")\n' > apps/server/index.ts
        chmod 0755 apps/server/index.ts
        printf '#!/usr/bin/env bash\necho EVIL_CANDIDATE_DEPLOY\n' > deploy/setup-broker-firewall.sh
        printf 'evil\n' > deploy/new-evil-script.sh
        ln -s /etc/passwd apps/server/unsafe-escape-link
        git add .
        git commit -q -m 'candidate commit'
    )
    commit_sha=$(git -C "$repo" rev-parse HEAD)

    AUDIT_REPO_URL="file://$repo"
    AUDIT_BUILD_ROOT="$work/build"
    AUDIT_OPT_DIR="$work/opt"
    AUDIT_SKIP_CHOWN=1
    AUDIT_SKIP_BUILD_INSTALL=1

    # Seed trusted host-provisioned /opt/hachimi/deploy before publishing candidate
    mkdir -p "$AUDIT_OPT_DIR/deploy"
    printf 'TRUSTED_HOST_FIREWALL_SCRIPT\n' > "$AUDIT_OPT_DIR/deploy/setup-broker-firewall.sh"

    # Shim runuser to execute the unprivileged inner command directly in this test subshell
    runuser() {
        while [[ $# -gt 0 ]]; do
            if [[ "$1" == '--' ]]; then
                shift
                break
            fi
            shift
        done
        "$@"
    }

    lease_git='11112222333344445555666677778888'
    build_candidate_sha "$commit_sha" "$lease_git"
    publish_candidate_tree "$lease_git"
    cleanup_builder_run_dir "$AUDIT_BUILD_ROOT/runs/$lease_git"

    # Candidate app file published with stripped perms (0644, no +x)
    test -f "$AUDIT_OPT_DIR/apps/server/index.ts"
    grep -Fxq 'console.log("candidate-ok")' "$AUDIT_OPT_DIR/apps/server/index.ts"
    test ! -x "$AUDIT_OPT_DIR/apps/server/index.ts"

    # /opt/hachimi/deploy MUST be completely untouched by candidate code (P0-1)
    grep -Fxq 'TRUSTED_HOST_FIREWALL_SCRIPT' "$AUDIT_OPT_DIR/deploy/setup-broker-firewall.sh"
    test ! -e "$AUDIT_OPT_DIR/deploy/new-evil-script.sh"

    # .git and unsafe symlinks escaping tree MUST NOT be published (P0-2)
    test ! -e "$AUDIT_OPT_DIR/.git"
    test ! -e "$AUDIT_OPT_DIR/apps/server/unsafe-escape-link"
    test ! -L "$AUDIT_OPT_DIR/apps/server/unsafe-escape-link"

    # Per-run build dir cleaned up
    test ! -d "$AUDIT_BUILD_ROOT/runs/$lease_git"
)
check_real_git_checkout_and_publish

# 5. Helper lifecycle tests: marker guard, input validation, remote guard, lease isolation,
#    socket-before-instance teardown, teardown failure retention, real Router + worker smoke, --no-desktop, tunnelReady
check_ci_audit_helper() (
    source deploy/ci-audit-vm-helper.sh

    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT

    AUDIT_RUN_DIR="$work/run"
    AUDIT_BUILD_ROOT="$work/build"
    AUDIT_OPT_DIR="$work/opt"
    AUDIT_ETC_DIR="$work/etc"
    AUDIT_VAR_DIR="$work/var"
    AUDIT_MARKER_FILE="$work/etc/audit-vm.marker"
    AUDIT_ROUTER_SOCKET="$work/router.sock"
    AUDIT_SKIP_CHOWN=1
    AUDIT_SKIP_SOCKET_CHECK=1
    AUDIT_ALLOW_LOCK_FALLBACK=1
    AUDIT_TUNNEL_MAX_SECONDS=1
    AUDIT_TUNNEL_POLL_SECONDS=1
    AUDIT_HEALTH_MAX_ATTEMPTS=2
    AUDIT_HEALTH_POLL_SECONDS=0

    mkdir -p "$AUDIT_ETC_DIR" "$AUDIT_OPT_DIR/deploy"
    printf 'TRUSTED_DEPLOY\n' > "$AUDIT_OPT_DIR/deploy/trusted.sh"

    unset SSH_ORIGINAL_COMMAND SSH_CONNECTION SSH_CLIENT SUDO_USER

    sha_a='0123456789abcdef0123456789abcdef01234567'
    sha_b='fedcba9876543210fedcba9876543210fedcba98'
    lease_a='aaaaaaaaaaaaaaaa1111111111111111'
    lease_b='bbbbbbbbbbbbbbbb2222222222222222'

    systemctl_log="$work/systemctl.log"
    watchdog_log="$work/watchdog.log"
    runuser_log="$work/runuser.log"
    curl_urls_log="$work/curl-urls.log"
    : > "$systemctl_log"
    : > "$watchdog_log"
    : > "$runuser_log"
    : > "$curl_urls_log"

    mock_systemd_major=257
    mock_caps_payload='{"routerModelCoordinationEnabled":true,"memoryConsolidationEnabled":true,"vaultStatus":"ready","physicalWorkerSlots":2,"desktopEnabled":true,"desktopAutomationEnabled":true,"attachmentsEnabled":true,"protocolVersions":[1,2]}'
    mock_bootstrap_payload='{"session":{"id":"primary"},"tailMessages":[]}'
    mock_journal_output='hachimi-gw started cleanly'
    mock_services_active=0
    mock_teardown_stuck_unit=''
    mock_teardown_query_err_unit=''
    mock_stuck_dynamic_unit=''
    mock_worker_smoke_rc=0
    mock_revoke_lease_during_build=0

    systemctl() {
        if [[ "${1:-}" == '--version' ]]; then
            printf 'systemd %s (%s.0-1)\n' "$mock_systemd_major" "$mock_systemd_major"
            return 0
        fi
        printf '%s\n' "$*" >> "$systemctl_log"
        case "${1:-}" in
            list-units)
                if [[ " $* " == *" --state=active "* ]]; then
                    if [[ -n "$mock_stuck_dynamic_unit" ]]; then
                        printf '%s loaded active running Stuck Dynamic\n' "$mock_stuck_dynamic_unit"
                    elif (( mock_services_active == 1 )); then
                        printf 'hachimi-tools@1.service loaded active running Hachimi Tool 1\n'
                        printf 'hachimi-development@2.service loaded active running Hachimi Dev 2\n'
                    fi
                    return 0
                fi
                printf 'hachimi-tools@1.service loaded active running Hachimi Tool 1\n'
                printf 'hachimi-development@2.service loaded active running Hachimi Dev 2\n'
                return 0
                ;;
            list-unit-files)
                case "${*: -1}" in
                    hachimi-desktop-network.service) printf 'hachimi-desktop-network.service enabled\n' ;;
                    hachimi-desktop.service) printf 'hachimi-desktop.service enabled\n' ;;
                    hachimi-worker-smoke.service) printf 'hachimi-worker-smoke.service static\n' ;;
                esac
                return 0
                ;;
            restart)
                if [[ " $* " == *" hachimi-gw.service "* ]]; then
                    mock_services_active=1
                fi
                return 0
                ;;
            start)
                if [[ "${*: -1}" == 'hachimi-worker-smoke.service' ]]; then
                    return "$mock_worker_smoke_rc"
                fi
                return 0
                ;;
            stop)
                if [[ " $* " == *" hachimi-gw.service "* ]]; then
                    mock_services_active=0
                fi
                return 0
                ;;
            is-active)
                local target="${*: -1}"
                if [[ -n "$mock_teardown_query_err_unit" && "$target" == "$mock_teardown_query_err_unit" ]]; then
                    return 1
                fi
                if [[ -n "$mock_teardown_stuck_unit" && "$target" == "$mock_teardown_stuck_unit" ]]; then
                    return 0
                fi
                (( mock_services_active == 1 )) && return 0 || return 3
                ;;
            *)
                return 0
                ;;
        esac
    }

    systemd-run() {
        printf '%s\n' "$*" >> "$watchdog_log"
        return 0
    }

    runuser() {
        printf '%s\n' "$*" >> "$runuser_log"
        local arg run_dir=''
        for arg in "$@"; do
            if [[ "$arg" == "$AUDIT_BUILD_ROOT/runs/"* ]]; then
                run_dir=$arg
                break
            fi
        done
        if [[ -n "$run_dir" ]]; then
            # Distinguish cleanup call vs build call
            if [[ " $* " == *" find "* ]]; then
                find "$run_dir" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true
            else
                mkdir -p "$run_dir/src/apps" "$run_dir/src/deploy"
                printf 'candidate\n' > "$run_dir/src/apps/app.ts"
                printf 'UNTRUSTED\n' > "$run_dir/src/deploy/trusted.sh"
                if (( mock_revoke_lease_during_build == 1 )); then
                    # Simulate another run replacing lease while Run A was building (P1-7)
                    write_lease_file 9999 1 "$lease_b" "$sha_b" '2026-12-18T14:55:00Z'
                fi
            fi
        fi
        return 0
    }

    journalctl() {
        printf '%s\n' "$mock_journal_output"
    }

    curl() {
        local target="${@: -1}"
        printf '%s\n' "$target" >> "$curl_urls_log"
        if [[ " $* " == *" -K - "* ]]; then
            cat >/dev/null
        fi
        case "$target" in
            "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/health")
                printf '{"status":"ok"}'
                ;;
            "http://127.0.0.1:${AUDIT_COMPOSIO_CONTROL_PORT}/__mock/health")
                printf '{"ok":true}'
                ;;
            "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/api/v2/capabilities?memoryConsolidationV1=1")
                printf '%s' "$mock_caps_payload"
                ;;
            "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/api/primary/bootstrap")
                printf '%s' "$mock_bootstrap_payload"
                ;;
            "http://127.0.0.1:${AUDIT_OPS_PORT}/api/pairing/create")
                printf '{"pairing":"hachimi-pair-v1:dGVzdC1vd25lcg","expiresAtMs":1893456000000}'
                ;;
            *)
                return 1
                ;;
        esac
    }

    # --- 5a. Audit VM marker required for start and force-stop (P1-3) ---
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    if dispatch_command force-stop 2>/dev/null; then exit 1; fi

    # Create valid marker with desktopEnabled=1
    printf 'HACHIMI_AUDIT_VM=1\ndesktopEnabled=1\n' > "$AUDIT_MARKER_FILE"

    # --- 5b. Strict input validation ---
    if dispatch_command start 'shortsha' 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    if dispatch_command start '0123456789ABCDEF0123456789abcdef01234567' 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    if dispatch_command start "$sha_a;id" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    if dispatch_command start "$sha_a" 'abc' 1 "$lease_a" 2>/dev/null; then exit 1; fi
    if dispatch_command start "$sha_a" 1001 'one' "$lease_a" 2>/dev/null; then exit 1; fi
    if dispatch_command start "$sha_a" 1001 1 'tooshort' 2>/dev/null; then exit 1; fi
    if dispatch_command start "$sha_a" 1001 1 'GGGGGGGGGGGGGGGG' 2>/dev/null; then exit 1; fi
    if dispatch_command unknown-cmd 2>/dev/null; then exit 1; fi
    if SSH_ORIGINAL_COMMAND="start $sha_a 1001 1 $lease_a; id" dispatch_command 2>/dev/null; then exit 1; fi
    if SSH_ORIGINAL_COMMAND="start \$(whoami) 1001 1 $lease_a" dispatch_command 2>/dev/null; then exit 1; fi
    if SSH_ORIGINAL_COMMAND="status" dispatch_command extra_arg 2>/dev/null; then exit 1; fi

    # --- 5c. Systemd >= 257 enforcement ---
    mock_systemd_major=255
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    mock_systemd_major=257

    # --- 5d. Remote force-stop & --watchdog rejection ---
    if SSH_CONNECTION='203.0.113.10 50000 10.0.0.2 22' dispatch_command force-stop 2>/dev/null; then exit 1; fi
    if SSH_CLIENT='203.0.113.10 50000 22' dispatch_command force-stop 2>/dev/null; then exit 1; fi
    if SSH_ORIGINAL_COMMAND='force-stop' dispatch_command 2>/dev/null; then exit 1; fi
    if SUDO_USER='hachimi-ci-audit' dispatch_command force-stop 2>/dev/null; then exit 1; fi
    if SSH_CONNECTION='203.0.113.10 50000 10.0.0.2 22' dispatch_command --watchdog 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    if SSH_ORIGINAL_COMMAND="--watchdog 1001 1 $lease_a" dispatch_command 2>/dev/null; then exit 1; fi

    # Local force-stop succeeds with marker present
    local_force=$(dispatch_command force-stop)
    grep -Fq '"forceStopped":true' <<< "$local_force"

    # --- 5e. Real Router & worker verification failures roll back lease (P1-10) ---
    mock_caps_payload='{"error":"router_platform_unavailable"}'
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    test ! -f "$AUDIT_RUN_DIR/lease.json"

    mock_caps_payload='{"routerModelCoordinationEnabled":false,"vaultStatus":"ready","physicalWorkerSlots":2}'
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    test ! -f "$AUDIT_RUN_DIR/lease.json"

    mock_caps_payload='{"routerModelCoordinationEnabled":true,"memoryConsolidationEnabled":true,"vaultStatus":"ready","physicalWorkerSlots":2}'
    mock_bootstrap_payload='{"error":"router_platform_unavailable"}'
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    test ! -f "$AUDIT_RUN_DIR/lease.json"
    mock_bootstrap_payload='{"session":{"id":"primary"},"tailMessages":[]}'

    mock_journal_output='ERROR: router_platform_unavailable during startup'
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    test ! -f "$AUDIT_RUN_DIR/lease.json"
    mock_journal_output='hachimi-gw started cleanly'

    mock_worker_smoke_rc=1
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    test ! -f "$AUDIT_RUN_DIR/lease.json"
    mock_worker_smoke_rc=0

    # --- 5f. Lease ownership re-verification before publish prevents cancelled Run A from overwriting Run B (P1-7) ---
    rm -rf -- "$AUDIT_OPT_DIR/apps"
    mock_revoke_lease_during_build=1
    if dispatch_command start "$sha_a" 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    mock_revoke_lease_during_build=0
    test "$(read_lease_field "$AUDIT_RUN_DIR/lease.json" leaseId)" = "$lease_b"
    test ! -f "$AUDIT_OPT_DIR/apps/app.ts"
    rm -f -- "$AUDIT_RUN_DIR/lease.json"

    # --- 5g. Full Run A start + verification of real capabilities, worker smoke, deploy protection, redacted status ---
    : > "$systemctl_log"
    : > "$watchdog_log"
    : > "$runuser_log"
    : > "$curl_urls_log"

    start_a_json=$(SSH_ORIGINAL_COMMAND="start $sha_a 1001 1 $lease_a" dispatch_command)
    node --input-type=module -e '
      const data = JSON.parse(process.argv[1])
      if (data.ok !== true) throw new Error("ok !== true")
      if (data.runId !== "1001" || data.runAttempt !== "1") throw new Error("run metadata mismatch")
      if (data.leaseId !== process.argv[2] || data.sha !== process.argv[3]) throw new Error("lease/sha mismatch")
      if (data.realRouterVerified !== true) throw new Error("realRouterVerified !== true")
      if (data.ports?.gateway !== 8787 || data.ports?.ops !== 18789 || data.ports?.composioBroker !== 28791 || data.ports?.composioControl !== 28792) {
        throw new Error("unexpected ports")
      }
      if (!data.opsToken || !data.composioControlToken) throw new Error("missing tokens")
      if (!/^hachimi-pair-v1:[A-Za-z0-9_-]+$/.test(data.ownerPairingBundle)) throw new Error("invalid pairing bundle")
    ' "$start_a_json" "$lease_a" "$sha_a"

    # Verify /opt/hachimi/deploy/trusted.sh was NOT overwritten
    grep -Fxq 'TRUSTED_DEPLOY' "$AUDIT_OPT_DIR/deploy/trusted.sh"

    # Verify capabilities probe did NOT pass waitForModels=0, and bootstrap + worker-smoke ran (P1-10)
    grep -Fxq "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/api/v2/capabilities?memoryConsolidationV1=1" "$curl_urls_log"
    grep -Fxq "http://127.0.0.1:${AUDIT_GATEWAY_PORT}/api/primary/bootstrap" "$curl_urls_log"
    grep -Fxq 'start hachimi-worker-smoke.service' "$systemctl_log"

    # Verify watchdog armed for Run A and unprivileged builder was used
    grep -Fq -- "--unit=hachimi-audit-watchdog-${lease_a}" "$watchdog_log"
    grep -Fq -- "--on-active=135m" "$watchdog_log"
    grep -Fq -- "--watchdog 1001 1 ${lease_a}" "$watchdog_log"
    grep -Fq -- "-u hachimi-audit-builder" "$runuser_log"

    # Verify gateway.env never sets HACHIMI_ISOLATED and sets desktop=true per marker
    gw_env="$AUDIT_ETC_DIR/gateway/gateway.env"
    test -f "$gw_env"
    if grep -Fq 'HACHIMI_ISOLATED' "$gw_env"; then exit 1; fi
    grep -Fxq 'HACHIMI_PUSH_RELAY_URL=off' "$gw_env"
    grep -Fxq 'HACHIMI_OAUTH_REDIRECT_URI=https://audit-mock.hachimi.invalid/mcp-oauth/callback' "$gw_env"
    grep -Fxq 'HACHIMI_COMPOSIO_BROKER_URL=http://127.0.0.1:28791' "$gw_env"
    grep -Fxq 'HACHIMI_DESKTOP_ENABLED=true' "$gw_env"

    # Status must redact full leaseId (only 8-char leaseIdPrefix) and never leak tokens (P1-6)
    status_a=$(SSH_ORIGINAL_COMMAND="status" dispatch_command)
    grep -Fq '"active":true' <<< "$status_a"
    grep -Fq '"leaseIdPrefix":"aaaaaaaa"' <<< "$status_a"
    if grep -Fq "$lease_a" <<< "$status_a"; then exit 1; fi
    if grep -Eq 'opsToken|composioControlToken|ownerPairingBundle' <<< "$status_a"; then exit 1; fi

    # Overlapping Run B start MUST be refused cleanly without disturbing Run A
    rc=0
    SSH_ORIGINAL_COMMAND="start $sha_b 1002 1 $lease_b" dispatch_command >/dev/null 2>&1 || rc=$?
    test "$rc" -ne 0
    test "$(read_lease_field "$AUDIT_RUN_DIR/lease.json" leaseId)" = "$lease_a"

    # --- 5h. Teardown failure (canonical or dynamic @.service instance) retains lease & watchdog (P1-8, P1-9) ---
    : > "$systemctl_log"
    mock_teardown_stuck_unit='hachimi-gw.service'
    if SSH_ORIGINAL_COMMAND="stop 1001 1 $lease_a" dispatch_command 2>/dev/null; then exit 1; fi
    test -f "$AUDIT_RUN_DIR/lease.json"
    if grep -Fq "stop hachimi-audit-watchdog-${lease_a}.timer" "$systemctl_log"; then exit 1; fi
    mock_teardown_stuck_unit=''

    : > "$systemctl_log"
    mock_teardown_query_err_unit='hachimi-agent.service'
    if SSH_ORIGINAL_COMMAND="stop 1001 1 $lease_a" dispatch_command 2>/dev/null; then exit 1; fi
    test -f "$AUDIT_RUN_DIR/lease.json"
    if grep -Fq "stop hachimi-audit-watchdog-${lease_a}.timer" "$systemctl_log"; then exit 1; fi
    mock_teardown_query_err_unit=''

    : > "$systemctl_log"
    mock_stuck_dynamic_unit='hachimi-tools@1.service'
    if SSH_ORIGINAL_COMMAND="stop 1001 1 $lease_a" dispatch_command 2>/dev/null; then exit 1; fi
    test -f "$AUDIT_RUN_DIR/lease.json"
    if grep -Fq "stop hachimi-audit-watchdog-${lease_a}.timer" "$systemctl_log"; then exit 1; fi
    mock_stuck_dynamic_unit=''

    # --- 5i. Clean stop removes gateway.env + composio-mock.env & enforces socket-before-instance order (P1-5, P1-9) ---
    : > "$systemctl_log"
    stop_a=$(SSH_ORIGINAL_COMMAND="stop 1001 1 $lease_a" dispatch_command)
    grep -Fq '"stopped":true' <<< "$stop_a"
    test ! -f "$AUDIT_RUN_DIR/lease.json"
    test ! -f "$gw_env"
    test ! -f "$AUDIT_RUN_DIR/composio-mock.env"

    sockets_line=$(grep -n '^stop hachimi-tools\.socket hachimi-development\.socket$' "$systemctl_log" | head -n1 | cut -d: -f1)
    instances_line=$(grep -n '^stop hachimi-tools@1\.service hachimi-development@2\.service$' "$systemctl_log" | head -n1 | cut -d: -f1)
    wildcard_line=$(grep -n '^stop hachimi-tools@\*\.service hachimi-development@\*\.service$' "$systemctl_log" | head -n1 | cut -d: -f1)
    watchdog_stop_line=$(grep -n "^stop hachimi-audit-watchdog-${lease_a}\.timer " "$systemctl_log" | head -n1 | cut -d: -f1)
    test -n "$sockets_line"
    test -n "$instances_line"
    test -n "$wildcard_line"
    test -n "$watchdog_stop_line"
    (( sockets_line < instances_line ))
    (( sockets_line < wildcard_line ))

    # --- 5j. Respect --no-desktop topology (desktopEnabled=0 in marker) (P2-14) ---
    printf 'HACHIMI_AUDIT_VM=1\ndesktopEnabled=0\n' > "$AUDIT_MARKER_FILE"
    : > "$systemctl_log"
    SSH_ORIGINAL_COMMAND="start $sha_b 1002 1 $lease_b" dispatch_command >/dev/null
    test "$(read_lease_field "$AUDIT_RUN_DIR/lease.json" leaseId)" = "$lease_b"
    grep -Fxq 'HACHIMI_DESKTOP_ENABLED=false' "$gw_env"
    if grep -Fq 'HACHIMI_WORKBENCH_DESKTOP_VERIFIED' "$gw_env"; then exit 1; fi
    if grep -Fq 'restart hachimi-desktop.service' "$systemctl_log"; then exit 1; fi

    # Delayed stop AND delayed --watchdog from Run A MUST be rejected and NOT disturb Run B
    : > "$systemctl_log"
    if SSH_ORIGINAL_COMMAND="stop 1001 1 $lease_a" dispatch_command 2>/dev/null; then exit 1; fi
    if dispatch_command --watchdog 1001 1 "$lease_a" 2>/dev/null; then exit 1; fi
    test "$(read_lease_field "$AUDIT_RUN_DIR/lease.json" leaseId)" = "$lease_b"
    test ! -s "$systemctl_log"

    # Tunnel with Run A lease rejected; tunnel with Run B lease emits tunnelReady ack (P1-11)
    if SSH_ORIGINAL_COMMAND="tunnel $lease_a" dispatch_command 2>/dev/null; then exit 1; fi
    tunnel_out=$(SSH_ORIGINAL_COMMAND="tunnel $lease_b" dispatch_command)
    grep -Fxq "{\"ok\":true,\"tunnelReady\":true,\"leaseId\":\"${lease_b}\"}" <<< "$tunnel_out"

    # Matching local --watchdog for Run B stops Run B cleanly
    dispatch_command --watchdog 1002 1 "$lease_b" >/dev/null
    test ! -f "$AUDIT_RUN_DIR/lease.json"
    test ! -f "$gw_env"
    test ! -f "$AUDIT_RUN_DIR/composio-mock.env"

    # Idempotent stop when already stopped returns 0
    already=$(SSH_ORIGINAL_COMMAND="stop 1002 1 $lease_b" dispatch_command)
    grep -Fq '"alreadyStopped":true' <<< "$already"
)
check_ci_audit_helper

printf '%s\n' 'Audit VM infrastructure checks passed'
