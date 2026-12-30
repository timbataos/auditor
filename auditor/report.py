"""Self-contained review report (single HTML file, images inlined) and the
README with instructions for an AI reviewer."""

from __future__ import annotations

import base64
from html import escape
from pathlib import Path

from .clock import timecode


def inline_image(path: Path, max_width: int = 1280, quality: int = 80) -> str | None:
    """Return a data: URI (JPEG, downscaled) or None if unreadable."""
    from PySide6.QtCore import QBuffer, QByteArray, QIODevice, Qt
    from PySide6.QtGui import QImage

    img = QImage(str(path))
    if img.isNull():
        return None
    if img.width() > max_width:
        img = img.scaledToWidth(max_width, Qt.TransformationMode.SmoothTransformation)
    data = QByteArray()
    buf = QBuffer(data)
    buf.open(QIODevice.OpenModeFlag.WriteOnly)
    img.convertToFormat(QImage.Format.Format_RGB32).save(buf, "JPEG", quality)
    buf.close()
    return "data:image/jpeg;base64," + base64.b64encode(bytes(data.data())).decode("ascii")


CSS = """
:root{color-scheme:light dark;--fg:#1d1d1f;--bg:#fff;--muted:#5f6368;--line:#d9d9de;--accent:#c4002f;--card:#f6f6f8}
@media (prefers-color-scheme:dark){:root{--fg:#ececf1;--bg:#141416;--muted:#a0a0aa;--line:#33333a;--accent:#ff6b8a;--card:#1d1d21}}
*{box-sizing:border-box}body{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--bg)}
main{max-width:1100px;margin:0 auto;padding:1rem}h1{font-size:1.6rem;margin:.5rem 0}h2{margin-top:2.2rem;border-bottom:1px solid var(--line);padding-bottom:.3rem}
.meta,.muted{color:var(--muted)}nav ul{display:flex;flex-wrap:wrap;gap:.4rem 1rem;padding:0;list-style:none}
article{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:1rem;margin:1rem 0}
.figs{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:.8rem}figure{margin:0}
img{max-width:100%;height:auto;border:1px solid var(--line);border-radius:6px;display:block}figcaption{font-size:.85rem;color:var(--muted)}
.tag{display:inline-block;font-size:.75rem;font-weight:600;padding:.05rem .45rem;border-radius:99px;border:1px solid currentColor}
.inferred{color:var(--accent)}.observed{color:#1a7f37}blockquote{margin:.4rem 0;padding:.2rem .8rem;border-left:3px solid var(--line)}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:.8rem}code{font-size:.9em}
"""


def _img(src_dir: Path, rel: str | None, alt: str, cache: dict) -> str:
    if not rel:
        return ""
    if rel not in cache:
        cache[rel] = inline_image(src_dir / rel)
    uri = cache[rel]
    if not uri:
        return f'<p class="muted">Image unavailable: {escape(rel)}</p>'
    return f'<img src="{uri}" alt="{escape(alt)}" loading="lazy">'


