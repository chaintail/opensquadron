#!/usr/bin/env python3
"""HTTP process proof. Supply the allocated PORT; no remote requests or transactions."""
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

root = Path(__file__).resolve().parents[4]
port = int(os.environ["PORT"])
assert 1 <= port <= 65535
origin = f"http://127.0.0.1:{port}"


def health():
    with urllib.request.urlopen(f"{origin}/v1/health", timeout=1) as response:
        assert response.status == 200
        result = json.load(response)
        assert result["version"] == "0.1.0" and result["slot"] is None
        assert result["providers"][0]["reason"] == "not_checked"


with tempfile.TemporaryDirectory(prefix="srv01-process-") as directory:
    env = {**os.environ, "HOST": "127.0.0.1", "SIWS_ORIGIN": origin,
           "DATABASE_PATH": str(Path(directory) / "server.sqlite")}
    process = subprocess.Popen(["node", "apps/server/src/core/index.ts"], cwd=root, env=env)
    try:
        for attempt in range(100):
            assert process.poll() is None, "server exited before health"
            try:
                health()
                break
            except (urllib.error.URLError, TimeoutError):
                time.sleep(0.05)
        else:
            raise AssertionError("server did not become ready")
        # A competing process must fail rather than silently select another port.
        competitor = subprocess.run(["node", "apps/server/src/core/index.ts"], cwd=root,
                                    env={**env, "DATABASE_PATH": str(Path(directory) / "competitor.sqlite")}, timeout=10)
        assert competitor.returncode == 1, "occupied-port startup was accepted"
        health()
        process.send_signal(signal.SIGTERM)
        assert process.wait(timeout=10) == 0, "SIGTERM did not exit cleanly"
        with socket.socket() as check:
            check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            check.bind(("127.0.0.1", port))
        print("Verified: health HTTP 200, occupied-port refusal, SIGTERM exit 0, listener released; 4/4.")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=10)
