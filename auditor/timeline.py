"""Build the review timeline: match speech to markers, keep unmarked speech,
and keep observed facts apart from inferred (heuristic) tasks."""

from __future__ import annotations

import re

from .clock import timecode

SCHEMA = "auditor.timeline/1"
BEFORE_S = 10.0   # speech this long before a marker can belong to it
AFTER_S = 25.0    # ... and this long after it
BEFORE_WEIGHT = 1.5  # testers usually press the marker, then talk

# Cue words suggesting the speaker wants something changed (EN + LT).
TASK_CUES = [
    "should", "must", "need to", "needs to", "doesn't", "does not", "don't", "can't", "cannot",
    "broken", "bug", "error", "wrong", "fix", "missing", "fails", "failed", "crash", "slow",
    "confusing", "expected", "instead", "please", "change", "remove", "add ",
    "turėtų", "reikia", "reikėtų", "neveikia", "klaida", "blogai", "pataisyti", "trūksta",
    "nerodo", "lėtai", "pakeisti", "pašalinti", "pridėti", "negerai",
]
_CUE_RE = re.compile("|".join(re.escape(c) for c in TASK_CUES), re.IGNORECASE)


def _distance(seg: dict, t: float) -> tuple[float, str]:
    if seg["end"] < t:
        gap = t - seg["end"]
        return gap * BEFORE_WEIGHT, f"ends {gap:.1f}s before marker"
    if seg["start"] > t:
        gap = seg["start"] - t
        return gap, f"starts {gap:.1f}s after marker"
    return 0.0, "spoken across the marker"


def match_speech(markers: list[dict], segments: list[dict]) -> tuple[dict, list[dict]]:
    """Return ({marker_id: [segment+match]}, unmarked_segments)."""
    ms = sorted(markers, key=lambda m: m["t"])
    by_marker: dict = {m["id"]: [] for m in ms}
    unmarked = []
    for seg in segments:
        best = None
        for i, m in enumerate(ms):
            lo = m["t"] - BEFORE_S
            hi = m["t"] + AFTER_S
            if i + 1 < len(ms):  # never reach past the next marker
                hi = min(hi, ms[i + 1]["t"])
            if seg["end"] < lo or seg["start"] > hi:
                continue
            d, why = _distance(seg, m["t"])
            if best is None or d < best[0]:
                best = (d, m["id"], why)
        if best is None:
            unmarked.append(dict(seg))
        else:
            by_marker[best[1]].append({**seg, "match": best[2]})
    return by_marker, unmarked


def _first_sentence(text: str, limit: int = 140) -> str:
    """First sentence with a task cue word, else the first sentence."""
    sentences = [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s] or [text]
    s = next((x for x in sentences if _CUE_RE.search(x)), sentences[0])
    return s if len(s) <= limit else s[: limit - 1].rstrip() + "…"


def infer_tasks(markers: list[dict], unmarked: list[dict]) -> list[dict]:
    tasks = []
    for m in markers:
        speech = " ".join(s["text"] for s in m["speech"])
        note = m.get("note") or ""
        text = " ".join(x for x in (note, speech) if x)
        cues = sorted({c.group(0).lower().strip() for c in _CUE_RE.finditer(text)})
        if text:
            title = _first_sentence(text)
        else:
            title = f"Check what marker #{m['id']} points at (no speech recorded)"
        tasks.append({
            "id": f"T{len(tasks) + 1}",
            "title": title,
            "source": {"marker": m["id"], "segments": [s["id"] for s in m["speech"]]},
            "t": m["t"],
            "basis": (f"marker #{m['id']} + cue words: {', '.join(cues)}" if cues
                      else f"marker #{m['id']} (no cue words)"),
            "confidence": "medium" if cues else "low",
        })
    for seg in unmarked:
        cues = sorted({c.group(0).lower().strip() for c in _CUE_RE.finditer(seg["text"])})
        if not cues:
            continue
        tasks.append({
            "id": f"T{len(tasks) + 1}",
            "title": _first_sentence(seg["text"]),
            "source": {"marker": None, "segments": [seg["id"]]},
            "t": seg["start"],
            "basis": f"unmarked speech with cue words: {', '.join(cues)}",
            "confidence": "low",
        })
    for t in tasks:
        t["status"] = "inferred - verify against observations before acting"
    return tasks


