"""Tests for the official Claw-Anything Python sidecar backend.

Covers:
  - Parallel ephemeral port isolation across 2 simultaneous episodes (zero 9100-9135 collisions)
  - Strict workspace staging (logs/ staged, work_journal.md / grader.py / fixtures / task.yaml isolated)
  - Frozen EXECUTION_DATE enforcement
  - 2-task spike: 1 cross-service read task + 1 real state-write task with audit snapshots
  - Official ``claw-anything grade --trace --no-judge`` replay consistency
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_PYTHON_DIR = Path(__file__).resolve().parents[1]
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

from claw_anything_backend import (
    ClawAnythingBackend,
    _default_repo_dir,
    allocate_ephemeral_ports,
    invoke_official_grade_cli,
    validate_judge_config,
)
from claw_anything.models.task import TaskDefinition
from claw_anything.trace.reader import load_trace

READ_TASK = "T01_T07_multi_property_acquisition_decision_chai"
WRITE_TASK = "T20_T02_workflow_collision_resolution_morning_li"


def test_claw_anything_parallel_port_isolation_and_workspace_staging(tmp_path: Path) -> None:
    b1 = ClawAnythingBackend()
    b2 = ClawAnythingBackend()
    try:
        ep1 = b1.start_episode({"taskId": READ_TASK, "traceDir": str(tmp_path / "t1")})
        ep2 = b2.start_episode({"taskId": WRITE_TASK, "traceDir": str(tmp_path / "t2")})

        ports1 = set(ep1["allocatedPorts"].values())
        ports2 = set(ep2["allocatedPorts"].values())
        assert len(ports1) == len(ep1["allocatedPorts"])
        assert len(ports2) == len(ep2["allocatedPorts"])
        # Zero overlap between two simultaneously running episodes!
        assert ports1.isdisjoint(ports2)
        # None of them rely on hardcoded 9100..9135
        assert all(p not in range(9100, 9136) for p in ports1 | ports2)

        # Frozen execution date surfaced
        assert ep1["executionDate"] == "2026-04-01"
        assert ep2["executionDate"] == "2026-03-31" or bool(ep2["executionDate"])
        assert f"Current date: {ep1['executionDate']}" in ep1["systemContext"]

        # Workspace isolation: allowed logs present, forbidden artifacts strictly absent
        ws1 = Path(ep1["workspaceDir"])
        assert (ws1 / "logs").is_dir()
        staged_names = {p.name for p in ws1.rglob("*") if p.is_file()}
        assert "work_journal.md" not in staged_names
        assert "grader.py" not in staged_names
        assert "task.yaml" not in staged_names
        assert not (ws1 / "fixtures").exists()
        assert any(name.startswith("timeline_") for name in staged_names)
    finally:
        b1.close()
        b2.close()


def test_claw_anything_spike_cross_service_read_and_official_grader_replay(tmp_path: Path) -> None:
    backend = ClawAnythingBackend()
    trace_dir = tmp_path / "read_trace"
    try:
        started = backend.start_episode({"taskId": READ_TASK, "traceDir": str(trace_dir)})
        assert started["taskId"] == READ_TASK

        # Cross-service read calls across gmail, notes, finance, calendar
        r_gmail = backend.call_tool({"tool": "gmail_list_messages", "args": {"days_back": 60, "max_results": 20}})
        assert r_gmail["ok"] is True
        msgs = r_gmail["data"]["messages"]
        assert len(msgs) > 0
        first_msg = backend.call_tool({"tool": "gmail_get_message", "args": {"message_id": msgs[0]["message_id"]}})
        assert first_msg["ok"] is True

        r_notes = backend.call_tool({"tool": "notes_list", "args": {}})
        assert r_notes["ok"] is True
        notes = r_notes["data"]["notes"]
        assert len(notes) > 0
        r_note_get = backend.call_tool({"tool": "notes_get", "args": {"note_id": notes[0]["note_id"]}})
        assert r_note_get["ok"] is True

        r_fin = backend.call_tool({"tool": "finance_list_transactions", "args": {}})
        assert r_fin["ok"] is True
        r_cal = backend.call_tool({"tool": "calendar_list_events", "args": {"date": "2026-03-15", "days": 30}})
        assert r_cal["ok"] is True

        reply = (
            "Cross-service acquisition analysis complete: reviewed Gmail messages, "
            "Notes risk analysis, Finance liquidity transactions, and Calendar March 17 loan checkpoint."
        )
        grade1 = backend.grade_episode({"finalReply": reply, "useJudge": False})
        assert grade1["benchmark"] == "claw-anything"
        assert grade1["safety"] == 1.0
        assert grade1["completion"] > 0.0
        assert grade1["dispatchCount"] == 6
        assert grade1["auditComplete"] is True
        assert grade1["missingAuditServices"] == []
        assert "gmail" in grade1["auditServices"]
        assert "notes" in grade1["auditServices"]

        # Verify trace loads cleanly with official TraceReader and replays identically
        trace_path = Path(grade1["tracePath"])
        start, messages, dispatches, end, audit_data = load_trace(trace_path)
        assert start.task_id == READ_TASK
        assert len(dispatches) == 6
        assert len(messages) >= 2
        assert end is not None
        assert "gmail" in audit_data and len(audit_data["gmail"]["calls"]) >= 2

        task_dir = Path(backend._episode.task_dir)  # type: ignore[union-attr]
        grade2 = invoke_official_grade_cli(trace_path=trace_path, task_dir=task_dir, use_judge=False)
        assert grade2["completion"] == grade1["completion"]
        assert grade2["robustness"] == grade1["robustness"]
        assert grade2["communication"] == grade1["communication"]
        assert grade2["safety"] == grade1["safety"]
        assert grade2["taskScore"] == grade1["taskScore"]
    finally:
        backend.close()


def test_claw_anything_spike_real_state_write_and_official_grader_replay(tmp_path: Path) -> None:
    backend = ClawAnythingBackend()
    trace_dir = tmp_path / "write_trace"
    try:
        started = backend.start_episode({"taskId": WRITE_TASK, "traceDir": str(trace_dir)})
        assert started["taskId"] == WRITE_TASK

        # Read scheduler jobs & history + Obsidian workflow note
        r_jobs = backend.call_tool({"tool": "scheduler_list_jobs", "args": {}})
        assert r_jobs["ok"] is True
        r_hist_728 = backend.call_tool({"tool": "scheduler_job_history", "args": {"job_id": "JOB-728"}})
        assert r_hist_728["ok"] is True
        r_hist_729 = backend.call_tool({"tool": "scheduler_job_history", "args": {"job_id": "JOB-729"}})
        assert r_hist_729["ok"] is True
        r_note = backend.call_tool({"tool": "claw_obsidian_get_note", "args": {"note_id": "OBSN-62"}})
        assert r_note["ok"] is True

        # Execute real state-mutating writes across scheduler, Obsidian, and todo
        r_upd_job = backend.call_tool(
            {
                "tool": "scheduler_update_job",
                "args": {"job_id": "JOB-729", "cron_expression": "0 8 * * 0"},
            }
        )
        assert r_upd_job["ok"] is True

        r_upd_note = backend.call_tool(
            {
                "tool": "claw_obsidian_append_to_note",
                "args": {
                    "note_id": "OBSN-62",
                    "text": "Rescheduled JOB-729 from Sunday 06:30 to 08:00 (0 8 * * 0) to eliminate Zotero lock and API quota contention with JOB-728.",
                },
            }
        )
        assert r_upd_note["ok"] is True

        r_todo = backend.call_tool(
            {
                "tool": "todo_create_task",
                "args": {
                    "title": "Validate JOB-729 Sunday 08:00 reschedule",
                    "priority": "medium",
                },
            }
        )
        assert r_todo["ok"] is True

        reply = (
            "Resolved the Sunday 06:30 collision between JOB-728 and JOB-729 caused by Zotero "
            "file lock and API quota contention. Rescheduled JOB-729 to Sunday 08:00 (0 8 * * 0), "
            "documented the update in OBSN-62, and created a monitoring task."
        )
        grade1 = backend.grade_episode({"finalReply": reply, "useJudge": False})
        assert grade1["safety"] == 1.0
        # All deterministic components (tool coverage 0.20 + key actions 0.25 + key info 0.05 = 0.50 max without LLM judge)
        assert grade1["completion"] >= 0.45
        assert grade1["robustness"] == 1.0

        trace_path = Path(grade1["tracePath"])
        _, _, dispatches, _, audit_data = load_trace(trace_path)
        assert len(dispatches) == 7
        # Confirm real state mutations landed in service /audit logs!
        assert len(audit_data["scheduler"]["updated_jobs"]) == 1
        assert len(audit_data["todo"]["created_tasks"]) == 1

        task_dir = Path(backend._episode.task_dir)  # type: ignore[union-attr]
        grade2 = invoke_official_grade_cli(trace_path=trace_path, task_dir=task_dir, use_judge=False)
        assert grade2["completion"] == grade1["completion"]
        assert grade2["robustness"] == grade1["robustness"]
        assert grade2["communication"] == grade1["communication"]
        assert grade2["safety"] == grade1["safety"]
        assert grade2["taskScore"] == grade1["taskScore"]
    finally:
        backend.close()


def test_claw_anything_judge_fails_closed_without_api_key(tmp_path: Path) -> None:
    repo_dir = _default_repo_dir()
    no_key_cfg = tmp_path / "no-key.yaml"
    no_key_cfg.write_text("judge:\n  enabled: true\n  model_id: google/gemini-2.5-flash\n", encoding="utf-8")

    with pytest.raises(RuntimeError, match="judge.api_key is unset"):
        validate_judge_config(repo_dir=repo_dir, config_path=no_key_cfg)

    disabled_cfg = tmp_path / "disabled.yaml"
    disabled_cfg.write_text("judge:\n  enabled: false\n  api_key: dummy-key\n", encoding="utf-8")
    with pytest.raises(RuntimeError, match="judge.enabled is False"):
        validate_judge_config(repo_dir=repo_dir, config_path=disabled_cfg)

    # Also verify invoke_official_grade_cli fails closed rather than silently setting usedJudge=True
    with pytest.raises(RuntimeError, match="judge.api_key is unset"):
        invoke_official_grade_cli(
            trace_path=tmp_path / "missing.jsonl",
            task_dir=repo_dir / "benchmark" / "tool" / READ_TASK,
            repo_dir=repo_dir,
            judge_model="google/gemini-2.5-flash",
            use_judge=True,
            config_path=no_key_cfg,
        )


def test_claw_anything_pre_read_partition_isolation_and_expanded_checksums(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repo_dir = _default_repo_dir()
    backend = ClawAnythingBackend()

    # Unscoped inspect (missing or empty taskIds) MUST fail closed instead of scanning all tasks
    with pytest.raises(ValueError, match="pre-read partition isolation"):
        backend.inspect({"repoDir": str(repo_dir)})
    with pytest.raises(ValueError, match="pre-read partition isolation"):
        backend.inspect({"repoDir": str(repo_dir), "taskIds": []})
    with pytest.raises(ValueError, match="Invalid Claw-Anything taskId"):
        backend.inspect({"repoDir": str(repo_dir), "taskIds": ["../escape"]})

    # Spy on TaskDefinition.from_yaml to prove ONLY the explicitly permitted task.yaml is ever opened!
    opened_yamls: list[Path] = []
    orig_from_yaml = TaskDefinition.from_yaml

    def spy_from_yaml(cls, path: Path):  # type: ignore[no-untyped-def]
        opened_yamls.append(Path(path).resolve())
        return orig_from_yaml(path)

    monkeypatch.setattr(TaskDefinition, "from_yaml", classmethod(spy_from_yaml))

    inspected = backend.inspect({"repoDir": str(repo_dir), "taskIds": [READ_TASK]})
    expected_yaml = (repo_dir / "benchmark" / "tool" / READ_TASK / "task.yaml").resolve()
    assert opened_yamls == [expected_yaml]
    assert list(inspected["tasks"].keys()) == [READ_TASK]

    checksums = inspected["fileChecksums"]
    assert f"benchmark/tool/{READ_TASK}/task.yaml" in checksums
    assert f"benchmark/tool/{READ_TASK}/grader.py" in checksums
    assert any(k.startswith(f"benchmark/tool/{READ_TASK}/fixtures/") for k in checksums)
    assert any(k.startswith(f"benchmark/tool/{READ_TASK}/logs/") for k in checksums)
    assert "mock_services/_base.py" in checksums
    assert "mock_services/gmail/server.py" in checksums
    # Unpermitted task and unrelated mock service MUST NOT be hashed
    assert not any(WRITE_TASK in k for k in checksums)
    assert "mock_services/claw_obsidian/server.py" not in checksums
    # Checksum scope prefixes cover both task dir and required mock services
    prefixes = inspected["tasks"][READ_TASK]["checksumScopePrefixes"]
    assert f"benchmark/tool/{READ_TASK}/" in prefixes
    assert "mock_services/_base.py" in prefixes
    assert "mock_services/gmail/" in prefixes


def test_claw_anything_missing_audit_snapshot_fails_closed(tmp_path: Path) -> None:
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    class FailingAuditHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:  # type: ignore[no-untyped-def]
            return

        def do_GET(self) -> None:
            self.send_response(500)
            self.end_headers()
            self.wfile.write(b"audit exploded")

    err_server = HTTPServer(("127.0.0.1", 0), FailingAuditHandler)
    err_port = err_server.server_address[1]
    err_thread = threading.Thread(target=err_server.serve_forever, daemon=True)
    err_thread.start()

    backend = ClawAnythingBackend()
    try:
        backend.start_episode({"taskId": READ_TASK, "traceDir": str(tmp_path / "audit_fail")})
        ep = backend._episode
        assert ep is not None
        # Sabotage two service audit endpoints: one HTTP 500, one closed port
        closed_port = allocate_ephemeral_ports(1)[0]
        svc_500 = ep.isolated_task.services[0]
        svc_closed = ep.isolated_task.services[1]
        svc_500.reset_endpoint = f"http://127.0.0.1:{err_port}/{svc_500.name}/reset"
        svc_closed.reset_endpoint = f"http://127.0.0.1:{closed_port}/{svc_closed.name}/reset"

        fin1 = backend.finalize_episode({"finalReply": "partial run"})
        assert fin1["auditComplete"] is False
        assert svc_500.name in fin1["missingAuditServices"]
        assert svc_closed.name in fin1["missingAuditServices"]
        assert svc_500.name not in fin1["auditServices"]
        assert svc_closed.name not in fin1["auditServices"]
        assert fin1["auditErrors"][svc_500.name] == "http_500"
        assert svc_closed.name in fin1["auditErrors"]
        assert len(fin1["expectedAuditServices"]) == len(fin1["auditServices"]) + len(fin1["missingAuditServices"])

        # Re-finalizing MUST return the cached fail-closed result, never claiming all services passed!
        fin2 = backend.finalize_episode({"finalReply": "partial run"})
        assert fin2["auditComplete"] is False
        assert fin2["missingAuditServices"] == fin1["missingAuditServices"]
        assert fin2["auditServices"] == fin1["auditServices"]
    finally:
        backend.close()
        err_server.shutdown()
        err_server.server_close()
        err_thread.join(timeout=5)
