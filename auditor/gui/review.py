"""Local review before export: transcribe, edit/drop speech, notes,
black out image areas, drop items, choose time ranges, export."""

from __future__ import annotations

import re
from pathlib import Path

from PySide6.QtCore import QRect, QRectF, Qt
from PySide6.QtGui import QColor, QImage, QPainter, QPen
from PySide6.QtWidgets import (QCheckBox, QComboBox, QDialog, QDialogButtonBox, QFileDialog,
                               QHBoxLayout, QHeaderView, QLabel, QLineEdit, QMessageBox,
                               QPushButton, QTableWidget, QTableWidgetItem, QTabWidget,
                               QVBoxLayout, QWidget)

from .. import redaction
from .. import transcript as tr
from ..clock import timecode
from ..config import Config
from ..export import export_full_archive, export_review_bundle, finalize, preview_keyframes
from ..session import Session, safe_name
from .worker import Worker


def parse_time_ranges(text: str) -> list[list[float]]:
    """'1:05-1:30, 200-215' -> [[65, 90], [200, 215]]. Raises ValueError."""
    def secs(tok: str) -> float:
        parts = [float(p) for p in tok.strip().split(":")]
        v = 0.0
        for p in parts:
            v = v * 60 + p
        return v

    out = []
    for chunk in filter(None, (c.strip() for c in re.split(r"[,;\n]", text))):
        a, sep, b = chunk.partition("-")
        if not sep:
            raise ValueError(f"'{chunk}' needs a start and an end, like 1:05-1:30")
        lo, hi = secs(a), secs(b)
        if hi < lo:
            raise ValueError(f"'{chunk}' ends before it starts")
        out.append([lo, hi])
    return out


def format_time_ranges(ranges) -> str:
    return ", ".join(f"{timecode(a)}-{timecode(b)}" for a, b in ranges)


class ImageRedactDialog(QDialog):
    """Drag rectangles to black out parts of an image."""

    def __init__(self, path: Path, rects: list, parent=None):
        super().__init__(parent)
        self.setWindowTitle(f"Black out areas – {path.name}")
        self.image = QImage(str(path))
        self.rects = [list(r) for r in rects]
        self._start = None
        self._live: QRect | None = None
        avail = self.screen().availableGeometry() if self.screen() else QRect(0, 0, 1280, 800)
        self.view_scale = min(1.0, (avail.width() * 0.8) / max(1, self.image.width()),
                              (avail.height() * 0.7) / max(1, self.image.height()))
        self.canvas = QWidget(self)
        self.canvas.setFixedSize(int(self.image.width() * self.view_scale), int(self.image.height() * self.view_scale))
        self.canvas.paintEvent = self._paint
        self.canvas.mousePressEvent = self._press
        self.canvas.mouseMoveEvent = self._move
        self.canvas.mouseReleaseEvent = self._release
        self.canvas.setCursor(Qt.CursorShape.CrossCursor)
        undo = QPushButton("Undo last box")
        undo.clicked.connect(self._undo)
        bb = QDialogButtonBox(QDialogButtonBox.StandardButton.Save | QDialogButtonBox.StandardButton.Cancel)
        bb.accepted.connect(self.accept)
        bb.rejected.connect(self.reject)
        lay = QVBoxLayout(self)
        lay.addWidget(QLabel("Drag to draw black boxes. They hide that part of the image in exports."))
        lay.addWidget(self.canvas)
        row = QHBoxLayout()
        row.addWidget(undo)
        row.addStretch(1)
        row.addWidget(bb)
        lay.addLayout(row)

    def _paint(self, _e):
        p = QPainter(self.canvas)
        p.scale(self.view_scale, self.view_scale)
        p.drawImage(0, 0, self.image)
        p.setBrush(QColor(0, 0, 0))
        p.setPen(Qt.PenStyle.NoPen)
        for x, y, w, h in self.rects:
            p.drawRect(QRectF(x, y, w, h))
        if self._live:
            p.setBrush(QColor(0, 0, 0, 140))
            p.setPen(QPen(QColor("#ff2d55"), 2 / self.view_scale))
            p.drawRect(self._live)
        p.end()

    def _img_pt(self, e):
        return e.position().x() / self.view_scale, e.position().y() / self.view_scale

    def _press(self, e):
        self._start = self._img_pt(e)

    def _move(self, e):
        if self._start:
            x0, y0 = self._start
            x1, y1 = self._img_pt(e)
            self._live = QRect(int(min(x0, x1)), int(min(y0, y1)), int(abs(x1 - x0)), int(abs(y1 - y0)))
            self.canvas.update()

    def _release(self, _e):
        if self._live and self._live.width() > 2 and self._live.height() > 2:
            r = self._live.intersected(QRect(0, 0, self.image.width(), self.image.height()))
            self.rects.append([r.x(), r.y(), r.width(), r.height()])
        self._start, self._live = None, None
        self.canvas.update()

    def _undo(self):
        if self.rects:
            self.rects.pop()
            self.canvas.update()


