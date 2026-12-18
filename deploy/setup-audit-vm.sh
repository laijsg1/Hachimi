#!/usr/bin/env bash
set -euo pipefail

AUDIT_SSH_USER='hachimi-ci-audit'
AUDIT_BUILD_USER='hachimi-audit-builder'
AUDIT_HELPER_PATH='/usr/local/libexec/hachimi-ci-audit'
AUDIT_SSHD_DROPIN='/etc/ssh/sshd_config.d/90-hachimi-ci-audit.conf'
AUDIT_SUDOERS_DROPIN='/etc/sudoers.d/hachimi-ci-audit'
AUDIT_MARKER_FILE='/etc/hachimi/audit-vm.marker'
AUDIT_GATEWAY_DB='/var/lib/hachimi/gateway/hachimi.sqlite'
AUDIT_RUN_DIR='/run/hachimi-ci-audit'
AUDIT_BUILD_ROOT='/var/lib/hachimi-audit-build'
AUDIT_ALLOWED_PORTS=(8787 18789 28791 28792)

setup_audit_usage() {
    printf '%s\n' \
        'Usage: sudo deploy/setup-audit-vm.sh --confirm-dedicated-audit-vm --ssh-pubkey <FILE> --public-ip <IP> [--no-desktop]' \
        '       sudo deploy/setup-audit-vm.sh --confirm-dedicated-audit-vm --ssh-pubkey <FILE> --tailscale [--funnel] [--no-desktop]' \
        '       sudo deploy/setup-audit-vm.sh --confirm-dedicated-audit-vm --ssh-pubkey <FILE> <DOMAIN> [--no-desktop]' >&2
}

