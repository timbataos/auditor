"""Application controller: wires toolbar, overlay, capture, input and recorder."""

from __future__ import annotations

import sys
import time
from pathlib import Path

from PySide6.QtCore import QObject, Qt, QTimer, QUrl, Signal
from PySide6.QtGui import QCursor, QDesktopServices, QGuiApplication, QKeySequence, QShortcut
from PySide6.QtWidgets import QApplication, QInputDialog, QMessageBox

from .. import APP_NAME, __version__
from ..annotations import render_annotated
from ..audio import QtMicBackend
from ..clock import timecode
from ..config import ACTIONS, Config
from ..export import finalize
from ..ffmpeg import FFmpegNotFound, find_ffmpeg
from ..platform_caps import capabilities
from ..pointer import ClickDetector, create_poller
from ..recorder import Recorder, RecorderError
from ..session import Session, find_interrupted, list_sessions, recover
from ..shortcuts import create_backend
from .capture import ScreenGrabber, exclude_from_capture, pick_screen, save_png_atomic, screen_info
from .overlay import Overlay
from .review import ReviewDialog
from .settings import SettingsDialog
from .toolbar import Toolbar
from .worker import Worker


class Bridge(QObject):
    """Moves callbacks from background threads onto the GUI thread."""
    hotkey = Signal(str)
    warning = Signal(str, str)