class ReviewDialog(QDialog):
    def __init__(self, session: Session, config: Config, parent=None):
        super().__init__(parent)
        self.session, self.config = session, config
        self.setWindowTitle(f"Review and export – {session.id}")
        self.resize(980, 680)
        self.edits = redaction.load(session.root)
        self._workers: list[Worker] = []
        tabs = QTabWidget()
        tabs.addTab(self._speech_tab(), "Speech")
        tabs.addTab(self._items_tab(), "Markers and images")
        tabs.addTab(self._export_tab(), "Export")
        self.status = QLabel("")
        self.status.setWordWrap(True)
        self.status.setAccessibleName("Status")
        close = QDialogButtonBox(QDialogButtonBox.StandardButton.Close)
        close.rejected.connect(self.reject)
        lay = QVBoxLayout(self)
        state = session.state
        if state == "recovered":
            lay.addWidget(QLabel("This recording was interrupted and has been recovered. "
                                 "The last few seconds may be missing."))
        lay.addWidget(tabs)
        lay.addWidget(self.status)
        lay.addWidget(close)
        self.reload_segments()
        self.reload_items()

    # -- helpers -----------------------------------------------------
    def _run(self, fn, on_done, *args, **kw):
        w = Worker(fn, *args, **kw)
        w.progress.connect(self.status.setText)
        w.done.connect(on_done)
        w.failed.connect(lambda msg: (self.status.setText("Failed."),
                                      QMessageBox.warning(self, "Auditor", msg.split("\n\n")[0])))
        self._workers.append(w)
        w.start()

    def save_edits(self) -> None:
        self._collect_segments()
        self._collect_items()
        redaction.save(self.session.root, self.edits)

    # -- speech tab --------------------------------------------------
    def _speech_tab(self) -> QWidget:
        w = QWidget()
        lay = QVBoxLayout(w)
        self.whisper_label = QLabel()
        self.whisper_label.setWordWrap(True)
        row = QHBoxLayout()
        self.model_box = QComboBox()
        self.model_box.addItems(tr.WHISPER_MODELS)
        self.model_box.setCurrentText(self.config.whisper_model)
        self.model_box.setAccessibleName("Speech model")
        self.lang_box = QComboBox()
        for code, name in (("", "Detect language"), ("en", "English"), ("lt", "Lithuanian"),
                           ("ru", "Russian"), ("pl", "Polish"), ("de", "German")):
            self.lang_box.addItem(name, code)
        idx = self.lang_box.findData(self.config.language)
        self.lang_box.setCurrentIndex(max(0, idx))
        self.lang_box.setAccessibleName("Language")
        self.dl_btn = QPushButton("Download model…")
        self.dl_btn.clicked.connect(self._download_model)
        self.tr_btn = QPushButton("Transcribe")
        self.tr_btn.clicked.connect(self._transcribe)
        self.model_box.currentTextChanged.connect(lambda _: self._refresh_whisper())
        for x in (QLabel("Model:"), self.model_box, QLabel("Language:"), self.lang_box, self.dl_btn, self.tr_btn):
            row.addWidget(x)
        row.addStretch(1)
        self.seg_table = QTableWidget(0, 3)
        self.seg_table.setHorizontalHeaderLabels(["Include", "Time", "Text (edit to correct or redact)"])
        self.seg_table.horizontalHeader().setSectionResizeMode(2, QHeaderView.ResizeMode.Stretch)
        self.seg_table.verticalHeader().setVisible(False)
        lay.addWidget(self.whisper_label)
        lay.addLayout(row)
        lay.addWidget(self.seg_table)
        self._refresh_whisper()
        return w

    def _refresh_whisper(self) -> None:
        name = self.model_box.currentText()
        models = Path(self.config.models_dir)
        has_audio = self.session.path("derived", "mic.wav").exists() or bool(self.session.audio_segments())
        if not tr.whisper_installed():
            msg = "Speech-to-text is off: the optional package faster-whisper is not installed."
        elif not tr.model_downloaded(models, name):
            msg = (f"Model '{name}' is not on this computer. Download it once (about "
                   f"{tr.APPROX_MODEL_MB[name]} MB from Hugging Face); after that, speech is "
                   f"turned into text on this computer only.")
        else:
            msg = f"Model '{name}' is ready. Audio stays on this computer."
        if not has_audio:
            msg += " This session has no microphone audio."
        self.whisper_label.setText(msg)
        self.dl_btn.setEnabled(tr.whisper_installed() and not tr.model_downloaded(models, name))
        self.tr_btn.setEnabled(tr.whisper_installed() and tr.model_downloaded(models, name) and has_audio)

    def _download_model(self) -> None:
        name = self.model_box.currentText()
        ok = QMessageBox.question(
            self, "Download speech model?",
            f"Download the '{name}' speech model (about {tr.APPROX_MODEL_MB[name]} MB) from Hugging Face "
            f"into:\n{self.config.models_dir}\n\nOnly the model is downloaded. No recordings are sent.")
        if ok != QMessageBox.StandardButton.Yes:
            return
        self.dl_btn.setEnabled(False)
        self.status.setText("Downloading model…")

        def job(progress):
            return tr.download_model(Path(self.config.models_dir), name)

        self._run(job, lambda _r: (self.status.setText("Model downloaded."), self._refresh_whisper()))

    def _transcribe(self) -> None:
        name, lang = self.model_box.currentText(), self.lang_box.currentData()
        self.tr_btn.setEnabled(False)

        def job(progress):
            if not self.session.path("derived", "mic.wav").exists():
                finalize(self.session, progress)
            progress("Transcribing on this computer… this can take a while.")
            segs = tr.transcribe(self.session.path("derived", "mic.wav"), Path(self.config.models_dir), name, lang)
            return tr.save_transcript(self.session.root, segs, f"faster-whisper:{name}", lang or None)

        def done(data):
            self.status.setText(f"Transcript ready: {len(data['segments'])} segments.")
            self.reload_segments()
            self._refresh_whisper()

        self._run(job, done)

    def reload_segments(self) -> None:
        data = tr.load_transcript(self.session.root) or {"segments": []}
        self._segments = data["segments"]
        t = self.seg_table
        t.setRowCount(len(self._segments))
        for i, s in enumerate(self._segments):
            e = self.edits["segments"].get(s["id"], {})
            inc = QTableWidgetItem()
            inc.setFlags(Qt.ItemFlag.ItemIsUserCheckable | Qt.ItemFlag.ItemIsEnabled)
            inc.setCheckState(Qt.CheckState.Unchecked if e.get("drop") else Qt.CheckState.Checked)
            tm = QTableWidgetItem(timecode(s["start"]))
            tm.setFlags(Qt.ItemFlag.ItemIsEnabled)
            tx = QTableWidgetItem(e.get("text") if e.get("text") is not None else s["text"])
            t.setItem(i, 0, inc)
            t.setItem(i, 1, tm)
            t.setItem(i, 2, tx)

    def _collect_segments(self) -> None:
        segs = {}
        for i, s in enumerate(getattr(self, "_segments", [])):
            drop = self.seg_table.item(i, 0).checkState() != Qt.CheckState.Checked
            text = self.seg_table.item(i, 2).text()
            e = {}
            if drop:
                e["drop"] = True
            if text != s["text"]:
                e["text"] = text
            if e:
                segs[s["id"]] = e
        self.edits["segments"] = segs

    # -- markers & images tab ---------------------------------------
    def _items_tab(self) -> QWidget:
        w = QWidget()
        lay = QVBoxLayout(w)
        lay.addWidget(QLabel("Untick an item to leave it out of exports. Add a note to explain a marker. "
                             "Use “Black out…” to hide private details in a screenshot."))
        warn = QLabel("Key frames are taken from the video, so black boxes on a screenshot do not cover them. "
                      "Load the key frames and check them too.")
        warn.setWordWrap(True)
        lay.addWidget(warn)
        self.kf_btn = QPushButton("Load key frames")
        self.kf_btn.clicked.connect(self._load_keyframes)
        lay.addWidget(self.kf_btn)
        self._keyframes: list[dict] = []
        self.item_table = QTableWidget(0, 5)
        self.item_table.setHorizontalHeaderLabels(["Include", "Time", "Item", "Note", ""])
        self.item_table.horizontalHeader().setSectionResizeMode(3, QHeaderView.ResizeMode.Stretch)
        self.item_table.verticalHeader().setVisible(False)
        lay.addWidget(self.item_table)
        return w

    def reload_items(self) -> None:
        rows = []
        for e in self.session.events():
            if e["type"] == "marker":
                rows.append(("marker", e))
                for k in ("annotated", "clean"):
                    if e.get(k):
                        rows.append(("image", {"t": e["t"], "file": e[k], "key": e[k],
                                               "label": f"  Marker #{e['id']} {k} screenshot"}))
            elif e["type"] == "screenshot":
                for k in ("annotated", "clean"):
                    if e.get(k):
                        rows.append(("image", {"t": e["t"], "file": e[k], "key": e[k], "label": f"Screenshot {k}"}))
        for k in self._keyframes:
            rows.append(("image", {"t": k["t"], "file": k["file"], "key": redaction.image_key_for_keyframe(k["t"]),
                                   "label": f"Key frame ({k['reason']})"}))
        rows.sort(key=lambda r: r[1]["t"])
        self._rows = rows
        t = self.item_table
        t.setRowCount(len(rows))
        for i, (kind, d) in enumerate(rows):
            inc = QTableWidgetItem()
            inc.setFlags(Qt.ItemFlag.ItemIsUserCheckable | Qt.ItemFlag.ItemIsEnabled)
            if kind == "marker":
                drop = self.edits["markers"].get(str(d["id"]), {}).get("drop")
                label = f"Marker #{d['id']}"
                note = self.edits["markers"].get(str(d["id"]), {}).get("note", "")
            else:
                drop = self.edits["images"].get(d["key"], {}).get("drop")
                n = len(self.edits["images"].get(d["key"], {}).get("rects", []))
                label = d["label"] + (f" ({n} boxes)" if n else "")
                note = None
            inc.setCheckState(Qt.CheckState.Unchecked if drop else Qt.CheckState.Checked)
            t.setItem(i, 0, inc)
            tm = QTableWidgetItem(timecode(d["t"]))
            tm.setFlags(Qt.ItemFlag.ItemIsEnabled)
            t.setItem(i, 1, tm)
            it = QTableWidgetItem(label)
            it.setFlags(Qt.ItemFlag.ItemIsEnabled)
            t.setItem(i, 2, it)
            nt = QTableWidgetItem(note or "")
            if note is None:
                nt.setFlags(Qt.ItemFlag.ItemIsEnabled)
            t.setItem(i, 3, nt)
            if kind == "image":
                b = QPushButton("Black out…")
                b.setAccessibleName(f"Black out areas in {d['label'].strip()}")
                b.clicked.connect(lambda _=False, k=d["key"], f=d["file"]: self._redact_image(k, f))
                t.setCellWidget(i, 4, b)

    def _collect_items(self) -> None:
        for i, (kind, d) in enumerate(getattr(self, "_rows", [])):
            drop = self.item_table.item(i, 0).checkState() != Qt.CheckState.Checked
            if kind == "marker":
                e = self.edits["markers"].setdefault(str(d["id"]), {})
                e["note"] = self.item_table.item(i, 3).text().strip()
                e["drop"] = drop
            else:
                self.edits["images"].setdefault(d["key"], {})["drop"] = drop

    def _load_keyframes(self) -> None:
        self.kf_btn.setEnabled(False)
        self._collect_items()
        self._run(lambda progress: preview_keyframes(self.session, progress),
                  lambda kfs: (setattr(self, "_keyframes", kfs), self.reload_items(),
                               self.status.setText(f"{len(kfs)} key frames loaded.")))

    def _redact_image(self, key: str, rel: str) -> None:
        self._collect_items()
        rects = self.edits["images"].get(key, {}).get("rects", [])
        dlg = ImageRedactDialog(self.session.path(rel), rects, self)
        if dlg.exec() == QDialog.DialogCode.Accepted:
            self.edits["images"].setdefault(key, {})["rects"] = dlg.rects
            redaction.save(self.session.root, self.edits)
            self.reload_items()

    # -- export tab --------------------------------------------------
    def _export_tab(self) -> QWidget:
        w = QWidget()
        lay = QVBoxLayout(w)
        lay.addWidget(QLabel("Leave out these time ranges (speech, frames, markers and clicks), "
                             "for example 1:05-1:30, 4:00-4:10:"))
        self.ranges_edit = QLineEdit(format_time_ranges(self.edits["time_ranges"]))
        self.ranges_edit.setAccessibleName("Time ranges to leave out")
        lay.addWidget(self.ranges_edit)
        self.hide_clicks = QCheckBox("Leave out click positions")
        self.hide_clicks.setChecked(bool(self.edits.get("hide_click_positions")))
        lay.addWidget(self.hide_clicks)
        b1 = QPushButton("Export review bundle for AI (zip)…")
        b1.clicked.connect(lambda: self._export(full=False))
        lay.addWidget(QLabel("<b>Review bundle</b>: report, timeline, transcript, screenshots and key frames. "
                             "Small. Your edits and black boxes are applied."))
        lay.addWidget(b1)
        self.raw_box = QCheckBox("Include the raw, unredacted session (video, audio, screenshots, transcript, events)")
        self.raw_box.setChecked(True)
        lay.addWidget(QLabel("<b>Full archive</b>: the review bundle plus the raw session. "
                             "<span style='color:#c4002f'>The raw session is not redacted: video, audio, original "
                             "screenshots, the full transcript and the event log.</span> Untick the box below to "
                             "leave all raw files out."))
        lay.addWidget(self.raw_box)
        b2 = QPushButton("Export full archive (zip)…")
        b2.clicked.connect(lambda: self._export(full=True))
        lay.addWidget(b2)
        lay.addStretch(1)
        lay.addWidget(QLabel("Nothing is uploaded. Files are saved only where you choose."))
        return w

    def _export(self, full: bool) -> None:
        try:
            self.edits["time_ranges"] = parse_time_ranges(self.ranges_edit.text())
        except ValueError as exc:
            QMessageBox.warning(self, "Auditor", str(exc))
            return
        self.edits["hide_click_positions"] = self.hide_clicks.isChecked()
        self.save_edits()
        suffix = "archive" if full else "review"
        default = Path(self.config.sessions_dir) / f"{safe_name(self.session.id)}-{suffix}.zip"
        path, _ = QFileDialog.getSaveFileName(self, "Save export", str(default), "Zip files (*.zip)")
        if not path:
            return
        out = Path(path if path.lower().endswith(".zip") else path + ".zip")
        if full:
            fn = lambda progress: export_full_archive(self.session, out, self.raw_box.isChecked(), progress=progress)
        else:
            fn = lambda progress: export_review_bundle(self.session, out, progress=progress)

        def done(summary):
            self.status.setText(f"Saved {out} – {summary['markers']} markers, {summary['keyframes']} key frames, "
                                f"{summary['segments']} speech segments.")

        self._run(fn, done)

    def reject(self) -> None:
        try:
            self.save_edits()
        except Exception:
            pass
        super().reject()
