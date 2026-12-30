"""Recording controller. Qt-free: the GUI feeds frames and input, tests feed
synthetic ones. Recording starts only when `start()` is called."""

from __future__ import annotations

from pathlib import Path
from typing import Callable

from .audio import AudioRecorder, MicBackend
from .clock import IDLE, PAUSED, RECORDING, STOPPED, SessionClock
from .session import Session, acquire_lock
from .video import VideoEncoder


class RecorderError(RuntimeError):
    pass


class Recorder:
    def __init__(self, sessions_dir: Path, fps: int = 10,
                 mic_factory: Callable[[], MicBackend] | None = None,
                 clock: SessionClock | None = None,
                 on_warning: Callable[[str, str], None] | None = None,
                 segment_seconds: int = 30):
        self.sessions_dir = Path(sessions_dir)
        self.fps = fps
        self.mic_factory = mic_factory
        self.clock = clock or SessionClock()
        self.on_warning = on_warning or (lambda kind, msg: None)
        self.segment_seconds = segment_seconds
        self.session: Session | None = None
        self.encoder: VideoEncoder | None = None
        self.audio: AudioRecorder | None = None
        self.marker_count = 0
        self.screenshot_count = 0
        self.failed_reason: str | None = None
        self._lock = None

    # -- state -------------------------------------------------------
    @property
    def state(self) -> str:
        return self.clock.state

    def now(self) -> float:
        return self.clock.now()

    @property
    def active(self) -> bool:
        return self.state in (RECORDING, PAUSED)

    # -- transitions -------------------------------------------------
    def start(self, screen: dict) -> Session:
        if self.state != IDLE:
            raise RecorderError("already recorded; create a new Recorder for a new session")
        w, h = int(screen["width"]), int(screen["height"])
        if w <= 0 or h <= 0:
            raise RecorderError("screen has no size")
        self.session = Session.create(self.sessions_dir, fps=self.fps, extra={"screen": screen})
        self._lock = acquire_lock(self.session)
        self.encoder = VideoEncoder(self.session.path("video"), w, h, self.fps, self.clock.now,
                                    segment_seconds=self.segment_seconds, on_warning=self._encoder_warning,
                                    log_path=self.session.path("derived", "ffmpeg.log"))
        try:
            self.encoder.start()
        except Exception as exc:
            self.session.add_error("encoder", str(exc))
            self.session.set_state("failed")
            raise RecorderError(f"could not start video encoder: {exc}") from exc
        self.session.manifest["video"]["codec"] = self.encoder.codec
        self.clock.start()
        self.session.update(state="recording")
        self.session.log("session_start", 0.0, width=w, height=h, fps=self.fps)
        if self.mic_factory is not None:
            self.audio = AudioRecorder(self.session, self.mic_factory,
                                       on_error=lambda m: self.on_warning("mic_error", m))
            self.audio.begin(0.0)
        else:
            self.session.update(mic={"status": "disabled"})
        return self.session

    def pause(self) -> float:
        t = self.clock.pause()
        if self.audio:
            self.audio.end(t)
        self.session.log("pause", t)
        self.session.update(state="paused", duration=round(t, 3))
        return t

    def resume(self) -> float:
        t = self.clock.resume()
        self.session.log("resume", t)
        self.session.update(state="recording")
        if self.audio:
            self.audio.begin(t)
        return t

    def stop(self) -> Session:
        if not self.active:
            raise RecorderError("not recording")
        was_recording = self.state == RECORDING
        t = self.clock.stop()
        if self.audio and was_recording:
            self.audio.end(t)
        frames = self.encoder.stop(t) if self.encoder else 0
        self.session.log("stop", t, frames=frames)
        video = self.session.manifest.setdefault("video", {})
        video.update(frames=frames, max_lag_frames=self.encoder.max_lag_frames if self.encoder else 0)
        if self.encoder and self.encoder.error:
            self.session.add_error("encoder", self.encoder.error, t)
        self.session.update(state="stopped", duration=round(t, 3), marker_count=self.marker_count)
        self.session.close()
        if self._lock is not None:
            self._lock.unlock()
            self._lock = None
        return self.session

    # -- inputs from the GUI ----------------------------------------
    def submit_frame(self, frame: bytes) -> None:
        if self.encoder and self.state == RECORDING:
            self.encoder.submit(frame)

    def poll(self) -> None:
        """Call ~10x per second: drains the mic and checks the encoder."""
        if self.state != RECORDING:
            return
        t = self.now()
        if self.audio:
            self.audio.poll(t)
        if self.encoder and self.encoder.error and self.failed_reason is None:
            self.failed_reason = self.encoder.error

    def next_marker_id(self) -> int:
        self.marker_count += 1
        return self.marker_count

    def add_marker(self, marker_id: int, t: float, clean: str | None, annotated: str | None,
                   annotation_count: int = 0) -> dict:
        self._need_session()
        e = self.session.log("marker", t, id=marker_id, clean=clean, annotated=annotated,
                             annotation_count=annotation_count)
        self.session.update(marker_count=self.marker_count)
        return e

    def next_screenshot_id(self) -> int:
        self.screenshot_count += 1
        return self.screenshot_count

    def add_screenshot(self, t: float, clean: str | None, annotated: str | None, n: int | None = None) -> dict:
        self._need_session()
        if n is None:
            n = self.next_screenshot_id()
        return self.session.log("screenshot", t, n=n, clean=clean, annotated=annotated)

    def log(self, etype: str, **fields) -> dict | None:
        if not self.session or not self.active:
            return None
        return self.session.log(etype, self.now(), **fields)

    def _need_session(self) -> None:
        if not self.session or self.state == STOPPED:
            raise RecorderError("no active session")

    def _encoder_warning(self, kind: str, msg: str) -> None:
        if self.session and self.active:
            try:
                self.session.log("encoder_warning", self.now(), kind=kind, message=msg)
            except Exception:
                pass
        self.on_warning(kind, msg)
