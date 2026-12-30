"""Timeline building, transcripts, keyframes, redaction and export bundles."""

import json
import re
import zipfile

import numpy as np
import pytest

from auditor import redaction
from auditor.clock import SessionClock
from auditor.export import export_full_archive, export_review_bundle, finalize
from auditor.keyframes import dhash, hamming, plan_keyframes
from auditor.recorder import Recorder
from auditor.session import Session
from auditor.timeline import build_timeline, match_speech
from auditor.transcript import (ModelNotDownloaded, normalize_segments, save_transcript, srt_time,
                                to_srt, to_txt, transcribe)
from conftest import FakeMic, solid_frame, wait_for

W, H = 320, 180


def seg(i, start, end, text):
    return {"id": f"s{i:04d}", "start": start, "end": end, "text": text}


# ------------------------------------------------------------- timeline
def test_speech_matching_and_unmarked_preserved():
    markers = [{"id": 1, "t": 20.0}, {"id": 2, "t": 30.0}]
    segs = [
        seg(1, 1.0, 3.0, "Opening remarks far from any marker."),
        seg(2, 15.0, 19.0, "This button looks wrong."),       # before #1
        seg(3, 21.0, 24.0, "It should be green."),             # after #1
        seg(4, 31.0, 33.0, "Here the list is empty."),         # after #2
        seg(5, 90.0, 92.0, "Also the footer is broken."),      # far after #2
    ]
    by, unmarked = match_speech(markers, segs)
    assert [s["id"] for s in by[1]] == ["s0002", "s0003"]
    assert [s["id"] for s in by[2]] == ["s0004"]
    assert [s["id"] for s in unmarked] == ["s0001", "s0005"]
    assert by[1][0]["match"].startswith("ends")


def test_window_never_crosses_next_marker():
    markers = [{"id": 1, "t": 10.0}, {"id": 2, "t": 14.0}]
    by, _ = match_speech(markers, [seg(1, 16.0, 18.0, "after second")])
    assert by[1] == [] and len(by[2]) == 1


def test_timeline_separates_observed_and_inferred():
    manifest = {"id": "x", "duration": 100, "fps": 10, "errors": []}
    events = [
        {"type": "session_start", "t": 0.0},
        {"type": "click", "t": 19.0, "x": 5, "y": 6, "button": "left"},
        {"type": "marker", "t": 20.0, "id": 1, "clean": "screenshots/m001_clean.png"},
        {"type": "marker", "t": 60.0, "id": 2},
    ]
    segs = [seg(1, 21.0, 23.0, "The save button doesn't work."),
            seg(2, 90.0, 92.0, "Nice colours here."),
            seg(3, 95.0, 97.0, "Pasirinkimų sąrašas neveikia.")]
    tl = build_timeline(manifest, events, segs)
    assert tl["schema"] == "auditor.timeline/1"
    m1 = tl["markers"][0]
    assert m1["speech"][0]["text"].startswith("The save button")
    assert m1["clicks_nearby"][0]["button"] == "left"
    tasks = tl["inferred_tasks"]
    assert tasks[0]["confidence"] == "medium" and "doesn't" in tasks[0]["basis"]
    assert tasks[1]["confidence"] == "low" and "no speech" in tasks[1]["title"]
    assert any("neveikia" in t["basis"] for t in tasks)  # Lithuanian cue, unmarked speech
    assert all(t["status"].startswith("inferred") for t in tasks)
    assert [u["id"] for u in tl["unmarked_feedback"]] == ["s0002", "s0003"]
    kinds = {o["kind"] for o in tl["observations"]}
    assert {"speech", "marker", "click"} <= kinds
    assert "inferred_tasks" not in json.dumps(tl["observations"])


def test_transcript_formats():
    segs = normalize_segments([{"start": 61.5, "end": 63.25, "text": "  second  "},
                               {"start": 1.0, "end": 2.0, "text": "first"},
                               {"start": 5, "end": 6, "text": "   "}])
    assert [s["id"] for s in segs] == ["s0001", "s0002"]
    assert srt_time(3723.004) == "01:02:03,004"
    srt = to_srt(segs)
    assert srt.startswith("1\n00:00:01,000 --> 00:00:02,000\nfirst\n")
    txt = to_txt(segs, [{"id": 1, "t": 30.0}])
    assert txt.splitlines() == ["[0:00:01] first", "[0:00:30] ===== MARKER #1 =====", "[0:01:01] second"]


