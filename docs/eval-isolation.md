# Evaluation Holdout Isolation Specification

This document defines the full-entry holdout isolation architecture, sandboxing rules, and operational boundaries for Hachimi evaluations.

## 1. Threat Model & Core Guarantees

Blind development agents (`HACHIMI_BLIND_DEV_AGENT=1`) and external code-review runners must not inspect, enumerate, or leak holdout evaluation data, raw staging data, or private run outputs.

Protected paths:
- Worktree holdout datasets: `<worktree>/tools/evals/datasets/holdout`
- Access logs: `<worktree>/tools/evals/datasets/holdout-access.log`, `<worktree>/tools/evals/holdout-access.log`, and `<evalDir>/holdout-access.log`
- Local eval inner holdout and raw staging directories: `<evalDir>/inner-holdout` and `<evalDir>/raw-staging` (for both `~/.hachimi-evals` and custom `HACHIMI_EVAL_DIR`)
- Eval run outputs during external review (`--codex-review`): `<evalDir>/runs`

## 2. Application-Layer Entry Guard (`tools/evals/src/core/holdout-isolation.ts`)

Every dataset and fixture loader enforces `assertDatasetPathAllowedForSplit(split, rawPath, options?)`:

1. **Zero-FS Pre-Rejection (Step 1)**:
   - When `isBlindDevAgentEnv(env)` (`env.HACHIMI_BLIND_DEV_AGENT === '1'`) and `split === 'holdout'`, immediately throw `HOLDOUT_ISOLATION_VIOLATION` before any `lstat`, `realpath`, or `readdir` call — even if a custom path contains no sensitive segment names.
2. **Dual Raw + Canonical Path Validation (Step 2)**:
   - Checks exact path segments (never naive `.includes('holdout')`, so synthetic paths such as `holdout-isolation-test-*` work cleanly) on both `rawPath` and `canonicalizePath(rawPath)`.
   - `canonicalizePath` performs a strict `ENOENT`-only ancestor walk (`EACCES`, `ELOOP`, and dangling symlinks throw).
   - `raw-staging` (segment or `<evalDir>/raw-staging`) throws `RAW_STAGING_DATASET_FORBIDDEN` for **all** splits.
   - `datasets/holdout`, exact segment `holdout`, or `inner-holdout`:
     - Blind mode (`HACHIMI_BLIND_DEV_AGENT=1`): throws `HOLDOUT_ISOLATION_VIOLATION`.
     - Non-blind mode with `split !== 'holdout'`: throws `HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT`.
     - Non-blind mode with `split === 'holdout'` (and not `raw-staging`): **explicitly allowed** for authorized CI gate checks.
3. **Covered Entry Points**:
   - `tools/evals/src/core/dataset.ts` (`resolveDatasetLocation`, `loadDataset`, `checkDatasets`)
   - `tools/evals/src/core/l1-check.ts` (all 6 L1 files + `{ skipHoldout }` discriminated union)
   - `tools/evals/src/core/l1-suite-registry.ts` (`loadL1Units`)
   - `tools/evals/src/adapters/hachimi/public-fixture.ts` (`publicCorpus`)
   - `tools/evals/src/adapters/hachimi/bandit.ts` and `routing-adapter.ts` (lazy guarded `loadModelMenuFixture()` replacing static JSON imports)
   - `tools/evals/src/check-boundaries.ts` (dependency-cruiser targets narrowed to `['apps', 'packages', 'tools/evals/src']`)
   - `tools/evals/run.sh` (pre-`revision.sh` isolation gate supporting `--split x` / `--split=x` / `--dataset-dir x` / `--dataset-dir=x`, rejecting duplicate/conflicting flags and forbidden paths including `HACHIMI_EVAL_LOCAL_DIR` with exit code `2`)

## 3. OS-Level Sandbox Wrapper (`tools/evals/blind-exec.sh`)

