"""python -m auditor_transcribe  serve | pair | check"""
from __future__ import annotations

import argparse
import signal
import socket
import sys
import threading

from . import __version__
from .config import ConfigError, load, make_token, read_token
from .engine import WhisperEngine
from .jobs import JobManager
from .server import App, Server, clean_spool, log_line, sweeper


def port_is_free(host: str, port: int) -> bool:
    with socket.socket() as s:
        return s.connect_ex((host, port)) != 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="auditor_transcribe")
    ap.add_argument("cmd", choices=["serve", "pair", "check"])
    ap.add_argument("--config", default=None)
    args = ap.parse_args(argv)
    try:
        cfg = load(args.config)
        if args.cmd == "pair":
            tok = make_token(cfg.token_file)
            print(f"New protected token written to {cfg.token_file}.")
            print("Paste it into Auditor for Chrome > Sessions > Transcription settings. It is shown only now:")
            print(tok)
            return 0
        token = read_token(cfg.token_file)
        if args.cmd == "check":
            print(f"config ok: {cfg.bind_authority}, device={cfg.device}, threads={cfg.cpu_threads}, "
                  f"port free: {port_is_free(cfg.host, cfg.port)}")
            return 0
        engine = WhisperEngine(cfg.model_dir, cfg.model_name, cfg.device, cfg.compute_type, cfg.cpu_threads,
                               cfg.min_free_vram_mb)
    except ConfigError as e:
        print(f"Config error: {e}", file=sys.stderr)
        return 2
    except Exception as e:  # noqa: BLE001
        print(f"Cannot start: {type(e).__name__}: {str(e)[:200]}", file=sys.stderr)
        return 3
    jobs = JobManager(engine, cfg)
    try:
        server = Server(App(cfg, token, jobs, __version__))
    except OSError as e:
        print(f"Cannot bind {cfg.bind_authority}: {e.strerror}. Nothing is exposed.", file=sys.stderr)
        return 4
    # Never clean another running service's spool before obtaining the listener.
    clean_spool(cfg.spool_dir)
    jobs.start()
    stop = threading.Event()
    threading.Thread(target=sweeper, args=(jobs, cfg.spool_dir, stop), daemon=True).start()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    log_line(cfg, f"listening on {cfg.bind_authority} model={cfg.model_name} device={cfg.device} threads={cfg.cpu_threads}")
    try:
        server.serve_forever()
    finally:
        stop.set()
        jobs.stop()
        clean_spool(cfg.spool_dir)
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