def test_transcribe_never_downloads(tmp_path, monkeypatch):
    import auditor.transcript as tr

    monkeypatch.setattr(tr, "whisper_installed", lambda: True)
    with pytest.raises(ModelNotDownloaded):
        transcribe(tmp_path / "a.wav", tmp_path / "models", "small")
    assert not (tmp_path / "models").exists()


# ------------------------------------------------------------- keyframes
def _thumbs(seq):
    out = []
    for value, n in seq:
        out.extend([np.full((36, 64), value, dtype=np.uint8)] * n)
    return np.stack(out)


def test_keyframes_scene_change_and_dedupe():
    a = np.zeros((36, 64), np.uint8)
    a[:, :32] = 255
    b = np.zeros((36, 64), np.uint8)
    b[:18, :] = 255
    thumbs = np.stack([a] * 10 + [b] * 10 + [a] * 10)  # A, B, back to A
    plan = plan_keyframes(thumbs, 2.0, periodic_s=0)
    assert [k["reason"] for k in plan] == ["first", "scene"]  # returning to A is deduplicated
    assert plan[1]["t"] == pytest.approx(5.0)
    assert hamming(dhash(a), dhash(b)) > 3


def test_keyframes_periodic_and_cap():
    rng = np.random.default_rng(1)
    thumbs = rng.integers(0, 255, size=(400, 36, 64), dtype=np.uint8)  # always changing
    plan = plan_keyframes(thumbs, 2.0, periodic_s=30, max_frames=12)
    assert 1 < len(plan) <= 12


# ------------------------------------------------------------- export
def _png(path, color):
    from PySide6.QtGui import QColor, QImage

    img = QImage(W, H, QImage.Format.Format_RGB32)
    img.fill(QColor(color))
    path.parent.mkdir(parents=True, exist_ok=True)
    assert img.save(str(path))


@pytest.fixture
def recorded_session(tmp_path, ftime, qapp):
    clock = SessionClock(ftime)
    rec = Recorder(tmp_path / "sessions", mic_factory=lambda: FakeMic(ftime), clock=clock)
    s = rec.start({"width": W, "height": H, "dpr": 1.0})
    frames = [solid_frame(W, H, (255, 0, 0)), solid_frame(W, H, (0, 0, 255), rect=(0, 0, 160, 90))]
    for i in range(80):  # 8 s, scene change at 4 s
        ftime.advance(0.1)
        rec.submit_frame(frames[0] if i < 40 else frames[1])
        rec.poll()
        target = int(clock.now() * 10)
        assert wait_for(lambda: rec.encoder.frames_written >= target)
        if i == 49:
            mid = rec.next_marker_id()
            _png(s.path("screenshots", "m001_clean.png"), "#3366ff")
            _png(s.path("screenshots", "m001_annotated.png"), "#ff3366")
            rec.add_marker(mid, rec.now(), "screenshots/m001_clean.png", "screenshots/m001_annotated.png", 1)
            rec.log("click", x=40, y=50, button="left")
    rec.stop()
    s = Session.load(s.root)
    save_transcript(s.root, [
        {"start": 0.5, "end": 1.5, "text": "Starting the checkout test."},
        {"start": 5.2, "end": 6.4, "text": "This total should include VAT."},
        {"start": 6.5, "end": 7.0, "text": "My card number is 4111 1111."},
    ], source="synthetic")
    return s


