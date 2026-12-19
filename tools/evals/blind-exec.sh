#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

mode="exec"
dry_run=0
out_file=""
cmd_args=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --codex-review)
      mode="codex-review"
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    -o|--output)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "blind-exec: missing argument for $1" >&2
        exit 2
      fi
      if [[ -n "$out_file" ]]; then
        echo "blind-exec: duplicate -o/--output option" >&2
        exit 2
      fi
      out_file="$2"
      shift 2
      ;;
    -o=*|--output=*)
      val="${1#*=}"
      if [[ -z "$val" ]]; then
        echo "blind-exec: missing argument for ${1%%=*}" >&2
        exit 2
      fi
      if [[ -n "$out_file" ]]; then
        echo "blind-exec: duplicate -o/--output option" >&2
        exit 2
      fi
      out_file="$val"
      shift
      ;;
    --)
      shift
      cmd_args+=("$@")
      break
      ;;
    -*)
      if [[ "$mode" == "exec" && ${#cmd_args[@]} -gt 0 ]]; then
        cmd_args+=("$@")
        break
      fi
      echo "blind-exec: unknown option: $1" >&2
      exit 2
      ;;
    *)
      if [[ "$mode" == "exec" ]]; then
        cmd_args+=("$@")
        break
      fi
      cmd_args+=("$1")
      shift
      ;;
  esac
done

if [[ "$mode" == "exec" && -n "$out_file" ]]; then
  echo "blind-exec: -o/--output is only supported with --codex-review" >&2
  exit 2
fi

if [[ ${#cmd_args[@]} -eq 0 ]]; then
  echo "blind-exec: missing command or --codex-review prompt" >&2
  exit 2
fi

real_home="${HOME:?HOME must be set}"
real_eval_dir="${HACHIMI_EVAL_DIR:-$real_home/.hachimi-evals}"
real_codex_home="${CODEX_HOME:-$real_home/.codex}"

private_tmp_raw="$(mktemp -d)"
cleanup() {
  rm -rf "$private_tmp_raw"
}
trap cleanup EXIT

canonicalize_nul() {
  node --input-type=module -e '
import { lstat, realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

async function canonicalizePath(rawPath) {
  if (!rawPath) throw new Error("empty path");
  const resolved = resolve(rawPath);
  let ancestor = resolved;
  for (;;) {
    try {
      await lstat(ancestor);
      break;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  const canonicalAncestor = await realpath(ancestor);
  return resolve(canonicalAncestor, relative(ancestor, resolved));
}

const results = [];
for (const p of process.argv.slice(1)) {
  results.push(await canonicalizePath(p));
}
process.stdout.write(results.join("\0") + (results.length ? "\0" : ""));
' "$@"
}

if ! canonicalize_nul "$private_tmp_raw" > "$private_tmp_raw/priv.z"; then
  echo "blind-exec: failed to canonicalize PRIVATE_TMP (failing closed)" >&2
  exit 126
fi
IFS= read -r -d '' PRIVATE_TMP < "$private_tmp_raw/priv.z" || true
if [[ -z "$PRIVATE_TMP" ]]; then
  echo "blind-exec: empty canonical PRIVATE_TMP (failing closed)" >&2
  exit 126
fi

mkdir -p "$PRIVATE_TMP/tmp" "$PRIVATE_TMP/home" "$PRIVATE_TMP/codex-home"
chmod 700 "$PRIVATE_TMP" "$PRIVATE_TMP/tmp" "$PRIVATE_TMP/home" "$PRIVATE_TMP/codex-home"

if ! git -C "$script_dir" worktree list --porcelain -z > "$PRIVATE_TMP/worktrees.z"; then
  echo "blind-exec: failed to enumerate git worktrees (failing closed)" >&2
  exit 126
fi

worktree_roots=()
while IFS= read -r -d '' line; do
  if [[ "$line" == worktree\ * ]]; then
    worktree_roots+=("${line#worktree }")
  fi
done < "$PRIVATE_TMP/worktrees.z"

if [[ ${#worktree_roots[@]} -eq 0 ]]; then
  echo "blind-exec: zero git worktrees discovered (failing closed)" >&2
  exit 126
fi

eval_roots=("$real_home/.hachimi-evals")
if [[ "$real_eval_dir" != "$real_home/.hachimi-evals" ]]; then
  eval_roots+=("$real_eval_dir")
fi

raw_deny_dirs=()
raw_deny_files=()

for wt in "${worktree_roots[@]}"; do
  raw_deny_dirs+=("$wt/tools/evals/datasets/holdout")
  raw_deny_files+=("$wt/tools/evals/datasets/holdout-access.log")
  raw_deny_files+=("$wt/tools/evals/holdout-access.log")
done

for ed in "${eval_roots[@]}"; do
  raw_deny_dirs+=("$ed/inner-holdout")
  raw_deny_dirs+=("$ed/raw-staging")
  raw_deny_files+=("$ed/holdout-access.log")
  if [[ "$mode" == "codex-review" ]]; then
    raw_deny_dirs+=("$ed/runs")
  fi
done

if ! canonicalize_nul "${raw_deny_dirs[@]}" > "$PRIVATE_TMP/deny_dirs.z"; then
  echo "blind-exec: failed to canonicalize protected directories (failing closed)" >&2
  exit 126
fi
if ! canonicalize_nul "${raw_deny_files[@]}" > "$PRIVATE_TMP/deny_files.z"; then
  echo "blind-exec: failed to canonicalize protected files (failing closed)" >&2
  exit 126
fi

deny_dirs=()
while IFS= read -r -d '' p; do
  duplicate=0
  for existing in "${deny_dirs[@]+"${deny_dirs[@]}"}"; do
    if [[ "$existing" == "$p" ]]; then
      duplicate=1
      break
    fi
  done
  if [[ "$duplicate" -eq 0 ]]; then
    deny_dirs+=("$p")
  fi
done < "$PRIVATE_TMP/deny_dirs.z"

deny_files=()
while IFS= read -r -d '' p; do
  duplicate=0
  for existing in "${deny_files[@]+"${deny_files[@]}"}"; do
    if [[ "$existing" == "$p" ]]; then
      duplicate=1
      break
    fi
  done
  if [[ "$duplicate" -eq 0 ]]; then
    deny_files+=("$p")
  fi
done < "$PRIVATE_TMP/deny_files.z"

validate_output_path() {
  local target="$1"
  if [[ -L "$target" ]]; then
    echo "blind-exec: output path must not be a symlink: $target" >&2
    return 1
  fi
  if [[ -e "$target" && ! -f "$target" ]]; then
    echo "blind-exec: output path must be a regular file: $target" >&2
    return 1
  fi
  local parent_dir
  parent_dir="$(dirname "$target")"
  if [[ ! -d "$parent_dir" ]]; then
    echo "blind-exec: output parent directory does not exist: $parent_dir" >&2
    return 1
  fi
  if [[ -L "$parent_dir" && "$parent_dir" != "/tmp" && "$parent_dir" != "/var" ]]; then
    local resolved_check
    resolved_check="$(canonicalize_nul "$parent_dir" | tr -d '\0' || true)"
    if [[ -z "$resolved_check" ]]; then
      echo "blind-exec: failed to resolve output parent directory" >&2
      return 1
    fi
  fi

  node --input-type=module -e '
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

const foldCase = process.platform === "darwin" ? (value) => value.toLowerCase() : (value) => value;

function isWithin(candidate, dir) {
  const rel = relative(foldCase(resolve(dir)), foldCase(resolve(candidate)));
  return rel === "" || (!isAbsolute(rel) && !rel.startsWith(".." + sep) && rel !== "..");
}

function hasProtectedSegment(p) {
  const segs = p.split(/[/\\]+/u).filter(Boolean).map(foldCase);
  if (segs.includes("raw-staging") || segs.includes("inner-holdout") || segs.includes("holdout") || segs.includes("runs")) {
    return true;
  }
  if (segs.includes("holdout-access.log")) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === "datasets" && segs[i + 1] === "holdout") return true;
  }
  return false;
}

const [targetRaw, privateTmp, ...protectedList] = process.argv.slice(1);
const parentRaw = dirname(targetRaw);
const parentInfo = await stat(parentRaw);
if (!parentInfo.isDirectory()) throw new Error("output parent is not a directory");
const canonParent = await realpath(parentRaw);
const canonTarget = resolve(canonParent, basename(targetRaw));
try {
  const targetInfo = await lstat(targetRaw);
  if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
    throw new Error("output path must be a regular file and not a symlink");
  }
} catch (error) {
  if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
    throw error;
  }
}

if (hasProtectedSegment(targetRaw) || hasProtectedSegment(canonParent) || hasProtectedSegment(canonTarget)) {
  throw new Error("output path cannot target protected holdout/runs paths: " + targetRaw);
}
if (isWithin(canonTarget, privateTmp) || isWithin(canonParent, privateTmp)) {
  throw new Error("output path cannot target internal PRIVATE_TMP");
}
for (const p of protectedList) {
  if (isWithin(canonParent, p) || isWithin(canonTarget, p)) {
    throw new Error("output path falls inside protected path: " + p);
  }
}
' "$target" "$PRIVATE_TMP" "${deny_dirs[@]}" "${deny_files[@]}"
}

if [[ "$mode" == "codex-review" && -n "$out_file" ]]; then
  if ! validate_output_path "$out_file"; then
    exit 2
  fi
fi

if [[ "$mode" == "codex-review" ]]; then
  if [[ -f "$real_codex_home/auth.json" && ! -L "$real_codex_home/auth.json" ]]; then
    cp "$real_codex_home/auth.json" "$PRIVATE_TMP/codex-home/auth.json"
    chmod 600 "$PRIVATE_TMP/codex-home/auth.json"
  fi
  cat > "$PRIVATE_TMP/codex-home/config.toml" <<'TOML'
# Isolated blind-exec review config: no MCP servers, no hooks, no memories.
[features]
memories = false
TOML
  chmod 600 "$PRIVATE_TMP/codex-home/config.toml"
fi

platform="$(uname -s)"
sbpl_file="$PRIVATE_TMP/profile.sb"
sandbox_args=()

if [[ "$platform" == "Darwin" ]]; then
  if [[ ! -x /usr/bin/sandbox-exec ]]; then
    echo "blind-exec: /usr/bin/sandbox-exec unavailable (failing closed)" >&2
    exit 126
  fi

  {
    echo "(version 1)"
    echo "(allow default)"
    if [[ "$mode" == "codex-review" ]]; then
      echo "(deny file-write*)"
      echo "(allow file-write*"
      echo '  (subpath (param "PRIVATE_TMP"))'
      echo '  (literal "/dev/null")'
      echo '  (literal "/dev/tty")'
      echo '  (literal "/dev/dtracehelper"))'
    fi
    echo "(deny file-read* file-write*"
    for idx in "${!deny_dirs[@]}"; do
      echo "  (subpath (param \"DENY_DIR_${idx}\"))"
    done
    for idx in "${!deny_files[@]}"; do
      echo "  (literal (param \"DENY_FILE_${idx}\"))"
    done
    echo ")"
  } > "$sbpl_file"

  sandbox_args=(-f "$sbpl_file")
  if [[ "$mode" == "codex-review" ]]; then
    sandbox_args+=(-D "PRIVATE_TMP=$PRIVATE_TMP")
  fi
  for idx in "${!deny_dirs[@]}"; do
    sandbox_args+=(-D "DENY_DIR_${idx}=${deny_dirs[$idx]}")
  done
  for idx in "${!deny_files[@]}"; do
    sandbox_args+=(-D "DENY_FILE_${idx}=${deny_files[$idx]}")
  done
elif [[ "$platform" == "Linux" ]]; then
  if ! command -v bwrap >/dev/null 2>&1; then
    echo "blind-exec: bwrap unavailable on Linux (failing closed)" >&2
    exit 126
  fi
  if [[ "$mode" == "codex-review" ]]; then
    sandbox_args=(--ro-bind / / --dev /dev --proc /proc --bind "$PRIVATE_TMP" "$PRIVATE_TMP")
  else
    sandbox_args=(--dev-bind / / --bind "$PRIVATE_TMP" "$PRIVATE_TMP")
  fi
  for d in "${deny_dirs[@]}"; do
    if [[ -d "$d" ]]; then
      sandbox_args+=(--tmpfs "$d")
    fi
  done
  for f in "${deny_files[@]}"; do
    if [[ -e "$f" ]]; then
      sandbox_args+=(--ro-bind /dev/null "$f")
    fi
  done
else
  echo "blind-exec: unsupported platform '$platform' (failing closed)" >&2
  exit 126
fi

run_capability_probe() {
  local probe_allow="$PRIVATE_TMP/probe-allow"
  local probe_deny="$PRIVATE_TMP/probe-deny"
  printf 'allow\n' > "$probe_allow"
  printf 'secret\n' > "$probe_deny"

  if [[ "$platform" == "Darwin" ]]; then
    local probe_sb="$PRIVATE_TMP/probe.sb"
    cat > "$probe_sb" <<'SBPL'
(version 1)
(allow default)
(deny file-read* (literal (param "PROBE_DENY")))
SBPL
    if ! /usr/bin/sandbox-exec -f "$probe_sb" -D "PROBE_DENY=$probe_deny" \
      /bin/sh -c 'cat "$1" >/dev/null 2>&1 && ! cat "$2" >/dev/null 2>&1' _ "$probe_allow" "$probe_deny"; then
      echo "blind-exec: macOS sandbox-exec capability probe failed (failing closed)" >&2
      exit 126
    fi
  elif [[ "$platform" == "Linux" ]]; then
    if ! bwrap --ro-bind / / --dev /dev --proc /proc --ro-bind /dev/null "$probe_deny" \
      /bin/sh -c 'test -s "$1" && ! test -s "$2"' _ "$probe_allow" "$probe_deny"; then
      echo "blind-exec: Linux bwrap capability probe failed (failing closed)" >&2
      exit 126
    fi
  fi
}

if [[ "$mode" == "codex-review" ]]; then
  prompt="${cmd_args[*]}"
  codex_cmd=(
    codex exec
    --dangerously-bypass-approvals-and-sandbox
    --ephemeral
    -c 'model_reasoning_effort="high"'
    --disable memories
    --disable plugins
    --disable apps
    -o "$PRIVATE_TMP/out.md"
    "$prompt"
  )
  sanitized_env=(
    "PATH=${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"
    "LANG=${LANG:-C.UTF-8}"
    "TERM=${TERM:-xterm-256color}"
    "HOME=$PRIVATE_TMP/home"
    "TMPDIR=$PRIVATE_TMP/tmp"
    "CODEX_HOME=$PRIVATE_TMP/codex-home"
    "HACHIMI_BLIND_DEV_AGENT=1"
    "HACHIMI_BLIND_SANDBOX_ACTIVE=1"
  )
  sanitized_env_names=(
    PATH
    LANG
    TERM
    HOME
    TMPDIR
    CODEX_HOME
    HACHIMI_BLIND_DEV_AGENT
    HACHIMI_BLIND_SANDBOX_ACTIVE
  )
  for var in LC_ALL HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS OPENAI_API_KEY CODEX_API_KEY; do
    if [[ -n "${!var:-}" ]]; then
      sanitized_env+=("$var=${!var}")
      sanitized_env_names+=("$var")
    fi
  done
fi

if [[ "$dry_run" -eq 1 ]]; then
  echo "BLIND_EXEC_MODE=$mode"
  echo "BLIND_EXEC_PLATFORM=$platform"
  echo "HACHIMI_BLIND_DEV_AGENT=1"
  echo "HACHIMI_BLIND_SANDBOX_ACTIVE=1"
  if [[ "$mode" == "codex-review" ]]; then
    echo "PRIVATE_TMP=$PRIVATE_TMP"
    echo "PRIVATE_CODEX_HOME=$PRIVATE_TMP/codex-home"
    echo "SANITIZED_ENV_NAMES=${sanitized_env_names[*]}"
    if [[ -n "$out_file" ]]; then
      echo "OUT_FILE=$out_file"
    fi
  fi
  for idx in "${!deny_dirs[@]}"; do
    echo "DENY_DIR_${idx}=${deny_dirs[$idx]}"
  done
  for idx in "${!deny_files[@]}"; do
    echo "DENY_FILE_${idx}=${deny_files[$idx]}"
  done
  if [[ "$platform" == "Darwin" ]]; then
    echo "--- SBPL ---"
    cat "$sbpl_file"
    echo "--- END SBPL ---"
  else
    printf 'BWRAP_ARGS='
    printf '%q ' "${sandbox_args[@]}"
    echo
  fi
  if [[ "$mode" == "codex-review" ]]; then
    printf 'COMMAND='
    printf '%q ' "${codex_cmd[@]}"
    echo
  else
    printf 'COMMAND='
    printf '%q ' "${cmd_args[@]}"
    echo
  fi
  exit 0
fi

run_capability_probe

if [[ "$mode" == "exec" ]]; then
  export HACHIMI_BLIND_DEV_AGENT=1
  export HACHIMI_BLIND_SANDBOX_ACTIVE=1
  if [[ "$platform" == "Darwin" ]]; then
    exec /usr/bin/sandbox-exec "${sandbox_args[@]}" "${cmd_args[@]}"
  else
    exec bwrap "${sandbox_args[@]}" -- "${cmd_args[@]}"
  fi
fi

if ! command -v codex >/dev/null 2>&1; then
  echo "blind-exec: codex CLI not found" >&2
  exit 127
fi

if [[ "$platform" == "Darwin" ]]; then
  /usr/bin/sandbox-exec "${sandbox_args[@]}" env -i "${sanitized_env[@]}" "${codex_cmd[@]}"
else
  bwrap "${sandbox_args[@]}" -- env -i "${sanitized_env[@]}" "${codex_cmd[@]}"
fi

if [[ -n "$out_file" ]]; then
  if ! validate_output_path "$out_file"; then
    exit 2
  fi
  node --input-type=module -e '
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { lstat, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

const [src, dest] = process.argv.slice(1);
let fd;
let payload;
try {
  fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW);
  const srcStat = fstatSync(fd);
  if (!srcStat.isFile()) {
    throw new Error("refusing non-regular codex output source");
  }
  payload = readFileSync(fd);
} finally {
  if (fd !== undefined) {
    closeSync(fd);
  }
}

try {
  const info = await lstat(dest);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("refusing non-regular or symlink output destination");
  }
} catch (error) {
  if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
    throw error;
  }
}

const temp = join(dirname(dest), ".blind-exec-out-" + randomUUID());
try {
  await writeFile(temp, payload, { mode: 0o600, flag: "wx" });
  await rename(temp, dest);
} finally {
  await rm(temp, { force: true });
}
' "$PRIVATE_TMP/out.md" "$out_file"
fi
