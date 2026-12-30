import os
import sys
import time
from pathlib import Path

import tempfile

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
# Never touch the real user's config/data folders during tests.
_TMP_HOME = tempfile.mkdtemp(prefix="auditor-test-home-")
os.environ["AUDITOR_CONFIG_DIR"] = os.path.join(_TMP_HOME, "config")
os.environ["AUDITOR_DATA_DIR"] = os.path.join(_TMP_HOME, "data")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np
import pytest

from auditor.audio import MicBackend


class FakeTime:
    def __init__(self, t: float = 100.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt


def solid_frame(w: int, h: int, bgr=(200, 80, 20), rect=None, rect_bgr=(255, 255, 255)) -> bytes:
    """Synthetic BGRA frame, optionally with a filled rectangle (x, y, w, h)."""
    arr = np.zeros((h, w, 4), dtype=np.uint8)
    arr[..., 0], arr[..., 1], arr[..., 2], arr[..., 3] = bgr[0], bgr[1], bgr[2], 255
    if rect:
        x, y, rw, rh = rect
        arr[y:y + rh, x:x + rw, :3] = rect_bgr
    return arr.tobytes()


class FakeMic(MicBackend):
    """Produces a 440 Hz tone; amount of PCM follows the fake clock."""

    def __init__(self, ftime: FakeTime, rate: int = 16000, fail_on_start: bool = False):
        self.ftime, self.sample_rate, self.channels, self.sample_width = ftime, rate, 1, 2
        self.fail_on_start = fail_on_start
        self._last = None
        self._phase = 0

    def describe(self):
        return "Synthetic test microphone"

    def start(self):
        if self.fail_on_start:
            raise RuntimeError("synthetic device unplugged")
        self._last = self.ftime()

    def read(self):
        if self._last is None:
            return b""
        now = self.ftime()
        n = int(round((now - self._last) * self.sample_rate))
        self._last += n / self.sample_rate
        idx = np.arange(self._phase, self._phase + n)
        self._phase += n
        return (np.sin(2 * np.pi * 440 * idx / self.sample_rate) * 8000).astype("<i2").tobytes()

    def stop(self):
        self._last = None


def wait_for(pred, timeout=20.0, step=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(step)
    return pred()


@pytest.fixture
def ftime():
    return FakeTime()


@pytest.fixture(scope="session")
def qapp():
    from PySide6.QtWidgets import QApplication

    app = QApplication.instance() or QApplication([])
    yield app
