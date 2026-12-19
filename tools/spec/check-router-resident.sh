#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

root=$(cd "$(dirname "$0")/../.." && pwd -P)
spec="$root/docs/spec"
java_bin=$(command -v "${JAVA:-java}") || { echo 'Java 17 is required' >&2; exit 1; }
jar=${TLA2TOOLS_JAR:-"$HOME/.local/share/tla2tools/tla2tools.jar"}
jar=$(cd "$(dirname "$jar")" && pwd -P)/$(basename "$jar")
expected=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
digest() {
  local hash
  if command -v sha256sum >/dev/null; then
    hash=$(sha256sum < "$1") || return 1
  else
    hash=$(shasum -a 256 < "$1") || return 1
  fi
  printf '%s' "${hash%% *}"
}
[[ $(digest "$jar") == "$expected" ]] || { echo 'tla2tools.jar SHA256 mismatch' >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
work=$(cd "$work" && pwd -P)
cp "$spec"/RouterResident{.tla,_*.cfg} "$work/"
cd "$work"

check() {
  local cfg=$1 output=$2 status=0
  mkdir -p "$output-meta"
  local args=(-workers 1 -seed 1 -fp 0 -metadir "$output-meta" -config "$cfg" RouterResident.tla)
  local TIMEFORMAT='Wall time (s): %3R'
  { time "$java_bin" -Xmx512m -XX:+UseParallelGC -cp "$jar" "$root/tools/spec/LocalTLC.java" "${args[@]}" > "$output.raw" 2>&1; } 2> "$output.time" || status=$?
  {
    printf 'Config: %s\nJAR SHA256: %s\n' "$cfg" "$expected"
    printf 'Spec SHA256: %s\nConfig SHA256: %s\n' "$(digest RouterResident.tla)" "$(digest "$cfg")"
    printf 'Command: java -Xmx512m -XX:+UseParallelGC -cp <jar> LocalTLC.java'
    printf ' %s' "${args[@]}"
    printf '\nTLC exit: %d\n\n' "$status"
    cat "$output.time"
    # Keep every TLC line (including the full state trace), retain elapsed
    # durations, and remove local paths, wall-clock timestamps and PID.
    sed -E \
      -e 's|^(Parsing file )(.*/)|\1|' \
      -e 's|\[pid: [0-9]+\]|[pid: <pid>]|g' \
      -e 's/[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}/<timestamp>/g' \
      "$output.raw"
  } > "$output.out"
  if [[ $output == current ]]; then
    # 12 is TLC's safety violation exit, distinct from a parser/tool error.
    if [[ $status != 12 ]] || ! awk '
      BEGIN { split("Initial FireIdle BeginCompact Arrive Prepare WatchOrVerifyCompact FinishStop", wanted) }
      /^Error: Invariant NoSpuriousDiscard is violated\.$/ { violation++; next }
      /^Error: The behavior up to this point is:$/ { trace++; next }
      /^Error:/ { unexpected++ }
      /^State [0-9]+: </ {
        step++
        if ($3 != "<" wanted[step]) unexpected++
      }
      END { exit !(violation == 1 && trace == 1 && !unexpected && step == 7) }
    ' "$output.raw"; then
      cat "$output.out" >&2
      return 1
    fi
  elif [[ -n ${3:-} ]]; then
    if [[ $status != 12 ]] || ! grep -Fxq "Error: Invariant $3 is violated." "$output.raw"; then
      cat "$output.out" >&2
      return 1
    fi
  else
    if [[ $status != 0 ]] || grep -q '^Error:' "$output.raw" ||
       ! grep -Fxq 'Model checking completed. No error has been found.' "$output.raw" ||
       ! grep -Eq '^Checking .*temporal properties for the complete state space' "$output.raw" ||
       ! grep -Eq '^[0-9]+ states generated, [0-9]+ distinct states found, 0 states left on queue\.$' "$output.raw"; then
      cat "$output.out" >&2
      return 1
    fi
  fi
  printf '%s (TLC exit %d)\n' "$cfg" "$status"
  grep -E '^([0-9]+ states generated,|The depth of|Finished in|Wall time)' "$output.out"
}

check RouterResident_Current.cfg current
check RouterResident_Naive_SelfForgetLeak.cfg naive_selfforgetleak SelfForgetRetires
check RouterResident_Naive_SelfForgetMasksExternal.cfg naive_selfforgetmasksexternal NoOutputAfterExternalForget
check RouterResident_Naive_LostAmbientExposure.cfg naive_lostambientexposure NoStaleAmbientExposure
check RouterResident_Naive_LostTopRadarExposure.cfg naive_losttopradarexposure NoStaleAmbientExposure
check RouterResident_Naive_ChatNonPrivacyInvalidates.cfg naive_chatnonprivacyinvalidates NoSpuriousChatRadarDiscard
check RouterResident_Naive_LostCancelledExposure.cfg naive_lostcancelledexposure NoStaleArchivalExposure
check RouterResident_Naive_LostEventExposure.cfg naive_losteventexposure NoStaleArchivalExposure
check RouterResident_Naive_ClockCollision.cfg naive_clockcollision NoClockCollisionLeak
for cfg in RouterResident_Fixed*.cfg; do
  name=${cfg#RouterResident_}
  output=$(printf '%s' "${name%.cfg}" | tr '[:upper:]' '[:lower:]')
  check "$cfg" "$output"
done
mkdir -p "$spec/results"
cp ./*.out "$spec/results/"