check_audit_systemd_version() {
    local raw major
    raw=$(systemctl --version 2>/dev/null || true)
    major=$(awk 'NR == 1 { print $2 }' <<< "$raw")
    if [[ ! "$major" =~ ^[0-9]+$ ]] || (( 10#$major < 257 )); then
        printf 'Audit VM requires systemd >= 257 for PrivatePIDs (detected: %s)\n' "${major:-unknown}" >&2
        return 1
    fi
}

check_audit_vm_safety_guard() {
    local marker_file=${1:-$AUDIT_MARKER_FILE}
    local db_file=${2:-$AUDIT_GATEWAY_DB}
    if [[ -e "$db_file" && ! -f "$marker_file" ]]; then
        printf 'Refusing to provision: existing gateway database (%s) found without audit marker (%s). Never run setup-audit-vm.sh on a production VPS.\n' \
            "$db_file" "$marker_file" >&2
        return 1
    fi
}

render_audit_vm_marker() {
    local desktop_enabled=${1:-1}
    if [[ "$desktop_enabled" != 0 && "$desktop_enabled" != 1 ]]; then
        return 2
    fi
    printf 'HACHIMI_AUDIT_VM=1\ndesktopEnabled=%s\n' "$desktop_enabled"
}

render_audit_sshd_config() {
    local permit_open='' port
    for port in "${AUDIT_ALLOWED_PORTS[@]}"; do
        permit_open="${permit_open:+${permit_open} }127.0.0.1:${port}"
    done
    cat <<EOF
Match User ${AUDIT_SSH_USER}
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowAgentForwarding no
    X11Forwarding no
    AllowTcpForwarding local
    AllowStreamLocalForwarding no
    PermitListen none
    PermitTunnel no
    PermitOpen ${permit_open}
EOF
}

render_audit_sudoers() {
    cat <<EOF
Defaults:${AUDIT_SSH_USER} env_keep += "SSH_ORIGINAL_COMMAND SSH_CONNECTION SSH_CLIENT"
${AUDIT_SSH_USER} ALL=(root) NOPASSWD: ${AUDIT_HELPER_PATH} ""
EOF
}

render_audit_authorized_key_line() {
    local raw_key=$1
    local trimmed
    if [[ "$raw_key" == *$'\n'* || "$raw_key" == *$'\r'* ]]; then
        printf 'SSH public key must be a single line\n' >&2
        return 1
    fi
    trimmed=$(printf '%s' "$raw_key" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    if [[ ! "$trimmed" =~ ^(ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|ssh-rsa)[[:space:]]+[A-Za-z0-9+/=]+([[:space:]]+[A-Za-z0-9._@+-]+)?$ ]]; then
        printf 'Invalid SSH public key format (must be bare key without leading options)\n' >&2
        return 1
    fi
    local options='restrict,port-forwarding' port
    for port in "${AUDIT_ALLOWED_PORTS[@]}"; do
        options="${options},permitopen=\"127.0.0.1:${port}\""
    done
    options="${options},command=\"/usr/bin/sudo -n ${AUDIT_HELPER_PATH}\""
    printf '%s %s\n' "$options" "$trimmed"
}

parse_audit_setup_args() {
    audit_confirmed=0
    audit_pubkey_file=''
    audit_include_desktop=1
    audit_vps_args=()
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --confirm-dedicated-audit-vm)
                audit_confirmed=1
                shift
                ;;
            --ssh-pubkey)
                if [[ $# -lt 2 || -z "$2" ]]; then
                    return 2
                fi
                audit_pubkey_file=$2
                shift 2
                ;;
            --no-desktop)
                audit_include_desktop=0
                shift
                ;;
            --desktop)
                audit_include_desktop=1
                shift
                ;;
            *)
                audit_vps_args+=("$1")
                shift
                ;;
        esac
    done
    if (( audit_confirmed != 1 )) || [[ -z "$audit_pubkey_file" || ${#audit_vps_args[@]} -eq 0 ]]; then
        return 2
    fi
    if (( audit_include_desktop == 1 )); then
        audit_vps_args+=(--desktop)
    fi
}

provision_audit_users() {
    if ! id "$AUDIT_SSH_USER" >/dev/null 2>&1; then
        useradd --create-home --shell /bin/bash "$AUDIT_SSH_USER"
    else
        usermod --shell /bin/bash "$AUDIT_SSH_USER"
    fi
    passwd -l "$AUDIT_SSH_USER" >/dev/null 2>&1 || true

    if ! id "$AUDIT_BUILD_USER" >/dev/null 2>&1; then
        useradd --system --user-group --create-home --shell /bin/bash "$AUDIT_BUILD_USER"
    else
        usermod --shell /bin/bash "$AUDIT_BUILD_USER"
    fi
    passwd -l "$AUDIT_BUILD_USER" >/dev/null 2>&1 || true
}

install_audit_authorized_keys() {
    local pubkey_file=$1
    local raw_key key_line ssh_home ssh_dir auth_keys tmp_keys
    if [[ ! -r "$pubkey_file" ]]; then
        printf 'Cannot read SSH public key file: %s\n' "$pubkey_file" >&2
        return 1
    fi
    raw_key=$(cat "$pubkey_file")
    key_line=$(render_audit_authorized_key_line "$raw_key")

    ssh_home=$(getent passwd "$AUDIT_SSH_USER" | cut -d: -f6)
    if [[ -z "$ssh_home" || "$ssh_home" == '/' || ! -d "$ssh_home" ]]; then
        printf 'Failed to resolve home directory for %s\n' "$AUDIT_SSH_USER" >&2
        return 1
    fi
    ssh_dir="${ssh_home}/.ssh"
    auth_keys="${ssh_dir}/authorized_keys"
    install -d -o "$AUDIT_SSH_USER" -g "$AUDIT_SSH_USER" -m 0700 -- "$ssh_dir"
    tmp_keys=$(
        umask 077
        mktemp "${ssh_dir}/authorized_keys.XXXXXX"
    )
    printf '%s\n' "$key_line" > "$tmp_keys"
    chown "$AUDIT_SSH_USER:$AUDIT_SSH_USER" "$tmp_keys"
    chmod 0600 "$tmp_keys"
    mv -f -- "$tmp_keys" "$auth_keys"
}

install_audit_sudoers() {
    local tmp_sudoers
    tmp_sudoers=$(
        umask 077
        mktemp /tmp/hachimi-ci-audit-sudoers.XXXXXX
    )
    trap 'rm -f -- "${tmp_sudoers:-}"' RETURN
    render_audit_sudoers > "$tmp_sudoers"
    chmod 0440 "$tmp_sudoers"
    visudo -cf "$tmp_sudoers" >/dev/null
    install -o root -g root -m 0440 "$tmp_sudoers" "$AUDIT_SUDOERS_DROPIN"
    rm -f -- "$tmp_sudoers"
    trap - RETURN
}

install_audit_sshd_config() {
    local tmp_sshd
    tmp_sshd=$(
        umask 022
        mktemp /tmp/hachimi-ci-audit-sshd.XXXXXX
    )
    trap 'rm -f -- "${tmp_sshd:-}"' RETURN
    render_audit_sshd_config > "$tmp_sshd"
    install -d -o root -g root -m 0755 /etc/ssh/sshd_config.d
    install -o root -g root -m 0644 "$tmp_sshd" "$AUDIT_SSHD_DROPIN"
    rm -f -- "$tmp_sshd"
    trap - RETURN
    sshd -t
    if systemctl is-active --quiet ssh.service 2>/dev/null; then
        systemctl reload ssh.service
    elif systemctl is-active --quiet sshd.service 2>/dev/null; then
        systemctl reload sshd.service
    fi
}

install_audit_vm_marker() {
    local marker_file=$1 desktop_enabled=$2
    local tmp_marker
    install -d -o root -g root -m 0755 "$(dirname -- "$marker_file")"
    tmp_marker=$(
        umask 022
        mktemp "${marker_file}.XXXXXX"
    )
    trap 'rm -f -- "${tmp_marker:-}"' RETURN
    render_audit_vm_marker "$desktop_enabled" > "$tmp_marker"
    chown root:root "$tmp_marker"
    chmod 0644 "$tmp_marker"
    mv -f -- "$tmp_marker" "$marker_file"
    trap - RETURN
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin

if [[ $EUID != 0 ]] || ! parse_audit_setup_args "$@"; then
    setup_audit_usage
    exit 2
fi

check_audit_systemd_version
check_audit_vm_safety_guard "$AUDIT_MARKER_FILE" "$AUDIT_GATEWAY_DB"

source_dir=$(cd -- "$(dirname -- "$0")/.." && pwd)
if [[ ! -r "$audit_pubkey_file" ]]; then
    printf 'SSH public key file not readable: %s\n' "$audit_pubkey_file" >&2
    exit 2
fi
render_audit_authorized_key_line "$(cat "$audit_pubkey_file")" >/dev/null

# 1. Provision canonical VPS stack via deploy/setup-vps.sh
HACHIMI_SKIP_POST_SMOKE=1 bash "$source_dir/deploy/setup-vps.sh" "${audit_vps_args[@]}"

# 2. Disable updater units so candidate code never runs via updater on reboot
systemctl disable --now hachimi-updater.socket hachimi-updater.service hachimi-updater-recover.service >/dev/null 2>&1 || true

# 3. Record root-owned dedicated audit VM marker & topology
install_audit_vm_marker "$AUDIT_MARKER_FILE" "$audit_include_desktop"

# 4. Provision restricted SSH user and unprivileged builder account
provision_audit_users
install_audit_authorized_keys "$audit_pubkey_file"

# 5. Prepare root-owned helper OUTSIDE /opt/hachimi/deploy and root-owned build parent dirs
install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g root -m 0755 "$source_dir/deploy/ci-audit-vm-helper.sh" "$AUDIT_HELPER_PATH"
install -d -o root -g root -m 0700 "$AUDIT_RUN_DIR"
install -d -o root -g root -m 0755 "$AUDIT_BUILD_ROOT"
install -d -o root -g root -m 0755 "$AUDIT_BUILD_ROOT/runs"

# 6. Install hardened audit Composio Mock unit
install -o root -g root -m 0644 \
    "$source_dir/deploy/systemd/hachimi-audit-composio-mock.service" \
    /etc/systemd/system/hachimi-audit-composio-mock.service
systemctl daemon-reload

# 7. Install hardened SSH drop-in and minimal sudoers drop-in
install_audit_sudoers
install_audit_sshd_config

# 8. Leave audit services stopped and ready for CI lease starts
"$AUDIT_HELPER_PATH" force-stop >/dev/null || true

printf '%s\n' \
    'Dedicated Hachimi Audit VM provisioned.' \
    "Audit marker: ${AUDIT_MARKER_FILE} (desktopEnabled=${audit_include_desktop})" \
    "Helper installed at: ${AUDIT_HELPER_PATH}" \
    "SSH user: ${AUDIT_SSH_USER} (key-only, forced command, loopback-only PermitOpen)" \
    "Builder user: ${AUDIT_BUILD_USER}" \
    'Next step: sign in independent agy credentials for hachimi-agent / hachimi-router (see docs/AUDIT_VM_SETUP.md).'
