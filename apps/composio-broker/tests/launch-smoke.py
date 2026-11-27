import configparser
import contextlib
import http.client
import json
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path

app = Path(__file__).resolve().parents[1]
unit = app.parents[1] / "deploy" / "composio-broker.service"
config = configparser.ConfigParser(interpolation=None, strict=False)
assert config.read(unit)
service = config["Service"]
assert service["User"] == "hachimi-composio-broker"
assert service.getboolean("DynamicUser")
assert service.getboolean("NoNewPrivileges")
assert service.getboolean("PrivateTmp")
assert service["ProtectSystem"] == "strict"
assert service["EnvironmentFile"] == "/etc/hachimi/composio-broker.env"
assert "BROKER_HOST=127.0.0.1" in service["Environment"]
assert f"/var/lib/{service['StateDirectory']}/composio-broker.sqlite" in service["Environment"]
assert service["ExecStart"].endswith("/opt/hachimi/apps/composio-broker/src/main.ts")
print("systemd unit settings matched")

with tempfile.TemporaryDirectory(prefix="composio-broker-launch-") as tmp:
    directory = Path(tmp)
    shutil.copytree(app / "src", directory / "src")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]

    def request(method, path, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    @contextlib.contextmanager
    def launch(configured, registration):
        env = {name: os.environ[name] for name in ("PATH", "SYSTEMROOT") if name in os.environ}
        env.update(BROKER_PORT=str(port), BROKER_REGISTRATION_MODE=registration)
        if configured:
            env["COMPOSIO_API_KEY"] = secrets.token_hex(32)
        with subprocess.Popen(
            ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"],
            cwd=directory, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        ) as process:
            try:
                for _ in range(100):
                    if process.poll() is not None:
                        raise AssertionError("Broker exited during startup")
                    try:
                        assert request("GET", "/health") == (200, {"status": "ok", "configured": configured})
                        break
                    except ConnectionRefusedError:
                        time.sleep(0.02)
                else:
                    raise AssertionError("Broker did not become ready")
                yield
            finally:
                if process.poll() is None:
                    process.terminate()
                stdout, stderr = process.communicate(timeout=5)
                assert process.returncode == 0
                assert stdout.strip() == "composio_broker_listening"
                assert not stderr

    with launch(False, "open"):
        assert request("POST", "/v1/installations", {"Origin": "https://unknown.example"})[0] == 403
        status, installation = request("POST", "/v1/installations")
        assert status == 201
        assert len(installation["token"]) == 64
        assert (directory / "composio-broker.sqlite").stat().st_mode & 0o077 == 0
    with launch(True, "closed"):
        assert request("POST", "/v1/installations") == (403, {"error": "registration_closed"})
        status, identity = request("GET", "/v1/me", {"Authorization": "Bearer " + installation["token"]})
        assert status == 200
        assert identity["installationId"] == installation["installationId"]
    print("standalone Node launch, runtime environment, database permissions, and restart persistence passed")
