"""Session clock based on a monotonic time source.

"Media time" is the canonical relative timestamp used everywhere in a
session: seconds since recording started, excluding paused intervals.
Video frame n is shown at media time n / fps, audio segments are placed by
the media time at which they began, and every event carries a media time.
"""

from __future__ import annotations

import threading
import time
from typing import Callable

IDLE, RECORDING, PAUSED, STOPPED = "idle", "recording", "paused", "stopped"


class ClockError(RuntimeError):
    pass


class SessionClock:
    def __init__(self, time_fn: Callable[[], float] = time.monotonic):
        self._time = time_fn
        self._lock = threading.Lock()
        self.state = IDLE
        self._start_mono: float | None = None
        self._run_start_mono = 0.0  # monotonic time when current run began
        self._accumulated = 0.0  # media seconds from finished runs
        self._stop_media = 0.0

    # -- transitions -------------------------------------------------
    def start(self) -> float:
        with self._lock:
            if self.state != IDLE:
                raise ClockError(f"cannot start from {self.state}")
            now = self._time()
            self._start_mono = now
            self._run_start_mono = now
            self.state = RECORDING
            return 0.0

    def pause(self) -> float:
        with self._lock:
            if self.state != RECORDING:
                raise ClockError(f"cannot pause from {self.state}")
            self._accumulated += self._time() - self._run_start_mono
            self.state = PAUSED
            return self._accumulated

    def resume(self) -> float:
        with self._lock:
            if self.state != PAUSED:
                raise ClockError(f"cannot resume from {self.state}")
            self._run_start_mono = self._time()
            self.state = RECORDING
            return self._accumulated

    def stop(self) -> float:
        with self._lock:
            if self.state == RECORDING:
                self._accumulated += self._time() - self._run_start_mono
            elif self.state != PAUSED:
                raise ClockError(f"cannot stop from {self.state}")
            self.state = STOPPED
            self._stop_media = self._accumulated
            return self._accumulated

    # -- queries -----------------------------------------------------
    def now(self) -> float:
        """Current media time in seconds (frozen while paused/stopped)."""
        with self._lock:
            if self.state == RECORDING:
                return self._accumulated + (self._time() - self._run_start_mono)
            if self.state in (PAUSED, STOPPED):
                return self._accumulated
            return 0.0

    def wall_elapsed(self) -> float:
        """Seconds since start including pauses (for diagnostics only)."""
        with self._lock:
            if self._start_mono is None:
                return 0.0
            return self._time() - self._start_mono

    @property
    def running(self) -> bool:
        return self.state == RECORDING


def timecode(seconds: float, millis: bool = False) -> str:
    """Format seconds as H:MM:SS or H:MM:SS.mmm (relative timestamp)."""
    if seconds < 0:
        seconds = 0.0
    total_ms = int(round(seconds * 1000))
    h, rem = divmod(total_ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    if millis:
        return f"{h}:{m:02d}:{s:02d}.{ms:03d}"
    return f"{h}:{m:02d}:{s:02d}"
