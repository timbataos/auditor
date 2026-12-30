"""Pick deduplicated scene keyframes plus periodic frames from the video."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Iterable, Iterator

import numpy as np

from . import ffmpeg

THUMB_W, THUMB_H = 160, 90  # enough to see a dialog, a banner or a changed button


def iter_thumbs(video: Path, sample_fps: float = 2.0) -> Iterator[np.ndarray]:
    """Stream small grey frames from the video (constant memory)."""
    size = THUMB_W * THUMB_H
    proc = ffmpeg.popen(["-loglevel", "error", "-nostdin", "-i", str(video),
                         "-vf", f"fps={sample_fps},scale={THUMB_W}:{THUMB_H}:flags=area,format=gray",
                         "-f", "rawvideo", "-"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        while True:
            buf = proc.stdout.read(size)
            if len(buf) < size:
                break
            yield np.frombuffer(buf, dtype=np.uint8).reshape(THUMB_H, THUMB_W)
    finally:
        proc.stdout.close()
        err = proc.stderr.read().decode("utf-8", "replace")
        proc.stderr.close()
        if proc.wait() != 0:
            raise RuntimeError(err[-400:])


def decode_thumbs(video: Path, sample_fps: float = 2.0) -> tuple[list[np.ndarray], float]:
    return list(iter_thumbs(video, sample_fps)), sample_fps


def _block_mean(thumb: np.ndarray, rows: int, cols: int) -> np.ndarray:
    ys = np.linspace(0, thumb.shape[0], rows + 1).astype(int)
    xs = np.linspace(0, thumb.shape[1], cols + 1).astype(int)
    return np.array([[thumb[ys[r]:ys[r + 1], xs[c]:xs[c + 1]].mean() for c in range(cols)]
                     for r in range(rows)])


def dhash(thumb: np.ndarray) -> int:
    """128-bit fingerprint: difference hash (gradients) + average hash
    (layout), so flat screens with different layouts still differ."""
    small = _block_mean(thumb.astype(np.float64), 8, 9)
    d_bits = (small[:, 1:] > small[:, :-1]).flatten()
    a = small[:, :8]
    a_bits = (a > a.mean()).flatten()
    bits = np.concatenate([d_bits, a_bits])
    return int("".join("1" if b else "0" for b in bits), 2)


def hamming(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


def changed_fraction(a: np.ndarray, b: np.ndarray, level: int = 18) -> float:
    return float(np.mean(np.abs(a.astype(np.int16) - b.astype(np.int16)) > level))


def plan_keyframes(thumbs: Iterable[np.ndarray], sample_fps: float, periodic_s: float = 30.0,
                   scene_frac: float = 0.015, settle_frac: float = 0.002, settle_max_s: float = 2.0,
                   dup_frac: float = 0.003, max_frames: int = 60) -> list[dict]:
    """Return [{'t', 'reason'}] sorted by time.

    A scene frame is taken once the picture settles after a change of more
    than scene_frac of the pixels (or after settle_max_s). Periodic frames
    are added every periodic_s. Any frame that differs from an already kept
    frame in fewer than dup_frac of its pixels is a duplicate and skipped
    (so returning to an earlier screen adds nothing)."""
    kept: list[dict] = []
    kept_thumbs: list[np.ndarray] = []

    def keep(i: int, thumb: np.ndarray, reason: str) -> None:
        if any(changed_fraction(thumb, k) < dup_frac for k in kept_thumbs):
            return
        kept_thumbs.append(thumb)
        kept.append({"t": round(i / sample_fps, 3), "reason": reason})

    ref = prev = None
    pending = None  # index where a change started
    next_periodic = periodic_s
    settle_frames = max(1, int(settle_max_s * sample_fps))
    for i, cur in enumerate(thumbs):
        if i == 0:
            keep(0, cur, "first")
            ref = prev = cur
            continue
        if pending is None and changed_fraction(cur, ref) > scene_frac:
            pending = i
        if pending is not None:
            # Settled: this frame equals the previous one, so the stable
            # picture began at i-1 (if that is after the change started).
            settled = i > pending and changed_fraction(cur, prev) <= settle_frac
            if settled or i - pending >= settle_frames:
                j, frame = (i - 1, prev) if settled else (i, cur)
                keep(j, frame, "scene")
                ref = frame
                pending = None
        if periodic_s and i / sample_fps >= next_periodic:
            keep(i, cur, "periodic")
            next_periodic += periodic_s
        prev = cur
    if len(kept) > max_frames:
        scenes = [k for k in kept if k["reason"] != "periodic"]
        pool = scenes if len(scenes) >= max_frames else kept
        idx = np.linspace(0, len(pool) - 1, max_frames).round().astype(int)
        kept = [pool[j] for j in sorted(set(idx.tolist()))]
    return sorted(kept, key=lambda k: k["t"])


def keyframe_name(t: float) -> str:
    return f"kf_{int(round(t * 1000)):09d}ms.jpg"


def extract_frame(video: Path, t: float, out: Path, max_width: int = 1600, fmt: str = "jpg") -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    vf = f"scale='min(iw,{max_width})':-2"
    args = ["-y", "-loglevel", "error", "-ss", f"{t:.3f}", "-i", str(video), "-frames:v", "1", "-vf", vf]
    if fmt == "jpg":
        args += ["-q:v", "3"]
    proc = ffmpeg.run(args + [str(out)], timeout=120)
    if proc.returncode != 0 or not out.exists():
        raise RuntimeError(f"could not extract frame at {t}s: {proc.stderr.decode('utf-8', 'replace')[-300:]}")
    return out
