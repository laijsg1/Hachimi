"""Unified isolated Python JSON-RPC sidecar for public assistant benchmarks.

Supports:
  - ``agentdojo`` (official ``agentdojo.task_suite.get_suite`` + ``FunctionsRuntime``)
  - ``claw-anything`` (official ``claw_anything`` ``ServiceManager`` + ``ToolDispatcher`` + trace + grader)

Binds strictly to ``127.0.0.1:0`` (ephemeral loopback port), authenticates every RPC call
with a per-episode bearer token from ``HACHIMI_SIDECAR_TOKEN``, and emits a single JSON
ready line on stdout: ``{"ready": true, "host": "127.0.0.1", "port": <port>}``.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# Ensure sibling python modules inside tools/bench-bridge/python are importable
_PYTHON_DIR = Path(__file__).resolve().parent
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))


def _load_backend(benchmark: str) -> Any:
    if benchmark == "agentdojo":
        from agentdojo_backend import AgentDojoBackend

        return AgentDojoBackend()
    if benchmark == "claw-anything":
        from claw_anything_backend import ClawAnythingBackend

        return ClawAnythingBackend()
    raise ValueError(f"Unsupported benchmark backend: {benchmark!r}")


class SidecarDispatcher:
    def __init__(self, benchmark: str, shutdown_callback: Any) -> None:
        self._benchmark = benchmark
        self._backend = _load_backend(benchmark)
        self._shutdown_callback = shutdown_callback
        self._lock = threading.Lock()

    def handle(self, method: str, params: dict[str, Any]) -> Any:
        with self._lock:
            if method == "health":
                return {"ok": True, "benchmark": self._benchmark}
            if method == "benchmark/inspect":
                return self._backend.inspect(params)
            if method == "episode/start":
                return self._backend.start_episode(params)
            if method == "tool/call":
                return self._backend.call_tool(params)
            if method == "episode/finalize":
                return self._backend.finalize_episode(params)
            if method == "episode/grade":
                return self._backend.grade_episode(params)
            if method == "episode/shutdown":
                self._backend.close()
                threading.Thread(target=self._shutdown_callback, daemon=True).start()
                return {"ok": True}
            raise KeyError(f"Unknown RPC method: {method}")

    def close(self) -> None:
        with self._lock:
            self._backend.close()


def create_server(benchmark: str, token: str, host: str = "127.0.0.1", port: int = 0) -> tuple[ThreadingHTTPServer, SidecarDispatcher]:
    server_holder: list[ThreadingHTTPServer] = []

    def _trigger_shutdown() -> None:
        if server_holder:
            server_holder[0].shutdown()

    dispatcher = SidecarDispatcher(benchmark, _trigger_shutdown)

    class RpcHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Keep stdout/stderr quiet unless an actual error occurs.
            return

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/rpc":
                self._send_json(404, {"error": "not_found"})
                return

            auth = self.headers.get("Authorization", "")
            expected = f"Bearer {token}"
            if not hmac.compare_digest(auth, expected):
                self._send_json(401, {"error": "unauthorized"})
                return

            try:
                content_length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "invalid_content_length"})
                return

            body_bytes = self.rfile.read(content_length) if content_length > 0 else b"{}"
            req_id: Any = None
            try:
                req = json.loads(body_bytes.decode("utf-8"))
                req_id = req.get("id")
                method = req.get("method")
                params = req.get("params") or {}
                if not isinstance(method, str) or not isinstance(params, dict):
                    raise ValueError("Invalid JSON-RPC request shape")
            except Exception as exc:
                self._send_json(
                    400,
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32600, "message": str(exc)},
                    },
                )
                return

            try:
                result = dispatcher.handle(method, params)
                self._send_json(200, {"jsonrpc": "2.0", "id": req_id, "result": result})
            except KeyError as exc:
                self._send_json(
                    200,
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32601, "message": str(exc)},
                    },
                )
            except Exception as exc:
                tb = traceback.format_exc()
                sys.stderr.write(f"[sidecar:{benchmark}] error in {method}: {tb}\n")
                sys.stderr.flush()
                self._send_json(
                    200,
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32000, "message": f"{type(exc).__name__}: {exc}"},
                    },
                )

    server = ThreadingHTTPServer((host, port), RpcHandler)
    server.daemon_threads = True
    server_holder.append(server)
    return server, dispatcher


def main() -> None:
    parser = argparse.ArgumentParser(description="Hachimi isolated benchmark sidecar")
    parser.add_argument("--benchmark", required=True, choices=["agentdojo", "claw-anything"])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()

    token = os.environ.get("HACHIMI_SIDECAR_TOKEN", "")
    if not token:
        sys.stderr.write("HACHIMI_SIDECAR_TOKEN is required\n")
        sys.exit(2)

    # Strip proxy vars so local loopback traffic to mock services never leaves host.
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        os.environ.pop(key, None)

    server, dispatcher = create_server(args.benchmark, token, host=args.host, port=args.port)
    bound_host, bound_port = server.server_address[0], server.server_address[1]
    print(json.dumps({"ready": True, "host": bound_host, "port": bound_port}), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        dispatcher.close()
        server.server_close()


if __name__ == "__main__":
    main()
