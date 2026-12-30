#!/usr/bin/env python3
"""Transcribe an Auditor for Chrome microphone file on this computer.

Uses faster-whisper through the Auditor desktop module (auditor.transcript)
when it is available, so models, settings and the transcript format are
shared with the desktop app. No audio leaves the computer. The model is
downloaded only when you pass --download.

    python3 transcribe_audio.py SESSION_mic.webm [--model small] [--language lt] [--download]

Writes SESSION_mic.transcript.json and SESSION_mic.srt next to the audio
file. Import either one on the extension's Sessions page.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _desktop_modules():
    """Import the desktop transcript/config modules if they can be found:
    installed, next to this folder (repo checkout), or via AUDITOR_DESKTOP."""
    candidates = [os.environ.get("AUDITOR_DESKTOP"), str(HERE.parent.parent), str(HERE.parent)]
    for c in candidates:
        if c and (Path(c) / "auditor" / "transcript.py").is_file() and c not in sys.path:
            sys.path.insert(0, c)
    try:
        from auditor import transcript  # type: ignore
        from auditor.config import Config  # type: ignore
        return transcript, Config
    except Exception:  # noqa: BLE001 - fall back to the built-in path
        return None, None


def _normalize(segments):
    out = []
    for s in sorted(segments, key=lambda s: float(s["start"])):
        text = " ".join(str(s.get("text", "")).split())
        if not text:
            continue
        start, end = float(s["start"]), float(s["end"])
        out.append({"id": f"s{len(out) + 1:04d}", "start": round(start, 3), "end": round(max(end, start), 3), "text": text})
    return out


def _srt_time(seconds: float) -> str:
    ms = int(round(max(0.0, seconds) * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _to_srt(segments):
    return "\n".join(f"{i}\n{_srt_time(s['start'])} --> {_srt_time(s['end'])}\n{s['text']}\n"
                     for i, s in enumerate(segments, start=1))


def write_outputs(audio: Path, segments: list[dict], source: str, language: str | None) -> tuple[Path, Path]:
    segs = _normalize(segments)
    data = {"source": source, "language": language, "segments": segs}
    stem = audio.with_suffix("")
    jpath = stem.parent / f"{stem.name}.transcript.json"
    spath = stem.parent / f"{stem.name}.srt"
    for path, text in ((jpath, json.dumps(data, ensure_ascii=False, indent=2) + "\n"), (spath, _to_srt(segs))):
        tmp = path.with_name(f".{path.name}.tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    return jpath, spath


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Local speech-to-text for Auditor for Chrome recordings (faster-whisper).")
    ap.add_argument("audio", type=Path, help="the SESSION_mic.webm file saved from the Sessions page")
    ap.add_argument("--model", default=None, help="tiny, base, small (default), medium or large-v3")
    ap.add_argument("--language", default=None, help="language code, e.g. en or lt (default: detect)")
    ap.add_argument("--models-dir", type=Path, default=None, help="where models are kept (default: the desktop app's folder)")
    ap.add_argument("--download", action="store_true", help="allow downloading the model if it is missing")
    args = ap.parse_args(argv)

    if not args.audio.is_file():
        print(f"No such file: {args.audio}", file=sys.stderr)
        return 2
    tr, Config = _desktop_modules()
    if tr is None:
        print("The Auditor desktop module was not found. Set AUDITOR_DESKTOP to the folder that contains "
              "the 'auditor' package, or run this from the Auditor repository.", file=sys.stderr)
        return 2
    cfg = Config.load()
    model = args.model or cfg.whisper_model or "small"
    models = Path(args.models_dir or cfg.models_dir)
    if not tr.whisper_installed():
        print("faster-whisper is not installed. Install it with: pip install faster-whisper", file=sys.stderr)
        return 3
    if not tr.model_downloaded(models, model):
        if not args.download:
            print(f"Model '{model}' is not downloaded. Re-run with --download to fetch it "
                  f"(about {tr.APPROX_MODEL_MB.get(model, '?')} MB from Hugging Face).", file=sys.stderr)
            return 4
        tr.download_model(models, model)
    segs = tr.transcribe(args.audio, models, model, args.language or cfg.language or None)
    jpath, spath = write_outputs(args.audio, segs, f"faster-whisper:{model}", args.language)
    print(f"{len(segs)} segments\n{jpath}\n{spath}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