def test_review_bundle_contents(recorded_session, tmp_path):
    out = tmp_path / "out" / "bundle.zip"
    summary = export_review_bundle(recorded_session, out)
    assert summary["markers"] == 1 and summary["keyframes"] >= 2
    with zipfile.ZipFile(out) as zf:
        names = set(zf.namelist())
        for need in ("README_AI.md", "report.html", "timeline.json", "transcript.txt", "transcript.srt",
                     "session.json", "screenshots/m001_clean.png", "screenshots/m001_annotated.png"):
            assert f"review_bundle/{need}" in names, need
        assert any(n.startswith("review_bundle/keyframes/kf_") for n in names)
        assert not any(n.endswith((".mkv", ".wav")) for n in names)  # compact: no raw media
        tl = json.loads(zf.read("review_bundle/timeline.json"))
        html = zf.read("review_bundle/report.html").decode()
        readme = zf.read("review_bundle/README_AI.md").decode()
    assert [s["id"] for s in tl["markers"][0]["speech"]] == ["s0001", "s0002", "s0003"]
    assert tl["inferred_tasks"][0]["confidence"] == "medium"
    assert tl["inferred_tasks"][0]["title"] == "This total should include VAT."
    assert {k["reason"] for k in tl["keyframes"]} >= {"first", "scene"}
    assert "data:image/jpeg;base64," in html
    assert not re.search(r'<img[^>]+src="(?!data:)', html)  # self-contained
    assert "Marker #1" in html and "Inferred" in html
    assert "inferred" in readme.lower() and "observed" in readme.lower()
    assert not list(out.parent.glob(".*tmp"))  # atomic: no temp leftovers


def test_redaction_applies_to_bundle(recorded_session, tmp_path, qapp):
    from PySide6.QtGui import QImage

    edits = redaction.empty()
    edits["segments"]["s0003"] = {"drop": True}
    edits["segments"]["s0001"] = {"text": "Starting the test."}
    edits["images"]["screenshots/m001_clean.png"] = {"rects": [[0, 0, 50, 40]]}
    edits["images"]["screenshots/m001_annotated.png"] = {"drop": True}
    edits["markers"]["1"] = {"note": "VAT missing on total"}
    redaction.save(recorded_session.root, edits)
    out = tmp_path / "red.zip"
    export_review_bundle(recorded_session, out)
    with zipfile.ZipFile(out) as zf:
        names = zf.namelist()
        txt = zf.read("review_bundle/transcript.txt").decode()
        tl = json.loads(zf.read("review_bundle/timeline.json"))
        html = zf.read("review_bundle/report.html").decode()
        img = QImage.fromData(zf.read("review_bundle/screenshots/m001_clean.png"))
    assert "4111" not in txt and "4111" not in html and "4111" not in json.dumps(tl)
    assert "Starting the test." in txt
    assert "review_bundle/screenshots/m001_annotated.png" not in names
    assert tl["markers"][0]["note"] == "VAT missing on total"
    assert img.pixelColor(10, 10).name() == "#000000"      # blacked out
    assert img.pixelColor(200, 150).name() == "#3366ff"    # untouched


def test_time_range_redaction_drops_frames_and_speech(recorded_session, tmp_path):
    edits = redaction.empty()
    edits["time_ranges"] = [[4.5, 8.0]]
    redaction.save(recorded_session.root, edits)
    out = tmp_path / "tr.zip"
    export_review_bundle(recorded_session, out)
    with zipfile.ZipFile(out) as zf:
        tl = json.loads(zf.read("review_bundle/timeline.json"))
    assert tl["markers"] == []
    assert all(k["t"] < 4.5 for k in tl["keyframes"])
    assert [o["text"] for o in tl["observations"] if o["kind"] == "speech"] == ["Starting the checkout test."]


def test_full_archive(recorded_session, tmp_path):
    out = tmp_path / "full.zip"
    export_full_archive(recorded_session, out)
    with zipfile.ZipFile(out) as zf:
        names = set(zf.namelist())
    assert {"session/derived/screen.mkv", "session/derived/mic.wav", "session/events.jsonl",
            "session/session.json", "review_bundle/report.html"} <= names
    assert not any(n.startswith("session/video/seg_") for n in names)
    out2 = tmp_path / "noraw.zip"
    export_full_archive(recorded_session, out2, include_raw_media=False)
    with zipfile.ZipFile(out2) as zf:
        assert not any(n.endswith((".mkv", ".wav")) for n in zf.namelist())


def test_recovered_session_with_torn_segment_exports(recorded_session, tmp_path):
    s = recorded_session
    (s.path("video", "seg_99999.mkv")).write_bytes(b"\x1aE\xdf\xa3garbage")  # torn last segment
    s.update(state="recording")
    from auditor.session import recover

    recover(Session.load(s.root))
    s = Session.load(s.root)
    res = finalize(s)
    assert "seg_99999.mkv" in res["video"]["skipped"]
    export_review_bundle(s, tmp_path / "rec.zip")
