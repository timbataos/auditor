"""Small floating toolbar with a clear recording indicator."""

from __future__ import annotations

from PySide6.QtCore import QPoint, Qt, QTimer, Signal
from PySide6.QtWidgets import (QButtonGroup, QFrame, QHBoxLayout, QLabel, QMenu, QToolButton,
                               QWidget)

from ..clock import timecode

STYLE = """
#bar{background:#1f1f23;border:1px solid #3a3a42;border-radius:10px}
QToolButton{color:#f2f2f5;background:transparent;border:1px solid transparent;border-radius:6px;
  padding:4px 7px;font-size:13px}
QToolButton:hover{background:#34343c}
QToolButton:focus{border:1px solid #8ab4ff}
QToolButton:checked{background:#5a2330;border-color:#ff5a7a}
QToolButton:disabled{color:#6d6d78}
QLabel#state{color:#f2f2f5;font:600 13px;padding:0 6px;min-width:118px}
QLabel#grip{color:#7d7d88;padding:0 2px}
"""


class Toolbar(QWidget):
    action = Signal(str)          # toggle_record, pause_resume, marker, draw_toggle, ...
    tool_changed = Signal(str)    # pen / arrow / circle

    def __init__(self, shortcuts: dict[str, str]):
        super().__init__(None)
        self.setWindowTitle("Auditor")
        self.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                            | Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setStyleSheet(STYLE)
        self._drag: QPoint | None = None
        self._blink = False
        self.shortcuts = shortcuts

        frame = QFrame(self)
        frame.setObjectName("bar")
        outer = QHBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.addWidget(frame)
        row = QHBoxLayout(frame)
        row.setContentsMargins(6, 4, 6, 4)
        row.setSpacing(2)

        grip = QLabel("⋮⋮")
        grip.setObjectName("grip")
        grip.setToolTip("Drag to move")
        row.addWidget(grip)
        self.state_label = QLabel("○ Ready")
        self.state_label.setObjectName("state")
        self.state_label.setAccessibleName("Recording state")
        row.addWidget(self.state_label)

        def btn(text, tip, act=None, checkable=False):
            b = QToolButton()
            b.setText(text)
            sc = self.shortcuts.get(act or "", "")
            b.setToolTip(f"{tip} ({sc})" if sc else tip)
            b.setAccessibleName(tip)
            b.setCheckable(checkable)
            if act:
                b.clicked.connect(lambda _=False, a=act: self.action.emit(a))
            row.addWidget(b)
            return b

        self.rec_btn = btn("● Record", "Start or stop recording", "toggle_record")
        self.pause_btn = btn("❚❚", "Pause or resume", "pause_resume")
        self.marker_btn = btn("⚑ Marker", "Add numbered marker with screenshots", "marker")
        self.shot_btn = btn("📷", "Take screenshot", "screenshot")
        self.draw_btn = btn("✎ Draw", "Drawing on or off", "draw_toggle", checkable=True)
        self.tools = QButtonGroup(self)
        self.tool_btns = {}
        for key, label, tip in (("pen", "〰", "Pen"), ("arrow", "➚", "Arrow"), ("circle", "◯", "Circle")):
            b = btn(label, f"{tip} tool", checkable=True)
            b.clicked.connect(lambda _=False, k=key: self.tool_changed.emit(k))
            self.tools.addButton(b)
            self.tool_btns[key] = b
        self.tool_btns["pen"].setChecked(True)
        self.undo_btn = btn("↶", "Undo last drawing", "undo")
        self.clear_btn = btn("⌫", "Clear drawings", "clear")
        more = btn("☰", "More")
        menu = QMenu(more)
        menu.addAction("Review and export…", lambda: self.action.emit("open_review"))
        menu.addAction("Settings…", lambda: self.action.emit("open_settings"))
        menu.addAction("Open sessions folder", lambda: self.action.emit("open_folder"))
        menu.addSeparator()
        menu.addAction("Quit Auditor", lambda: self.action.emit("quit"))
        more.setMenu(menu)
        more.setPopupMode(QToolButton.ToolButtonPopupMode.InstantPopup)

        self._timer = QTimer(self)
        self._timer.setInterval(500)
        self._timer.timeout.connect(self._tick)
        self._elapsed_fn = lambda: 0.0
        self._state = "idle"
        self.set_state("idle")

    # -- state display ----------------------------------------------
    def set_state(self, state: str, elapsed_fn=None, warning: str | None = None) -> None:
        self._state = state
        if elapsed_fn:
            self._elapsed_fn = elapsed_fn
        active = state in ("recording", "paused")
        self.rec_btn.setText("■ Stop" if active else "● Record")
        self.pause_btn.setEnabled(active)
        self.pause_btn.setText("▶" if state == "paused" else "❚❚")
        self.pause_btn.setAccessibleName("Resume" if state == "paused" else "Pause")
        for b in (self.marker_btn, self.shot_btn):
            b.setEnabled(active)
        if active:
            self._timer.start()
        else:
            self._timer.stop()
        self._tick()
        if warning:
            self.state_label.setToolTip(warning)

    def _tick(self) -> None:
        if self._state == "recording":
            self._blink = not self._blink
            dot = "●" if self._blink else "○"
            self.state_label.setText(f"{dot} REC {timecode(self._elapsed_fn())}")
            self.state_label.setStyleSheet("color:#ff4d6d")
        elif self._state == "paused":
            self.state_label.setText(f"❚❚ Paused {timecode(self._elapsed_fn())}")
            self.state_label.setStyleSheet("color:#ffcc4d")
        elif self._state == "busy":
            self.state_label.setText("… Saving")
            self.state_label.setStyleSheet("color:#8ab4ff")
        else:
            self.state_label.setText("○ Ready")
            self.state_label.setStyleSheet("color:#f2f2f5")

    def set_drawing(self, on: bool) -> None:
        self.draw_btn.setChecked(on)

    def set_tool(self, tool: str) -> None:
        if tool in self.tool_btns:
            self.tool_btns[tool].setChecked(True)

    # -- dragging ----------------------------------------------------
    def mousePressEvent(self, e):
        if e.button() == Qt.MouseButton.LeftButton:
            self._drag = e.globalPosition().toPoint() - self.frameGeometry().topLeft()

    def mouseMoveEvent(self, e):
        if self._drag is not None:
            self.move(e.globalPosition().toPoint() - self._drag)

    def mouseReleaseEvent(self, _e):
        self._drag = None
