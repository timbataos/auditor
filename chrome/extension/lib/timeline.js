// Review timeline: match speech to markers, keep unmarked speech, and keep
// observed facts apart from inferred tasks. Port of desktop
// auditor/timeline.py (schema auditor.timeline/1); parity is tested against
// the Python code. Chrome adds optional marker fields (element, page) and
// observation kinds (navigation, browser_error, tab_closed, capture_lost).

import { timecode } from "./clock.js";

export const SCHEMA = "auditor.timeline/1";
export const BEFORE_S = 10.0;
export const AFTER_S = 25.0;
export const BEFORE_WEIGHT = 1.5;

export const TASK_CUES = [
  "should", "must", "need to", "needs to", "doesn't", "does not", "don't", "can't", "cannot",
  "broken", "bug", "error", "wrong", "fix", "missing", "fails", "failed", "crash", "slow",
  "confusing", "expected", "instead", "please", "change", "remove", "add ",
  "turėtų", "reikia", "reikėtų", "neveikia", "klaida", "blogai", "pataisyti", "trūksta",
  "nerodo", "lėtai", "pakeisti", "pašalinti", "pridėti", "negerai",
];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CUE_SRC = TASK_CUES.map(esc).join("|");

function cuesIn(text) {
  const found = new Set();
  for (const m of String(text).matchAll(new RegExp(CUE_SRC, "giu"))) found.add(m[0].toLowerCase().trim());
  return [...found].sort();
}

function hasCue(text) {
  return new RegExp(CUE_SRC, "iu").test(text);
}

function distance(seg, t) {
  if (seg.end < t) {
    const gap = t - seg.end;
    return [gap * BEFORE_WEIGHT, `ends ${gap.toFixed(1)}s before marker`];
  }
  if (seg.start > t) {
    const gap = seg.start - t;
    return [gap, `starts ${gap.toFixed(1)}s after marker`];
  }
  return [0, "spoken across the marker"];
}

export function matchSpeech(markers, segments) {
  const ms = [...markers].sort((a, b) => a.t - b.t);
  const byMarker = new Map(ms.map((m) => [m.id, []]));
  const unmarked = [];
  for (const seg of segments) {
    let best = null;
    ms.forEach((m, i) => {
      const lo = m.t - BEFORE_S;
      let hi = m.t + AFTER_S;
      if (i + 1 < ms.length) hi = Math.min(hi, ms[i + 1].t);
      if (seg.end < lo || seg.start > hi) return;
      const [d, why] = distance(seg, m.t);
      if (best === null || d < best[0]) best = [d, m.id, why];
    });
    if (best === null) unmarked.push({ ...seg });
    else byMarker.get(best[1]).push({ ...seg, match: best[2] });
  }
  return [byMarker, unmarked];
}

function firstSentence(text, limit = 140) {
  let sentences = String(text).trim().split(/(?<=[.!?])\s+/).filter(Boolean);
  if (!sentences.length) sentences = [text];
  const s = sentences.find((x) => hasCue(x)) ?? sentences[0];
  const chars = Array.from(s);
  return chars.length <= limit ? s : chars.slice(0, limit - 1).join("").trimEnd() + "…";
}

export function inferTasks(markers, unmarked) {
  const tasks = [];
  for (const m of markers) {
    const speech = m.speech.map((s) => s.text).join(" ");
    const note = m.note || "";
    const text = [note, speech].filter(Boolean).join(" ");
    const cues = cuesIn(text);
    tasks.push({
      id: `T${tasks.length + 1}`,
      title: text ? firstSentence(text) : `Check what marker #${m.id} points at (no speech recorded)`,
      source: { marker: m.id, segments: m.speech.map((s) => s.id) },
      t: m.t,
      basis: cues.length ? `marker #${m.id} + cue words: ${cues.join(", ")}` : `marker #${m.id} (no cue words)`,
      confidence: cues.length ? "medium" : "low",
    });
  }
  for (const seg of unmarked) {
    const cues = cuesIn(seg.text);
    if (!cues.length) continue;
    tasks.push({
      id: `T${tasks.length + 1}`,
      title: firstSentence(seg.text),
      source: { marker: null, segments: [seg.id] },
      t: seg.start,
      basis: `unmarked speech with cue words: ${cues.join(", ")}`,
      confidence: "low",
    });
  }
  for (const t of tasks) t.status = "inferred - verify against observations before acting";
  return tasks;
}

