"""Optional local transcription setup and launcher. No admin, autostart or cloud audio."""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import venv

from auditor_transcribe.config import ConfigError, make_token, read_token

ROOT = Path(__file__).resolve().parent
PORT = 18830
MODEL_REVISION = "536b0662742c02347bc0e980a01041f333bce120"
MODEL_FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")


def default_data() -> Path:
    if os.name == "nt":
        return Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "Auditor" / "Transcription"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Auditor" / "Transcription"
    return Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / "auditor" / "transcription"


def private_env():
    env = {k:v for k,v in os.environ.items() if not k.startswith("AUDITOR_TX_")}
    env["PYTHONNOUSERSITE"] = "1"
    return env


def run(cmd):
    subprocess.run([str(x) for x in cmd], cwd=ROOT, env=private_env(), check=True)


def make_config(data: Path) -> Path:
    data.mkdir(parents=True, exist_ok=True, mode=0o700)
    cfg = dict(host="127.0.0.1", port=PORT, allow_loopback=True, cpu_threads=3, device="cpu",
               token_file=str(data / "token"), model_dir=str(data / "model"),
               spool_dir=str(data / "spool"), log_file=str(data / "service.log"))
    path = data / "config.json"
    # Local launcher owns this configuration, not the user's separate custom service.
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    temp.replace(path)
    return path


def runtime_python(data: Path) -> Path:
    return data / "runtime" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def prepare(data: Path, yes: bool):
    py = runtime_python(data)
    marker = data / "requirements.sha256"
    digest = hashlib.sha256((ROOT / "requirements.txt").read_bytes()).hexdigest()
    need_deps = not py.is_file() or not marker.is_file() or marker.read_text().strip() != digest
    model = data / "model"
    need_model = not all((model / name).is_file() and (model / name).stat().st_size > 0 for name in MODEL_FILES)
    if need_deps or need_model:
        print("First-time setup downloads Python packages and a speech model (~500 MB model; allow 2 GB disk space).")
        print("Downloads come from PyPI and Hugging Face. Audio is not uploaded.")
        if not yes and input("Continue? [y/N] ").strip().lower() not in ("y", "yes"):
            raise SystemExit("Setup cancelled. No downloads started.")
    if need_deps:
        if not py.is_file():
            venv.EnvBuilder(with_pip=True).create(data / "runtime")
        run([py, "-m", "pip", "install", "--disable-pip-version-check", "-r", ROOT / "requirements.txt"])
        marker.write_text(digest + "\n")
    if need_model:
        code = ("from huggingface_hub import snapshot_download; import sys; "
                "snapshot_download('Systran/faster-whisper-small', revision=sys.argv[1], "
                "local_dir=sys.argv[2], allow_patterns=['config.json','model.bin','tokenizer.json','vocabulary.txt'])")
        run([py, "-c", code, MODEL_REVISION, model])
        if not all((model / name).is_file() and (model / name).stat().st_size > 0 for name in MODEL_FILES):
            raise RuntimeError("Model download incomplete. Run setup again.")
    # Detect a corrupted or incompatible installation before launching.
    run([py, "-c", "import faster_whisper, av"])
    return py


def port_free():
    with socket.socket() as sock:
        sock.settimeout(.5)
        return sock.connect_ex(("127.0.0.1", PORT)) != 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["start","prepare","show-token","rotate-token"], nargs="?", default="start")
    parser.add_argument("--data-dir", type=Path, default=default_data())
    parser.add_argument("--yes", action="store_true", help="consent to dependency/model downloads")
    args = parser.parse_args(argv)
    data = args.data_dir.expanduser().resolve()
    if sys.version_info < (3, 10):
        parser.error("Python 3.10+ required; Python 3.12 64-bit recommended.")
    if args.action == "show-token":
        print(read_token(str(data / "token")))
        return 0
    if not port_free():
        raise ConfigError("Port 18830 is in use. Stop the existing service before starting or rotating.")
    config = make_config(data)
    if args.action == "rotate-token":
        print("New pairing token:", make_token(str(data / "token")))
        return 0
    py = prepare(data, args.yes)
    if not (data / "token").exists():
        print("Pairing token (copy into Auditor):", make_token(str(data / "token")), flush=True)
    else:
        read_token(str(data / "token"))
        print("Existing pairing token preserved. Use show-token to view it again.", flush=True)
    print("In Auditor > Sessions > Automatic transcription, use http://127.0.0.1:18830 and the pairing token.", flush=True)
    if args.action == "prepare":
        print("Preparation complete. Run start to launch.")
        return 0
    print("Keep this window open while transcribing. Ctrl+C stops the service.", flush=True)
    run([py, "-m", "auditor_transcribe", "serve", "--config", config])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nStopped.")
        sys.exit(130)
    except (ConfigError, RuntimeError, OSError, subprocess.CalledProcessError) as err:
        print("Unable to start Auditor transcription:", err, file=sys.stderr)
        sys.exit(1)
