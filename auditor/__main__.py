"""Entry point: `python -m auditor` starts the GUI; subcommands work headless."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from . import __version__


def _parse_srt(text: str) -> list[dict]:
    def secs(ts: str) -> float:
        h, m, rest = ts.replace(".", ",").split(":")
        s, ms = rest.split(",")
        return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000

    segs = []
    for block in re.split(r"\n\s*\n", text.replace("\r\n", "\n").strip()):
        lines = block.strip().split("\n")
        for i, line in enumerate(lines):
            if "-->" in line:
                a, b = [x.strip().split(" ")[0] for x in line.split("-->")]
                segs.append({"start": secs(a), "end": secs(b), "text": " ".join(lines[i + 1:])})
                break
    return segs


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="auditor", description="Local QA feedback recorder")
    ap.add_argument("--version", action="version", version=f"Auditor {__version__}")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("gui", help="start the recorder (default)")
    p = sub.add_parser("list", help="list sessions")
    p.add_argument("--dir", help="sessions folder")
    p = sub.add_parser("recover", help="recover interrupted sessions")
    p.add_argument("--dir", help="sessions folder")
    p = sub.add_parser("finalize", help="join video segments and audio")
    p.add_argument("session")
    p = sub.add_parser("transcribe", help="speech to text on this computer (faster-whisper)")
    p.add_argument("session")
    p.add_argument("--model", default=None)
    p.add_argument("--language", default=None)
    p.add_argument("--download", action="store_true", help="allow downloading the model if missing")
    p = sub.add_parser("import-transcript", help="use an existing .srt file as the transcript")
    p.add_argument("session")
    p.add_argument("srt")
    p = sub.add_parser("export", help="export a review bundle or full archive")
    p.add_argument("session")
    p.add_argument("--out", required=True)
    p.add_argument("--full", action="store_true", help="full archive instead of compact bundle")
    p.add_argument("--no-raw", action="store_true", help="full archive without raw video/audio")
    args = ap.parse_args(argv)

    if args.cmd in (None, "gui"):
        from .gui.app import run_gui

        return run_gui()

    from .config import Config
    from .session import Session, find_interrupted, list_sessions, recover

    cfg = Config.load()
    sessions_dir = Path(getattr(args, "dir", None) or cfg.sessions_dir)
    if args.cmd == "list":
        for s in list_sessions(sessions_dir):
            print(f"{s.id}\t{s.state}\t{s.manifest.get('duration', 0):.1f}s\t{s.manifest.get('marker_count', 0)} markers\t{s.root}")
        return 0
    if args.cmd == "recover":
        for s in find_interrupted(sessions_dir):
            print(s.id, json.dumps(recover(s)))
        return 0

    session = Session.load(Path(args.session))
    progress = lambda m: print(m, file=sys.stderr)
    if args.cmd == "finalize":
        from .export import finalize

        print(json.dumps(finalize(session, progress), default=str))
    elif args.cmd == "transcribe":
        from . import transcript as tr
        from .export import finalize

        model = args.model or cfg.whisper_model
        models = Path(cfg.models_dir)
        if not tr.model_downloaded(models, model):
            if not args.download:
                print(f"Model '{model}' is not downloaded. Re-run with --download to fetch it "
                      f"(about {tr.APPROX_MODEL_MB.get(model, '?')} MB from Hugging Face).", file=sys.stderr)
                return 2
            tr.download_model(models, model)
        if not session.path("derived", "mic.wav").exists():
            finalize(session, progress)
        segs = tr.transcribe(session.path("derived", "mic.wav"), models, model, args.language or cfg.language or None)
        data = tr.save_transcript(session.root, segs, f"faster-whisper:{model}", args.language)
        print(f"{len(data['segments'])} segments")
    elif args.cmd == "import-transcript":
        from .transcript import save_transcript

        segs = _parse_srt(Path(args.srt).read_text(encoding="utf-8-sig"))
        data = save_transcript(session.root, segs, f"imported:{Path(args.srt).name}")
        print(f"{len(data['segments'])} segments")
    elif args.cmd == "export":
        from .export import export_full_archive, export_review_bundle

        if args.full:
            res = export_full_archive(session, Path(args.out), not args.no_raw, progress=progress)
        else:
            res = export_review_bundle(session, Path(args.out), progress=progress)
        print(json.dumps(res))
    return 0


if __name__ == "__main__":
    sys.exit(main())
