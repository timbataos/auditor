"""Build a synthetic session and export it, to see what the outputs look like.

    python scripts/make_demo.py OUT_DIR

Uses generated frames, a generated tone as "microphone" and a made-up
transcript. No real screen, microphone or network is used.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np  # noqa: E402
from PySide6.QtCore import QRect, Qt  # noqa: E402
from PySide6.QtGui import QColor, QFont, QGuiApplication, QImage, QPainter  # noqa: E402

from auditor.annotations import Shape, render_annotated  # noqa: E402
from auditor.clock import SessionClock  # noqa: E402
from auditor.export import export_full_archive, export_review_bundle  # noqa: E402
from auditor.recorder import Recorder  # noqa: E402
from auditor.transcript import save_transcript  # noqa: E402

W, H, FPS = 960, 540, 10


class FakeTime:
    t = 1000.0

    def __call__(self):
        return self.t


class ToneMic:
    sample_rate, channels, sample_width = 16000, 1, 2

    def __init__(self, ft):
        self.ft, self.last = ft, None

    def describe(self):
        return "synthetic tone"

    def start(self):
        self.last = self.ft()

    def read(self):
        n = int((self.ft() - self.last) * self.sample_rate)
        self.last += n / self.sample_rate
        return (np.sin(np.arange(n) * 0.17) * 3000).astype("<i2").tobytes()

    def stop(self):
        pass


def screen(title: str, color: str, highlight: bool = False) -> QImage:
    img = QImage(W, H, QImage.Format.Format_ARGB32)
    img.fill(QColor("#f4f5f7"))
    p = QPainter(img)
    p.fillRect(0, 0, W, 56, QColor(color))
    f = QFont()
    f.setPixelSize(24)
    p.setFont(f)
    p.setPen(QColor("white"))
    p.drawText(QRect(20, 0, W, 56), Qt.AlignmentFlag.AlignVCenter, f"Demo Shop · {title}")
    p.setPen(QColor("#333"))
    for i in range(5):
        p.fillRect(40, 90 + i * 70, 560, 52, QColor("white"))
        p.drawText(QRect(56, 90 + i * 70, 540, 52), Qt.AlignmentFlag.AlignVCenter, f"Item {i + 1}   € {9 + i}.99")
    p.fillRect(680, 420, 220, 60, QColor("#999" if highlight else "#2e7d32"))
    p.setPen(QColor("white"))
    p.drawText(QRect(680, 420, 220, 60), Qt.AlignmentFlag.AlignCenter, "Pay")
    p.end()
    return img


def main(out_dir: Path) -> None:
    QGuiApplication.instance() or QGuiApplication([])
    out_dir.mkdir(parents=True, exist_ok=True)
    ft = FakeTime()
    clock = SessionClock(ft)
    rec = Recorder(out_dir / "sessions", fps=FPS, mic_factory=lambda: ToneMic(ft), clock=clock)
    s = rec.start({"width": W, "height": H, "dpr": 1.0, "name": "synthetic"})
    scenes = [(0, screen("Products", "#1565c0")), (12, screen("Cart", "#6a1b9a")),
              (24, screen("Checkout", "#ef6c00", highlight=True))]
    arrow = Shape("arrow", [(560, 330), (690, 440)], width=5, id=1)
    import time

    for i in range(int(36 * FPS)):
        ft.t += 1 / FPS
        t = clock.now()
        img = [im for t0, im in scenes if t >= t0][-1]
        if t >= 26:
            img = render_annotated(img, [arrow], 1.0)
        rec.submit_frame(bytes(img.convertToFormat(QImage.Format.Format_ARGB32).constBits()))
        rec.poll()
        while rec.encoder.frames_written < int(clock.now() * FPS):
            time.sleep(0.002)
        if abs(t - 27.0) < 0.05:
            mid = rec.next_marker_id()
            clean = screen("Checkout", "#ef6c00", highlight=True)
            clean.save(str(s.path("screenshots", f"m{mid:03d}_clean.png")))
            render_annotated(clean, [arrow], 1.0, mid).save(str(s.path("screenshots", f"m{mid:03d}_annotated.png")))
            rec.add_marker(mid, t, f"screenshots/m{mid:03d}_clean.png", f"screenshots/m{mid:03d}_annotated.png", 1)
            rec.log("click", x=790, y=450, button="left")
    rec.stop()
    save_transcript(s.root, [
        {"start": 2.0, "end": 6.0, "text": "I'm on the product list, everything looks fine here."},
        {"start": 14.0, "end": 18.5, "text": "The cart shows the items. Totals are a bit hard to read."},
        {"start": 25.0, "end": 26.8, "text": "Now I press pay."},
        {"start": 27.5, "end": 31.0, "text": "Nothing happens. The pay button is grey and doesn't respond. It should show an error at least."},
    ], source="synthetic demo")
    print(export_review_bundle(s, out_dir / "demo-review.zip"))
    print(export_full_archive(s, out_dir / "demo-archive.zip"))
    print("Session folder:", s.root)


if __name__ == "__main__":
    main(Path(sys.argv[1] if len(sys.argv) > 1 else "demo-output"))
