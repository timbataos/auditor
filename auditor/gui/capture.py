"""Screen grabbing (native resolution), cursor/click drawing and screenshots."""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

from PySide6.QtCore import QPointF, Qt
from PySide6.QtGui import QColor, QCursor, QGuiApplication, QImage, QPainter, QPen, QPolygonF

from ..annotations import paint_shapes

WDA_EXCLUDEFROMCAPTURE = 0x11


def exclude_from_capture(widget) -> bool:
    """Windows 10 2004+: keep this window out of screen captures."""
    if sys.platform != "win32":
        return False
    try:
        import ctypes

        return bool(ctypes.windll.user32.SetWindowDisplayAffinity(int(widget.winId()), WDA_EXCLUDEFROMCAPTURE))
    except Exception:
        return False


def pick_screen(index: int):
    screens = QGuiApplication.screens()
    if not screens:
        return None
    return screens[index] if 0 <= index < len(screens) else QGuiApplication.primaryScreen()


def screen_info(screen) -> dict:
    """Native pixel size comes from an actual grab, not from geometry*dpr
    (fractional scaling makes the latter unreliable)."""
    geo = screen.geometry()
    probe = screen.grabWindow(0)
    w, h = (probe.width(), probe.height()) if not probe.isNull() else (
        round(geo.width() * screen.devicePixelRatio()), round(geo.height() * screen.devicePixelRatio()))
    return {"name": screen.name(), "width": w, "height": h, "logical_width": geo.width(),
            "logical_height": geo.height(), "x": geo.x(), "y": geo.y(),
            "dpr": round(screen.devicePixelRatio(), 3), "scale": round(w / max(1, geo.width()), 4)}


class ScreenGrabber:
    """Grabs one screen and returns BGRA bytes of a fixed size."""

    RIPPLE_S = 0.45

    def __init__(self, screen, width: int, height: int):
        self.screen = screen
        self.width, self.height = width, height
        self.geo = screen.geometry()
        self.scale = width / max(1, self.geo.width())
        self.ripples: list[tuple[float, float, float, str]] = []  # (mono_t, x, y, button)
        self.size_changed = False
        self.last_error: str | None = None
        self.composite_shapes = None  # callable -> list[Shape] painted into every frame

    def grab_clean(self) -> QImage | None:
        pix = self.screen.grabWindow(0)
        if pix.isNull():
            self.last_error = "screen grab returned nothing"
            return None
        return pix.toImage()

    def to_local(self, gx: float, gy: float) -> tuple[float, float]:
        """Global logical coordinates -> captured image pixels."""
        return (gx - self.geo.x()) * self.scale, (gy - self.geo.y()) * self.scale

    def add_click(self, gx: float, gy: float, button: str) -> None:
        x, y = self.to_local(gx, gy)
        self.ripples.append((time.monotonic(), x, y, button))

    def _fit(self, img: QImage) -> QImage:
        img = img.convertToFormat(QImage.Format.Format_ARGB32)
        if img.width() == self.width and img.height() == self.height:
            return img
        self.size_changed = True
        canvas = QImage(self.width, self.height, QImage.Format.Format_ARGB32)
        canvas.fill(QColor(0, 0, 0))
        scaled = img.scaled(self.width, self.height, Qt.AspectRatioMode.KeepAspectRatio,
                            Qt.TransformationMode.SmoothTransformation)
        p = QPainter(canvas)
        p.drawImage((self.width - scaled.width()) // 2, (self.height - scaled.height()) // 2, scaled)
        p.end()
        return canvas

    def frame(self) -> bytes | None:
        img = self.grab_clean()
        if img is None:
            return None
        img = self._fit(img)
        p = QPainter(img)
        p.setRenderHint(QPainter.RenderHint.Antialiasing, True)
        if self.composite_shapes is not None:
            paint_shapes(p, self.composite_shapes(), self.scale)
        self._paint_ripples(p)
        pos = QCursor.pos()
        if self.geo.contains(pos):
            self._paint_cursor(p, *self.to_local(pos.x(), pos.y()))
        p.end()
        return bytes(img.constBits())

    def _paint_ripples(self, p: QPainter) -> None:
        now = time.monotonic()
        self.ripples = [r for r in self.ripples if now - r[0] < self.RIPPLE_S]
        for t0, x, y, button in self.ripples:
            k = (now - t0) / self.RIPPLE_S
            color = QColor(255, 200, 0) if button == "left" else QColor(0, 170, 255)
            color.setAlphaF(max(0.0, 1.0 - k))
            p.setPen(QPen(color, 3 * self.scale))
            p.setBrush(Qt.BrushStyle.NoBrush)
            r = (10 + 22 * k) * self.scale
            p.drawEllipse(QPointF(x, y), r, r)

    def _paint_cursor(self, p: QPainter, x: float, y: float) -> None:
        s = self.scale
        shape = [(0, 0), (0, 17), (4.5, 13), (7.5, 20), (10, 19), (7, 12.5), (12.5, 12.5)]
        poly = QPolygonF([QPointF(x + dx * s, y + dy * s) for dx, dy in shape])
        p.setPen(QPen(QColor(0, 0, 0), 1.2 * s))
        p.setBrush(QColor(255, 255, 255))
        p.drawPolygon(poly)


def save_png_atomic(img: QImage, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.png")
    if not img.save(str(tmp), "PNG"):
        raise OSError(f"could not write {path}")
    os.replace(tmp, path)

