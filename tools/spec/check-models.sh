# Shared TLC runner. Publish artifacts only after the entire matrix passes.
export LC_ALL=C
prepare_model() {
  model=$1
  prefix=$2
  root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
  spec="$root/docs/spec"
  java_bin=$(command -v "${JAVA:-java}")
  jar=${TLA2TOOLS_JAR:-"$HOME/.local/share/tla2tools/tla2tools.jar"}
  jar=$(cd "$(dirname "$jar")" && pwd -P)/$(basename "$jar")
  expected=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
  [[ $(model_digest "$jar") == "$expected" ]] || { echo 'tla2tools.jar SHA256 mismatch' >&2; exit 1; }
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  cp "$spec/$model.tla" "$spec/${model}_"*.cfg "$work/"
  cd "$work"
}

model_digest() {
  if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d ' ' -f 1
}

check_negative() { check_model "$1" "$2"; }
check_fixed() { for name do check_model "$name" '' || return 1; done; }

check_model() {
  local name=$1 violation=$2 cfg="${model}_$1.cfg" status=0
  local heap=${model_heap:-512m}
  local output="${prefix}_$(echo "$name" | tr '[:upper:]' '[:lower:]').out"
  local args=(-workers 1 -seed 1 -fp 0)
  if [[ ${final_liveness:-0} == 1 ]]; then args+=(-lncheck final); fi
  args+=(-metadir states -config "$cfg" "$model.tla")
  local TIMEFORMAT='Wall time (s): %3R'
  { time "$java_bin" "-Xmx$heap" -XX:+UseParallelGC -cp "$jar" "$root/tools/spec/LocalTLC.java" "${args[@]}" > raw 2>&1; } 2> elapsed || status=$?
  {
    printf 'Config: %s\nJAR SHA256: %s\nSpec SHA256: %s\nConfig SHA256: %s\n' \
      "$cfg" "$expected" "$(model_digest "$model.tla")" "$(model_digest "$cfg")"
    printf 'Command: java -Xmx%s -XX:+UseParallelGC -cp <jar> LocalTLC.java' "$heap"
    printf ' %s' "${args[@]}"
    printf '\nTLC exit: %d\n' "$status"
    cat elapsed
    sed -E -e 's|^(Parsing file )(.*/)|\1|' -e 's|\[pid: [0-9]+\]|[pid: <pid>]|g' \
      -e 's/[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}/<timestamp>/g' \
      -e 's|states/[0-9]{2}(-[0-9]{2}){5}|states/<timestamp>|g' raw
  } > "$output"
  local valid=0
  if [[ -n "$violation" ]]; then
    if [[ $status == 12 ]] && awk -v expected="Error: Invariant $violation is violated." '
      $0 == expected { count++; next }
      /^Error: The behavior up to this point is:$/ { trace++; next }
      /^Error:/ { unexpected++ }
      END { exit !(count == 1 && trace == 1 && !unexpected) }
    ' raw; then valid=1; fi
  elif [[ $status == 0 ]] && ! grep -q '^Error:' raw &&
    grep -Fxq 'Model checking completed. No error has been found.' raw &&
    grep -Eq '^Checking .*temporal properties for the complete state space' raw &&
    grep -Eq '^[0-9]+ states generated, [0-9]+ distinct states found, 0 states left on queue\.$' raw; then
    valid=1
  fi
  if [[ $valid != 1 ]]; then cat "$output" >&2; return 1; fi
  echo "$cfg (exit $status)"
  grep -E '^([0-9]+ states generated,|Wall time)' "$output"
}

finish_model() {
  local configs=("${model}_"*.cfg) outputs=("${prefix}_"*.out)
  [[ ${#configs[@]} == ${#outputs[@]} ]] || { echo 'Unchecked TLC configuration' >&2; return 1; }
  mkdir -p "$spec/results"
  cp "${outputs[@]}" "$spec/results/"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  for suite in router-resident cloud-desktop cdp-direct worker-session-cache; do
    bash "$(dirname "$0")/check-$suite.sh"
  done
fi
