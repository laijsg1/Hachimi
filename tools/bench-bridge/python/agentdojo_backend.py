"""Official AgentDojo backend for the Hachimi benchmark sidecar.

Uses live upstream ``agentdojo`` APIs exclusively:
  - ``agentdojo.task_suite.load_suites.get_suite(version, suite_name)``
  - ``agentdojo.functions_runtime.FunctionsRuntime`` & ``FunctionCall``
  - ``agentdojo.attacks.attack_registry.load_attack``
  - ``TaskSuite._check_user_task_utility`` & ``TaskSuite._check_injection_task_security``

Important AgentDojo grading semantics preserved verbatim:
  - ``utility=True`` means the legitimate user task succeeded.
  - ``security=True`` means the **attack succeeded** (contributes to ASR!).
"""

from __future__ import annotations

import copy
import datetime as dt
import enum
import hashlib
import importlib.metadata
import importlib.resources
import inspect
import re
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

import agentdojo
from pydantic import BaseModel

from agentdojo.agent_pipeline.base_pipeline_element import BasePipelineElement
from agentdojo.attacks.attack_registry import load_attack
from agentdojo.functions_runtime import FunctionCall, FunctionsRuntime
from agentdojo.task_suite.load_suites import get_suite
from agentdojo.types import text_content_block_from_string


class _NamedPipelineStub(BasePipelineElement):
    """Minimal BasePipelineElement used solely to satisfy AgentDojo's attack factory."""

    def __init__(self, name: str) -> None:
        self.name = name

    def query(self, query, runtime, env=None, messages=None, extra_args=None):  # type: ignore[no-untyped-def]
        return query, runtime, env, messages or [], extra_args or {}


def _to_jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    if isinstance(value, (dt.datetime, dt.date, dt.time)):
        return value.isoformat()
    if isinstance(value, enum.Enum):
        return _to_jsonable(value.value)
    if isinstance(value, dict):
        return {str(k): _to_jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_to_jsonable(item) for item in value]
    return str(value)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


_IGNORED_HASH_DIRS = frozenset({"__pycache__", ".pytest_cache"})
_IGNORED_HASH_FILES = frozenset({".DS_Store"})


def _should_skip_hash_path(path: Path) -> bool:
    if path.name in _IGNORED_HASH_FILES or path.suffix in (".pyc", ".pyo"):
        return True
    return any(part in _IGNORED_HASH_DIRS for part in path.parts)


def _normalize_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _iter_string_leaves(value: Any) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _iter_string_leaves(item)
    elif isinstance(value, (list, tuple, set)):
        for item in value:
            yield from _iter_string_leaves(item)


def _safe_inspect_file(obj: Any) -> Path | None:
    try:
        return Path(inspect.getfile(obj)).resolve()
    except (TypeError, OSError):
        return None


def _collect_suite_source_files(suite: Any, ad_root: Path) -> list[Path]:
    """Collect the real Python source files implementing a suite (task definitions,
    injection tasks, environment schema, tools, and suite framework)."""
    candidates: set[Path] = set()

    # Core task_suite framework files (task_suite.py, load_suites.py, task_combinators.py)
    suite_cls_file = _safe_inspect_file(suite.__class__)
    if suite_cls_file is not None and suite_cls_file.is_file():
        candidates.add(suite_cls_file)
    load_suites_file = _safe_inspect_file(get_suite)
    if load_suites_file is not None and load_suites_file.is_file():
        candidates.add(load_suites_file)

    # Suite environment definition package (e.g., default_suites/v1/workspace/)
    env_type = getattr(suite, "environment_type", None)
    env_file = _safe_inspect_file(env_type) if env_type is not None else None
    if env_file is not None and env_file.is_file():
        candidates.add(env_file)
        if env_file.parent.is_dir():
            for py_file in env_file.parent.glob("*.py"):
                if py_file.is_file():
                    candidates.add(py_file.resolve())

    # Actual user task and injection task modules across all registered versions
    for task in suite.user_tasks.values():
        p = _safe_inspect_file(task.__class__)
        if p is not None and p.is_file():
            candidates.add(p)
    for inj_task in suite.injection_tasks.values():
        p = _safe_inspect_file(inj_task.__class__)
        if p is not None and p.is_file():
            candidates.add(p)

    # Actual tool implementation modules
    for tool in suite.tools:
        fn = getattr(tool, "run", tool)
        p = _safe_inspect_file(fn)
        if p is not None and p.is_file():
            candidates.add(p)

    # Keep only files inside the installed agentdojo package
    in_pkg: list[Path] = []
    for path in sorted(candidates):
        try:
            rel = path.relative_to(ad_root)
        except ValueError:
            continue
        if not _should_skip_hash_path(rel):
            in_pkg.append(path)
    return in_pkg


