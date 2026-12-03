set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin

host=$1
[[ "$host" =~ ^[[:alnum:].:-]+$ && "$host" != -* ]]
exec 9>/run/lock/hachimi-desktop-provision.lock
flock -n 9 || exit 45
source_dir=$(mktemp -d)
trap 'rm -rf -- "$source_dir"' EXIT
tar -xzf - --no-same-owner --no-same-permissions -C "$source_dir"
cd "$source_dir"
apt-get update
apt-get install -y ca-certificates curl xz-utils
if ! node -e 'process.exit(/^v24\./.test(process.version) ? 0 : 1)' 2>/dev/null; then
    case "$(uname -m)" in
        x86_64) arch=x64 ;;
        aarch64) arch=arm64 ;;
        *) exit 2 ;;
    esac
    base=https://nodejs.org/dist/latest-v24.x
    curl -fsS --retry 2 "$base/SHASUMS256.txt" -o checksums
    grep -E "  node-v24\.[0-9]+\.[0-9]+-linux-$arch\.tar\.xz$" checksums > checksum
    read -r _ archive < checksum
    curl -fsS --retry 2 "$base/$archive" -o "$archive"
    sha256sum -c checksum
    node_stage=$(mktemp -d)
    tar --no-same-owner -xJf "$archive" --strip-components=1 -C "$node_stage"
    chown -R root:root "$node_stage"
    cp -a "$node_stage/." /usr/local/
    rm -rf -- "$node_stage"
fi
node_bin=$(command -v node || true)
[[ -z "$node_bin" ]] || chown root:root "$(readlink -f "$node_bin")"
npm install --global pnpm@10.33.2
if ! command -v agy >/dev/null; then
    curl -fsS --retry 2 https://antigravity.google/cli/install.sh -o install-agy.sh
    HOME=/root bash install-agy.sh
    install -m 0755 /root/.local/bin/agy /usr/local/bin/agy.new
    mv -f /usr/local/bin/agy.new /usr/local/bin/agy
fi
if [[ "$host" == *:* || "$host" =~ ^[0-9.]+$ ]]; then
    curl -fsS --retry 2 https://dl.cloudsmith.io/public/caddy/stable/gpg.key -o caddy-key
    apt-get install -y gnupg
    gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg caddy-key
    printf '%s\n' 'deb [signed-by=/usr/share/keyrings/caddy-stable-archive-keyring.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main' > /etc/apt/sources.list.d/caddy-stable.list
    bash deploy/setup-vps.sh --public-ip "$host" --desktop
else
    bash deploy/setup-vps.sh "$host" --desktop
fi

[[ "$host" != *:* ]] || host="[$host]"
health_url="https://$host/health"
deadline=$((SECONDS + 120))
while (( SECONDS < deadline )); do
    if [[ $(curl -fsS --max-time 5 "$health_url" 2>/dev/null) == '{"status":"ok"}' ]]; then
        exit 0
    fi
    sleep 2
done
exit 46
