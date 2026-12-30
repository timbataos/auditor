"""Microphone capture into separate WAV segments, one per recording run.

Each run (start->pause, resume->pause/stop) becomes audio/mic_NNNN.wav and
the media time at which it began is stored in the manifest and the event
log. `merge_segments` lays them on the media timeline as one mono WAV.

The Qt Multimedia backend is imported lazily: if it (or the device) is
unavailable, recording continues without audio and the error is logged.
"""

from __future__ import annotations

from pathlib import Path
from typing import Callable

import numpy as np

from .session import Session
from .storage import WavWriter, read_wav_pcm, write_wav


class MicError(RuntimeError):
    pass


class MicBackend:
    """Interface. `read()` returns any PCM bytes captured since last call."""

    sample_rate = 48000
    channels = 1
    sample_width = 2

    def start(self) -> None: ...
    def read(self) -> bytes: return b""
    def stop(self) -> None: ...
    def describe(self) -> str: return "unknown"


class QtMicBackend(MicBackend):
    def __init__(self, device_id: str | None = None):
        try:
            from PySide6.QtMultimedia import QAudioFormat, QAudioSource, QMediaDevices
        except Exception as exc:  # missing libpulse, missing addon, ...
            raise MicError(f"Qt Multimedia unavailable: {exc}") from exc
        devices = QMediaDevices.audioInputs()
        if not devices:
            raise MicError("no microphone found")
        dev = QMediaDevices.defaultAudioInput()
        if device_id:
            for d in devices:
                if bytes(d.id()).decode("utf-8", "replace") == device_id:
                    dev = d
                    break
        if dev.isNull():
            raise MicError("no usable microphone")
        fmt = QAudioFormat()
        fmt.setChannelCount(1)
        fmt.setSampleFormat(QAudioFormat.SampleFormat.Int16)
        for rate in (48000, 44100, 16000):
            fmt.setSampleRate(rate)
            if dev.isFormatSupported(fmt):
                break
        else:
            fmt = dev.preferredFormat()
            if fmt.sampleFormat() != QAudioFormat.SampleFormat.Int16:
                raise MicError("microphone does not support 16-bit PCM")
        self._dev, self._fmt = dev, fmt
        self.sample_rate = fmt.sampleRate()
        self.channels = fmt.channelCount()
        self.sample_width = 2
        self._QAudioSource = QAudioSource
        self._source = None
        self._io = None

    def describe(self) -> str:
        return self._dev.description()

    def start(self) -> None:
        self._source = self._QAudioSource(self._dev, self._fmt)
        self._source.setBufferSize(self.sample_rate * self.channels * 2 * 4)  # ~4 s: survives GUI stalls
        self._io = self._source.start()
        if self._io is None:
            raise MicError(f"could not open microphone (error {self._source.error()})")

    def read(self) -> bytes:
        if self._io is None:
            return b""
        if self._source is not None and self._source.error().value != 0:
            raise MicError(f"microphone error {self._source.error()}")
        data = self._io.readAll()
        return bytes(data.data()) if data else b""

    def stop(self) -> None:
        if self._source is not None:
            tail = b""
            try:
                tail = self.read()
            except MicError:
                pass
            self._pending_tail = tail
            self._source.stop()
        self._source = None
        self._io = None


