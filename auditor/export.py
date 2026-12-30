"""Finalize sessions and export the compact AI review bundle / full archive."""

from __future__ import annotations

import os
import shutil
import tempfile
import zipfile
from pathlib import Path
from typing import Callable

from . import __version__, redaction
from .audio import merge_segments
from .keyframes import extract_frame, iter_thumbs, keyframe_name, plan_keyframes
from .report import build_html, build_readme
from .session import Session
from .storage import atomic_write_json, atomic_write_text, read_json
from .timeline import build_timeline
from .transcript import load_transcript, write_transcript_files
from .video import EncoderError, concat_segments

Progress = Callable[[str], None]
PERIODIC_S = 30.0
STORED_EXT = {".mkv", ".mp4", ".png", ".jpg", ".jpeg", ".wav"}


def _noop(_msg: str) -> None:
    pass


def finalize(session: Session, progress: Progress = _noop) -> dict:
    """Join video segments and lay audio on the timeline. Idempotent."""
    if session.state in ("recording", "paused"):
        raise RuntimeError("session is still active; stop or recover it first")
    out: dict = {}
    segs = session.video_segments()
    if segs:
        progress("Joining video segments…")
        try:
            out["video"] = concat_segments(segs, session.path("derived", "screen.mkv"))
        except EncoderError as exc:
            # Keep going: markers, screenshots and audio are still useful.
            session.add_error("video", f"no usable video: {exc}")
        else:
            session.manifest.setdefault("video", {})["file"] = "derived/screen.mkv"
            session.manifest["video"]["skipped_segments"] = out["video"]["skipped"]
    progress("Merging microphone audio…")
    audio = merge_segments(session, session.path("derived", "mic.wav"), session.manifest.get("duration"))
    if audio:
        session.manifest["audio_file"] = "derived/mic.wav"
        out["audio"] = audio
    if session.state != "finalized":
        session.manifest["state"] = "finalized"
    session.save()
    return out


def keyframe_plan(session: Session, periodic_s: float = PERIODIC_S, progress: Progress = _noop) -> list[dict]:
    video = session.path("derived", "screen.mkv")
    if not video.exists():
        return []
    cache_path = session.path("derived", "keyframes.json")
    stamp = [video.stat().st_size, video.stat().st_mtime_ns, periodic_s]
    cache = read_json(cache_path) or {}
    if cache.get("stamp") == stamp:
        return cache["plan"]
    progress("Finding key frames…")
    sfps = 2.0
    plan = plan_keyframes(iter_thumbs(video, sfps), sfps, periodic_s=periodic_s)
    atomic_write_json(cache_path, {"stamp": stamp, "plan": plan})
    return plan


def preview_keyframes(session: Session, progress: Progress = _noop) -> list[dict]:
    """Extract key frames into derived/keyframe_preview/ for review. Same
    size as in exports, so black-box coordinates match."""
    if session.state != "finalized":
        finalize(session, progress)
    video = session.path("derived", "screen.mkv")
    out = []
    plan = keyframe_plan(session, progress=progress)
    progress(f"Extracting {len(plan)} key frames…")
    for k in plan:
        rel = f"derived/keyframe_preview/{keyframe_name(k['t'])}"
        if not session.path(rel).exists():
            try:
                extract_frame(video, k["t"], session.path(rel))
            except RuntimeError:
                continue
        out.append({"t": k["t"], "reason": k["reason"], "file": rel})
    return out


def _public_manifest(m: dict) -> dict:
    keys = ("format_version", "app_version", "id", "created_utc", "state", "platform", "fps",
            "duration", "screen", "mic", "errors", "timestamps", "recovered")
    out = {k: m.get(k) for k in keys if k in m}
    out["exported_by"] = f"Auditor {__version__}"
    return out


def _copy_image(session: Session, rel: str, dest_root: Path, edits: dict) -> bool:
    src = session.path(rel)
    if not src.exists():
        return False
    redaction.redact_image_file(src, dest_root / rel, redaction.image_rects(edits, rel))
    return True


