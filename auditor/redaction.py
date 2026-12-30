"""Local review edits and redactions applied before export.

Stored in <session>/review.json:
{
  "segments":   {"s0003": {"drop": true}, "s0004": {"text": "edited text"}},
  "markers":    {"2": {"drop": true}, "3": {"note": "tester note"}},
  "images":     {"screenshots/m001_clean.png": {"drop": false, "rects": [[x, y, w, h]]},
                 "keyframe:12.5": {"drop": true}},
  "time_ranges": [[start, end], ...],   # drop speech, clicks, frames inside
  "hide_click_positions": false
}
Rects are in image pixels. Redactions apply to the compact review bundle
and the review copy inside the full archive. Raw recordings in the full
archive are NOT redacted (the UI warns about this and lets the user leave
raw media out).
"""

from __future__ import annotations

from pathlib import Path

from .storage import atomic_write_json, read_json

REVIEW_FILE = "review.json"


def empty() -> dict:
    return {"segments": {}, "markers": {}, "images": {}, "time_ranges": [], "hide_click_positions": False}


def load(session_root: Path) -> dict:
    data = read_json(Path(session_root) / REVIEW_FILE) or {}
    out = empty()
    out.update({k: v for k, v in data.items() if k in out})
    return out


def save(session_root: Path, edits: dict) -> None:
    atomic_write_json(Path(session_root) / REVIEW_FILE, edits)


def in_ranges(t0: float, t1: float, ranges: list) -> bool:
    return any(t0 <= float(b) and t1 >= float(a) for a, b in ranges)


def apply_segments(segments: list[dict], edits: dict) -> list[dict]:
    out = []
    for s in segments:
        e = edits["segments"].get(s["id"], {})
        if e.get("drop") or in_ranges(s["start"], s["end"], edits["time_ranges"]):
            continue
        s = dict(s)
        if e.get("text") is not None:
            s["text"] = " ".join(str(e["text"]).split())
            s["edited"] = True
            if not s["text"]:
                continue
        out.append(s)
    return out


def image_key_for_keyframe(t: float) -> str:
    return f"keyframe:{t:.3f}"


def apply_events(events: list[dict], edits: dict) -> list[dict]:
    """Drop markers/screenshots/clicks the user removed or that fall in a
    redacted time range; drop screenshot file references marked 'drop'."""
    out = []
    images = edits["images"]
    for e in events:
        et = e["type"]
        if et == "cursor":
            continue  # cursor trails never leave the machine in the bundle
        if in_ranges(e["t"], e["t"], edits["time_ranges"]) and et in ("marker", "click", "screenshot", "annotation_add"):
            continue
        if et == "marker" and edits["markers"].get(str(e["id"]), {}).get("drop"):
            continue
        e = dict(e)
        if et == "click" and edits.get("hide_click_positions"):
            e["x"] = e["y"] = None
        if et in ("marker", "screenshot"):
            for k in ("clean", "annotated"):
                if e.get(k) and images.get(e[k], {}).get("drop"):
                    e.pop(k)
        if et == "marker":
            note = edits["markers"].get(str(e["id"]), {}).get("note")
            if note is not None:
                e["note"] = note
        out.append(e)
    return out


def apply_keyframes(keyframes: list[dict], edits: dict) -> list[dict]:
    out = []
    for k in keyframes:
        if in_ranges(k["t"], k["t"], edits["time_ranges"]):
            continue
        if edits["images"].get(image_key_for_keyframe(k["t"]), {}).get("drop"):
            continue
        out.append(k)
    return out


def image_rects(edits: dict, key: str) -> list[list[float]]:
    return list(edits["images"].get(key, {}).get("rects", []))


def redact_image_file(src: Path, dst: Path, rects: list) -> None:
    """Copy src to dst with solid black boxes over rects (pixel coords)."""
    from PySide6.QtCore import QRect
    from PySide6.QtGui import QColor, QImage, QPainter

    img = QImage(str(src))
    if img.isNull():
        raise ValueError(f"cannot read image {src}")
    if rects:
        img = img.convertToFormat(QImage.Format.Format_RGB32)
        p = QPainter(img)
        for x, y, w, h in rects:
            p.fillRect(QRect(int(x), int(y), int(w), int(h)), QColor(0, 0, 0))
        p.end()
    dst.parent.mkdir(parents=True, exist_ok=True)
    if not img.save(str(dst)):
        raise OSError(f"cannot write {dst}")
