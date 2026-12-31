"""Fresh end-to-end optional companion install, with no credential output."""
from pathlib import Path
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from auditor_transcribe.config import load, read_token

def main():
    with tempfile.TemporaryDirectory(prefix="auditor-install-") as work:
        data = Path(work) / "data"
        env = os.environ.copy()
        env.update(OMP_NUM_THREADS="3", OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1")
        args = ["prepare", "--yes", "--data-dir", str(data)]
        if os.name == "nt":
            cmd = ["cmd.exe", "/d", "/c", str(ROOT / "Start-Auditor-Transcription.cmd"), *args]
        else:
            cmd = ["bash", str(ROOT / "start-auditor-transcription.sh"), *args]
        # Never put the launcher-generated token into a public CI job log.
        with (Path(work) / "prepare.log").open("wb") as log:
            prepared = subprocess.run(cmd, cwd=ROOT, env=env, stdout=log, stderr=log, timeout=600)
        if prepared.returncode:
            raise RuntimeError(f"Fresh installation failed: exit {prepared.returncode}")
        cfg = load(str(data / "config.json"))
        token = read_token(cfg.token_file)
        python = data / "runtime" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        with (Path(work) / "serve.log").open("wb") as log:
            proc = subprocess.Popen([str(python), "-m", "auditor_transcribe", "serve", "--config", str(data / "config.json")], cwd=ROOT, env=env, stdout=log, stderr=log)
            try:
                base = "http://127.0.0.1:18830"
                def call(path, body=None, auth=True):
                    headers = {"X-Auditor-Client":"fresh-install-ci-123456"}
                    if auth:
                        headers["Authorization"] = "Bearer " + token
                    if body:
                        headers["Content-Type"] = "audio/wav"
                    try:
                        with urllib.request.urlopen(urllib.request.Request(base + path, data=body, headers=headers), timeout=5) as res:
                            return res.status, json.loads(res.read())
                    except urllib.error.HTTPError as error:
                        return error.code, json.loads(error.read())
                for _ in range(120):
                    try:
                        if call("/v1/health", auth=False)[0] == 401:
                            break
                    except OSError:
                        pass
                    if proc.poll() is not None:
                        raise RuntimeError(f"Service exited {proc.returncode}")
                    time.sleep(.5)
                else:
                    raise RuntimeError("Service startup timeout")
                assert call("/v1/health")[0] == 200
                buf = io.BytesIO()
                with wave.open(buf, "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(2)
                    wf.setframerate(16000)
                    wf.writeframes(b"\0\0" * 48000)
                status, job = call("/v1/jobs?language=en", buf.getvalue())
                assert status == 202
                for _ in range(120):
                    status, result = call("/v1/jobs/" + job["id"])
                    assert status == 200
                    if result["state"] == "done":
                        break
                    assert result["state"] not in ("failed", "cancelled")
                    time.sleep(.5)
                else:
                    raise RuntimeError("Inference timeout")
                assert not list(Path(cfg.spool_dir).iterdir())
                print("Fresh companion install, authenticated health, audio decode and inference, and spool deletion: PASS")
            finally:
                proc.terminate()
                try:
                    proc.wait(15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()

if __name__ == "__main__":
    main()
