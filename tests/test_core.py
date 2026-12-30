"""Clock, storage, session and recovery."""

import json
import struct

import pytest

from auditor.clock import ClockError, SessionClock, timecode
from auditor.session import EventRejected, Session, find_interrupted, recover, validate_event
from auditor.storage import (JsonlWriter, WavWriter, atomic_write_json, read_json, read_jsonl,
                             read_wav_info, repair_wav)


def test_clock_excludes_paused_time(ftime):
    c = SessionClock(ftime)
    assert c.now() == 0.0
    c.start()
    ftime.advance(5)
    assert c.now() == pytest.approx(5)
    assert c.pause() == pytest.approx(5)
    ftime.advance(100)
    assert c.now() == pytest.approx(5)
    c.resume()
    ftime.advance(2.5)
    assert c.now() == pytest.approx(7.5)
    assert c.stop() == pytest.approx(7.5)
    ftime.advance(10)
    assert c.now() == pytest.approx(7.5)
    assert c.wall_elapsed() == pytest.approx(117.5)


def test_clock_rejects_bad_transitions(ftime):
    c = SessionClock(ftime)
    with pytest.raises(ClockError):
        c.pause()
    c.start()
    with pytest.raises(ClockError):
        c.resume()
    with pytest.raises(ClockError):
        c.start()


def test_timecode():
    assert timecode(0) == "0:00:00"
    assert timecode(3723.4567, millis=True) == "1:02:03.457"
    assert timecode(-3) == "0:00:00"


def test_atomic_write_leaves_no_temp(tmp_path):
    p = tmp_path / "a" / "x.json"
    atomic_write_json(p, {"a": 1})
    atomic_write_json(p, {"a": 2})
    assert read_json(p) == {"a": 2}
    assert [f.name for f in p.parent.iterdir()] == ["x.json"]


def test_jsonl_tolerates_torn_last_line(tmp_path):
    p = tmp_path / "e.jsonl"
    w = JsonlWriter(p)
    w.append({"type": "marker", "t": 1.0})
    w.append({"type": "marker", "t": 2.0})
    w.close()
    with open(p, "a") as fh:
        fh.write('{"type": "mar')  # simulated crash mid-write
    assert [e["t"] for e in read_jsonl(p)] == [1.0, 2.0]


def test_wav_writer_and_repair(tmp_path):
    p = tmp_path / "a.wav"
    w = WavWriter(p, 16000, refresh_every=999)
    w.write(b"\x01\x00" * 16000)
    w.close()
    info = read_wav_info(p)
    assert info["data_bytes"] == 32000 and info["sample_rate"] == 16000
    # Simulate a crash: data appended but header not updated, plus a torn sample.
    with open(p, "ab") as fh:
        fh.write(b"\x02\x00" * 8000 + b"\x07")
    assert repair_wav(p) is True
    assert read_wav_info(p)["data_bytes"] == 48000
    assert repair_wav(p) is False


def test_session_rejects_keyboard_events(tmp_path):
    s = Session.create(tmp_path)
    s.log("marker", 1.0, id=1)
    with pytest.raises(EventRejected):
        s.log("keypress", 1.0)
    with pytest.raises(EventRejected):
        s.log("click", 1.0, x=1, y=2, button="left", key="a")
    with pytest.raises(EventRejected):
        validate_event({"type": "marker"})
    s.close()
    assert [e["type"] for e in s.events()] == ["marker"]


def test_session_manifest_and_recovery(tmp_path):
    s = Session.create(tmp_path, fps=10)
    s.update(state="recording")
    # A mic segment whose manifest entry was never saved (crash), header stale.
    w = WavWriter(s.path("audio", "mic_0001.wav"), 16000, refresh_every=999)
    w.write(b"\x00\x00" * 1600)
    w._fh.flush()  # header still says 0 bytes
    s.log("audio_segment", 0.0, file="audio/mic_0001.wav", sample_rate=16000)
    s.log("marker", 4.2, id=1)
    s.close()
    assert [x.id for x in find_interrupted(tmp_path)] == [s.id]
    loaded = Session.load(s.root)
    rep = recover(loaded)
    assert rep["previous_state"] == "recording"
    assert "audio/mic_0001.wav" in rep["repaired_wav"]
    assert rep["orphan_audio"] == ["audio/mic_0001.wav"]
    assert loaded.state == "recovered"
    assert loaded.manifest["duration"] == pytest.approx(4.2)
    assert find_interrupted(tmp_path) == []
    assert json.loads(s.path("session.json").read_text())["state"] == "recovered"
