"""Speech engine: faster-whisper (multilingual small, CPU int8 by default).

The engine only ever loads a model from a local folder (no download here).
Segment times are seconds from the start of the decoded audio. Audio from
MediaRecorder has paused time already left out, so these times plus the
session's audio start offset are session media time."""
from __future__ import annotations

import subprocess
from typing import Callable

SAMPLE_RATE = 16000


class EngineError(RuntimeError):
    """A failure with a message that is safe to show the user."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class Cancelled(Exception):
    pass


def free_vram_mb() -> int | None:
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=5)
        return int(out.stdout.strip().splitlines()[0])
    except Exception:  # noqa: BLE001
        return None


GAP_S = 1.5       # a silence this long starts a new segment
MAX_SEGMENT_S = 20.0


def split_by_words(seg) -> list[dict]:
    """Whisper may join speech on either side of a long pause into one segment
    that spans the silence. Word times are tighter, so cut at pauses and trim
    each piece to its first and last word."""
    words = getattr(seg, "words", None)
    if not words:
        return [{"start": float(seg.start), "end": float(seg.end), "text": seg.text}]
    pieces, cur = [], []
    for w in words:
        if cur and (float(w.start) - float(cur[-1].end) >= GAP_S or float(w.end) - float(cur[0].start) > MAX_SEGMENT_S):
            pieces.append(cur)
            cur = []
        cur.append(w)
    if cur:
        pieces.append(cur)
    return [{"start": float(p[0].start), "end": float(p[-1].end), "text": "".join(w.word for w in p)} for p in pieces]


def decode_bounded(path: str, max_seconds: int):
    """Decode to 16 kHz mono float32, stopping as soon as the audio passes the
    limit, so a small file cannot expand into gigabytes before it is checked."""
    import av
    import numpy as np
    limit = int(max_seconds * SAMPLE_RATE)
    parts, total = [], 0
    try:
        rs = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
        with av.open(path, metadata_errors="ignore") as c:
            if not c.streams.audio:
                raise EngineError("bad_audio", "The file has no audio.")
            frames = c.decode(c.streams.audio[0])
            for fr in frames:
                for out in rs.resample(fr):
                    arr = out.to_ndarray().reshape(-1)
                    total += len(arr)
                    if total > limit:
                        raise EngineError("too_long", f"The audio is longer than the {max_seconds // 60} min limit.")
                    parts.append(arr)
            for out in rs.resample(None):
                arr = out.to_ndarray().reshape(-1)
                total += len(arr)
                parts.append(arr)
    except EngineError:
        raise
    except Exception as e:  # noqa: BLE001
        raise EngineError("bad_audio", "The audio file could not be decoded.") from e
    if total <= 0.2 * SAMPLE_RATE:
        raise EngineError("bad_audio", "The audio is empty.")
    return np.concatenate(parts).astype(np.float32) / 32768.0


class WhisperEngine:
    name = "faster-whisper"

    def __init__(self, model_dir: str, model_name: str, device: str, compute_type: str, cpu_threads: int,
                 min_free_vram_mb: int = 1500):
        from faster_whisper import WhisperModel  # imported late: optional at import time
        if device == "cuda":
            free = free_vram_mb()
            if free is None or free < min_free_vram_mb:
                raise EngineError("gpu_unavailable", f"GPU has too little free memory ({free} MB); use device=cpu")
        self.model_name = model_name
        self.device = device
        self._model = WhisperModel(model_dir, device=device, compute_type=compute_type,
                                   cpu_threads=cpu_threads, num_workers=1, local_files_only=True)

    def decode(self, path: str, max_seconds: int):
        return decode_bounded(path, max_seconds)

    def transcribe(self, audio, language: str | None, progress: Callable[[float], None],
                   cancelled: Callable[[], bool]):
        duration = len(audio) / SAMPLE_RATE
        segs, info = self._model.transcribe(
            audio, language=language, task="transcribe", vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False, beam_size=1, word_timestamps=True)
        out = []
        for s in segs:  # a generator: cancellation is checked between segments
            if cancelled():
                raise Cancelled()
            out.extend(split_by_words(s))
            progress(min(1.0, s.end / duration if duration else 1.0))
        return out, info.language, duration


class FakeEngine:
    """Deterministic engine for tests: needs no model. Audio is the raw bytes
    of a WAV; text comes from its length so tests can assert on timing."""
    name = "fake"
    model_name = "fake"
    device = "cpu"

    def __init__(self, delay: float = 0.0, fail: str | None = None, segments=None):
        self.delay, self.fail, self.segments = delay, fail, segments
        self.calls = 0

    def decode(self, path: str, max_seconds: int):
        import wave
        try:
            with wave.open(path, "rb") as w:
                n, rate = w.getnframes(), w.getframerate()
        except Exception as e:  # noqa: BLE001
            raise EngineError("bad_audio", "The audio file could not be decoded.") from e
        seconds = n / rate
        if seconds > max_seconds:
            raise EngineError("too_long", "The audio is too long.")
        return {"seconds": seconds}

    def transcribe(self, audio, language, progress, cancelled):
        import time
        self.calls += 1
        end = time.monotonic() + self.delay
        while time.monotonic() < end:
            if cancelled():
                raise Cancelled()
            time.sleep(0.01)
        if self.fail:
            raise EngineError("engine_failed", self.fail)
        secs = audio["seconds"]
        segs = self.segments or [{"start": 0.5, "end": min(secs, 2.0), "text": " hello"},
                                 {"start": max(0.5, secs - 1.0), "end": secs, "text": "end"}]
        progress(1.0)
        return segs, language or "en", secs
