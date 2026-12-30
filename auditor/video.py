"""Screen video encoding: raw frames -> FFmpeg -> segmented Matroska files.

Frames come from a grabber (GUI thread) into a single "latest frame" slot.
A writer thread emits exactly one frame per 1/fps of media time, repeating
the latest frame when grabbing is slow. Frame n therefore always belongs
to media time n/fps, which keeps video, audio and events in sync and makes
pause/resume trivial: while paused, media time stops and no frames are
written.
"""

from __future__ import annotations

import subprocess
import threading
import time
from pathlib import Path
from typing import Callable

from . import ffmpeg

_ENCODER_CACHE: dict[str, bool] = {}


def has_encoder(name: str) -> bool:
    if name not in _ENCODER_CACHE:
        try:
            out = ffmpeg.run(["-encoders"], timeout=30).stdout.decode("utf-8", "replace")
            _ENCODER_CACHE[name] = f" {name} " in out
        except Exception:
            _ENCODER_CACHE[name] = False
    return _ENCODER_CACHE[name]


def codec_args(fps: int) -> tuple[str, list[str]]:
    gop = str(max(1, fps * 2))
    if has_encoder("libx264"):
        return "h264", ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "stillimage",
                        "-crf", "26", "-pix_fmt", "yuv420p", "-g", gop]
    return "mpeg4", ["-c:v", "mpeg4", "-q:v", "4", "-pix_fmt", "yuv420p", "-g", gop]


class EncoderError(RuntimeError):
    pass


class VideoEncoder:
    def __init__(self, out_dir: Path, width: int, height: int, fps: int,
                 clock_fn: Callable[[], float], segment_seconds: int = 30,
                 on_warning: Callable[[str, str], None] | None = None,
                 log_path: Path | None = None):
        self.out_dir = Path(out_dir)
        self.width, self.height, self.fps = int(width), int(height), int(fps)
        self.clock_fn = clock_fn
        self.segment_seconds = segment_seconds
        self.on_warning = on_warning or (lambda kind, msg: None)
        self.log_path = log_path or (self.out_dir / "ffmpeg.log")
        self.frame_size = self.width * self.height * 4
        self.frames_written = 0
        self.max_lag_frames = 0
        self.codec: str | None = None
        self.error: str | None = None
        self._latest: bytes | None = None
        self._lock = threading.Lock()
        self._final_frames: int | None = None
        self._stop = threading.Event()
        self._proc: subprocess.Popen | None = None
        self._thread: threading.Thread | None = None
        self._log_fh = None

    # -- lifecycle ----------------------------------------------------
    def start(self) -> None:
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.codec, cargs = codec_args(self.fps)
        seg = str(self.segment_seconds)
        args = [
            "-loglevel", "warning",
            "-f", "rawvideo", "-pix_fmt", "bgra", "-s", f"{self.width}x{self.height}",
            "-framerate", str(self.fps), "-i", "-",
            "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
            *cargs,
            "-force_key_frames", f"expr:gte(t,n_forced*{seg})",
            "-f", "segment", "-segment_time", seg, "-segment_format", "matroska",
            str(self.out_dir / "seg_%05d.mkv"),
        ]
        self._log_fh = open(self.log_path, "ab")
        self._proc = ffmpeg.popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=self._log_fh)
        self._thread = threading.Thread(target=self._run, name="auditor-video-writer", daemon=True)
        self._thread.start()

    def submit(self, frame: bytes) -> None:
        """Offer the newest BGRA frame (exact size). Cheap; never blocks."""
        if len(frame) != self.frame_size:
            raise ValueError(f"frame is {len(frame)} bytes, expected {self.frame_size}")
        with self._lock:
            self._latest = frame

    def stop(self, final_media_time: float, timeout: float = 120.0) -> int:
        """Write remaining frames up to final_media_time, then close FFmpeg."""
        self._final_frames = max(1, int(round(final_media_time * self.fps)))
        self._stop.set()
        if self._thread:
            self._thread.join(timeout)
        if self._proc:
            try:
                if self._proc.stdin and not self._proc.stdin.closed:
                    self._proc.stdin.close()
            except OSError:
                pass
            try:
                self._proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                self._proc.kill()
                self.error = self.error or "ffmpeg did not exit in time"
            if self._proc.returncode not in (0, None) and not self.error:
                self.error = f"ffmpeg exited with code {self._proc.returncode}"
        if self._log_fh:
            self._log_fh.close()
        return self.frames_written

    @property
    def alive(self) -> bool:
        return self.error is None and self._proc is not None and self._proc.poll() is None

    # -- writer thread -----------------------------------------------
    def _target(self) -> int:
        if self._final_frames is not None:
            return self._final_frames
        # Frame n covers [n/fps, (n+1)/fps) and is written once that interval
        # has ended, so we never write past the final count set by stop().
        return int(self.clock_fn() * self.fps)

    def _run(self) -> None:
        tick = 1.0 / (self.fps * 4)
        warned_at = 0
        while True:
            with self._lock:
                frame = self._latest
            target = self._target()
            if frame is None or self.frames_written >= target:
                if self._stop.is_set() and (frame is None or self.frames_written >= target):
                    break
                time.sleep(tick)
                continue
            lag = target - self.frames_written
            self.max_lag_frames = max(self.max_lag_frames, lag)
            if lag > self.fps * 3 and self.frames_written - warned_at > self.fps * 30:
                warned_at = self.frames_written
                self.on_warning("encoder_lagging", f"encoder is {lag} frames behind")
            try:
                assert self._proc and self._proc.stdin
                self._proc.stdin.write(frame)
                self.frames_written += 1
            except (BrokenPipeError, OSError, ValueError) as exc:
                self.error = f"ffmpeg pipe closed: {exc}"
                self.on_warning("encoder_failed", self.error)
                break


def concat_segments(segments: list[Path], out_path: Path) -> dict:
    """Join readable segments into one file (stream copy). Unreadable
    segments (e.g. the torn last one after a crash) are skipped."""
    good, skipped = [], []
    for seg in segments:
        try:
            info = ffmpeg.probe_video(seg)
            if info.get("frames"):
                good.append(seg)
            else:
                skipped.append(seg.name)
        except Exception:
            skipped.append(seg.name)
    if not good:
        raise EncoderError("no readable video segments")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    list_file = out_path.with_suffix(".concat.txt")
    def quote(p: Path) -> str:  # concat demuxer quoting: ' -> '\''
        return "'" + p.resolve().as_posix().replace("'", "'\\''") + "'"

    list_file.write_text("".join(f"file {quote(p)}\n" for p in good), encoding="utf-8")
    tmp = out_path.with_name(out_path.stem + ".tmp" + out_path.suffix)
    proc = ffmpeg.run(["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(list_file),
                       "-c", "copy", str(tmp)])
    list_file.unlink(missing_ok=True)
    if proc.returncode != 0:
        tmp.unlink(missing_ok=True)
        raise EncoderError(proc.stderr.decode("utf-8", "replace")[-400:])
    tmp.replace(out_path)
    return {"segments": [p.name for p in good], "skipped": skipped}