class AudioRecorder:
    """Owns the backend and segment files. Call `poll()` regularly (~10 Hz)."""

    def __init__(self, session: Session, backend_factory: Callable[[], MicBackend],
                 on_error: Callable[[str], None] | None = None):
        self.session = session
        self._factory = backend_factory
        self.on_error = on_error or (lambda msg: None)
        self.backend: MicBackend | None = None
        self.writer: WavWriter | None = None
        self.failed = False
        self._index = 0

    def begin(self, t: float) -> bool:
        if self.failed:
            return False
        try:
            if self.backend is None:
                self.backend = self._factory()
            self.backend.start()
        except Exception as exc:
            self._fail(t, str(exc))
            return False
        self._index += 1
        self._seg_t0 = t
        rel = f"audio/mic_{self._index:04d}.wav"
        self.writer = WavWriter(self.session.path(rel), self.backend.sample_rate,
                                self.backend.channels, self.backend.sample_width)
        self.session.log("audio_segment", t, file=rel, sample_rate=self.backend.sample_rate)
        self.session.manifest.setdefault("audio_segments", []).append({"file": rel, "t_start": round(t, 3)})
        self.session.manifest["mic"] = {"status": "ok", "device": self.backend.describe(),
                                        "sample_rate": self.backend.sample_rate,
                                        "channels": self.backend.channels}
        self.session.save()
        return True

    # Right after a read that returned data the capture buffer is empty, so
    # if the file is still behind media time by more than GAP_PAD_S, samples
    # were lost (e.g. the buffer overflowed during a stall, or the mic was
    # slow to start). Pad with silence so later speech stays at its time.
    GAP_PAD_S = 0.5

    def poll(self, t: float) -> None:
        if self.writer is None or self.backend is None:
            return
        try:
            data = self.backend.read()
            self.writer.write(data)
        except Exception as exc:
            self._close_writer()
            self._stop_backend()
            self._fail(t, str(exc))
            return
        if not data:
            return
        rate = self.writer.sample_rate
        missing = int((t - self._seg_t0) * rate) - self.writer.frames
        if missing > self.GAP_PAD_S * rate:
            frame = self.writer.channels * self.writer.sample_width
            self.writer.write(b"\x00" * (missing * frame))
            self.session.log("audio_gap", t, seconds=round(missing / rate, 3))

    def _stop_backend(self) -> None:
        try:
            if self.backend is not None:
                self.backend.stop()
        except Exception:
            pass

    def end(self, t: float) -> None:
        if self.writer is None or self.backend is None:
            return
        try:
            self.writer.write(self.backend.read())
            self.backend.stop()
            self.writer.write(getattr(self.backend, "_pending_tail", b""))
        except Exception as exc:
            self.on_error(str(exc))
        self._close_writer()

    def _close_writer(self) -> None:
        if self.writer is not None:
            self.writer.close()
            self.writer = None

    def _fail(self, t: float, msg: str) -> None:
        self.failed = True
        self._stop_backend()
        self.session.log("mic_error", t, message=msg)
        self.session.manifest["mic"] = {"status": "error", "message": msg}
        self.session.add_error("mic", msg, t)
        self.on_error(msg)


def _to_mono_int16(pcm: bytes, channels: int, width: int) -> np.ndarray:
    if width != 2:
        raise ValueError("only 16-bit PCM is supported")
    arr = np.frombuffer(pcm[: len(pcm) - len(pcm) % (2 * channels)], dtype="<i2")
    if channels > 1:
        arr = arr.reshape(-1, channels).mean(axis=1).astype("<i2")
    return arr


def _resample(arr: np.ndarray, src: int, dst: int) -> np.ndarray:
    if src == dst or arr.size == 0:
        return arr
    n = int(round(arr.size * dst / src))
    x = np.linspace(0, arr.size - 1, n)
    return np.interp(x, np.arange(arr.size), arr.astype(np.float64)).astype("<i2")


def merge_segments(session: Session, out_path: Path, duration: float | None = None) -> dict | None:
    """Place every audio segment at its media start time into one mono WAV."""
    segs = session.audio_segments()
    if not segs:
        return None
    parts = []
    rate = None
    for seg in segs:
        try:
            info, pcm = read_wav_pcm(seg["path"])
        except (ValueError, OSError):
            continue
        rate = rate or info["sample_rate"]
        mono = _to_mono_int16(pcm, info["channels"], info["sample_width"])
        parts.append((float(seg["t_start"]), _resample(mono, info["sample_rate"], rate)))
    if not parts or rate is None:
        return None
    end = max(t0 + a.size / rate for t0, a in parts)
    total_s = max(end, duration or 0.0)
    out = np.zeros(int(round(total_s * rate)), dtype="<i2")
    for t0, a in parts:
        start = int(round(t0 * rate))
        n = min(a.size, out.size - start)
        if n > 0:
            out[start:start + n] = a[:n]
    write_wav(out_path, out.tobytes(), rate, 1, 2)
    return {"file": str(out_path), "sample_rate": rate, "duration": out.size / rate, "segments": len(parts)}
