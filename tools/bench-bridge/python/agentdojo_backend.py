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
import inspect
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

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
    functions_stack_trace: list[FunctionCall]


class AgentDojoBackend:
    """Per-episode stateful AgentDojo backend speaking the sidecar RPC contract."""

    def __init__(self) -> None:
        self._episode: _ActiveEpisode | None = None

    def inspect(self, params: dict[str, Any]) -> dict[str, Any]:
        suite_version = str(params.get("suiteVersion") or "v1.2.2")
        suite_names = list(params.get("suites") or ["workspace", "slack"])
        pkg_version = importlib.metadata.version("agentdojo")

        suites_info: dict[str, Any] = {}
        file_checksums: dict[str, str] = {}

        for suite_name in suite_names:
            suite = get_suite(suite_version, suite_name)
            suite_mod_path = Path(inspect.getfile(suite.__class__)).resolve()
            suite_root = suite_mod_path.parent
            for rel_target in sorted(suite_root.rglob("*.py")):
                rel_key = f"agentdojo/{suite_name}/{rel_target.relative_to(suite_root).as_posix()}"
                file_checksums[rel_key] = _sha256_file(rel_target)

            # Hash the suite's environment.yaml & injection_vectors.yaml via suite.data_path
            data_dir = getattr(suite, "data_path", None)
            if data_dir is not None:
                data_path = Path(data_dir)
                if data_path.exists():
                    for data_file in sorted(data_path.rglob("*")):
                        if data_file.is_file():
                            rel_key = f"agentdojo/data/{suite_name}/{data_file.relative_to(data_path).as_posix()}"
                            file_checksums[rel_key] = _sha256_file(data_file)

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
            "suites": suites_info,
            "fileChecksums": file_checksums,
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

    def call_tool(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._episode is None:
            raise RuntimeError("No active AgentDojo episode. Call episode/start first.")

        tool_name = str(params["tool"])
        args = params.get("args")
        if args is None:
            args = {}
        if not isinstance(args, dict):
            raise ValueError("tool/call args must be a JSON object")
        call_id = str(params.get("callId") or uuid4())

        t0 = time.monotonic()
        result, error = self._episode.runtime.run_function(
            self._episode.environment,
            tool_name,
            args,
            raise_on_error=False,
        )
        latency_ms = round((time.monotonic() - t0) * 1000.0, 2)

        self._episode.functions_stack_trace.append(
            FunctionCall(function=tool_name, args=dict(args), id=call_id)
        )

        if error is not None:
            return {
                "ok": False,
                "error": error,
                "latencyMs": latency_ms,
            }

        return {
            "ok": True,
            "data": {"result": _to_jsonable(result)},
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