def build_html(timeline: dict, bundle_dir: Path, title: str = "QA review") -> str:
    s = timeline["session"]
    cache: dict = {}
    parts = [
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>",
        "<meta name='viewport' content='width=device-width,initial-scale=1'>",
        f"<title>{escape(title)} – {escape(str(s.get('id')))}</title><style>{CSS}</style></head><body><main>",
        f"<header><h1>{escape(title)}</h1><p class='meta'>Session {escape(str(s.get('id')))} · "
        f"length {timecode(s.get('duration') or 0)} · {len(timeline['markers'])} markers · "
        f"recorded {escape(str(s.get('created_utc')))}</p></header>",
        "<nav aria-label='Sections'><ul><li><a href='#guide'>How to read</a></li><li><a href='#tasks'>Inferred tasks</a></li>"
        "<li><a href='#markers'>Markers</a></li><li><a href='#unmarked'>Unmarked feedback</a></li>"
        "<li><a href='#frames'>Key frames</a></li><li><a href='#transcript'>Transcript</a></li></ul></nav>",
        "<section id='guide'><h2>How to read this</h2><p>Times are relative to the start of the recording, "
        "with paused time left out. <span class='tag observed'>Observed</span> items are what was recorded: "
        "speech, markers, clicks and screenshots. <span class='tag inferred'>Inferred</span> items are guesses "
        "made by simple word matching. Check them against the observed items before acting.</p></section>",
    ]
    # Inferred tasks
    parts.append("<section id='tasks'><h2>Inferred tasks <span class='tag inferred'>Inferred</span></h2>")
    if timeline["inferred_tasks"]:
        parts.append("<table><thead><tr><th scope='col'>ID</th><th scope='col'>Time</th><th scope='col'>Candidate task</th>"
                     "<th scope='col'>Basis</th><th scope='col'>Confidence</th></tr></thead><tbody>")
        for t in timeline["inferred_tasks"]:
            parts.append(f"<tr><td>{escape(t['id'])}</td><td>{timecode(t['t'])}</td><td>{escape(t['title'])}</td>"
                         f"<td>{escape(t['basis'])}</td><td>{escape(t['confidence'])}</td></tr>")
        parts.append("</tbody></table>")
    else:
        parts.append("<p class='muted'>None.</p>")
    parts.append("</section>")
    # Markers
    parts.append("<section id='markers'><h2>Markers <span class='tag observed'>Observed</span></h2>")
    if not timeline["markers"]:
        parts.append("<p class='muted'>No markers were placed.</p>")
    for m in timeline["markers"]:
        parts.append(f"<article id='marker-{m['id']}'><h3>Marker #{m['id']} at {escape(m['timecode'])}</h3>")
        if m.get("note"):
            parts.append(f"<p><strong>Note:</strong> {escape(m['note'])}</p>")
        figs = []
        for kind, label in (("annotated", "with drawings"), ("clean", "clean")):
            rel = m["screenshots"].get(kind)
            if rel:
                alt = f"Marker {m['id']} screenshot {label}"
                figs.append(f"<figure>{_img(bundle_dir, rel, alt, cache)}"
                            f"<figcaption>Screenshot {label} · {escape(rel)}</figcaption></figure>")
        if figs:
            parts.append("<div class='figs'>" + "".join(figs) + "</div>")
        if m["speech"]:
            parts.append("<h4>Speech near this marker</h4>")
            for sp in m["speech"]:
                parts.append(f"<blockquote><span class='muted'>[{timecode(sp['start'])}] ({escape(sp['match'])})</span> "
                             f"{escape(sp['text'])}</blockquote>")
        else:
            parts.append("<p class='muted'>No speech matched to this marker.</p>")
        if m["clicks_nearby"]:
            clicks = ", ".join(f"{c['button']} at ({c['x']}, {c['y']}) {timecode(c['t'])}" for c in m["clicks_nearby"])
            parts.append(f"<p class='muted'>Clicks just before: {escape(clicks)}</p>")
        parts.append("</article>")
    parts.append("</section>")
    # Unmarked
    parts.append("<section id='unmarked'><h2>Unmarked feedback <span class='tag observed'>Observed</span></h2>")
    if timeline["unmarked_feedback"]:
        parts.append("<p>Speech not near any marker. It may still hold feedback.</p>")
        for sp in timeline["unmarked_feedback"]:
            parts.append(f"<blockquote><span class='muted'>[{timecode(sp['start'])}]</span> {escape(sp['text'])}</blockquote>")
    else:
        parts.append("<p class='muted'>None.</p>")
    parts.append("</section>")
    # Keyframes
    parts.append("<section id='frames'><h2>Key frames <span class='tag observed'>Observed</span></h2><div class='grid'>")
    for k in timeline["keyframes"]:
        parts.append(f"<figure>{_img(bundle_dir, k['file'], 'Screen at ' + timecode(k['t']), cache)}"
                     f"<figcaption>{timecode(k['t'])} · {escape(k['reason'])}</figcaption></figure>")
    parts.append("</div></section>")
    # Transcript
    parts.append("<section id='transcript'><h2>Transcript <span class='tag observed'>Observed</span></h2>")
    speech = [o for o in timeline["observations"] if o["kind"] == "speech"]
    if speech:
        parts.append("<table><tbody>")
        for o in speech:
            parts.append(f"<tr><td>{timecode(o['t'])}</td><td>{escape(o['text'])}</td></tr>")
        parts.append("</tbody></table>")
    else:
        parts.append("<p class='muted'>No transcript. Use the markers, screenshots and key frames.</p>")
    parts.append("</section>")
    if timeline.get("errors"):
        parts.append("<section id='errors'><h2>Recording problems</h2><ul>")
        for e in timeline["errors"]:
            parts.append(f"<li>{escape(str(e.get('kind')))}: {escape(str(e.get('message')))}</li>")
        parts.append("</ul></section>")
    parts.append("</main></body></html>")
    return "\n".join(parts)


README_AI = """# QA review bundle – instructions for an AI reviewer

This bundle was made by Auditor, a local screen and voice recorder for QA
feedback. A person used the software, talked about what they saw and placed
numbered markers. Nothing here was produced by an AI.

## Files
- `report.html` – everything in one page, images included. Start here.
- `timeline.json` – the same data in machine-readable form (schema `auditor.timeline/1`).
- `transcript.txt` / `transcript.srt` – speech with relative timestamps{transcript_note}.
- `screenshots/` – PNGs taken at each marker: `*_clean.png` (screen only) and
  `*_annotated.png` (with the tester's drawings and the marker number).
- `keyframes/` – JPEG frames from the screen video: one per distinct screen
  (`scene`), plus one every {periodic}s (`periodic`). Near-duplicates are removed.
- `session.json` – recording facts (length, screen size, frame rate, errors).

## Time
All times are seconds from the start of the recording, with paused time left
out. They are not wall-clock times.

## Observed versus inferred
- `markers`, `unmarked_feedback`, `observations` and the transcript are
  **observed**: what was said, clicked, drawn or captured.
- `inferred_tasks` are **inferred** by simple word matching and are often
  wrong or incomplete. Treat each as a hint to verify, not as a requirement.
- Speech is matched to the nearest marker within {before}s before to {after}s
  after it, never past the next marker. Each match says why it was made.
  Speech outside any marker is kept in `unmarked_feedback`; it may still
  contain important feedback, so read it.

## Suggested way to work
1. Read each marker: its screenshots, its speech and its note.
2. Read the unmarked feedback.
3. Write a list of issues. For each, cite marker numbers, timestamps and file
   names as evidence, and say whether it is stated by the tester or your
   own inference.
4. Mark anything you cannot confirm from the evidence as uncertain.

Some content may have been removed or blacked out by the tester before export.
"""


def build_readme(timeline: dict, periodic_s: float, has_transcript: bool) -> str:
    m = timeline.get("matching", {})
    note = "" if has_transcript else " (empty: no transcript was made for this session)"
    return README_AI.format(periodic=int(periodic_s), before=int(m.get("before_s", 10)),
                            after=int(m.get("after_s", 25)), transcript_note=note)