def build_timeline(manifest: dict, events: list[dict], segments: list[dict],
                   keyframes: list[dict] | None = None, notes: dict | None = None) -> dict:
    """`events` and `segments` must already have redactions applied."""
    notes = notes or {}
    keyframes = keyframes or []
    marker_events = [e for e in events if e["type"] == "marker"]
    clicks = [e for e in events if e["type"] == "click"]
    markers = []
    for e in marker_events:
        markers.append({
            "id": e["id"], "t": e["t"], "timecode": timecode(e["t"], millis=True),
            "note": notes.get(str(e["id"]), e.get("note", "")) or "",
            "screenshots": {k: e[k] for k in ("clean", "annotated") if e.get(k)},
            "annotation_count": e.get("annotation_count", 0),
        })
    by_marker, unmarked = match_speech(markers, segments)
    for m in markers:
        m["speech"] = by_marker.get(m["id"], [])
        lo, hi = m["t"] - BEFORE_S, m["t"] + 3.0
        m["clicks_nearby"] = [{"t": c["t"], "x": c["x"], "y": c["y"], "button": c["button"]}
                              for c in clicks if lo <= c["t"] <= hi]
        m["keyframes_nearby"] = [k["file"] for k in keyframes if abs(k["t"] - m["t"]) <= 15][:4]

    observations = []
    for s in segments:
        observations.append({"kind": "speech", "t": s["start"], "end": s["end"], "segment": s["id"], "text": s["text"]})
    for e in events:
        et = e["type"]
        if et == "marker":
            observations.append({"kind": "marker", "t": e["t"], "marker": e["id"]})
        elif et == "click":
            observations.append({"kind": "click", "t": e["t"], "x": e["x"], "y": e["y"], "button": e["button"]})
        elif et == "screenshot":
            observations.append({"kind": "screenshot", "t": e["t"], "files": {k: e[k] for k in ("clean", "annotated") if e.get(k)}})
        elif et in ("annotation_add", "annotation_undo", "annotation_clear"):
            obs = {"kind": et, "t": e["t"]}
            if et == "annotation_add":
                obs["shape"] = e["shape"]["kind"]
            observations.append(obs)
        elif et in ("pause", "resume", "mic_error", "display_error", "display_changed"):
            observations.append({"kind": et, "t": e["t"], **({"message": e["message"]} if "message" in e else {})})
    observations.sort(key=lambda o: o["t"])
    for o in observations:
        o["timecode"] = timecode(o["t"], millis=True)

    return {
        "schema": SCHEMA,
        "time_base": "Seconds since recording start, excluding paused time. Video frame n = n / fps.",
        "session": {
            "id": manifest.get("id"),
            "created_utc": manifest.get("created_utc"),
            "duration": manifest.get("duration"),
            "fps": manifest.get("fps"),
            "screen": manifest.get("screen"),
            "platform": manifest.get("platform"),
            "microphone": manifest.get("mic"),
            "state": manifest.get("state"),
        },
        "markers": markers,
        "unmarked_feedback": unmarked,
        "observations": observations,
        "inferred_tasks": infer_tasks(markers, unmarked),
        "keyframes": keyframes,
        "errors": manifest.get("errors", []),
        "matching": {"before_s": BEFORE_S, "after_s": AFTER_S, "before_weight": BEFORE_WEIGHT,
                     "rule": "Each speech segment goes to the nearest marker whose window it overlaps; "
                             "windows never extend past the next marker. Unmatched speech is kept in unmarked_feedback."},
    }