const pick = (e, keys) => Object.fromEntries(keys.filter((k) => e[k]).map((k) => [k, e[k]]));

// `events` and `segments` must already have redactions applied.
export function buildTimeline(manifest, events, segments, keyframes = [], notes = {}) {
  const markerEvents = events.filter((e) => e.type === "marker");
  const clicks = events.filter((e) => e.type === "click");
  const markers = markerEvents.map((e) => {
    const m = {
      id: e.id,
      t: e.t,
      timecode: timecode(e.t, true),
      note: (notes[String(e.id)] ?? e.note ?? "") || "",
      screenshots: pick(e, ["clean", "annotated", "before", "after"]),
      annotation_count: e.annotation_count ?? 0,
    };
    if (e.element) m.element = e.element;
    if (e.page) m.page = e.page;
    if (e.category) m.category = e.category;
    if (e.rescued) m.rescued = e.rescued;
    if (e.before || e.after) m.frame_times = { ...(e.before ? { before: e.before_t } : {}), ...(e.after ? { after: e.after_t } : {}) };
    return m;
  });
  const [byMarker, unmarked] = matchSpeech(markers, segments);
  for (const m of markers) {
    m.speech = byMarker.get(m.id) ?? [];
    const lo = m.t - BEFORE_S;
    const hi = m.t + 3.0;
    m.clicks_nearby = clicks.filter((c) => lo <= c.t && c.t <= hi)
      .map((c) => ({ t: c.t, x: c.x, y: c.y, button: c.button, ...(c.target ? { target: c.target } : {}) }));
    m.keyframes_nearby = keyframes.filter((k) => Math.abs(k.t - m.t) <= 15).map((k) => k.file).slice(0, 4);
  }

  const observations = segments.map((s) => ({ kind: "speech", t: s.start, end: s.end, segment: s.id, text: s.text }));
  for (const e of events) {
    const et = e.type;
    if (et === "marker") observations.push({ kind: "marker", t: e.t, marker: e.id });
    else if (et === "click") observations.push({ kind: "click", t: e.t, x: e.x, y: e.y, button: e.button, ...(e.target ? { target: e.target } : {}) });
    else if (et === "screenshot") observations.push({ kind: "screenshot", t: e.t, files: pick(e, ["clean", "annotated"]) });
    else if (et === "annotation_add" || et === "annotation_undo" || et === "annotation_clear") {
      const obs = { kind: et, t: e.t };
      if (et === "annotation_add") obs.shape = e.shape.kind;
      observations.push(obs);
    } else if (["pause", "resume", "mic_error", "display_error", "display_changed",
                "tab_closed", "capture_lost"].includes(et)) {
      observations.push({ kind: et, t: e.t, ...(e.message !== undefined ? { message: e.message } : {}) });
    } else if (et === "navigation") {
      observations.push({ kind: "navigation", t: e.t, url: e.url ?? null });
    } else if (et === "browser_error") {
      observations.push({ kind: "browser_error", t: e.t, error_kind: e.error_kind, message: e.message, source: e.source ?? null });
    }
  }
  // Array.prototype.sort is stable, like Python's sort.
  observations.sort((a, b) => a.t - b.t);
  for (const o of observations) o.timecode = timecode(o.t, true);

  return {
    schema: SCHEMA,
    time_base: "Seconds since recording start, excluding paused time. Video frame n = n / fps.",
    session: {
      id: manifest.id ?? null,
      created_utc: manifest.created_utc ?? null,
      duration: manifest.duration ?? null,
      fps: manifest.fps ?? null,
      screen: manifest.screen ?? null,
      platform: manifest.platform ?? null,
      microphone: manifest.mic ?? null,
      state: manifest.state ?? null,
    },
    markers,
    unmarked_feedback: unmarked,
    observations,
    inferred_tasks: inferTasks(markers, unmarked),
    keyframes,
    errors: manifest.errors ?? [],
    matching: {
      before_s: BEFORE_S, after_s: AFTER_S, before_weight: BEFORE_WEIGHT,
      rule: "Each speech segment goes to the nearest marker whose window it overlaps; "
          + "windows never extend past the next marker. Unmatched speech is kept in unmarked_feedback.",
    },
  };
}
