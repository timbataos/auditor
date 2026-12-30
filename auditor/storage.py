"""Crash-safe file helpers: atomic writes, append-only JSONL and WAV files.

Every file a session depends on is either written atomically (temp file +
fsync + os.replace) or is append-only and readable after a crash (JSONL
tolerates a torn last line; WAV headers are refreshed periodically and can
be repaired from the file length).
"""

from __future__ import annotations

import json
import os
import struct
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Iterator


def atomic_write_bytes(path: Path | str, data: bytes) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_text(path: Path | str, text: str) -> None:
    atomic_write_bytes(path, text.encode("utf-8"))


def atomic_write_json(path: Path | str, obj: Any) -> None:
    atomic_write_text(path, json.dumps(obj, indent=2, ensure_ascii=False, sort_keys=False) + "\n")


def read_json(path: Path | str, default: Any = None) -> Any:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default


class JsonlWriter:
    """Append-only JSON lines. Thread-safe; fsyncs at most every `sync_every` s."""

    def __init__(self, path: Path | str, sync_every: float = 1.0):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._fh = open(self.path, "a", encoding="utf-8", newline="\n")
        self._lock = threading.Lock()
        self._sync_every = sync_every
        self._last_sync = 0.0

    def append(self, record: dict) -> None:
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            if self._fh is None:
                raise ValueError("writer closed")
            self._fh.write(line + "\n")
            self._fh.flush()
            now = time.monotonic()
            if now - self._last_sync >= self._sync_every:
                os.fsync(self._fh.fileno())
                self._last_sync = now

    def close(self) -> None:
        with self._lock:
            if self._fh is not None:
                self._fh.flush()
                os.fsync(self._fh.fileno())
                self._fh.close()
                self._fh = None


def read_jsonl(path: Path | str) -> Iterator[dict]:
    """Yield records; silently skip a torn/corrupt line (e.g. after a crash)."""
    try:
        fh = open(path, "r", encoding="utf-8")
    except FileNotFoundError:
        return
    with fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                yield obj


# --------------------------------------------------------------------- WAV
WAV_HEADER_SIZE = 44


def _wav_header(data_bytes: int, sample_rate: int, channels: int, sample_width: int) -> bytes:
    byte_rate = sample_rate * channels * sample_width
    block_align = channels * sample_width
    return (
        b"RIFF"
        + struct.pack("<I", 36 + data_bytes)
        + b"WAVEfmt "
        + struct.pack("<IHHIIHH", 16, 1, channels, sample_rate, byte_rate, block_align, sample_width * 8)
        + b"data"
        + struct.pack("<I", data_bytes)
    )


class WavWriter:
    """PCM WAV writer whose header is kept valid every `refresh_every` s."""

    def __init__(self, path: Path | str, sample_rate: int, channels: int = 1,
                 sample_width: int = 2, refresh_every: float = 2.0):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.sample_rate, self.channels, self.sample_width = sample_rate, channels, sample_width
        self._fh = open(self.path, "wb")
        self._fh.write(_wav_header(0, sample_rate, channels, sample_width))
        self.data_bytes = 0
        self._refresh_every = refresh_every
        self._last_refresh = time.monotonic()

    @property
    def frames(self) -> int:
        return self.data_bytes // (self.channels * self.sample_width)

    @property
    def duration(self) -> float:
        return self.frames / float(self.sample_rate)

    def write(self, pcm: bytes) -> None:
        if not pcm:
            return
        self._fh.write(pcm)
        self.data_bytes += len(pcm)
        if time.monotonic() - self._last_refresh >= self._refresh_every:
            self._refresh_header()

    def _refresh_header(self) -> None:
        pos = self._fh.tell()
        self._fh.seek(0)
        self._fh.write(_wav_header(self.data_bytes, self.sample_rate, self.channels, self.sample_width))
        self._fh.seek(pos)
        self._fh.flush()
        os.fsync(self._fh.fileno())
        self._last_refresh = time.monotonic()

    def close(self) -> None:
        if self._fh is None:
            return
        # Drop a trailing partial sample frame so the file stays well-formed.
        frame = self.channels * self.sample_width
        extra = self.data_bytes % frame
        if extra:
            self._fh.truncate(WAV_HEADER_SIZE + self.data_bytes - extra)
            self.data_bytes -= extra
            self._fh.seek(0, os.SEEK_END)
        self._refresh_header()
        self._fh.close()
        self._fh = None


def read_wav_info(path: Path | str) -> dict:
    with open(path, "rb") as fh:
        hdr = fh.read(WAV_HEADER_SIZE)
    if len(hdr) < WAV_HEADER_SIZE or hdr[:4] != b"RIFF" or hdr[8:12] != b"WAVE":
        raise ValueError(f"not a PCM WAV file: {path}")
    _, _, channels, rate, _, _, bits = struct.unpack("<IHHIIHH", hdr[16:36])
    data_bytes = struct.unpack("<I", hdr[40:44])[0]
    return {"channels": channels, "sample_rate": rate, "sample_width": bits // 8, "data_bytes": data_bytes}


def repair_wav(path: Path | str) -> bool:
    """Fix header sizes from the actual file length. Returns True if changed."""
    path = Path(path)
    info = read_wav_info(path)
    size = path.stat().st_size
    frame = info["channels"] * info["sample_width"]
    actual = max(0, size - WAV_HEADER_SIZE)
    actual -= actual % frame
    if actual == info["data_bytes"] and size == WAV_HEADER_SIZE + actual:
        return False
    with open(path, "r+b") as fh:
        fh.truncate(WAV_HEADER_SIZE + actual)
        fh.seek(0)
        fh.write(_wav_header(actual, info["sample_rate"], info["channels"], info["sample_width"]))
        fh.flush()
        os.fsync(fh.fileno())
    return True


def read_wav_pcm(path: Path | str) -> tuple[dict, bytes]:
    info = read_wav_info(path)
    with open(path, "rb") as fh:
        fh.seek(WAV_HEADER_SIZE)
        data = fh.read(info["data_bytes"])
    return info, data


def write_wav(path: Path | str, pcm: bytes, sample_rate: int, channels: int = 1, sample_width: int = 2) -> None:
    atomic_write_bytes(path, _wav_header(len(pcm), sample_rate, channels, sample_width) + pcm)