`tools/evals/blind-exec.sh` wraps commands or external Codex reviews with OS-level enforcement and sets `HACHIMI_BLIND_DEV_AGENT=1` and `HACHIMI_BLIND_SANDBOX_ACTIVE=1`:

- **Worktree & Path Resolution**:
  - Enumerates all worktrees via NUL-delimited `git worktree list --porcelain -z` (fails closed with exit `126` on error).
  - Canonicalizes all protected paths using Node `canonicalizePath` (strict `ENOENT`-only ancestor walk; fails closed with exit `126` on `EACCES`/`ELOOP`/dangling symlinks).
  - Passes SBPL `-D KEY=VALUE` parameters via Bash arrays (no `eval` or string concatenation), safely handling spaces and special characters.
- **Startup Capability Probe**:
  - Before launching the payload, executes a probe with a real `deny` rule verifying both execution and denial enforcement; fails closed with exit `126` if sandboxing is unavailable or nested.
- **Platform Enforcement**:
  - **macOS (`sandbox-exec`)**: Denies `file-read* file-write*` on all protected holdout/staging/access-log paths (plus `runs/` in `--codex-review`).
  - **Linux (`bwrap`)**: Overlays `--tmpfs` over protected directories and `--ro-bind /dev/null` over `holdout-access.log`.
- **Minimal-Write `--codex-review` Mode**:
  - Creates an isolated `PRIVATE_TMP` (cleaned up on `EXIT`) and `PRIVATE_CODEX_HOME="$PRIVATE_TMP/codex-home"` containing only `auth.json` (if present) and a minimal `config.toml` (no MCP servers, no hooks, no memories).
  - Enforces `(deny file-write*)` by default in macOS SBPL, allowing writes **only** to `(subpath (param "PRIVATE_TMP"))`, `/dev/null`, `/dev/tty`, and `/dev/dtracehelper` (never real `$CODEX_HOME`, real `$TMPDIR`, `/private/tmp`, or the `-o` parent directory).
  - Runs `codex exec --dangerously-bypass-approvals-and-sandbox --ephemeral --disable memories --disable plugins --disable apps -o "$PRIVATE_TMP/out.md"` under a sanitized `env -i` environment.
  - After exit, the trusted parent shell validates `-o <out>` (non-symlink regular file, outside all protected holdout/`runs/` paths and `PRIVATE_TMP`) and atomically delivers the output.

## 4. Honest Operational Boundaries & Triage Decisions

1. **Outbound Network Proxy Triage**:
   - Host environments that route OpenAI/Google API traffic through a local HTTP/SOCKS proxy (e.g., `127.0.0.1:7897`) require outbound localhost/network connectivity during `--codex-review`. Therefore, SBPL does **not** block outbound network access; exfiltration and persistence risk is controlled through isolated `PRIVATE_CODEX_HOME` (zero MCP servers, hooks, or memories), minimal `env -i` whitelisting, and strict `PRIVATE_TMP`-only filesystem write isolation.
2. **macOS Seatbelt Non-Nesting Rule (Codex Judge)**:
   - macOS Seatbelt does not permit nesting `sandbox-exec` inside an outer `deny` profile (`exit 71`). Consequently, `blind-exec.sh` fails closed (`exit 126`) if invoked inside an existing sandbox.
   - Live model evaluations that spawn an inner Codex Judge Seatbelt sandbox (`product-chat-dream-judge.ts`) must run non-nested on macOS with `HACHIMI_BLIND_DEV_AGENT=1 pnpm eval:run --split dev ...` so the Judge's own Seatbelt sandbox applies cleanly.
3. **Git History & External Clones**:
   - OS sandboxing blocks working-tree and local eval-storage paths across all registered git worktrees and `~/.hachimi-evals` / `$HACHIMI_EVAL_DIR`. It does **not** scrub historical git objects if holdout artifacts were ever committed to git history, nor can it discover unrelated external clones outside known worktrees and eval directories.
