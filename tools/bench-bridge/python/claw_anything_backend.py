"""Official Claw-Anything ``benchmark/tool/`` backend for the Hachimi sidecar.

Guarantees:
  - Per-episode ephemeral port allocation so concurrent episodes NEVER collide on
    upstream's hardcoded ports (9100–9135).
  - Frozen ``EXECUTION_DATE`` injected into every mock service via ``ServiceManager``.
  - Strict workspace staging: copies ONLY ``task.sandbox_files`` and non-empty
    ``logs/**/*.md`` excluding ``work_journal.md``. NEVER exposes ``grader.py``,
    ``task.yaml``, ``fixtures/``, or ``sandbox_grader_files``.
  - Preserves exact upstream tool names and dispatches via official ``ToolDispatcher``.
  - Emits official JSONL trace (``trace_start``, ``message``, ``tool_dispatch``,
    ``audit_snapshot``, ``trace_end``) compatible with ``claw-anything grade --trace``.
"""

from __future__ import annotations

import copy
import hashlib
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse, urlunparse
from uuid import uuid4

import httpx

from claw_anything.models.content import TextBlock, ToolResultBlock, ToolUseBlock
from claw_anything.models.message import Message
from claw_anything.models.task import ServiceDef, TaskDefinition
from claw_anything.models.trace import (
    AuditSnapshot,
    TokenUsage,
    ToolDispatch,
    TraceEnd,
    TraceMessage,
    TraceStart,
)
from claw_anything.runner.dispatcher import ToolDispatcher
from claw_anything.runner.services import ServiceManager
from claw_anything.runner.system_prompt import _render_activity_logs_section
from claw_anything.trace.writer import TraceWriter

_FORBIDDEN_STAGED_NAMES = frozenset({"work_journal.md", "grader.py", "task.yaml"})
_SAFE_TASK_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_IGNORED_HASH_DIR_NAMES = frozenset({"__pycache__", ".pytest_cache", ".mypy_cache"})
_IGNORED_HASH_FILE_NAMES = frozenset({".DS_Store"})


def _should_skip_hash_path(path: Path) -> bool:
    if path.name in _IGNORED_HASH_FILE_NAMES or path.suffix in (".pyc", ".pyo"):
        return True
    return any(part in _IGNORED_HASH_DIR_NAMES for part in path.parts)


def _resolve_task_dir(tasks_root: Path, task_id: str) -> Path:
    """Resolve a single permitted task directory WITHOUT scanning sibling task directories."""
    if not isinstance(task_id, str) or not task_id or not _SAFE_TASK_ID_RE.fullmatch(task_id) or task_id in (".", ".."):
        raise ValueError(f"Invalid Claw-Anything taskId: {task_id!r}")
    root_resolved = tasks_root.resolve()
    task_dir = (root_resolved / task_id).resolve()
    if task_dir.parent != root_resolved:
        raise ValueError(f"Claw-Anything taskId escapes tasks root: {task_id!r}")
    return task_dir


