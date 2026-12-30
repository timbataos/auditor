"""GUI smoke tests on Qt's offscreen platform (virtual 800x800 screen).

These prove the widgets, timers, capture pipeline and controller work
together. They do NOT prove real-desktop behaviour (global shortcuts, click
polling, transparency, capture exclusion, microphones) — see README."""

import json
import time

import pytest
from PySide6.QtCore import QPoint, Qt
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication

from auditor import ffmpeg
from auditor.config import Config
from auditor.platform_caps import capabilities
from auditor.session import Session


def pump(seconds: float) -> None:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        QApplication.processEvents()
        time.sleep(0.005)


@pytest.fixture
def app(qapp, tmp_path):
    from auditor.gui.app import AuditorApp

    cfg = Config(sessions_dir=str(tmp_path / "sessions"), models_dir=str(tmp_path / "models"),
                 mic_enabled=False)
    a = AuditorApp(cfg, caps=capabilities("headless"), use_global_hotkeys=False, interactive=False)
    a.toolbar.show()
    yield a
    if a.active:
        a.stop_recording(open_review=False)
    a.shutdown()
    a.toolbar.close()
    a.overlay.close()


def test_full_gui_flow(app):
    assert app.toolbar.state_label.text() == "○ Ready"
    assert not app.toolbar.marker_btn.isEnabled()
    QTest.mouseClick(app.toolbar.rec_btn, Qt.MouseButton.LeftButton)  # user action starts recording
    assert app.active and app.recorder.state == "recording"
    assert "REC" in app.toolbar.state_label.text()
    pump(1.0)

    # Draw an arrow with the mouse on the overlay.
    app.set_tool("arrow")
    assert app.overlay.drawing and app.toolbar.draw_btn.isChecked()
    ov = app.overlay
    QTest.mousePress(ov, Qt.MouseButton.LeftButton, Qt.KeyboardModifier.NoModifier, QPoint(100, 100))
    QTest.mouseMove(ov, QPoint(250, 180))
    QTest.mouseRelease(ov, Qt.MouseButton.LeftButton, Qt.KeyboardModifier.NoModifier, QPoint(250, 180))
    assert len(ov.layer) == 1
    QTest.keyClick(ov, Qt.Key.Key_Escape)
    assert not ov.drawing

    app.bridge.hotkey.emit("marker")  # same path as a global shortcut
    pump(0.6)
    app.do("pause_resume")
    assert app.recorder.state == "paused" and "Paused" in app.toolbar.state_label.text()
    pump(0.5)
    app.do("pause_resume")
    pump(0.8)
    app.do("undo")
    session = app.stop_recording(open_review=False)
    for w in app._workers:
        w.thread.join(60)
    pump(0.2)

    s = Session.load(session.root)
    assert s.state == "finalized"
    types = [e["type"] for e in s.events()]
    for t in ("session_start", "annotation_add", "draw_mode", "marker", "pause", "resume",
              "annotation_undo", "stop"):
        assert t in types, t
    marker = next(e for e in s.events() if e["type"] == "marker")
    assert marker["id"] == 1 and marker["annotation_count"] == 1
    from PySide6.QtGui import QImage

    clean = QImage(str(s.path(marker["clean"])))
    ann = QImage(str(s.path(marker["annotated"])))
    assert clean.size() == ann.size() and not clean.isNull()
    assert clean != ann  # drawings + badge only on the annotated copy
    info = ffmpeg.probe_video(s.path("derived", "screen.mkv"))
    expected = round(s.manifest["duration"] * 10)
    assert abs(info["frames"] - expected) <= 1
    assert s.manifest["mic"]["status"] == "disabled"
    assert app.toolbar.state_label.text() == "○ Ready"


def test_stop_right_after_marker_keeps_it(app):
    app.start_recording()
    pump(0.4)
    app.do("marker")
    app.do("screenshot")
    app.do("screenshot")
    session = app.stop_recording(open_review=False)  # within the 150 ms capture delay
    for w in app._workers:
        w.thread.join(60)
    pump(0.3)  # the original timers fire now and must do nothing
    events = Session.load(session.root).events()
    marker = [e for e in events if e["type"] == "marker"]
    shots = sorted(e["clean"] for e in events if e["type"] == "screenshot")
    assert len(marker) == 1 and session.path(marker[0]["clean"]).exists()
    assert shots == ["screenshots/shot001_clean.png", "screenshots/shot002_clean.png"]


def test_marker_ignored_when_not_recording(app):
    app.do("marker")
    assert app.recorder is None


def test_review_dialog_saves_edits(app, tmp_path, qapp):
    from auditor.gui.review import ReviewDialog, parse_time_ranges
    from auditor.transcript import save_transcript

    s = Session.create(tmp_path / "s")
    s.log("marker", 2.0, id=1)
    s.update(state="stopped", duration=5.0)
    s.close()
    save_transcript(s.root, [{"start": 1, "end": 2, "text": "secret token here"},
                             {"start": 3, "end": 4, "text": "the menu is broken"}], "synthetic")
    dlg = ReviewDialog(s, app.config)
    dlg.seg_table.item(0, 0).setCheckState(Qt.CheckState.Unchecked)
    dlg.seg_table.item(1, 2).setText("the menu is slow")
    dlg.item_table.item(0, 3).setText("Menu marker")
    dlg.save_edits()
    edits = json.loads(s.path("review.json").read_text())
    assert edits["segments"] == {"s0001": {"drop": True}, "s0002": {"text": "the menu is slow"}}
    assert edits["markers"]["1"]["note"] == "Menu marker"
    assert not dlg.tr_btn.isEnabled()  # no whisper/model/audio here: nothing downloads by itself
    dlg.close()
    assert parse_time_ranges("1:05-1:30, 200-215") == [[65, 90], [200, 215]]
    with pytest.raises(ValueError):
        parse_time_ranges("10")
    with pytest.raises(ValueError):
        parse_time_ranges("20-10")


def test_settings_dialog_rejects_bad_shortcut(app, monkeypatch):
    from PySide6.QtWidgets import QMessageBox

    from auditor.gui.settings import SettingsDialog

    msgs = []
    monkeypatch.setattr(QMessageBox, "warning", lambda *a: msgs.append(a[2]))
    dlg = SettingsDialog(app.config, app.caps)
    dlg.sc_edits["marker"].setText("M")
    dlg._save()
    assert msgs and "Ctrl, Alt or Win" in msgs[0]
    assert dlg.result() == 0
