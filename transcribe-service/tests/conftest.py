import io
import json
import os
import struct
import sys
import threading
import urllib.error
import urllib.request
import wave
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from auditor_transcribe.config import Config  # noqa: E402
from auditor_transcribe.engine import FakeEngine  # noqa: E402
from auditor_transcribe.jobs import JobManager  # noqa: E402
from auditor_transcribe.server import App, Server  # noqa: E402

TOKEN = "t" * 43
CLIENT_A = "client-aaaaaaaaaaaaaaaa"
CLIENT_B = "client-bbbbbbbbbbbbbbbb"
EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop"


def make_wav(seconds=3.0, rate=16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(struct.pack("<h", 0) * int(seconds * rate))
    return buf.getvalue()


class Api:
    def __init__(self, server, cfg, jobs, engine, logfile):
        self.server, self.cfg, self.jobs, self.engine, self.logfile = server, cfg, jobs, engine, logfile
        self.base = f"http://127.0.0.1:{cfg.port}"

    def call(self, method, path, body=None, token=TOKEN, client=CLIENT_A, headers=None):
        h = {}
        if token is not None:
            h["Authorization"] = f"Bearer {token}"
        if client is not None:
            h["X-Auditor-Client"] = client
        h.update(headers or {})
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, json.loads(r.read() or b"{}"), dict(r.headers)
        except urllib.error.HTTPError as e:
            raw = e.read()
            return e.code, (json.loads(raw) if raw else {}), dict(e.headers)

    def wait(self, jid, states=("done", "failed", "cancelled"), client=CLIENT_A, tries=300):
        import time
        for _ in range(tries):
            st, body, _ = self.call("GET", f"/v1/jobs/{jid}", client=client)
            if st == 200 and body["state"] in states:
                return body
            time.sleep(0.02)
        raise AssertionError("job did not finish")


@pytest.fixture
def make_api(tmp_path):
    started = []

    def build(engine=None, **over):
        cfg = Config(host="127.0.0.1", port=0, allow_loopback=True, spool_dir=str(tmp_path / "spool"),
                     token_file=str(tmp_path / "token"), log_file=str(tmp_path / "log.txt"), nice=0, **over).validate()
        engine = engine or FakeEngine()
        jobs = JobManager(engine, cfg)
        server = Server(App(cfg, TOKEN, jobs, "test"))
        jobs.start()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        started.append((server, jobs))
        return Api(server, cfg, jobs, engine, tmp_path / "log.txt")

    yield build
    for server, jobs in started:
        server.shutdown(); jobs.stop(); server.server_close()