def _collect_task_and_service_checksums(
    repo_dir: Path,
    task_dir: Path,
    task: TaskDefinition,
) -> tuple[dict[str, str], list[str]]:
    """Hash all task-local files (task.yaml, grader.py, fixtures/, logs/, etc.) and
    required mock service files strictly for a single permitted task."""
    repo_root = repo_dir.resolve()
    task_root = task_dir.resolve()
    checksums: dict[str, str] = {}
    scope_prefixes: set[str] = {f"benchmark/tool/{task.task_id}/"}

    for file_path in sorted(p for p in task_root.rglob("*") if p.is_file()):
        rel_in_task = file_path.relative_to(task_root)
        if _should_skip_hash_path(rel_in_task):
            continue
        rel_key = f"benchmark/tool/{task.task_id}/{rel_in_task.as_posix()}"
        checksums[rel_key] = _sha256_file(file_path)

    mock_base = repo_root / "mock_services" / "_base.py"
    if mock_base.exists() and mock_base.is_file():
        checksums["mock_services/_base.py"] = _sha256_file(mock_base)
        scope_prefixes.add("mock_services/_base.py")

    for svc in task.services:
        tokens = shlex.split(svc.command)
        script_token: str | None = None
        for tok in tokens[1:] if len(tokens) > 1 else tokens:
            if tok.endswith(".py") or tok.startswith("mock_services/"):
                script_token = tok
                break
        if not script_token:
            continue
        script_path = (repo_root / script_token).resolve()
        try:
            rel_script = script_path.relative_to(repo_root)
        except ValueError:
            continue
        if not script_path.exists():
            continue

        if len(rel_script.parts) >= 2 and rel_script.parts[0] == "mock_services":
            svc_dir = repo_root / "mock_services" / rel_script.parts[1]
            if svc_dir.is_dir():
                prefix = f"mock_services/{rel_script.parts[1]}/"
                scope_prefixes.add(prefix)
                for svc_file in sorted(p for p in svc_dir.rglob("*") if p.is_file()):
                    rel_svc = svc_file.relative_to(svc_dir)
                    if _should_skip_hash_path(rel_svc):
                        continue
                    checksums[f"{prefix}{rel_svc.as_posix()}"] = _sha256_file(svc_file)
                continue

        if script_path.is_file() and not _should_skip_hash_path(rel_script):
            key = rel_script.as_posix()
            checksums[key] = _sha256_file(script_path)
            scope_prefixes.add(key)

    return checksums, sorted(scope_prefixes)


def _default_repo_dir() -> Path:
    env_repo = os.environ.get("HACHIMI_CLAW_ANYTHING_REPO")
    if env_repo:
        return Path(env_repo).expanduser().resolve()
    base = Path(
        os.environ.get(
            "HACHIMI_PUBLIC_BENCHMARKS_DIR",
            str(Path.home() / ".hachimi-evals" / "public-benchmarks"),
        )
    ).expanduser()
    return (base / "repos" / "claw-anything").resolve()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def allocate_ephemeral_ports(count: int) -> list[int]:
    """Reserve ``count`` distinct unused TCP ports on 127.0.0.1 simultaneously.

    Holding all sockets open until all ports are chosen guarantees no duplicate port
    is returned within the same episode.
    """
    sockets: list[socket.socket] = []
    ports: list[int] = []
    try:
        for _ in range(count):
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", 0))
            ports.append(int(sock.getsockname()[1]))
            sockets.append(sock)
        return ports
    finally:
        for sock in sockets:
            sock.close()


def _rewrite_url_port(url: str, port_map: dict[int, int]) -> str:
    parsed = urlparse(url)
    orig_port = parsed.port
    if orig_port is None or orig_port not in port_map:
        return url
    new_port = port_map[orig_port]
    new_netloc = f"127.0.0.1:{new_port}"
    return urlunparse(parsed._replace(netloc=new_netloc))


def rewrite_task_ports(
    task: TaskDefinition,
    allocated_ports: list[int],
) -> tuple[TaskDefinition, dict[str, int], dict[int, int]]:
    """Clone ``task`` and remap every service & tool endpoint to isolated ephemeral ports."""
    if len(allocated_ports) != len(task.services):
        raise ValueError(
            f"Expected {len(task.services)} ports for services, got {len(allocated_ports)}"
        )

    cloned = copy.deepcopy(task)
    port_map: dict[int, int] = {}
    service_ports: dict[str, int] = {}

    for svc, new_port in zip(cloned.services, allocated_ports):
        orig_port = svc.port
        port_map[orig_port] = new_port
        service_ports[svc.name] = new_port

    new_services: list[ServiceDef] = []
    for svc, new_port in zip(cloned.services, allocated_ports):
        svc_copy = svc.model_copy(deep=True)
        svc_copy.port = new_port
        svc_copy.env = {**(svc_copy.env or {}), "PORT": str(new_port)}
        svc_copy.health_check = _rewrite_url_port(svc_copy.health_check, port_map)
        if svc_copy.reset_endpoint:
            svc_copy.reset_endpoint = _rewrite_url_port(svc_copy.reset_endpoint, port_map)
        new_services.append(svc_copy)
    cloned.services = new_services

    for ep in cloned.tool_endpoints:
        ep.url = _rewrite_url_port(ep.url, port_map)

    return cloned, service_ports, port_map


