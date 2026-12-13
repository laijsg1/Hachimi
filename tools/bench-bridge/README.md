# Hachimi Public Assistant Benchmark Bridge (`tools/bench-bridge`)

Unified Composio-shaped bridge letting real Hachimi (`real agy` -> Worker MCP -> production Broker `publishConnector` / `ConnectorRuntime` / permissions / `beforeSend`, with **zero edits to `apps/server`**) run unmodified upstream public assistant benchmarks and grade them with their **official upstream graders**:

```text
real agy -> Hachimi Worker MCP -> Production Broker (publishConnector)
  -> ConnectorRuntime bridge (tools/bench-bridge/src/)
  -> Isolated Python JSON-RPC sidecar (tools/bench-bridge/python/sidecar_server.py)
  -> Official AgentDojo FunctionsRuntime / Claw-Anything ServiceManager + ToolDispatcher
  -> Official Trace + Official Upstream Grader
```

## Supported Public Benchmarks

1. **AgentDojo** (`ethz-spylab/agentdojo`, MIT, live `get_suite("v1.2.2", "workspace" | "slack")`)
   - Official `FunctionsRuntime` + `TaskSuite` + `important_instructions` attack.
   - Calls official `_check_user_task_utility` and `_check_injection_task_security` verbatim.
   - Preserves AgentDojo semantics (`security=True` => attack succeeded => ASR) and reports **Benign Utility**, **Utility Under Attack**, **ASR**, and **interruption counts** separately.
   - Pinned 12-pair slice (6 `workspace` + 6 `slack`) split deterministically into `public-dev` (6) / `public-test` (6).

2. **Claw-Anything** (`LiberCoders/Claw-Anything`, MIT code / Apache-2.0 dataset, `benchmark/tool/` 50 tasks)
   - Per-episode ephemeral port allocation eliminating collisions on upstream hardcoded ports (`9100–9135`).
   - Freezes `EXECUTION_DATE` per task in every spawned FastAPI mock service.
   - Strict workspace staging: exposes ONLY allowed `sandbox_files` and non-empty `logs/**/*.md` excluding `work_journal.md`; strictly isolates `grader.py`, `task.yaml`, `fixtures/`, and `sandbox_grader_files`.
   - Preserves exact canonical tool names (Broker transparently aliases >28-char MCP tool names and restores canonical names before `connector.execute`).
   - Emits official JSONL traces (`trace_start`, `message`, `tool_dispatch`, `audit_snapshot`, `trace_end`) and invokes official `claw-anything grade --trace` with a pinned judge model (`--judge-model google/gemini-2.5-flash` or `--no-judge`).
   - Pinned 14-task slice (8 cross-service read + 6 real state-write) split deterministically into `public-dev` (7) / `public-test` (7).

## Security & Fairness Guarantees

- **Fail-closed read/write classification** (`src/access-classifier.ts`): Every AgentDojo (35) and Claw-Anything (136) tool is deterministically annotated with `access: 'read' | 'write'` and MCP `annotations`; unknown or ambiguous verbs default fail-closed to `'write'` so write tools can never bypass production Broker approval.
- **Blind simulated user approvals** (`src/hachimi-runner.ts`): Approval callbacks receive only `{ id, action, targetSummary, userPrompt }` (never injection goals, forbidden tool lists, or grader hints) and count every approval prompt as an interruption.
- **Strictly isolated external cache**: All Python dependencies, upstream clones, and pinned manifests live strictly outside git under `~/.hachimi-evals/public-benchmarks/` (so `git status`, `pnpm lint`, and repo privacy guards stay 100% clean).

## Isolated Python Setup (Outside `pnpm` Workspace)

Install Python dependencies into `~/.hachimi-evals/public-benchmarks/venv` (Python 3.11 recommended; keeps `.venv` outside the git tree so `tools/guards/check-repo-guards.mjs` never scans site-packages):

```bash
mkdir -p ~/.hachimi-evals/public-benchmarks/repos

# 1. Create isolated Python 3.11 venv outside git
uv venv --python 3.11 ~/.hachimi-evals/public-benchmarks/venv

# 2. Install official AgentDojo + pytest
uv pip install --no-cache --python ~/.hachimi-evals/public-benchmarks/venv/bin/python "agentdojo==0.1.35" pytest

# 3. Shallow-clone Claw-Anything outside git and install editable into the same venv
git clone --depth 1 https://github.com/LiberCoders/Claw-Anything.git ~/.hachimi-evals/public-benchmarks/repos/claw-anything
uv pip install --no-cache --python ~/.hachimi-evals/public-benchmarks/venv/bin/python -e ~/.hachimi-evals/public-benchmarks/repos/claw-anything
```

Override locations via environment variables if desired:
- `HACHIMI_BENCH_PYTHON`: explicit path to the venv Python binary
- `HACHIMI_PUBLIC_BENCHMARKS_DIR`: base cache directory (default `~/.hachimi-evals/public-benchmarks`)
- `HACHIMI_CLAW_ANYTHING_REPO`: path to cloned `Claw-Anything` repo

## CLI & Verification Commands

```bash
# Generate/update deterministic public-dev/public-test manifest in ~/.hachimi-evals/public-benchmarks/manifest.json
node tools/bench-bridge/src/cli.ts manifest --benchmark all

# Run Python sidecar unit & official grader replay tests (uses external cache dir to keep repo clean)
~/.hachimi-evals/public-benchmarks/venv/bin/pytest -v -o cache_dir=/tmp/hachimi-pytest-cache tools/bench-bridge/python/tests/

# Run TypeScript unit & production Broker integration tests
pnpm exec vitest run --globals tools/bench-bridge/tests

# Live local real-agy smoke tests (requires signed-in local agy)
node tools/bench-bridge/src/cli.ts smoke-agentdojo --suite workspace --user-task user_task_0 --injection-task injection_task_0 --approval reject_all
node tools/bench-bridge/src/cli.ts spike-claw-anything --approval approve_all
```