def stage_review_bundle(session: Session, stage: Path, periodic_s: float = PERIODIC_S,
                        progress: Progress = _noop) -> dict:
    edits = redaction.load(session.root)
    transcript = load_transcript(session.root) or {"segments": []}
    segments = redaction.apply_segments(transcript.get("segments", []), edits)
    events = redaction.apply_events(session.events(), edits)

    progress("Copying screenshots…")
    for e in events:
        if e["type"] in ("marker", "screenshot"):
            for k in ("clean", "annotated"):
                if e.get(k) and not _copy_image(session, e[k], stage, edits):
                    e.pop(k)

    keyframes = []
    video = session.path("derived", "screen.mkv")
    if video.exists():
        plan = redaction.apply_keyframes(keyframe_plan(session, periodic_s, progress), edits)
        progress(f"Extracting {len(plan)} key frames…")
        for k in plan:
            rel = f"keyframes/{keyframe_name(k['t'])}"
            try:
                raw = extract_frame(video, k["t"], stage / rel)
            except RuntimeError:
                continue
            rects = redaction.image_rects(edits, redaction.image_key_for_keyframe(k["t"]))
            if rects:
                redaction.redact_image_file(raw, raw, rects)
            keyframes.append({"file": rel, "t": k["t"], "reason": k["reason"]})

    progress("Building timeline and report…")
    timeline = build_timeline(session.manifest, events, segments, keyframes)
    atomic_write_json(stage / "timeline.json", timeline)
    write_transcript_files(stage, segments, [{"id": m["id"], "t": m["t"]} for m in timeline["markers"]])
    atomic_write_json(stage / "session.json", _public_manifest(session.manifest))
    atomic_write_text(stage / "README_AI.md", build_readme(timeline, periodic_s, bool(segments)))
    atomic_write_text(stage / "report.html", build_html(timeline, stage))
    return {"markers": len(timeline["markers"]), "segments": len(segments),
            "keyframes": len(keyframes), "inferred_tasks": len(timeline["inferred_tasks"]),
            "unmarked": len(timeline["unmarked_feedback"])}


def _zip_dir(zf: zipfile.ZipFile, src: Path, prefix: str) -> None:
    for path in sorted(src.rglob("*")):
        if path.is_file():
            arc = f"{prefix}/{path.relative_to(src).as_posix()}" if prefix else path.relative_to(src).as_posix()
            method = zipfile.ZIP_STORED if path.suffix.lower() in STORED_EXT else zipfile.ZIP_DEFLATED
            zf.write(path, arc, compress_type=method)


def _atomic_zip(out_zip: Path, fill: Callable[[zipfile.ZipFile], None]) -> None:
    out_zip = Path(out_zip)
    out_zip.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{out_zip.name}.", suffix=".tmp", dir=out_zip.parent)
    os.close(fd)
    try:
        with zipfile.ZipFile(tmp, "w", allowZip64=True) as zf:
            fill(zf)
        with open(tmp, "rb") as fh:
            os.fsync(fh.fileno())
        os.replace(tmp, out_zip)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def export_review_bundle(session: Session, out_zip: Path, periodic_s: float = PERIODIC_S,
                         progress: Progress = _noop) -> dict:
    if session.state != "finalized":
        finalize(session, progress)
    stage = Path(tempfile.mkdtemp(prefix="auditor-bundle-"))
    try:
        summary = stage_review_bundle(session, stage, periodic_s, progress)
        progress("Writing zip…")
        _atomic_zip(out_zip, lambda zf: _zip_dir(zf, stage, "review_bundle"))
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    summary["file"] = str(out_zip)
    return summary


ARCHIVE_SKIP = {"keyframes.json", "ffmpeg.log"}


def export_full_archive(session: Session, out_zip: Path, include_raw_media: bool = True,
                        periodic_s: float = PERIODIC_S, progress: Progress = _noop) -> dict:
    """Redacted review bundle plus the session files.

    include_raw_media=True adds the *unredacted* raw session: video, audio,
    original screenshots, transcript.json, events.jsonl and review.json.
    include_raw_media=False adds only the manifest, so nothing the user
    removed or blacked out can leak through the archive."""
    if session.state != "finalized":
        finalize(session, progress)
    stage = Path(tempfile.mkdtemp(prefix="auditor-archive-"))
    try:
        summary = stage_review_bundle(session, stage, periodic_s, progress)
        merged_video = session.path("derived", "screen.mkv").exists()
        merged_audio = session.path("derived", "mic.wav").exists()

        def fill(zf: zipfile.ZipFile) -> None:
            for path in sorted(session.root.rglob("*")):
                if not path.is_file() or path.name.startswith(".") or path.name in ARCHIVE_SKIP:
                    continue
                rel = path.relative_to(session.root).as_posix()
                if not include_raw_media and rel != "session.json":
                    continue  # everything else is raw/unredacted
                # Prefer the joined files; keep raw segments only if joining failed.
                if rel.startswith("video/seg_") and merged_video:
                    continue
                if rel.startswith("audio/mic_") and merged_audio:
                    continue
                method = zipfile.ZIP_STORED if path.suffix.lower() in STORED_EXT else zipfile.ZIP_DEFLATED
                zf.write(path, f"session/{rel}", compress_type=method)
            _zip_dir(zf, stage, "review_bundle")

        progress("Writing archive…")
        _atomic_zip(out_zip, fill)
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    summary.update(file=str(out_zip), raw_media=include_raw_media)
    return summary
