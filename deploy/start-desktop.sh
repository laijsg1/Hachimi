#!/usr/bin/env bash
set -euo pipefail

umask 077
export DISPLAY=:1
export XAUTHORITY="${RUNTIME_DIRECTORY:?}/Xauthority"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"

if command -v Xtigervnc >/dev/null; then
    vnc=Xtigervnc
    vnc_extra=(-FrameRate 24 -CompareFB 1)
else
    vnc=Xvnc
    vnc_extra=()
fi
"$vnc" "$DISPLAY" -localhost -interface 127.0.0.1 -rfbport 5901 -SecurityTypes None \
    -auth "$XAUTHORITY" -nolisten tcp -AlwaysShared -geometry 1280x800 -depth 24 "${vnc_extra[@]}" &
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
    --window-size=1280,800 --window-position=0,0 --no-first-run --no-default-browser-check about:blank &
chrome_pid=$!
timeout 20s bash -c 'until curl -q -fsS --noproxy "*" --max-time 1 http://127.0.0.1:9222/json/version >/dev/null 2>&1; do sleep 0.2; done'
"${HACHIMI_PLAYWRIGHT_MCP:-playwright-mcp}" --host 127.0.0.1 --port "${HACHIMI_PLAYWRIGHT_MCP_PORT:-9223}" \
    --cdp-endpoint http://127.0.0.1:9222 &
mcp_pid=$!
wait -n "$vnc_pid" "$wm_pid" "$chrome_pid" "$mcp_pid" || true
exit 1
