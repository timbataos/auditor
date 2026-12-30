"""Real faster-whisper inference (multilingual small, CPU int8) on speech.
Skipped when the model or the ffmpeg helper is missing."""
import os
import subprocess
import time
import wave
from pathlib import Path

import pytest

from auditor_transcribe.config import ROOT
from conftest import CLIENT_A

MODEL = ROOT / "models" / "faster-whisper-small"
FIX = Path(os.environ.get("AUDITOR_SPEECH_FIXTURE", str(Path(__file__).parent / "fixtures" / "jfk.wav")))
FFMPEG = os.environ.get("AUDITOR_FFMPEG") or str(ROOT.parent / ".venv/lib/python3.14/site-packages/imageio_ffmpeg/binaries")


def ffmpeg_exe():
    try:
        import glob
        hits = glob.glob(FFMPEG + "/ffmpeg*")
        return hits[0] if hits else None
    except Exception:
        return None


pytestmark = pytest.mark.skipif(not (MODEL / "model.bin").is_file() or not ffmpeg_exe() or not FIX.is_file(),
                                reason="model, FFmpeg helper or speech fixture missing")


@pytest.fixture(scope="module")
def engine():
    from auditor_transcribe.engine import WhisperEngine
    return WhisperEngine(str(MODEL), "small", "cpu", "int8", 3)


def encode(tmp_path, name, args, fmt):
    out = tmp_path / name
    subprocess.run([ffmpeg_exe(), "-y", "-loglevel", "error", *args, "-ac", "1", "-c:a", "libopus", "-b:a", "32k", "-f", fmt, str(out)],
                   check=True)
    return out


def test_english_speech_with_leading_silence_keeps_timestamps(engine, tmp_path):
    # 6 s of silence, then 11 s of speech: the first segment must start near 6 s.
    clip = encode(tmp_path, "a.webm", ["-f", "lavfi", "-t", "6", "-i", "anullsrc=r=16000:cl=mono", "-i", str(FIX),
                                       "-filter_complex", "[0][1]concat=n=2:v=0:a=1"], "webm")
    audio = engine.decode(str(clip), 600)
    assert 16.5 < len(audio) / 16000 < 17.5
    segs, lang, dur = engine.transcribe(audio, None, lambda p: None, lambda: False)
    text = " ".join(s["text"] for s in segs).lower()
    assert lang == "en" and "country" in text
    assert 5.5 <= segs[0]["start"] <= 8.0, segs
    assert all(a["end"] <= b["start"] + 0.01 for a, b in zip(segs, segs[1:]))
    assert segs[-1]["end"] <= dur + 0.1


def test_gap_between_speech_is_preserved(engine, tmp_path):
    # 0-5 s of speech, 8 s of silence, then 5 s more speech: the second part must start near 13 s,
    # and no segment may cover the silence.
    clip = encode(tmp_path, "b.ogg", ["-i", str(FIX), "-f", "lavfi", "-t", "8", "-i", "anullsrc=r=16000:cl=mono",
                                      "-filter_complex", "[0:a]atrim=0:5,asetpts=N/SR/TB[a];[0:a]atrim=6:11,asetpts=N/SR/TB[b];[a][1][b]concat=n=3:v=0:a=1"], "ogg")
    segs, lang, dur = engine.transcribe(engine.decode(str(clip), 600), "en", lambda p: None, lambda: False)
    assert 17.5 < dur < 18.5
    assert len(segs) >= 2, segs
    assert segs[0]["start"] < 1.0 and segs[0]["end"] < 6.0, segs
    assert 12.0 <= segs[-1]["start"] <= 14.0 and segs[-1]["end"] <= dur + 0.1, segs
    assert not any(s["start"] < 6.0 and s["end"] > 12.0 for s in segs)


def test_language_forced_and_cancel(engine, tmp_path):
    clip = encode(tmp_path, "c.webm", ["-i", str(FIX)], "webm")
    audio = engine.decode(str(clip), 600)
    segs, lang, _ = engine.transcribe(audio, "es", lambda p: None, lambda: False)
    assert lang == "es" and isinstance(segs, list)  # forced language is honoured (translation quality not asserted)
    from auditor_transcribe.engine import Cancelled
    with pytest.raises(Cancelled):
        engine.transcribe(audio, "en", lambda p: None, lambda: True)


def test_silence_gives_no_segments(engine, tmp_path):
    clip = encode(tmp_path, "d.webm", ["-f", "lavfi", "-t", "5", "-i", "anullsrc=r=16000:cl=mono"], "webm")
    segs, _, _ = engine.transcribe(engine.decode(str(clip), 600), None, lambda p: None, lambda: False)
    assert segs == []


def test_corrupt_and_empty_audio_rejected(engine, tmp_path):
    from auditor_transcribe.engine import EngineError
    bad = tmp_path / "bad.webm"; bad.write_bytes(b"\x1a\x45\xdf\xa3" + os.urandom(4000))
    with pytest.raises(EngineError) as e:
        engine.decode(str(bad), 600)
    assert e.value.code == "bad_audio"


def test_http_end_to_end_real_model(make_api, engine, tmp_path):
    clip = encode(tmp_path, "e.webm", ["-i", str(FIX)], "webm")
    api = make_api(engine)
    t0 = time.monotonic()
    st, body, _ = api.call("POST", "/v1/jobs?language=auto", clip.read_bytes())
    assert st == 202
    done = api.wait(body["id"], tries=3000)
    assert done["state"] == "done" and "country" in " ".join(s["text"] for s in done["result"]["segments"]).lower()
    print("real inference seconds for 11 s audio:", round(time.monotonic() - t0, 1))


def test_decode_stops_early_on_long_audio(engine, tmp_path):
    import time
    from auditor_transcribe.engine import EngineError
    clip = encode(tmp_path, "long.webm", ["-f", "lavfi", "-t", "600", "-i", "anullsrc=r=16000:cl=mono"], "webm")
    t0 = time.monotonic()
    with pytest.raises(EngineError) as e:
        engine.decode(str(clip), 30)
    assert e.value.code == "too_long" and time.monotonic() - t0 < 5