class AuditorApp(QObject):
    def __init__(self, config: Config, caps: dict | None = None, use_global_hotkeys: bool = True,
                 interactive: bool = True):
        super().__init__()
        self.config = config
        self.caps = caps or capabilities()
        self.interactive = interactive  # False in automated tests: no modal dialogs
        self.bridge = Bridge()
        self.bridge.hotkey.connect(self.do)
        self.bridge.warning.connect(self._on_warning)
        self.recorder: Recorder | None = None
        self.grabber: ScreenGrabber | None = None
        self.last_session: Session | None = None
        self.review: ReviewDialog | None = None
        self._workers: list[Worker] = []
        self.own_windows_excluded = False
        self._pending_captures: set = set()  # delayed screenshot saves not yet run
        self._display_error_logged = False
        self._last_cursor = None
        self._last_cursor_t = 0.0

        self.toolbar = Toolbar(config.shortcuts)
        self.toolbar.action.connect(self.do)
        self.toolbar.tool_changed.connect(self.set_tool)
        self.screen = pick_screen(config.screen_index)
        self.overlay = Overlay(self.screen, config.pen_color, config.pen_width)
        self.overlay.shape_added.connect(self._shape_added)
        self.overlay.exit_requested.connect(lambda: self.set_drawing(False))

        self.poller = create_poller(self.caps["platform"])
        self.clicks = ClickDetector()
        self.grab_timer = QTimer(self)
        self.grab_timer.setTimerType(Qt.TimerType.PreciseTimer)
        self.grab_timer.timeout.connect(self._grab)
        self.poll_timer = QTimer(self)
        self.poll_timer.setInterval(30)
        self.poll_timer.timeout.connect(self._poll)

        self.hotkeys = None
        self._local_shortcuts: list[QShortcut] = []
        self.hotkey_errors: dict[str, str] = {}
        if use_global_hotkeys:
            self._start_hotkeys()
        self._place_toolbar()

    # ------------------------------------------------------------ setup
    def _place_toolbar(self) -> None:
        self.toolbar.adjustSize()
        geo = (self.screen or QGuiApplication.primaryScreen()).availableGeometry()
        self.toolbar.move(geo.x() + (geo.width() - self.toolbar.width()) // 2, geo.y() + 12)

    def _start_hotkeys(self) -> None:
        if self.hotkeys:
            self.hotkeys.stop()
        for sc in self._local_shortcuts:
            sc.setEnabled(False)
            sc.deleteLater()
        self._local_shortcuts = []
        self.hotkeys = create_backend(self.caps["platform"], self.config.shortcuts, self.bridge.hotkey.emit)
        try:
            self.hotkeys.start()
        except Exception as exc:
            self.hotkeys.errors["*"] = str(exc)
        self.hotkey_errors = dict(self.hotkeys.errors)
        # Fallback: shortcuts that work while an Auditor window has focus.
        for action, text in self.config.shortcuts.items():
            if text and (not self.hotkeys.supported or action in self.hotkey_errors or "*" in self.hotkey_errors):
                for w in (self.toolbar, self.overlay):
                    sc = QShortcut(QKeySequence(text), w)
                    sc.setContext(Qt.ShortcutContext.WindowShortcut)
                    sc.activated.connect(lambda a=action: self.do(a))
                    self._local_shortcuts.append(sc)

    def startup_checks(self) -> None:
        try:
            find_ffmpeg()
        except FFmpegNotFound as exc:
            self._message("FFmpeg is missing", str(exc), warn=True)
        for note in self.caps.get("notes", []):
            self.toolbar.state_label.setToolTip(note)
        if self.hotkey_errors and self.interactive:
            lines = [f"{ACTIONS.get(a, a)}: {m}" for a, m in self.hotkey_errors.items()]
            self._message("Some shortcuts are not available",
                          "\n".join(lines) + "\n\nChange them in Settings. Toolbar buttons still work.")
        self.check_recovery()

    def check_recovery(self) -> list[Session]:
        broken = find_interrupted(Path(self.config.sessions_dir))
        if not broken:
            return []
        if self.interactive:
            ans = QMessageBox.question(
                None, APP_NAME,
                f"{len(broken)} recording(s) did not finish properly, for example after a crash or power cut.\n\n"
                "Recover them now? Recovered recordings can be reviewed and exported.")
            if ans != QMessageBox.StandardButton.Yes:
                return []
        for s in broken:
            recover(s)
        self.last_session = broken[-1]
        if self.interactive:
            self.open_review(self.last_session)
        return broken

    # ---------------------------------------------------------- dispatch
    def do(self, action: str) -> None:
        handlers = {
            "toggle_record": self.toggle_record,
            "pause_resume": self.pause_resume,
            "marker": self.marker,
            "screenshot": self.screenshot,
            "draw_toggle": lambda: self.set_drawing(not self.overlay.drawing),
            "undo": self.undo,
            "clear": self.clear,
            "open_review": lambda: self.open_review(),
            "open_settings": self.open_settings,
            "open_folder": self.open_folder,
            "quit": self.quit,
        }
        fn = handlers.get(action)
        if fn:
            fn()

    @property
    def active(self) -> bool:
        return bool(self.recorder and self.recorder.active)

    # --------------------------------------------------------- recording
    def toggle_record(self) -> None:
        if self.active:
            self.stop_recording()
        elif self.recorder is None or self.recorder.state in ("idle", "stopped"):
            self.start_recording()

    def start_recording(self) -> Session | None:
        if not self.caps["screen_capture"] and self.interactive:
            note = " ".join(self.caps.get("notes", []))
            ans = QMessageBox.question(None, APP_NAME, f"{note}\n\nTry to record anyway?")
            if ans != QMessageBox.StandardButton.Yes:
                return None
        self.screen = pick_screen(self.config.screen_index)
        if self.screen is None:
            self._message("No screen", "No screen was found to record.", warn=True)
            return None
        info = screen_info(self.screen)
        self.overlay.set_screen(self.screen)
        self.overlay.winId()  # make sure native windows exist before excluding them
        self.toolbar.winId()
        excluded = exclude_from_capture(self.overlay) and exclude_from_capture(self.toolbar)
        self.grabber = ScreenGrabber(self.screen, info["width"], info["height"])
        self.own_windows_excluded = excluded
        # Always paint drawings into frames ourselves. Where the overlay is
        # also captured (X11), the same shapes land on the same pixels.
        self.grabber.composite_shapes = self.overlay.shapes
        info.update(own_windows_excluded=excluded, platform_kind=self.caps["platform"])
        mic = None
        if self.config.mic_enabled:
            device = self.config.mic_device or None
            mic = lambda: QtMicBackend(device)
        self.recorder = Recorder(Path(self.config.sessions_dir), fps=self.config.fps, mic_factory=mic,
                                 on_warning=self.bridge.warning.emit)
        try:
            session = self.recorder.start(info)
        except RecorderError as exc:
            self._message("Could not start recording", str(exc), warn=True)
            self.recorder = None
            return None
        session.update(capture={"clicks": self.poller.supported, "global_hotkeys": bool(
            self.hotkeys and self.hotkeys.supported), "cursor_log": self.config.log_cursor})
        self._display_error_logged = False
        # Grab at 2x fps for fresh frames; at 1x on very large screens to save CPU.
        factor = 2 if info["width"] * info["height"] <= 2560 * 1600 else 1
        self.grab_timer.start(max(20, int(1000 / self.config.fps / factor)))
        self.poll_timer.start()
        self._grab()
        self.toolbar.set_state("recording", self.recorder.now)
        return session

    def pause_resume(self) -> None:
        if not self.active:
            return
        if self.recorder.state == "recording":
            self.recorder.pause()
            self.toolbar.set_state("paused", self.recorder.now)
        else:
            self.recorder.resume()
            self.toolbar.set_state("recording", self.recorder.now)

    def stop_recording(self, open_review: bool = True) -> Session | None:
        if not self.active:
            return None
        # Save delayed marker/screenshot captures before the session closes.
        for pending in list(self._pending_captures):
            pending()
        self.grab_timer.stop()
        self.poll_timer.stop()
        self.set_drawing(False)
        self.toolbar.set_state("busy")
        QApplication.processEvents()
        session = self.recorder.stop()
        self.last_session = session
        w = Worker(lambda progress: finalize(session, progress))

        def done(_r):
            self.toolbar.set_state("idle")
            if open_review and self.interactive:
                self.open_review(session)

        def failed(msg):
            self.toolbar.set_state("idle")
            self._message("Saving had a problem", msg.split("\n\n")[0], warn=True)

        w.done.connect(done)
        w.failed.connect(failed)
        self._workers.append(w)
        w.start()
        return session

    def _grab(self) -> None:
        if not self.recorder or self.recorder.state != "recording" or not self.grabber:
            return
        frame = self.grabber.frame()
        if frame is None:
            if not self._display_error_logged:
                self._display_error_logged = True
                self.recorder.log("display_error", message=self.grabber.last_error or "grab failed")
            return
        if self.grabber.size_changed and not getattr(self.grabber, "_logged_change", False):
            self.grabber._logged_change = True
            self.recorder.log("display_changed", message="screen size changed; frames are scaled to fit")
        try:
            self.recorder.submit_frame(frame)
        except ValueError as exc:
            self.recorder.log("display_error", message=str(exc))

    def _poll(self) -> None:
        if not self.recorder or not self.active:
            return
        self.recorder.poll()
        if self.recorder.failed_reason:
            reason = self.recorder.failed_reason
            self.stop_recording(open_review=False)
            self._message("Recording stopped", f"Video recording failed: {reason}\nWhat was recorded so far is kept.",
                          warn=True)
            return
        if self.recorder.state != "recording" or not self.grabber:
            return
        pos = QCursor.pos()
        own = self.toolbar.isVisible() and self.toolbar.frameGeometry().contains(pos)
        for button in self.clicks.update(self.poller.buttons()):
            if own or self.overlay.drawing or not self.grabber.geo.contains(pos):
                continue  # clicks on Auditor itself or while drawing are not app usage
            x, y = self.grabber.to_local(pos.x(), pos.y())
            self.recorder.log("click", x=round(x), y=round(y), button=button)
            self.grabber.add_click(pos.x(), pos.y(), button)
        now = time.monotonic()
        if self.config.log_cursor and now - self._last_cursor_t >= 0.2:
            p = (pos.x(), pos.y())
            if p != self._last_cursor and self.grabber.geo.contains(pos):
                x, y = self.grabber.to_local(*p)
                self.recorder.log("cursor", x=round(x), y=round(y))
                self._last_cursor = p
            self._last_cursor_t = now

    def _on_warning(self, kind: str, message: str) -> None:
        if kind == "mic_error":
            self.toolbar.set_state(self.recorder.state if self.recorder else "idle",
                                   warning=f"Microphone problem: {message}. Screen recording continues.")
            self.toolbar.state_label.setText(self.toolbar.state_label.text() + " ⚠ no mic")

    # ------------------------------------------------ markers / screenshots
    def marker(self) -> None:
        if not self.active:
            self.toolbar.state_label.setToolTip("Start recording to add markers.")
            return
        t = self.recorder.now()
        mid = self.recorder.next_marker_id()
        shapes = self.overlay.shapes()

        def saved(clean, annotated):
            self.recorder.add_marker(mid, t, clean, annotated, len(shapes))
            self._flash(f"⚑ Marker #{mid} at {timecode(t)}")

        self._capture(f"m{mid:03d}", mid, shapes, saved)

    def screenshot(self) -> None:
        if not self.active:
            return
        t = self.recorder.now()
        n = self.recorder.next_screenshot_id()  # reserved now: quick repeats never share a file
        shapes = self.overlay.shapes()
        self._capture(f"shot{n:03d}", None, shapes,
                      lambda clean, ann: (self.recorder.add_screenshot(t, clean, ann, n), self._flash("📷 Saved")))

    def _capture(self, prefix: str, marker: int | None, shapes, callback) -> None:
        session = self.recorder.session
        grabber = self.grabber

        def grab_and_save():
            img = grabber.grab_clean()
            if img is None:
                self.recorder.log("display_error", message="screenshot failed")
                callback(None, None)
                return
            clean = f"screenshots/{prefix}_clean.png"
            ann = f"screenshots/{prefix}_annotated.png"
            save_png_atomic(img, session.path(clean))
            save_png_atomic(render_annotated(img, shapes, grabber.scale, marker), session.path(ann))
            callback(clean, ann)

        if self.own_windows_excluded:  # our windows are invisible to capture
            grab_and_save()
            return
        # Otherwise hide our windows briefly so the clean shot is really clean.
        was_tb, was_ov = self.toolbar.isVisible(), self.overlay.isVisible()
        self.toolbar.hide()
        self.overlay.hide()

        done = [False]

        def later():
            if done[0]:
                return  # already run by stop_recording()
            done[0] = True
            self._pending_captures.discard(later)
            try:
                grab_and_save()
            finally:
                if was_tb:
                    self.toolbar.show()
                if was_ov:
                    self.overlay.show()

        self._pending_captures.add(later)
        QTimer.singleShot(150, later)

    def _flash(self, text: str) -> None:
        self.toolbar.state_label.setText(text)

    # ----------------------------------------------------------- drawing
    def set_drawing(self, on: bool) -> None:
        self.overlay.set_drawing(on)
        self.toolbar.set_drawing(on)
        if self.active:
            self.recorder.log("draw_mode", on=on)

    def set_tool(self, tool: str) -> None:
        self.overlay.set_tool(tool)
        self.toolbar.set_tool(tool)
        if not self.overlay.drawing:
            self.set_drawing(True)

    def _shape_added(self, shape) -> None:
        if self.active:
            self.recorder.log("annotation_add", shape=shape.to_dict())

    def undo(self) -> None:
        if self.overlay.undo() and self.active:
            self.recorder.log("annotation_undo")

    def clear(self) -> None:
        if self.overlay.clear() and self.active:
            self.recorder.log("annotation_clear")

    # -------------------------------------------------------- dialogs etc
    def open_review(self, session: Session | None = None) -> None:
        if self.active:
            self._message(APP_NAME, "Stop the recording before reviewing.")
            return
        if session is None:
            sessions = [s for s in list_sessions(Path(self.config.sessions_dir))
                        if s.state in ("stopped", "finalized", "recovered")]
            if not sessions:
                self._message(APP_NAME, "No recordings yet.")
                return
            labels = [f"{s.id} · {timecode(s.manifest.get('duration') or 0)} · "
                      f"{s.manifest.get('marker_count', 0)} markers · {s.state}" for s in reversed(sessions)]
            choice, ok = QInputDialog.getItem(None, APP_NAME, "Choose a recording:", labels, 0, False)
            if not ok:
                return
            session = list(reversed(sessions))[labels.index(choice)]
        self.review = ReviewDialog(session, self.config)
        self.review.show()

    def open_settings(self) -> None:
        if self.active:
            self._message(APP_NAME, "Stop the recording before changing settings.")
            return
        dlg = SettingsDialog(self.config, self.caps)
        if dlg.exec():
            self._start_hotkeys()
            self.toolbar.shortcuts = self.config.shortcuts
            self.screen = pick_screen(self.config.screen_index)
            self.overlay.set_screen(self.screen)

    def open_folder(self) -> None:
        p = Path(self.config.sessions_dir)
        p.mkdir(parents=True, exist_ok=True)
        QDesktopServices.openUrl(QUrl.fromLocalFile(str(p)))

    def quit(self) -> None:
        if self.active:
            if self.interactive:
                ans = QMessageBox.question(None, APP_NAME, "Stop recording and quit? The recording is kept.")
                if ans != QMessageBox.StandardButton.Yes:
                    return
            for pending in list(self._pending_captures):
                pending()
            self.grab_timer.stop()
            self.poll_timer.stop()
            self.recorder.stop()
        self.shutdown()
        QApplication.quit()

    def shutdown(self) -> None:
        if self.hotkeys:
            self.hotkeys.stop()
        self.poller.close()
        for w in self._workers:
            if w.thread:
                w.thread.join(30)

    def _message(self, title: str, text: str, warn: bool = False) -> None:
        if not self.interactive:
            print(f"[{title}] {text}", file=sys.stderr)
            return
        (QMessageBox.warning if warn else QMessageBox.information)(None, title, text)


def run_gui(argv: list[str] | None = None) -> int:
    if sys.platform == "win32":
        try:  # crisp, native-resolution capture on HiDPI displays
            import ctypes

            ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        except Exception:
            pass
    qapp = QApplication.instance() or QApplication(argv or sys.argv)
    qapp.setApplicationName(APP_NAME)
    qapp.setApplicationVersion(__version__)
    qapp.setQuitOnLastWindowClosed(False)
    config = Config.load()
    Path(config.sessions_dir).mkdir(parents=True, exist_ok=True)
    app = AuditorApp(config)
    app.toolbar.show()
    QTimer.singleShot(0, app.startup_checks)
    return qapp.exec()