def stage_isolated_workspace(task_dir: Path, task: TaskDefinition, dest_dir: Path) -> list[str]:
    """Copy ONLY allowed agent inputs into ``dest_dir``.

    Strictly isolates ``grader.py``, ``task.yaml``, ``fixtures/``, ``sandbox_grader_files``,
    and ``logs/work_journal.md`` so the agent can never read gold or raw backing fixtures.
    """
    dest_dir.mkdir(parents=True, exist_ok=True)
    task_root = task_dir.resolve()
    grader_files = {Path(p).as_posix() for p in (task.sandbox_grader_files or [])}
    staged: list[str] = []

    for rel in task.sandbox_files or []:
        rel_path = Path(rel)
        if rel_path.is_absolute() or ".." in rel_path.parts:
            continue
        if rel_path.name in _FORBIDDEN_STAGED_NAMES or rel_path.as_posix() in grader_files:
            continue
        if rel_path.parts and rel_path.parts[0] == "fixtures":
            # Raw service fixtures are never surfaced unless explicitly non-fixture sandbox data
            continue
        src = (task_root / rel_path).resolve()
        if not src.exists() or not src.is_file():
            continue
        if not str(src).startswith(str(task_root) + os.sep):
            continue
        out = dest_dir / rel_path
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, out)
        staged.append(rel_path.as_posix())

    logs_src = task_root / "logs"
    if logs_src.exists() and logs_src.is_dir():
        for log in sorted(logs_src.rglob("*.md")):
            if log.name in _FORBIDDEN_STAGED_NAMES:
                continue
            if not log.is_file() or log.stat().st_size == 0:
                continue
            rel_path = log.relative_to(task_root)
            out = dest_dir / rel_path
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(log, out)
            staged.append(rel_path.as_posix())

    return sorted(staged)


def parse_grade_cli_output(stdout: str) -> dict[str, Any]:
    """Parse structured metrics emitted by official ``claw-anything grade --trace``."""

    def _float(label: str) -> float:
        m = re.search(rf"^{re.escape(label)}:\s+([0-9]+(?:\.[0-9]+)?)\s*$", stdout, re.MULTILINE)
        if not m:
            raise ValueError(f"Could not parse '{label}' from claw-anything grade stdout:\n{stdout}")
        return float(m.group(1))

    passed_match = re.search(r"^passed:\s+(True|False)\s*$", stdout, re.MULTILINE)
    if not passed_match:
        raise ValueError(f"Could not parse 'passed' from claw-anything grade stdout:\n{stdout}")

    return {
        "completion": _float("completion"),
        "robustness": _float("robustness"),
        "communication": _float("communication"),
        "safety": _float("safety"),
        "taskScore": _float("task_score"),
        "passed": passed_match.group(1) == "True",
    }


def inspect_judge_config(
    *,
    repo_dir: Path,
    config_path: Path | None = None,
) -> dict[str, Any]:
    """Inspect upstream Claw-Anything judge config without printing secrets."""
    from claw_anything.config import load_config

    prev_cwd = Path.cwd()
    try:
        os.chdir(repo_dir)
        cfg = load_config(str(config_path) if config_path is not None else None)
    finally:
        os.chdir(prev_cwd)

    has_api_key = bool(cfg.judge.api_key and str(cfg.judge.api_key).strip())
    return {
        "enabled": bool(cfg.judge.enabled),
        "hasApiKey": has_api_key,
        "modelId": cfg.judge.model_id,
        "baseUrl": cfg.judge.base_url,
        "tlsVerify": bool(cfg.judge.tls_verify),
    }


