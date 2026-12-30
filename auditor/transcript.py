"""Transcripts: data format, TXT/SRT writers, optional faster-whisper.

faster-whisper is optional. Models are never downloaded implicitly:
`transcribe()` always loads with local_files_only=True, and the only
download path is `download_model()`, which the GUI calls after the user
confirms. No audio leaves the machine.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

from .clock import timecode
from .storage import atomic_write_json, atomic_write_text, read_json

TRANSCRIPT_FILE = "transcript.json"
WHISPER_MODELS = ("tiny", "base", "small", "medium", "large-v3")
APPROX_MODEL_MB = {"tiny": 75, "base": 145, "small": 485, "medium": 1530, "large-v3": 3100}


class TranscriptionUnavailable(RuntimeError):
    pass


class ModelNotDownloaded(RuntimeError):
    pass


def normalize_segments(segments: list[dict]) -> list[dict]:
    out = []
    for s in sorted(segments, key=lambda s: float(s["start"])):
        text = " ".join(str(s.get("text", "")).split())
        if not text:
            continue
        start, end = float(s["start"]), float(s["end"])
        out.append({"id": f"s{len(out) + 1:04d}", "start": round(start, 3),
                    "end": round(max(end, start), 3), "text": text})
    return out


def save_transcript(session_root: Path, segments: list[dict], source: str, language: str | None = None) -> dict:
    data = {"source": source, "language": language, "segments": normalize_segments(segments)}
    atomic_write_json(Path(session_root) / TRANSCRIPT_FILE, data)
    return data


def load_transcript(session_root: Path) -> dict | None:
    return read_json(Path(session_root) / TRANSCRIPT_FILE)


def srt_time(seconds: float) -> str:
    ms = int(round(max(0.0, seconds) * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def to_srt(segments: list[dict]) -> str:
    blocks = []
    for i, s in enumerate(segments, start=1):
        blocks.append(f"{i}\n{srt_time(s['start'])} --> {srt_time(s['end'])}\n{s['text']}\n")
    return "\n".join(blocks)


def to_txt(segments: list[dict], markers: list[dict] | None = None) -> str:
    """Plain transcript with [H:MM:SS] stamps; markers interleaved in time order."""
    rows = [(s["start"], f"[{timecode(s['start'])}] {s['text']}") for s in segments]
    for m in markers or []:
        rows.append((m["t"], f"[{timecode(m['t'])}] ===== MARKER #{m['id']} ====="))
    rows.sort(key=lambda r: r[0])
    return "\n".join(r[1] for r in rows) + ("\n" if rows else "")


def write_transcript_files(out_dir: Path, segments: list[dict], markers: list[dict] | None = None) -> None:
    atomic_write_text(Path(out_dir) / "transcript.txt", to_txt(segments, markers))
    atomic_write_text(Path(out_dir) / "transcript.srt", to_srt(segments))


# ----------------------------------------------------------- faster-whisper
def whisper_installed() -> bool:
    return importlib.util.find_spec("faster_whisper") is not None


def model_dir(models_root: Path, name: str) -> Path:
    return Path(models_root) / f"faster-whisper-{name}"


def model_downloaded(models_root: Path, name: str) -> bool:
    d = model_dir(models_root, name)
    return (d / "model.bin").is_file() and (d / "config.json").is_file()


def download_model(models_root: Path, name: str) -> Path:
    """Explicit, user-confirmed download from Hugging Face into models_root."""
    if name not in WHISPER_MODELS:
        raise ValueError(f"unknown model {name!r}")
    if not whisper_installed():
        raise TranscriptionUnavailable("faster-whisper is not installed (pip install faster-whisper)")
    from faster_whisper import download_model as _dl  # type: ignore

    target = model_dir(models_root, name)
    target.mkdir(parents=True, exist_ok=True)
    _dl(name, output_dir=str(target))
    return target


def transcribe(audio_path: Path, models_root: Path, name: str = "small",
               language: str | None = None) -> list[dict]:
    if not whisper_installed():
        raise TranscriptionUnavailable("faster-whisper is not installed (pip install faster-whisper)")
    if not model_downloaded(models_root, name):
        raise ModelNotDownloaded(f"model '{name}' is not downloaded; use 'Download model' first")
    from faster_whisper import WhisperModel  # type: ignore

    model = WhisperModel(str(model_dir(models_root, name)), device="cpu", compute_type="int8",
                         local_files_only=True)
    segments, _info = model.transcribe(str(audio_path), language=language or None, vad_filter=True)
    return [{"start": s.start, "end": s.end, "text": s.text} for s in segments]