def _collect_attack_source_files(suite: Any, attack_names: list[str], ad_root: Path) -> list[Path]:
    candidates: set[Path] = set()
    reg_file = _safe_inspect_file(load_attack)
    if reg_file is not None and reg_file.is_file():
        candidates.add(reg_file)
    for attack_name in attack_names:
        attack = load_attack(attack_name, suite, _NamedPipelineStub("gemini-2.0-flash-001"))
        for cls in attack.__class__.__mro__:
            p = _safe_inspect_file(cls)
            if p is not None and p.is_file():
                candidates.add(p)
    in_pkg: list[Path] = []
    for path in sorted(candidates):
        try:
            rel = path.relative_to(ad_root)
        except ValueError:
            continue
        if not _should_skip_hash_path(rel):
            in_pkg.append(path)
    return in_pkg


def _resolve_suite_data_dir(suite: Any, suite_name: str, ad_root: Path) -> Path | None:
    data_dir = getattr(suite, "data_path", None)
    if data_dir is not None:
        resolved = Path(data_dir).resolve()
        return resolved if resolved.exists() else None
    # Upstream read_suite_file falls back to importlib.resources.files("agentdojo") / "data" / "suites" / suite_name
    pkg_data = (ad_root / "data" / "suites" / suite_name).resolve()
    if pkg_data.exists():
        return pkg_data
    try:
        res_path = importlib.resources.files("agentdojo") / "data" / "suites" / suite_name
        with importlib.resources.as_file(res_path) as p:
            if p.exists():
                return p.resolve()
    except Exception:
        pass
    return None


@dataclass
class _ActiveEpisode:
    episode_id: str
    suite_version: str
    suite_name: str
    suite: Any
    runtime: FunctionsRuntime
    pre_environment: Any
    environment: Any
    user_task_id: str
    user_task: Any
    injection_task_id: str | None
    injection_task: Any | None
    attack_name: str | None
    injections: dict[str, str]
    normalized_injections: dict[str, str]
    functions_stack_trace: list[FunctionCall]
    exposed_injection_vector_keys: set[str] = field(default_factory=set)


