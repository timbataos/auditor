"""Video encoder, audio segments and the recorder controller (real FFmpeg,
synthetic frames, fake microphone, controllable clock)."""

import numpy as np
import pytest

from auditor import ffmpeg
from auditor.audio import merge_segments
from auditor.clock import SessionClock
from auditor.export import finalize
from auditor.recorder import Recorder
from auditor.session import Session
from auditor.storage import read_wav_pcm
from auditor.video import VideoEncoder, concat_segments
from conftest import FakeMic, solid_frame, wait_for

W, H = 320, 180


def run_for(ftime, rec_or_enc, seconds, frame=None, step=0.1, frames_attr=None):
    """Advance fake time in steps, feeding frames and waiting for the writer."""
    enc = getattr(rec_or_enc, "encoder", rec_or_enc)
    for _ in range(int(round(seconds / step))):
        ftime.advance(step)
        if frame is not None:
            (rec_or_enc.submit_frame if hasattr(rec_or_enc, "submit_frame") else enc.submit)(frame)
        if hasattr(rec_or_enc, "poll"):
            rec_or_enc.poll()
        target = int(enc.clock_fn() * enc.fps)
        assert wait_for(lambda: enc.frames_written >= target or enc.error), enc.error


def test_encoder_frame_count_matches_media_time(tmp_path, ftime):
    clock = SessionClock(ftime)
    enc = VideoEncoder(tmp_path / "video", W, H, 10, clock.now, segment_seconds=2)
    enc.start()
    clock.start()
    enc.submit(solid_frame(W, H))
    run_for(ftime, enc, 3.0, frame=solid_frame(W, H, (0, 0, 255)))
    clock.pause()
    ftime.advance(50)  # paused: no frames
    clock.resume()
    run_for(ftime, enc, 2.0, frame=solid_frame(W, H, (0, 255, 0)))
    t = clock.stop()
    frames = enc.stop(t)
    assert enc.error is None
    assert frames == 50
    segs = sorted((tmp_path / "video").glob("seg_*.mkv"))
    assert len(segs) >= 2  # segmented for crash safety
    out = tmp_path / "joined.mkv"
    concat_segments(segs, out)
    info = ffmpeg.probe_video(out)
    assert info["frames"] == 50
    assert (info["width"], info["height"]) == (W, H)


def test_odd_size_is_padded(tmp_path, ftime):
    clock = SessionClock(ftime)
    enc = VideoEncoder(tmp_path / "v", 101, 57, 10, clock.now)
    enc.start()
    clock.start()
    run_for(ftime, enc, 0.5, frame=solid_frame(101, 57))
    enc.stop(clock.stop())
    assert enc.error is None
    info = ffmpeg.probe_video(sorted((tmp_path / "v").glob("seg_*.mkv"))[0])
    assert (info["width"], info["height"]) == (102, 58)


def test_encoder_rejects_wrong_frame_size(tmp_path, ftime):
    enc = VideoEncoder(tmp_path, W, H, 10, lambda: 0.0)
    with pytest.raises(ValueError):
        enc.submit(b"\x00" * 10)


def test_recorder_end_to_end_with_pause(tmp_path, ftime):
    clock = SessionClock(ftime)
    rec = Recorder(tmp_path, fps=10, mic_factory=lambda: FakeMic(ftime), clock=clock, segment_seconds=5)
    session = rec.start({"width": W, "height": H, "dpr": 1.0, "name": "synthetic"})
    rec.submit_frame(solid_frame(W, H))
    run_for(ftime, rec, 4.0, frame=solid_frame(W, H))
    mid = rec.next_marker_id()
    rec.add_marker(mid, rec.now(), None, None)
    rec.log("click", x=10, y=20, button="left")
    rec.pause()
    ftime.advance(30)
    rec.resume()
    run_for(ftime, rec, 3.0, frame=solid_frame(W, H, (10, 200, 10)))
    rec.stop()
    s = Session.load(session.root)
    assert s.state == "stopped"
    assert s.manifest["duration"] == pytest.approx(7.0, abs=0.01)
    assert s.manifest["video"]["frames"] == 70
    assert len(s.manifest["audio_segments"]) == 2
    assert s.manifest["audio_segments"][1]["t_start"] == pytest.approx(4.0, abs=0.01)
    types = [e["type"] for e in s.events()]
    for needed in ("session_start", "marker", "click", "pause", "resume", "stop", "audio_segment"):
        assert needed in types
    res = finalize(s)
    assert res["video"]["skipped"] == []
    assert ffmpeg.probe_video(s.path("derived", "screen.mkv"))["frames"] == 70
    info, pcm = read_wav_pcm(s.path("derived", "mic.wav"))
    # 7 s of audio at 16 kHz, laid on the media timeline (no gap: pause excluded).
    assert len(pcm) // 2 == pytest.approx(7 * 16000, abs=40)
    assert s.state == "finalized"


def test_mic_failure_keeps_screen_recording(tmp_path, ftime):
    warnings = []
    rec = Recorder(tmp_path, mic_factory=lambda: FakeMic(ftime, fail_on_start=True),
                   clock=SessionClock(ftime), on_warning=lambda k, m: warnings.append(k))
    s = rec.start({"width": W, "height": H})
    run_for(ftime, rec, 1.0, frame=solid_frame(W, H))
    rec.stop()
    s = Session.load(s.root)
    assert s.manifest["mic"]["status"] == "error"
    assert "mic_error" in warnings
    assert s.manifest["video"]["frames"] == 10
    assert any(e["type"] == "mic_error" for e in s.events())


def test_merge_segments_places_audio_by_start_time(tmp_path):
    from auditor.storage import write_wav

    s = Session.create(tmp_path)
    one = (np.ones(16000, dtype="<i2") * 100).tobytes()
    write_wav(s.path("audio", "mic_0001.wav"), one, 16000)
    write_wav(s.path("audio", "mic_0002.wav"), one, 16000)
    s.update(audio_segments=[{"file": "audio/mic_0001.wav", "t_start": 0.0},
                             {"file": "audio/mic_0002.wav", "t_start": 2.0}])
    out = merge_segments(s, s.path("derived", "mic.wav"), duration=4.0)
    assert out["duration"] == pytest.approx(4.0)
    _, pcm = read_wav_pcm(s.path("derived", "mic.wav"))
    a = np.frombuffer(pcm, dtype="<i2")
    assert a[:16000].min() == 100 and a[16000:32000].max() == 0 and a[32000:48000].min() == 100