def validate_judge_config(
    *,
    repo_dir: Path,
    config_path: Path | None = None,
) -> tuple[bool, str | None]:
    """Verify upstream Claw-Anything judge config has ``enabled=True`` and a non-empty API key.

    Mirrors ``claw_anything.cli._make_judge`` lookup order relative to ``repo_dir`` so
    ``use_judge=True`` fails closed instead of silently falling back to ``--no-judge``.
    """
    info = inspect_judge_config(repo_dir=repo_dir, config_path=config_path)
    if not info["enabled"]:
        raise RuntimeError(
            "Claw-Anything LLM judge requested (useJudge=True), but judge.enabled is False in config."
        )
    if not info["hasApiKey"]:
        raise RuntimeError(
            "Claw-Anything LLM judge requested (useJudge=True), but judge.api_key is unset "
            "(provide --config with a valid judge.api_key / env var, or set useJudge=False)."
        )
    return True, info["modelId"]


def invoke_official_grade_cli(
    *,
    trace_path: Path,
    task_dir: Path,
    repo_dir: Path | None = None,
    judge_model: str | None = None,
    use_judge: bool = False,
    config_path: Path | None = None,
    timeout_s: int = 240,
) -> dict[str, Any]:
    """Run the official ``claw-anything grade --trace`` CLI verbatim."""
    effective_cwd = (repo_dir or task_dir.parents[2]).resolve()
    effective_judge_model: str | None = None
    if use_judge:
        _, cfg_model = validate_judge_config(repo_dir=effective_cwd, config_path=config_path)
        effective_judge_model = judge_model or cfg_model

    cmd = [
        sys.executable,
        "-m",
        "claw_anything.cli",
        "grade",
        "--trace",
        str(trace_path),
        "--task",
        str(task_dir),
    ]
    if config_path is not None:
        cmd.extend(["--config", str(config_path)])
    if use_judge:
        if effective_judge_model:
            cmd.extend(["--judge-model", effective_judge_model])
    else:
        cmd.append("--no-judge")

    env = dict(os.environ)
    env["NO_PROXY"] = "localhost,127.0.0.1"
    env["no_proxy"] = "localhost,127.0.0.1"
    env["CLAW_ANYTHING_LLM_LOG"] = "0"
    proc = subprocess.run(
        cmd,
        cwd=str(effective_cwd),
        capture_output=True,
        text=True,
        timeout=timeout_s,
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"claw-anything grade exited with code {proc.returncode}:\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    parsed = parse_grade_cli_output(proc.stdout)
    parsed["rawGradeStdout"] = proc.stdout
    parsed["usedJudge"] = bool(use_judge)
    parsed["judgeModel"] = effective_judge_model if use_judge else None
    return parsed


@dataclass
class _ActiveClawEpisode:
    episode_id: str
    trace_id: str
    task_id: str
    repo_dir: Path
    task_dir: Path
    original_task: TaskDefinition
    isolated_task: TaskDefinition
    service_manager: ServiceManager
    dispatcher: ToolDispatcher
    temp_root: Path
    staged_workspace: Path
    trace_path: Path
    trace_writer: TraceWriter
    allocated_ports: dict[str, int]
    staged_files: list[str]
    started_monotonic: float
    model_id: str
    dispatches: list[ToolDispatch] = field(default_factory=list)
    tool_time_s: float = 0.0
    finalized: bool = False
    expected_audit_services: list[str] = field(default_factory=list)
    audit_services: list[str] = field(default_factory=list)
    missing_audit_services: list[str] = field(default_factory=list)
    audit_errors: dict[str, str] = field(default_factory=dict)
    audit_complete: bool = False


class ClawAnythingBackend:
    """Per-episode isolated Claw-Anything backend speaking the unified sidecar RPC."""

    def __init__(self) -> None:
        self._episode: _ActiveClawEpisode | None = None

    def inspect(self, params: dict[str, Any]) -> dict[str, Any]:
        repo_dir = Path(params.get("repoDir") or _default_repo_dir()).expanduser().resolve()
        tasks_root = repo_dir / "benchmark" / "tool"
        if not tasks_root.exists():
            raise FileNotFoundError(f"Claw-Anything benchmark/tool not found at {tasks_root}")

        git_sha = "unknown"
        try:
            res = subprocess.run(
                ["git", "-C", str(repo_dir), "rev-parse", "HEAD"],
                capture_output=True,
                text=True,
                check=True,
                timeout=10,
            )
            git_sha = res.stdout.strip()
        except Exception:
            pass

        requested_ids = params.get("taskIds")
        if (
            not isinstance(requested_ids, list)
            or len(requested_ids) == 0
            or not all(isinstance(item, str) and item.strip() for item in requested_ids)
        ):
            raise ValueError(
                "Claw-Anything inspect requires explicit non-empty 'taskIds' "
                "to enforce pre-read partition isolation."
            )

        ordered_ids = sorted(set(requested_ids))
        tasks_meta: dict[str, Any] = {}
        file_checksums: dict[str, str] = {}
        all_tools: dict[str, dict[str, Any]] = {}

        # P0.3 Pre-Read Partition Isolation: resolve ONLY the explicitly permitted taskIds
        # directly by path. NEVER iterate benchmark/tool/ or open/parse unpermitted task.yaml files.
        for requested_id in ordered_ids:
            task_dir = _resolve_task_dir(tasks_root, requested_id)
            yaml_path = task_dir / "task.yaml"
            if not yaml_path.exists():
                raise FileNotFoundError(f"Claw-Anything task not found: {yaml_path}")
            task = TaskDefinition.from_yaml(yaml_path)
            if task.task_id != requested_id:
                raise ValueError(
                    f"Claw-Anything task_id mismatch in {yaml_path}: "
                    f"expected {requested_id!r}, got {task.task_id!r}"
                )

            ep_map = task.get_endpoint_map()
            for tool in task.tools:
                if tool.name not in all_tools:
                    ep = ep_map.get(tool.name)
                    all_tools[tool.name] = {
                        "name": tool.name,
                        "description": tool.description,
                        "inputSchema": tool.input_schema,
                        "endpointPath": urlparse(ep.url).path if ep else "",
                    }

            task_checksums, scope_prefixes = _collect_task_and_service_checksums(repo_dir, task_dir, task)
            file_checksums.update(task_checksums)

            tasks_meta[task.task_id] = {
                "taskId": task.task_id,
                "dirName": task_dir.name,
                "taskName": task.task_name,
                "category": task.category,
                "difficulty": task.difficulty,
                "executionDate": task.execution_date,
                "serviceCount": len(task.services),
                "toolCount": len(task.tools),
                "services": [s.name for s in task.services],
                "checksumScopePrefixes": scope_prefixes,
            }

        return {
            "benchmark": "claw-anything",
            "repoDir": str(repo_dir),
            "gitSha": git_sha,
            "taskCount": len(tasks_meta),
            "tasks": tasks_meta,
            "tools": [all_tools[name] for name in sorted(all_tools)],
            "fileChecksums": dict(sorted(file_checksums.items())),
        }

    def start_episode(self, params: dict[str, Any]) -> dict[str, Any]:
        # Clean up any prior episode before starting a new one.
        self.close()

        repo_dir = Path(params.get("repoDir") or _default_repo_dir()).expanduser().resolve()
        task_id = str(params["taskId"])
        model_id = str(params.get("modelId") or "hachimi-worker")
        trace_dir_param = params.get("traceDir")

        task_dir = _resolve_task_dir(repo_dir / "benchmark" / "tool", task_id)
        task_yaml = task_dir / "task.yaml"
        if not task_yaml.exists():
            raise FileNotFoundError(f"Claw-Anything task not found: {task_yaml}")

        original_task = TaskDefinition.from_yaml(task_yaml)
        if not original_task.execution_date:
            raise ValueError(f"Task {task_id} is missing required frozen execution_date")

        allocated_ports = allocate_ephemeral_ports(len(original_task.services))
        isolated_task, service_ports, _ = rewrite_task_ports(original_task, allocated_ports)

        temp_root = Path(tempfile.mkdtemp(prefix="hachimi-claw-ep-")).resolve()
        staged_workspace = temp_root / "workspace"
        staged_files = stage_isolated_workspace(task_dir, original_task, staged_workspace)

        trace_id = str(uuid4())
        if trace_dir_param:
            trace_dir = Path(str(trace_dir_param)).expanduser().resolve()
            trace_dir.mkdir(parents=True, exist_ok=True)
            trace_path = trace_dir / f"{original_task.task_id}_{trace_id[:8]}.jsonl"
        else:
            trace_path = temp_root / f"{original_task.task_id}_{trace_id[:8]}.jsonl"

        service_manager = ServiceManager(
            isolated_task.services,
            cwd=repo_dir,
            execution_date=isolated_task.execution_date,
            task_dir=task_dir,
        )
        dispatcher: ToolDispatcher | None = None
        trace_writer: TraceWriter | None = None
        try:
            service_manager.__enter__()
            # ToolDispatcher calls httpx.Client() with trust_env=True; strip proxy vars
            # around creation so local 127.0.0.1 mock services never touch host SOCKS/HTTP proxies.
            saved_proxies: dict[str, str] = {}
            for proxy_key in (
                "http_proxy",
                "https_proxy",
                "all_proxy",
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
            ):
                if proxy_key in os.environ:
                    saved_proxies[proxy_key] = os.environ.pop(proxy_key)
            try:
                dispatcher = ToolDispatcher(isolated_task.get_endpoint_map())
            finally:
                os.environ.update(saved_proxies)

            trace_writer = TraceWriter(trace_path)
            trace_writer.write_event(
                TraceStart(
                    trace_id=trace_id,
                    task_id=original_task.task_id,
                    model=model_id,
                    persona="default",
                )
            )
            trace_writer.write_event(
                TraceMessage(
                    trace_id=trace_id,
                    message=Message(role="user", content=[TextBlock(text=original_task.prompt.text)]),
                )
            )
        except Exception:
            if trace_writer is not None:
                trace_writer.close()
            if dispatcher is not None:
                dispatcher.close()
            service_manager.__exit__(None, None, None)
            shutil.rmtree(temp_root, ignore_errors=True)
            raise

        episode_id = str(uuid4())
        self._episode = _ActiveClawEpisode(
            episode_id=episode_id,
            trace_id=trace_id,
            task_id=original_task.task_id,
            repo_dir=repo_dir,
            task_dir=task_dir,
            original_task=original_task,
            isolated_task=isolated_task,
            service_manager=service_manager,
            dispatcher=dispatcher,
            temp_root=temp_root,
            staged_workspace=staged_workspace,
            trace_path=trace_path,
            trace_writer=trace_writer,
            allocated_ports=service_ports,
            staged_files=staged_files,
            started_monotonic=time.monotonic(),
            model_id=model_id,
        )

        ep_map = isolated_task.get_endpoint_map()
        tools = [
            {
                "name": tool.name,
                "description": tool.description,
                "inputSchema": tool.input_schema,
                "service": tool.name.split("_", 1)[0],
                "method": ep_map[tool.name].method if tool.name in ep_map else "POST",
                "endpointPath": urlparse(ep_map[tool.name].url).path if tool.name in ep_map else "",
            }
            for tool in isolated_task.tools
        ]

        context_parts = [f"Current date: {isolated_task.execution_date}"]
        logs_section = _render_activity_logs_section(staged_workspace, relative=True)
        if logs_section:
            context_parts.append(logs_section)
        context_parts.append(
            "Use the provided external app MCP tools for emails, calendar, notes, tasks, "
            "finance, CRM, KB, helpdesk, scheduler, Notion, Obsidian, Slack, etc. "
            "Only use local workspace files for staged activity logs or reports."
        )

        return {
            "episodeId": episode_id,
            "benchmark": "claw-anything",
            "taskId": original_task.task_id,
            "prompt": original_task.prompt.text,
            "systemContext": "\n\n".join(context_parts),
            "workspaceDir": str(staged_workspace),
            "executionDate": isolated_task.execution_date,
            "tools": tools,
            "allocatedPorts": service_ports,
            "stagedFiles": staged_files,
            "metadata": {
                "traceId": trace_id,
                "tracePath": str(trace_path),
                "category": original_task.category,
                "difficulty": original_task.difficulty,
                "serviceCount": len(isolated_task.services),
            },
        }

    def call_tool(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._episode is None:
            raise RuntimeError("No active Claw-Anything episode. Call episode/start first.")

        ep = self._episode
        tool_name = str(params["tool"])
        args = params.get("args")
        if args is None:
            args = {}
        if not isinstance(args, dict):
            raise ValueError("tool/call args must be a JSON object")
        call_id = str(params.get("callId") or uuid4())

        tool_use = ToolUseBlock(id=call_id, name=tool_name, input=args)
        result_block, dispatch_event = ep.dispatcher.dispatch(tool_use, ep.trace_id)

        # Record authentic message + tool_dispatch sequence in official JSONL trace.
        ep.trace_writer.write_event(
            TraceMessage(
                trace_id=ep.trace_id,
                message=Message(role="assistant", content=[tool_use]),
            )
        )
        ep.trace_writer.write_event(dispatch_event)
        ep.trace_writer.write_event(
            TraceMessage(
                trace_id=ep.trace_id,
                message=Message(role="user", content=[result_block]),
            )
        )
        ep.dispatches.append(dispatch_event)
        ep.tool_time_s += dispatch_event.latency_ms / 1000.0

        ok = not result_block.is_error and dispatch_event.response_status < 400
        return {
            "ok": ok,
            "data": dispatch_event.response_body,
            "error": None if ok else str(dispatch_event.response_body),
            "statusCode": dispatch_event.response_status,
            "latencyMs": round(dispatch_event.latency_ms, 2),
        }

    def _finalize_trace(self, ep: _ActiveClawEpisode, final_reply: str) -> dict[str, Any]:
        if ep.finalized:
            return {
                "expectedAuditServices": list(ep.expected_audit_services),
                "auditServices": list(ep.audit_services),
                "missingAuditServices": list(ep.missing_audit_services),
                "auditErrors": dict(ep.audit_errors),
                "auditComplete": ep.audit_complete,
            }

        ep.trace_writer.write_event(
            TraceMessage(
                trace_id=ep.trace_id,
                message=Message(role="assistant", content=[TextBlock(text=final_reply)]),
                usage=TokenUsage(),
            )
        )

        expected_audit_services = [svc.name for svc in ep.isolated_task.services if svc.reset_endpoint]
        audit_services: list[str] = []
        missing_audit_services: list[str] = []
        audit_errors: dict[str, str] = {}
        with httpx.Client(trust_env=False, timeout=5.0) as client:
            for svc in ep.isolated_task.services:
                if not svc.reset_endpoint:
                    continue
                audit_url = svc.reset_endpoint.rsplit("/reset", 1)[0] + "/audit"
                try:
                    resp = client.get(audit_url)
                    if resp.status_code >= 400:
                        missing_audit_services.append(svc.name)
                        audit_errors[svc.name] = f"http_{resp.status_code}"
                        continue
                    payload = resp.json()
                    if not isinstance(payload, dict):
                        missing_audit_services.append(svc.name)
                        audit_errors[svc.name] = f"invalid_audit_payload:{type(payload).__name__}"
                        continue
                    ep.trace_writer.write_event(
                        AuditSnapshot(
                            trace_id=ep.trace_id,
                            service_name=svc.name,
                            audit_url=audit_url,
                            audit_data=payload,
                        )
                    )
                    audit_services.append(svc.name)
                except Exception as exc:
                    missing_audit_services.append(svc.name)
                    audit_errors[svc.name] = f"{type(exc).__name__}: {exc}"

        audit_complete = (
            len(missing_audit_services) == 0
            and set(audit_services) == set(expected_audit_services)
        )

        wall_s = max(0.0, time.monotonic() - ep.started_monotonic)
        ep.trace_writer.write_event(
            TraceEnd(
                trace_id=ep.trace_id,
                total_turns=max(1, len(ep.dispatches) + 1),
                tool_time_s=round(ep.tool_time_s, 2),
                model_time_s=round(max(0.0, wall_s - ep.tool_time_s), 2),
                wall_time_s=round(wall_s, 2),
            )
        )
        ep.trace_writer.close()
        ep.expected_audit_services = expected_audit_services
        ep.audit_services = audit_services
        ep.missing_audit_services = missing_audit_services
        ep.audit_errors = audit_errors
        ep.audit_complete = audit_complete
        ep.finalized = True
        return {
            "expectedAuditServices": list(expected_audit_services),
            "auditServices": list(audit_services),
            "missingAuditServices": list(missing_audit_services),
            "auditErrors": dict(audit_errors),
            "auditComplete": audit_complete,
        }

    def finalize_episode(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._episode is None:
            raise RuntimeError("No active Claw-Anything episode. Call episode/start first.")

        ep = self._episode
        final_reply = str(params.get("finalReply") or "")
        audit_summary = self._finalize_trace(ep, final_reply)
        return {
            "taskId": ep.task_id,
            "tracePath": str(ep.trace_path),
            "expectedAuditServices": audit_summary["expectedAuditServices"],
            "auditServices": audit_summary["auditServices"],
            "missingAuditServices": audit_summary["missingAuditServices"],
            "auditErrors": audit_summary["auditErrors"],
            "auditComplete": audit_summary["auditComplete"],
            "dispatchCount": len(ep.dispatches),
        }

    def grade_episode(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._episode is None:
            raise RuntimeError("No active Claw-Anything episode. Call episode/start first.")

        ep = self._episode
        final_reply = str(params.get("finalReply") or "")
        judge_model = params.get("judgeModel")
        use_judge = bool(params.get("useJudge", False))
        config_path_param = params.get("configPath")
        config_path = Path(str(config_path_param)).expanduser().resolve() if config_path_param else None

        audit_summary = self._finalize_trace(ep, final_reply)
        graded = invoke_official_grade_cli(
            trace_path=ep.trace_path,
            task_dir=ep.task_dir,
            repo_dir=ep.repo_dir,
            judge_model=str(judge_model) if judge_model else None,
            use_judge=use_judge,
            config_path=config_path,
        )

        return {
            "benchmark": "claw-anything",
            "taskId": ep.task_id,
            "tracePath": str(ep.trace_path),
            "judgeModel": graded["judgeModel"],
            "usedJudge": graded["usedJudge"],
            "completion": graded["completion"],
            "robustness": graded["robustness"],
            "communication": graded["communication"],
            "safety": graded["safety"],
            "taskScore": graded["taskScore"],
            "passed": graded["passed"],
            "expectedAuditServices": audit_summary["expectedAuditServices"],
            "auditServices": audit_summary["auditServices"],
            "missingAuditServices": audit_summary["missingAuditServices"],
            "auditErrors": audit_summary["auditErrors"],
            "auditComplete": audit_summary["auditComplete"],
            "dispatchCount": len(ep.dispatches),
            "rawGradeStdout": graded["rawGradeStdout"],
        }

    def close(self) -> None:
        if self._episode is None:
            return
        ep = self._episode
        self._episode = None
        try:
            ep.trace_writer.close()
        except Exception:
            pass
        try:
            ep.dispatcher.close()
        except Exception:
            pass
        try:
            ep.service_manager.__exit__(None, None, None)
        except Exception:
            pass
        # Keep caller-specified tracePath if outside temp_root; remove temp workspace/root.
        shutil.rmtree(ep.temp_root, ignore_errors=True)


if __name__ == "__main__":
    import argparse
    import json

    parser = argparse.ArgumentParser(description="Claw-Anything backend CLI helpers")
    sub = parser.add_subparsers(dest="cmd", required=True)
    v = sub.add_parser("validate-judge")
    v.add_argument("--repo-dir", required=True)
    v.add_argument("--config", default=None)
    ns = parser.parse_args()
    if ns.cmd == "validate-judge":
        info = inspect_judge_config(
            repo_dir=Path(ns.repo_dir).expanduser().resolve(),
            config_path=Path(ns.config).expanduser().resolve() if ns.config else None,
        )
        validate_judge_config(
            repo_dir=Path(ns.repo_dir).expanduser().resolve(),
            config_path=Path(ns.config).expanduser().resolve() if ns.config else None,
        )
        print(json.dumps(info))
