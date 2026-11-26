#!/usr/bin/env bash
set -euo pipefail

umask 077
export DISPLAY=:1
export XAUTHORITY="${RUNTIME_DIRECTORY:?}/Xauthority"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"

if command -v Xtigervnc >/dev/null; then
    vnc=Xtigervnc
else
    vnc=Xvnc
fi
"$vnc" "$DISPLAY" -localhost -interface 127.0.0.1 -rfbport 5901 -SecurityTypes None \
    -auth "$XAUTHORITY" -nolisten tcp -AlwaysShared -geometry 1280x800 -depth 24 &
vnc_pid=$!

for ((attempt = 0; attempt < 100; attempt++)); do
    kill -0 "$vnc_pid"
    if xdpyinfo >/dev/null 2>&1; then
        break
    fi
    sleep 0.2
done
xdpyinfo >/dev/null
openbox &
wm_pid=$!
"${HACHIMI_CHROME:-google-chrome-stable}" --user-data-dir="$HOME/chrome" \
    --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
    --no-first-run --no-default-browser-check about:blank &
chrome_pid=$!
wait -n "$vnc_pid" "$wm_pid" "$chrome_pid" || true
exit 1
