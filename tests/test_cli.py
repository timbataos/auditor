"""Headless CLI in a separate process (no QApplication): import an SRT,
export both bundle types, list and recover."""

import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

from auditor.clock import SessionClock
from auditor.recorder import Recorder
from conftest import FakeMic, solid_frame, wait_for

ROOT = Path(__file__).resolve().parents[1]


def cli(*args, check=True):
    env = dict(os.environ)
    env.pop("QT_QPA_PLATFORM", None)  # prove export needs no display/app
    proc = subprocess.run([sys.executable, "-m", "auditor", *map(str, args)], cwd=ROOT, env=env,
                          capture_output=True, text=True, timeout=300)
    if check:
        assert proc.returncode == 0, proc.stderr[-800:]
    return proc


def make_session(tmp_path, ftime):
    clock = SessionClock(ftime)
    rec = Recorder(tmp_path / "sessions", mic_factory=lambda: FakeMic(ftime), clock=clock)
    s = rec.start({"width": 160, "height": 90})
    for i in range(30):
        ftime.advance(0.1)
        rec.submit_frame(solid_frame(160, 90, (i * 8, 0, 0)))
        rec.poll()
        target = int(clock.now() * 10)
        assert wait_for(lambda: rec.encoder.frames_written >= target)
        if i == 15:
            rec.add_marker(rec.next_marker_id(), rec.now(), None, None)
    rec.stop()
    return s


def test_cli_end_to_end(tmp_path, ftime):
    s = make_session(tmp_path, ftime)
    srt = tmp_path / "t.srt"
    srt.write_text("1\n00:00:01,500 --> 00:00:02,000\nThe button should be bigger.\n\n"
                   "2\n00:00:02,100 --> 00:00:02,900\nSecond line\nwraps here.\n", encoding="utf-8")
    assert "2 segments" in cli("import-transcript", s.root, srt).stdout
    out = tmp_path / "b.zip"
    res = json.loads(cli("export", s.root, "--out", out).stdout)
    assert res["markers"] == 1 and res["segments"] == 2
    with zipfile.ZipFile(out) as zf:
        txt = zf.read("review_bundle/transcript.txt").decode()
    assert "Second line wraps here." in txt
    full = tmp_path / "f.zip"
    cli("export", s.root, "--out", full, "--full", "--no-raw")
    with zipfile.ZipFile(full) as zf:
        assert [n for n in zf.namelist() if n.startswith("session/")] == ["session/session.json"]
    listing = cli("list", "--dir", s.root.parent).stdout
    assert s.id in listing and "finalized" in listing


def test_cli_transcribe_refuses_without_download_flag(tmp_path, ftime):
    s = make_session(tmp_path, ftime)
    proc = cli("transcribe", s.root, "--model", "tiny", check=False)
    assert proc.returncode != 0
    assert not any((Path(os.environ["AUDITOR_DATA_DIR"]) / "models").glob("*"))
