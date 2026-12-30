"""Regression tests for issues found in the independent code review."""

import json
import zipfile

import pytest

from auditor import redaction
from auditor.audio import AudioRecorder
from auditor.clock import SessionClock
from auditor.export import export_full_archive, export_review_bundle, preview_keyframes
from auditor.recorder import Recorder
from auditor.session import Session, find_interrupted, recover
from auditor.shortcuts import Debounce
from auditor.video import VideoEncoder, concat_segments
from conftest import FakeMic, solid_frame, wait_for
from test_review import recorded_session  # noqa: F401  (fixture)


def test_archive_without_raw_has_no_unredacted_files(recorded_session, tmp_path):  # noqa: F811
    edits = redaction.empty()
    edits["segments"]["s0003"] = {"drop": True}
    redaction.save(recorded_session.root, edits)
    out = tmp_path / "a.zip"
    export_full_archive(recorded_session, out, include_raw_media=False)
    with zipfile.ZipFile(out) as zf:
        session_files = [n for n in zf.namelist() if n.startswith("session/")]
        blob = b"".join(zf.read(n) for n in zf.namelist() if not n.endswith((".png", ".jpg")))
    assert session_files == ["session/session.json"]
    assert b"4111" not in blob  # the dropped speech is nowhere in the archive


def test_keyframe_black_boxes_and_drop(recorded_session, tmp_path, qapp):  # noqa: F811
    from PySide6.QtGui import QImage

    kfs = preview_keyframes(recorded_session)
    assert len(kfs) >= 2 and recorded_session.path(kfs[0]["file"]).exists()
    edits = redaction.empty()
    edits["images"][redaction.image_key_for_keyframe(kfs[0]["t"])] = {"rects": [[0, 0, 60, 40]]}
    edits["images"][redaction.image_key_for_keyframe(kfs[1]["t"])] = {"drop": True}
    redaction.save(recorded_session.root, edits)
    out = tmp_path / "k.zip"
    export_review_bundle(recorded_session, out)
    with zipfile.ZipFile(out) as zf:
        tl = json.loads(zf.read("review_bundle/timeline.json"))
        first = QImage.fromData(zf.read("review_bundle/" + tl["keyframes"][0]["file"]))
    assert [k["t"] for k in tl["keyframes"]] == [kfs[0]["t"]] + [k["t"] for k in kfs[2:]]
    assert first.pixelColor(10, 10).name() == "#000000"
    assert first.pixelColor(150, 150).name() != "#000000"


def test_concat_handles_apostrophe_in_path(tmp_path, ftime):
    d = tmp_path / "O'Brien sessions"
    clock = SessionClock(ftime)
    enc = VideoEncoder(d, 64, 36, 10, clock.now)
    enc.start()
    clock.start()
    for _ in range(5):
        ftime.advance(0.1)
        enc.submit(solid_frame(64, 36))
        target = int(clock.now() * 10)
        assert wait_for(lambda: enc.frames_written >= target)
    enc.stop(clock.stop())
    res = concat_segments(sorted(d.glob("seg_*.mkv")), d / "joined.mkv")
    assert res["skipped"] == [] and (d / "joined.mkv").exists()


def test_live_session_is_not_recovered(tmp_path, ftime):
    rec = Recorder(tmp_path, clock=SessionClock(ftime))
    s = rec.start({"width": 64, "height": 36})
    assert find_interrupted(tmp_path) == []  # locked by the running recorder
    ftime.advance(0.3)
    rec.submit_frame(solid_frame(64, 36))
    rec.stop()
    s.update(state="recording")  # pretend it crashed after stop released the lock
    assert [x.id for x in find_interrupted(tmp_path)] == [s.id]


def test_recovered_duration_from_media(recorded_session):  # noqa: F811
    s = recorded_session
    s.path("events.jsonl").write_text("")
    s.update(state="recording", duration=0.0)
    recover(Session.load(s.root))
    assert Session.load(s.root).manifest["duration"] == pytest.approx(8.0, abs=0.15)


class StallingMic(FakeMic):
    """Loses everything captured while `stalled` is set (buffer overflow)."""
    stalled = False

    def read(self):
        data = super().read()
        return b"" if self.stalled else data


def test_audio_gap_is_padded(tmp_path, ftime):
    s = Session.create(tmp_path)
    mic = StallingMic(ftime)
    rec = AudioRecorder(s, lambda: mic)
    rec.begin(0.0)
    t = 0.0
    for step in range(200):  # 20 s, with samples lost between 5 s and 12 s
        ftime.advance(0.1)
        t += 0.1
        mic.stalled = 5.0 <= t < 12.0
        rec.poll(t)
    rec.end(t)
    assert rec.writer is None
    from auditor.storage import read_wav_info

    info = read_wav_info(s.path("audio", "mic_0001.wav"))
    assert info["data_bytes"] / 2 / 16000 == pytest.approx(20.0, abs=0.15)
    assert any(e["type"] == "audio_gap" for e in s.events())


def test_mic_released_after_failure(tmp_path, ftime):
    class BreakingMic(FakeMic):
        stopped = False

        def read(self):
            raise RuntimeError("device unplugged")

        def stop(self):
            BreakingMic.stopped = True

    s = Session.create(tmp_path)
    rec = AudioRecorder(s, lambda: BreakingMic(ftime))
    rec.begin(0.0)
    rec.poll(0.1)
    assert rec.failed and BreakingMic.stopped


def test_debounce_ignores_key_repeat():
    t = [0.0]
    d = Debounce(0.4, clock=lambda: t[0])
    assert d.accept("marker")
    for _ in range(20):  # held key: repeats every 30 ms
        t[0] += 0.03
        assert not d.accept("marker")
    t[0] += 0.5
    assert d.accept("marker")
    assert d.accept("pause_resume")


def test_screenshot_numbers_reserved(tmp_path, ftime):
    rec = Recorder(tmp_path, clock=SessionClock(ftime))
    rec.start({"width": 64, "height": 36})
    a, b = rec.next_screenshot_id(), rec.next_screenshot_id()
    assert (a, b) == (1, 2)
    rec.add_screenshot(0.0, None, None, b)
    rec.add_screenshot(0.0, None, None, a)
    rec.stop()
    assert sorted(e["n"] for e in Session.load(rec.session.root).events() if e["type"] == "screenshot") == [1, 2]
