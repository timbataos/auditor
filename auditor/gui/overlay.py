"""Transparent full-screen drawing overlay (pen, arrow, circle)."""

from __future__ import annotations

from PySide6.QtCore import QPointF, QRectF, Qt, Signal
from PySide6.QtGui import QColor, QFont, QPainter, QPen
from PySide6.QtWidgets import QWidget

from ..annotations import AnnotationLayer, Shape, paint_shapes


class Overlay(QWidget):
    shape_added = Signal(object)   # Shape
    exit_requested = Signal()

    def __init__(self, screen, color: str = "#ff2d55", width: float = 4.0):
        super().__init__(None)
        self.setWindowTitle("Auditor drawing layer")
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating, True)
        self.layer = AnnotationLayer()
        self.tool = "pen"
        self.color, self.pen_width = color, width
        self.drawing = False
        self._current: list[tuple[float, float]] = []
        self.set_screen(screen)
        self._apply_flags()

    def set_screen(self, screen) -> None:
        self._screen = screen
        self.setGeometry(screen.geometry())

    def _apply_flags(self) -> None:
        flags = (Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint
                 | Qt.WindowType.Tool | Qt.WindowType.NoDropShadowWindowHint)
        if not self.drawing:
            flags |= Qt.WindowType.WindowTransparentForInput
        visible = self.isVisible()
        self.setWindowFlags(flags)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, not self.drawing)
        if visible or self.drawing or len(self.layer):
            self.setGeometry(self._screen.geometry())
            self.show()

    def set_drawing(self, on: bool) -> None:
        if on == self.drawing:
            return
        self.drawing = on
        self._current = []
        self._apply_flags()
        if on:
            self.setCursor(Qt.CursorShape.CrossCursor)
            self.raise_()
            self.activateWindow()
            self.setFocus()
        else:
            self.unsetCursor()
        self.sync_visibility()
        self.update()

    def sync_visibility(self) -> None:
        """Only keep the overlay on screen when it has something to show."""
        if self.drawing or len(self.layer):
            if not self.isVisible():
                self.show()
        elif self.isVisible():
            self.hide()

    def set_tool(self, tool: str) -> None:
        self.tool = tool

    def shapes(self) -> list[Shape]:
        return list(self.layer.shapes)

    def undo(self) -> Shape | None:
        s = self.layer.undo()
        self.sync_visibility()
        self.update()
        return s

    def clear(self) -> int:
        n = self.layer.clear()
        self.sync_visibility()
        self.update()
        return n

    # -- input -------------------------------------------------------
    def mousePressEvent(self, e):
        if self.drawing and e.button() == Qt.MouseButton.LeftButton:
            self._current = [(e.position().x(), e.position().y())]
            self.update()

    def mouseMoveEvent(self, e):
        if self.drawing and self._current:
            p = (e.position().x(), e.position().y())
            if self.tool == "pen":
                self._current.append(p)
            else:
                self._current = [self._current[0], p]
            self.update()

    def mouseReleaseEvent(self, e):
        if self.drawing and self._current and e.button() == Qt.MouseButton.LeftButton:
            shape = self.layer.add(self.tool, self._current, self.color, self.pen_width)
            self._current = []
            self.update()
            if shape:
                self.shape_added.emit(shape)

    def keyPressEvent(self, e):
        # Only Escape is acted on; key presses are never recorded.
        if e.key() == Qt.Key.Key_Escape:
            self.exit_requested.emit()
        else:
            super().keyPressEvent(e)

    # -- painting ----------------------------------------------------
    def paintEvent(self, _e):
        p = QPainter(self)
        shapes = list(self.layer.shapes)
        if self._current:
            pts = self._current if self.tool == "pen" else [self._current[0], self._current[-1]]
            if self.tool == "pen" or len(pts) == 2:
                shapes.append(Shape(self.tool, pts, self.color, self.pen_width))
        paint_shapes(p, shapes, 1.0)
        if self.drawing:
            # Thin frame + hint so the user knows clicks now draw.
            p.setPen(QPen(QColor(255, 45, 85, 200), 3))
            p.setBrush(Qt.BrushStyle.NoBrush)
            p.drawRect(self.rect().adjusted(1, 1, -2, -2))
            hint = QRectF(self.width() / 2 - 190, 8, 380, 30)
            p.setPen(Qt.PenStyle.NoPen)
            p.setBrush(QColor(20, 20, 20, 200))
            p.drawRoundedRect(hint, 8, 8)
            f = QFont()
            f.setPixelSize(14)
            p.setFont(f)
            p.setPen(QColor("white"))
            p.drawText(hint, Qt.AlignmentFlag.AlignCenter, f"Drawing: {self.tool}. Press Esc to stop.")
        p.end()
