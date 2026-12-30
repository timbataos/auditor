"""Reference outputs from the desktop Python modules, for parity tests.

Reads {"fn": name, "args": {...}} as JSON on stdin and prints the result.
Imports the desktop package read-only (run with python -B so no bytecode
is written into the desktop tree)."""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from auditor import redaction, timeline, transcript  # noqa: E402

req = json.load(sys.stdin)
fn, a = req["fn"], req["args"]
if fn == "build_timeline":
    out = timeline.build_timeline(a["manifest"], a["events"], a["segments"], a.get("keyframes"))
elif fn == "transcript":
    segs = transcript.normalize_segments(a["segments"])
    out = {"segments": segs, "srt": transcript.to_srt(segs), "txt": transcript.to_txt(segs, a.get("markers"))}
elif fn == "redaction":
    edits = redaction.empty()
    edits.update(a["edits"])
    out = {"segments": redaction.apply_segments(a["segments"], edits),
           "events": redaction.apply_events(a["events"], edits),
           "keyframes": redaction.apply_keyframes(a["keyframes"], edits)}
elif fn == "keyframes":
    import numpy as np
    from auditor.keyframes import plan_keyframes

    thumbs = [np.array(t, dtype=np.uint8).reshape(90, 160) for t in a["thumbs"]]
    out = plan_keyframes(thumbs, a["sample_fps"], periodic_s=a["periodic_s"])
else:
    raise SystemExit(f"unknown fn {fn}")
json.dump(out, sys.stdout)