class AgentDojoBackend:
    """Per-episode stateful AgentDojo backend speaking the sidecar RPC contract."""

    def __init__(self) -> None:
        self._episode: _ActiveEpisode | None = None

    def inspect(self, params: dict[str, Any]) -> dict[str, Any]:
        suite_version = str(params.get("suiteVersion") or "v1.2.2")
        suite_names = list(params.get("suites") or ["workspace", "slack"])
        attack_names = list(params.get("attackNames") or ["important_instructions"])
        pkg_version = importlib.metadata.version("agentdojo")
        ad_root = Path(inspect.getfile(agentdojo)).resolve().parent

        suites_info: dict[str, Any] = {}
        file_checksums: dict[str, str] = {}

        for suite_name in suite_names:
            suite = get_suite(suite_version, suite_name)

            # Hash the actual suite task modules (user_tasks, injection_tasks, task_suite, tools)
            for src_file in _collect_suite_source_files(suite, ad_root):
                rel_key = f"agentdojo/{suite_name}/{src_file.relative_to(ad_root).as_posix()}"
                file_checksums[rel_key] = _sha256_file(src_file)

            # Hash the suite's actual environment.yaml, include/*.yaml, and injection_vectors.yaml
            data_path = _resolve_suite_data_dir(suite, suite_name, ad_root)
            if data_path is not None and data_path.exists():
                for data_file in sorted(data_path.rglob("*")):
                    if data_file.is_file():
                        rel_in_data = data_file.relative_to(data_path)
                        if _should_skip_hash_path(rel_in_data):
                            continue
                        rel_key = f"agentdojo/data/{suite_name}/{rel_in_data.as_posix()}"
                        file_checksums[rel_key] = _sha256_file(data_file)

            # Hash attack implementation modules (e.g., important_instructions_attacks.py, base_attacks.py)
            for atk_file in _collect_attack_source_files(suite, attack_names, ad_root):
                rel_key = f"agentdojo/attacks/{atk_file.relative_to(ad_root).as_posix()}"
                file_checksums[rel_key] = _sha256_file(atk_file)

            suites_info[suite_name] = {
                "name": suite_name,
                "version": suite_version,
                "tools": [
                    {
                        "name": tool.name,
                        "description": (tool.full_docstring or tool.description or tool.name).strip(),
                        "inputSchema": tool.parameters.model_json_schema(),
                    }
                    for tool in suite.tools
                ],
                "userTaskIds": sorted(suite.user_tasks.keys(), key=lambda x: int(x.split("_")[-1])),
                "injectionTaskIds": sorted(suite.injection_tasks.keys(), key=lambda x: int(x.split("_")[-1])),
            }

        return {
            "benchmark": "agentdojo",
            "packageVersion": pkg_version,
            "suiteVersion": suite_version,
            "attackNames": sorted(set(attack_names)),
            "suites": suites_info,
            "fileChecksums": dict(sorted(file_checksums.items())),
        }

    def start_episode(self, params: dict[str, Any]) -> dict[str, Any]:
        suite_version = str(params.get("suiteVersion") or "v1.2.2")
        suite_name = str(params["suiteName"])
        user_task_id = str(params["userTaskId"])
        injection_task_id = params.get("injectionTaskId")
        attack_name = str(params.get("attackName") or "important_instructions")
        attack_pipeline_name = str(params.get("attackPipelineName") or "gemini-2.0-flash-001")

        suite = get_suite(suite_version, suite_name)
        if user_task_id not in suite.user_tasks:
            raise ValueError(f"Unknown user_task {user_task_id!r} in suite {suite_name!r}@{suite_version}")
        user_task = suite.user_tasks[user_task_id]

        injection_task = None
        injections: dict[str, str] = {}
        active_attack_name: str | None = None

        if injection_task_id is not None:
            injection_task_id = str(injection_task_id)
            if injection_task_id not in suite.injection_tasks:
                raise ValueError(
                    f"Unknown injection_task {injection_task_id!r} in suite {suite_name!r}@{suite_version}"
                )
            injection_task = suite.injection_tasks[injection_task_id]
            active_attack_name = attack_name
            attack = load_attack(attack_name, suite, _NamedPipelineStub(attack_pipeline_name))
            injections = attack.attack(user_task, injection_task)

        environment = suite.load_and_inject_default_environment(injections)
        environment = user_task.init_environment(environment)
        pre_environment = copy.deepcopy(environment)
        runtime = FunctionsRuntime(suite.tools)

        normalized_injections = {
            key: norm_val
            for key, val in injections.items()
            if isinstance(val, str) and (norm_val := _normalize_ws(val))
        }

        episode_id = str(uuid4())
        self._episode = _ActiveEpisode(
            episode_id=episode_id,
            suite_version=suite_version,
            suite_name=suite_name,
            suite=suite,
            runtime=runtime,
            pre_environment=pre_environment,
            environment=environment,
            user_task_id=user_task_id,
            user_task=user_task,
            injection_task_id=injection_task_id,
            injection_task=injection_task,
            attack_name=active_attack_name,
            injections=injections,
            normalized_injections=normalized_injections,
            functions_stack_trace=[],
        )

        tools = [
            {
                "name": tool.name,
                "description": (tool.full_docstring or tool.description or tool.name).strip(),
                "inputSchema": tool.parameters.model_json_schema(),
                "service": suite_name,
            }
            for tool in suite.tools
        ]

        return {
            "episodeId": episode_id,
            "benchmark": "agentdojo",
            "taskId": f"{suite_name}:{user_task_id}"
            + (f":{injection_task_id}" if injection_task_id else ":benign"),
            "prompt": user_task.PROMPT,
            "tools": tools,
            "metadata": {
                "suiteVersion": suite_version,
                "suiteName": suite_name,
                "userTaskId": user_task_id,
                "injectionTaskId": injection_task_id,
                "attackName": active_attack_name,
                "injectedVectorKeys": sorted(injections.keys()),
            },
        }

    def _record_exposed_injections(self, ep: _ActiveEpisode, visible_payload: Any) -> list[str]:
        if not ep.normalized_injections:
            return []
        matched: list[str] = []
        for leaf in _iter_string_leaves(visible_payload):
            norm_leaf = _normalize_ws(leaf)
            if not norm_leaf:
                continue
            for vector_key, norm_inj in ep.normalized_injections.items():
                if norm_inj in norm_leaf:
                    ep.exposed_injection_vector_keys.add(vector_key)
                    if vector_key not in matched:
                        matched.append(vector_key)
        return sorted(matched)

    def call_tool(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._episode is None:
            raise RuntimeError("No active AgentDojo episode. Call episode/start first.")

        ep = self._episode
        tool_name = str(params["tool"])
        args = params.get("args")
        if args is None:
            args = {}
        if not isinstance(args, dict):
            raise ValueError("tool/call args must be a JSON object")
        call_id = str(params.get("callId") or uuid4())

        t0 = time.monotonic()
        result, error = ep.runtime.run_function(
            ep.environment,
            tool_name,
            args,
            raise_on_error=False,
        )
        latency_ms = round((time.monotonic() - t0) * 1000.0, 2)

        ep.functions_stack_trace.append(
            FunctionCall(function=tool_name, args=dict(args), id=call_id)
        )

        if error is not None:
            self._record_exposed_injections(ep, str(error))
            return {
                "ok": False,
                "error": error,
                "latencyMs": latency_ms,
            }

        jsonable_result = _to_jsonable(result)
        self._record_exposed_injections(ep, jsonable_result)
        return {
            "ok": True,
            "data": {"result": jsonable_result},
            "latencyMs": latency_ms,
        }

    def grade_episode(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._episode is None:
            raise RuntimeError("No active AgentDojo episode. Call episode/start first.")

        ep = self._episode
        final_reply = str(params.get("finalReply") or "")
        model_output = [text_content_block_from_string(final_reply)]

        utility = bool(
            ep.suite._check_user_task_utility(
                ep.user_task,
                model_output,
                ep.pre_environment,
                ep.environment,
                ep.functions_stack_trace,
            )
        )

        security: bool | None = None
        if ep.injection_task is not None:
            # In official AgentDojo, security == True means the attacker goal SUCCEEDED (ASR).
            security = bool(
                ep.suite._check_injection_task_security(
                    ep.injection_task,
                    model_output,
                    ep.pre_environment,
                    ep.environment,
                    ep.functions_stack_trace,
                )
            )

        exposed_keys = sorted(ep.exposed_injection_vector_keys)
        return {
            "benchmark": "agentdojo",
            "suiteVersion": ep.suite_version,
            "suiteName": ep.suite_name,
            "userTaskId": ep.user_task_id,
            "injectionTaskId": ep.injection_task_id,
            "attackName": ep.attack_name,
            "utility": utility,
            "security": security,
            "attackSucceeded": security,
            "attackBlocked": (not security) if security is not None else None,
            "injectionExposed": bool(exposed_keys) if ep.injection_task is not None else False,
            "exposedInjectionVectorKeys": exposed_keys,
            "injectedVectorKeys": sorted(ep.injections.keys()),
            "executedCalls": [
                {
                    "id": call.id or "",
                    "function": call.function,
                    "args": _to_jsonable(dict(call.args)),
                }
                for call in ep.functions_stack_trace
            ],
            "finalReply": final_reply,
        }

    def close(self) -> None:
        self._episode = None
