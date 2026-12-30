"""Session directory layout, manifest, event log and crash recovery."""

from __future__ import annotations

import datetime as _dt
import platform
import re
import uuid
from pathlib import Path
from typing import Any

from . import __version__
from .storage import JsonlWriter, atomic_write_json, read_json, read_jsonl, repair_wav

FORMAT_VERSION = 1
MANIFEST = "session.json"
EVENTS = "events.jsonl"

# Only these event types may ever be written. There is deliberately no event
# type for keyboard input: typed keys are never logged. Global shortcuts are
# recorded only as the *action* they trigger (marker, pause, ...).
EVENT_TYPES = frozenset({
    "session_start", "pause", "resume", "stop",
    "marker", "screenshot",
    "click", "cursor",
    "annotation_add", "annotation_undo", "annotation_clear", "draw_mode",
    "audio_segment", "mic_error", "display_error", "display_changed",
    "encoder_warning", "note", "audio_gap",
})
FORBIDDEN_KEYS = frozenset({"key", "keys", "keycode", "text_input", "typed", "keystroke", "char"})

ACTIVE_STATES = ("recording", "paused")


class EventRejected(ValueError):
    pass


def validate_event(event: dict) -> None:
    etype = event.get("type")
    if etype not in EVENT_TYPES:
        raise EventRejected(f"event type not allowed: {etype!r}")
    if not isinstance(event.get("t"), (int, float)):
        raise EventRejected("event needs numeric media time 't'")
    bad = FORBIDDEN_KEYS.intersection(event)
    if bad:
        raise EventRejected(f"keyboard fields are never logged: {sorted(bad)}")


def new_session_id() -> str:
    stamp = _dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    return f"{stamp}-{uuid.uuid4().hex[:6]}"


class Session:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.manifest: dict[str, Any] = read_json(self.root / MANIFEST, default={}) or {}
        self._events: JsonlWriter | None = None

    # -- creation / loading -----------------------------------------
    @classmethod
    def create(cls, sessions_dir: Path, fps: int = 10, extra: dict | None = None) -> "Session":
        sid = new_session_id()
        root = Path(sessions_dir) / sid
        for sub in ("video", "audio", "screenshots", "derived"):
            (root / sub).mkdir(parents=True, exist_ok=True)
        s = cls(root)
        s.manifest = {
            "format_version": FORMAT_VERSION,
            "app_version": __version__,
            "id": sid,
            "created_utc": _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds"),
            "state": "created",
            "platform": {"system": platform.system(), "release": platform.release()},
            "fps": fps,
            "duration": 0.0,
            "screen": None,
            "mic": {"status": "not_started"},
            "audio_segments": [],
            "video": {"segments_glob": "video/seg_*.mkv", "codec": None},
            "marker_count": 0,
            "errors": [],
            "timestamps": "All times are seconds of media time since recording start, excluding pauses.",
        }
        if extra:
            s.manifest.update(extra)
        s.save()
        return s

    @classmethod
    def load(cls, root: Path) -> "Session":
        s = cls(root)
        if not s.manifest:
            raise FileNotFoundError(f"no {MANIFEST} in {root}")
        return s

    # -- persistence -------------------------------------------------
    def save(self) -> None:
        atomic_write_json(self.root / MANIFEST, self.manifest)

    def update(self, **fields) -> None:
        self.manifest.update(fields)
        self.save()

    def set_state(self, state: str) -> None:
        self.update(state=state)

    def add_error(self, kind: str, message: str, t: float | None = None) -> None:
        self.manifest.setdefault("errors", []).append({"kind": kind, "message": message, "t": t})
        self.save()

    @property
    def state(self) -> str:
        return self.manifest.get("state", "unknown")

    @property
    def id(self) -> str:
        return self.manifest.get("id", self.root.name)

    # -- events ------------------------------------------------------
    def log(self, etype: str, t: float, **fields) -> dict:
        event = {"type": etype, "t": round(float(t), 3), **fields}
        validate_event(event)
        if self._events is None:
            self._events = JsonlWriter(self.root / EVENTS)
        self._events.append(event)
        return event

    def events(self) -> list[dict]:
        out = []
        for e in read_jsonl(self.root / EVENTS):
            try:
                validate_event(e)
            except EventRejected:
                continue
            out.append(e)
        out.sort(key=lambda e: e["t"])
        return out

    def close(self) -> None:
        if self._events is not None:
            self._events.close()
            self._events = None

    # -- paths -------------------------------------------------------
    def path(self, *parts: str) -> Path:
        return self.root.joinpath(*parts)

    def video_segments(self) -> list[Path]:
        return sorted(self.path("video").glob("seg_*.mkv"))

    def audio_segments(self) -> list[dict]:
        segs = []
        for seg in self.manifest.get("audio_segments", []):
            p = self.path(seg["file"])
            if p.exists():
                segs.append({**seg, "path": p})
        return segs


