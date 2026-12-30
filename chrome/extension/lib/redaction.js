// Review edits and redactions applied before export. Same review.json shape
// as desktop auditor/redaction.py, plus Chrome-only switches:
//   markers[id].drop_element  - leave out the picked element details
//   hide_urls                 - leave out page URLs
//   drop_browser_errors       - leave out captured page errors
//   markers[id].category      - bug, change, positive, question or rejected
//   project                   - {name, build} typed by the tester
// Keyframe images are keyed by their file path ("keyframes/kf_...jpg");
// the desktop key "keyframe:<t>" is honoured too.

export function emptyEdits() {
  return { segments: {}, markers: {}, images: {}, time_ranges: [], hide_click_positions: false,
           hide_urls: false, drop_browser_errors: false, drop_labels: [], project: {} };
}

export function normalizeEdits(data) {
  const out = emptyEdits();
  for (const k of Object.keys(out)) if (data && data[k] !== undefined) out[k] = data[k];
  return out;
}

// Any URL-looking text (http, ws, file, …) in free text.
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
export function maskUrls(text) {
  return String(text ?? "").replace(URL_RE, "[url]");
}

export function inRanges(t0, t1, ranges) {
  return ranges.some(([a, b]) => t0 <= Number(b) && t1 >= Number(a));
}

export function applySegments(segments, edits) {
  const out = [];
  for (const s0 of segments) {
    const e = edits.segments[s0.id] ?? {};
    if (e.drop || inRanges(s0.start, s0.end, edits.time_ranges)) continue;
    const s = { ...s0 };
    if (e.text !== undefined && e.text !== null) {
      s.text = String(e.text).split(/\s+/).filter(Boolean).join(" ");
      s.edited = true;
      if (!s.text) continue;
    }
    out.push(s);
  }
  return out;
}

export function keyframeKey(t) {
  return `keyframe:${Number(t).toFixed(3)}`;
}

// "after" frames arrive later as their own events; join them to their marker.
export function mergeContext(events) {
  const extra = new Map(events.filter((e) => e.type === "marker_context").map((e) => [e.id, e]));
  return events.filter((e) => e.type !== "marker_context").map((e) => {
    const x = e.type === "marker" ? extra.get(e.id) : null;
    return x ? { ...e, after: x.after, after_t: x.after_t } : e;
  });
}

// Before/after pictures may show what was hidden on the marker pictures, at
// another scroll position. If the marker has black boxes or a removed picture,
// they stay only when they have black boxes of their own.
function applyContextFrames(e, edits) {
  const images = edits.images;
  const hidden = ["clean", "annotated"].some((k) => e[k] && (images[e[k]]?.drop || images[e[k]]?.rects?.length));
  for (const k of ["before", "after"]) {
    if (!e[k]) continue;
    const t = e[`${k}_t`] ?? e.t;
    if (images[e[k]]?.drop || inRanges(t, t, edits.time_ranges) || (hidden && !images[e[k]]?.rects?.length)) {
      delete e[k];
      delete e[`${k}_t`];
    }
  }
}

const TIMED = new Set(["marker", "click", "screenshot", "annotation_add", "navigation", "browser_error"]);

export function applyEvents(events, edits) {
  const out = [];
  const images = edits.images;
  for (const e0 of events) {
    const et = e0.type;
    if (et === "cursor") continue;
    if (TIMED.has(et) && inRanges(e0.t, e0.t, edits.time_ranges)) continue;
    if (et === "marker" && edits.markers[String(e0.id)]?.drop) continue;
    if (et === "browser_error" && edits.drop_browser_errors) continue;
    const e = { ...e0 };
    if (et === "click" && edits.hide_click_positions) { e.x = e.y = null; delete e.target; }
    if (et === "click" && e.target && edits.drop_labels.includes(e.target.label)) delete e.target;
    if (et === "marker") applyContextFrames(e, edits);
    if (et === "marker" || et === "screenshot") {
      for (const k of ["clean", "annotated"]) if (e[k] && images[e[k]]?.drop) delete e[k];
    }
    if (et === "marker") {
      const me = edits.markers[String(e.id)] ?? {};
      if (me.note !== undefined && me.note !== null) e.note = me.note;
      if (me.drop_element) delete e.element;
      if (me.category) e.category = me.category;
      if (edits.hide_urls && e.page) { e.page = { ...e.page, url: null }; delete e.page.drawn_on; delete e.page.odoo; }
    }
    if (et === "navigation" && edits.hide_urls) e.url = null;
    if (et === "browser_error" && edits.hide_urls) { e.source = null; e.message = maskUrls(e.message); }
    out.push(e);
  }
  return out;
}

export function applyKeyframes(keyframes, edits) {
  return keyframes.filter((k) => !inRanges(k.t, k.t, edits.time_ranges)
    && !edits.images[k.file]?.drop && !edits.images[keyframeKey(k.t)]?.drop);
}

export function imageRects(edits, key) {
  return [...(edits.images[key]?.rects ?? [])];
}
