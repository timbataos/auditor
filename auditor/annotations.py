"""Drawing annotations: a Qt-free data model plus QPainter rendering.

Shapes are stored in *logical screen coordinates* relative to the recorded
screen's top-left. Rendering takes a scale factor (device pixel ratio) so
annotated screenshots line up with native-resolution captures.
"""

from __future__ import annotations

import itertools
import math
from dataclasses import dataclass, field

KINDS = ("pen", "arrow", "circle")
DEFAULT_COLOR = "#ff2d55"


@dataclass
class Shape:
    kind: str
    points: list[tuple[float, float]]
    color: str = DEFAULT_COLOR
    width: float = 4.0
    id: int = 0

    def to_dict(self) -> dict:
        return {"id": self.id, "kind": self.kind, "color": self.color, "width": self.width,
                "points": [[round(x, 1), round(y, 1)] for x, y in self.points]}

    @classmethod
    def from_dict(cls, d: dict) -> "Shape":
        return cls(kind=d["kind"], points=[tuple(p) for p in d["points"]],
                   color=d.get("color", DEFAULT_COLOR), width=float(d.get("width", 4.0)), id=int(d.get("id", 0)))


@dataclass
class AnnotationLayer:
    shapes: list[Shape] = field(default_factory=list)
    _ids: itertools.count = field(default_factory=lambda: itertools.count(1), repr=False)

    def add(self, kind: str, points: list[tuple[float, float]], color: str = DEFAULT_COLOR,
            width: float = 4.0) -> Shape | None:
        if kind not in KINDS:
            raise ValueError(f"unknown shape kind {kind!r}")
        if not points or (kind in ("arrow", "circle") and len(points) < 2):
            return None
        if kind in ("arrow", "circle"):
            points = [points[0], points[-1]]
            if math.dist(points[0], points[1]) < 3:
                return None
        shape = Shape(kind, list(points), color, width, next(self._ids))
        self.shapes.append(shape)
        return shape

    def undo(self) -> Shape | None:
        return self.shapes.pop() if self.shapes else None

    def clear(self) -> int:
        n = len(self.shapes)
        self.shapes.clear()
        return n

    def __len__(self) -> int:
        return len(self.shapes)

    @classmethod
    def replay(cls, events: list[dict], until: float) -> "AnnotationLayer":
        """Rebuild the visible layer at media time `until` from events."""
        layer = cls()
        for e in events:
            if e["t"] > until:
                break
            if e["type"] == "annotation_add":
                layer.shapes.append(Shape.from_dict(e["shape"]))
            elif e["type"] == "annotation_undo" and layer.shapes:
                layer.shapes.pop()
            elif e["type"] == "annotation_clear":
                layer.shapes.clear()
        return layer


def arrow_head(p0: tuple[float, float], p1: tuple[float, float], size: float) -> list[tuple[float, float]]:
    ang = math.atan2(p1[1] - p0[1], p1[0] - p0[0])
    spread = math.radians(28)
    return [
        (p1[0] - size * math.cos(ang - spread), p1[1] - size * math.sin(ang - spread)),
        p1,
        (p1[0] - size * math.cos(ang + spread), p1[1] - size * math.sin(ang + spread)),
    ]


def paint_shapes(painter, shapes: list[Shape], scale: float = 1.0) -> None:
    """Draw shapes with an active QPainter (any paint device)."""
    from PySide6.QtCore import QPointF, QRectF, Qt
    from PySide6.QtGui import QColor, QPainter, QPainterPath, QPen

    painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
    for s in shapes:
        pen = QPen(QColor(s.color), s.width * scale)
        pen.setCapStyle(Qt.PenCapStyle.RoundCap)
        pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
        painter.setPen(pen)
        painter.setBrush(Qt.BrushStyle.NoBrush)
        pts = [QPointF(x * scale, y * scale) for x, y in s.points]
        if s.kind == "pen":
            if len(pts) == 1:
                painter.drawPoint(pts[0])
                continue
            path = QPainterPath(pts[0])
            for p in pts[1:]:
                path.lineTo(p)
            painter.drawPath(path)
        elif s.kind == "arrow":
            painter.drawLine(pts[0], pts[1])
            head = arrow_head((pts[0].x(), pts[0].y()), (pts[1].x(), pts[1].y()), (12 + s.width * 2) * scale)
            path = QPainterPath(QPointF(*head[0]))
            path.lineTo(QPointF(*head[1]))
            path.lineTo(QPointF(*head[2]))
            painter.drawPath(path)
        elif s.kind == "circle":
            painter.drawEllipse(QRectF(pts[0], pts[1]).normalized())


def paint_marker_badge(painter, number: int, scale: float = 1.0) -> None:
    from PySide6.QtCore import QRectF, Qt
    from PySide6.QtGui import QColor, QFont

    r = QRectF(12 * scale, 12 * scale, 64 * scale, 36 * scale)
    painter.setPen(Qt.PenStyle.NoPen)
    painter.setBrush(QColor(20, 20, 20, 210))
    painter.drawRoundedRect(r, 8 * scale, 8 * scale)
    font = QFont()
    font.setBold(True)
    font.setPixelSize(int(20 * scale))
    painter.setFont(font)
    painter.setPen(QColor("#ffffff"))
    painter.drawText(r, Qt.AlignmentFlag.AlignCenter, f"#{number}")


def render_annotated(image, shapes: list[Shape], scale: float, marker: int | None = None):
    """Return a copy of a QImage with shapes (and optional marker badge)."""
    from PySide6.QtGui import QImage, QPainter

    out = image.convertToFormat(QImage.Format.Format_ARGB32)
    p = QPainter(out)
    try:
        paint_shapes(p, shapes, scale)
        if marker is not None:
            paint_marker_badge(p, marker, scale)
    finally:
        p.end()
    return out