# ------------------------------------------------------------- discovery
def list_sessions(sessions_dir: Path) -> list[Session]:
    sessions_dir = Path(sessions_dir)
    if not sessions_dir.is_dir():
        return []
    out = []
    for child in sorted(sessions_dir.iterdir()):
        if (child / MANIFEST).is_file():
            try:
                out.append(Session.load(child))
            except Exception:
                continue
    return out


LOCK_FILE = ".recording.lock"


def acquire_lock(session: "Session"):
    """Hold a lock while recording so another Auditor instance never
    'recovers' a live session. Stale locks (dead PID) are taken over."""
    from PySide6.QtCore import QLockFile

    lock = QLockFile(str(session.path(LOCK_FILE)))
    lock.setStaleLockTime(0)  # judge staleness by PID only
    return lock if lock.tryLock(0) else None


def is_live(session: "Session") -> bool:
    lock = acquire_lock(session)
    if lock is None:
        return True
    lock.unlock()
    return False


def find_interrupted(sessions_dir: Path) -> list[Session]:
    return [s for s in list_sessions(sessions_dir) if s.state in ACTIVE_STATES and not is_live(s)]


def _media_duration(session: "Session") -> float:
    """Longest of: video frames / fps, end of each audio segment."""
    from .storage import read_wav_info

    best = 0.0
    fps = float(session.manifest.get("fps") or 10)
    frames = 0
    for seg in session.video_segments():
        try:
            from .ffmpeg import probe_video

            frames += probe_video(seg).get("frames") or 0
        except Exception:
            continue
    best = frames / fps
    for seg in session.manifest.get("audio_segments", []):
        try:
            info = read_wav_info(session.path(seg["file"]))
            n = info["data_bytes"] / (info["channels"] * info["sample_width"])
            best = max(best, float(seg["t_start"]) + n / info["sample_rate"])
        except (OSError, ValueError, KeyError):
            continue
    return best


def recover(session: Session) -> dict:
    """Make an interrupted session usable: fix WAVs, register orphan audio
    segments, estimate duration and mark it 'recovered'. Video segments are
    Matroska, which stays readable when truncated; finalize() later skips
    any segment FFmpeg cannot read."""
    report: dict[str, Any] = {"repaired_wav": [], "orphan_audio": [], "previous_state": session.state}
    known = {seg["file"] for seg in session.manifest.get("audio_segments", [])}
    for wav in sorted(session.path("audio").glob("mic_*.wav")):
        rel = wav.relative_to(session.root).as_posix()
        try:
            if repair_wav(wav):
                report["repaired_wav"].append(rel)
        except ValueError:
            continue
        if rel not in known:
            # Start time is in the matching audio_segment event, if it got logged.
            t0 = None
            for e in session.events():
                if e["type"] == "audio_segment" and e.get("file") == rel:
                    t0 = e["t"]
            if t0 is not None:
                session.manifest.setdefault("audio_segments", []).append({"file": rel, "t_start": t0})
                report["orphan_audio"].append(rel)
    events = session.events()
    last_t = events[-1]["t"] if events else 0.0
    session.manifest["duration"] = round(max(float(session.manifest.get("duration") or 0.0), last_t,
                                             _media_duration(session)), 3)
    session.manifest["state"] = "recovered"
    session.manifest["recovered"] = report
    session.save()
    return report


_SAFE = re.compile(r"[^A-Za-z0-9._-]+")


def safe_name(text: str, fallback: str = "session") -> str:
    name = _SAFE.sub("_", text).strip("._")
    return name[:80] or fallback
