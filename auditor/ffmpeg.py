"""Locate and run FFmpeg without requiring a system install."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path


class FFmpegNotFound(RuntimeError):
    pass


def find_ffmpeg() -> str:
    env = os.environ.get("AUDITOR_FFMPEG")
    if env and Path(env).is_file():
        return env
    # Bundled next to a frozen (PyInstaller) executable.
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
        for name in ("ffmpeg.exe", "ffmpeg"):
            cand = base / name
            if cand.is_file():
                return str(cand)
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).is_file():
            return exe
    except Exception:
        pass
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    raise FFmpegNotFound(
        "FFmpeg not found. Install the Python package 'imageio-ffmpeg' or set AUDITOR_FFMPEG."
    )


def _no_window_flags() -> int:
    return 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW


def run(args: list[str], timeout: float | None = 600, input: bytes | None = None) -> subprocess.CompletedProcess:
    exe = find_ffmpeg()
    prefix = [exe, "-hide_banner"] + (["-nostdin"] if input is None else [])
    return subprocess.run(
        [*prefix, *args],
        input=input,
        capture_output=True,
        timeout=timeout,
        creationflags=_no_window_flags(),
    )


def popen(args: list[str], **kw) -> subprocess.Popen:
    exe = find_ffmpeg()
    return subprocess.Popen([exe, "-hide_banner", *args], creationflags=_no_window_flags(), **kw)


def probe_video(path: Path | str) -> dict:
    """Return {'width','height','fps','frames','duration'} by decoding headers.

    imageio-ffmpeg ships no ffprobe, so we count frames with a null decode.
    """
    proc = run(["-i", str(path), "-map", "0:v:0", "-c", "copy", "-f", "null", "-"], timeout=600)
    err = proc.stderr.decode("utf-8", "replace")
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg could not read {path}: {err[-400:]}")
    import re

    info: dict = {"width": None, "height": None, "fps": None, "frames": None, "duration": None}
    m = re.search(r"Video: .*?, (\d{2,5})x(\d{2,5})", err)
    if m:
        info["width"], info["height"] = int(m.group(1)), int(m.group(2))
    m = re.search(r"(\d+(?:\.\d+)?) fps", err)
    if m:
        info["fps"] = float(m.group(1))
    frames = re.findall(r"frame=\s*(\d+)", err)
    if frames:
        info["frames"] = int(frames[-1])
    times = re.findall(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)", err)
    if times:
        h, mi, s = times[-1]
        info["duration"] = int(h) * 3600 + int(mi) * 60 + float(s)
    return info
