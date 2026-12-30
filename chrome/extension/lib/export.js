// Build the AI review bundle from stored session data. All redactions are
// applied here, before anything is written: removed markers, speech, time
// ranges and images never reach the bundle, and blacked-out areas are
// painted over in new image files. I/O is injected so this runs in tests.

import { buildTimeline } from "./timeline.js";
import { toSrt, toTxt } from "./transcript.js";
import { normalizeEdits, applySegments, applyEvents, applyKeyframes, imageRects, mergeContext } from "./redaction.js";
import { assess } from "./quality.js";
import { buildFindings } from "./findings.js";
import { capKeyframes } from "./keyframes.js";
import { buildHtml, buildReadme } from "./report.js";

export const PERIODIC_S = 30;
const PUBLIC_KEYS = ["format_version", "app_version", "id", "created_utc", "state", "platform", "fps", "capture",
                     "duration", "screen", "mic", "errors", "timestamps", "recovered", "start_url"];

export function publicManifest(m, edits, exportedBy) {
  const out = {};
  for (const k of PUBLIC_KEYS) if (k in m) out[k] = m[k];
  if (edits.hide_urls) out.start_url = null;
  out.exported_by = exportedBy;
  return out;
}

function json(o) {
  return JSON.stringify(o, null, 2) + "\n";
}

const HASH_LIMIT = 64 * 1024 * 1024;

async function digest(data) {
  // Hashing needs the whole file in memory; long raw recordings are too big.
  if (data instanceof Blob && data.size > HASH_LIMIT) return { bytes: data.size, sha256: null, note: "too large to hash" };
  const bytes = await new Blob([data]).arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return { bytes: bytes.byteLength, sha256: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("") };
}

/**
 * io: {
 *   getEvents(id) -> events, getFile(id, path) -> Blob|null,
 *   getChunks(id, kind) -> [{blob}], redactImage(blob, rects, mime) -> Blob,
 *   inlineImage(blob) -> data URI | null
 * }
 * Returns {entries: [{name, data, compress}], summary}.
 */
export async function buildBundleEntries(io, session, { includeRaw = false, periodicS = PERIODIC_S,
                                                        exportedBy = "Auditor for Chrome", prefix = "review_bundle" } = {}) {
  const id = session.id;
  const edits = normalizeEdits(session.review);
  const transcript = session.transcript || { segments: [] };
  const segments = applySegments(transcript.segments || [], edits);
  const events = applyEvents(mergeContext(await io.getEvents(id)), edits);
  const files = new Map(); // bundle path -> Blob
  const entries = [];
  const add = (name, data, compress = false) => entries.push({ name: `${prefix}/${name}`, data, compress });

  async function copyImage(path, mime) {
    if (files.has(path)) return true;
    const blob = await io.getFile(id, path);
    if (!blob) return false;
    const rects = imageRects(edits, path);
    files.set(path, rects.length ? await io.redactImage(blob, rects, mime) : blob);
    return true;
  }

  for (const e of events) {
    if (e.type !== "marker" && e.type !== "screenshot") continue;
    for (const [k, mime] of [["clean", "image/png"], ["annotated", "image/png"], ["before", "image/jpeg"], ["after", "image/jpeg"]]) {
      if (e[k] && !(await copyImage(e[k], mime))) delete e[k];
    }
  }

  const keyframes = [];
  for (const k of applyKeyframes(capKeyframes(session.keyframes || []), edits)) {
    if (await copyImage(k.file, "image/jpeg")) keyframes.push({ file: k.file, t: k.t, reason: k.reason });
  }

  const manifest = publicManifest(session, edits, exportedBy);
  const project = {};
  for (const k of ["name", "build"]) if (edits.project?.[k]) project[k] = String(edits.project[k]).slice(0, 120);
  if (Object.keys(project).length) manifest.project = project;
  const audio = session.mic?.status && session.mic.status !== "off" && io.getChunks ? (await io.getChunks(id, "audio")).map(({ n, t }) => ({ n, t })) : null;
  const quality = assess(session, { audioChunks: audio, removed: edits.time_ranges });
  const timeline = buildTimeline(manifest, events, segments, keyframes);
  const images = new Map();
  for (const [path, blob] of files) images.set(path, await io.inlineImage(blob));

  add("timeline.json", json(timeline), true);
  add("transcript.txt", toTxt(segments, timeline.markers.map((m) => ({ id: m.id, t: m.t }))), true);
  add("transcript.srt", toSrt(segments), true);
  add("session.json", json(manifest), true);
  add("README_AI.md", buildReadme(timeline, periodicS, segments.length > 0), true);
  add("findings.md", buildFindings(timeline, { project, quality }), true);
  add("report.html", buildHtml(timeline, images, { project, quality }), true);
  for (const [path, blob] of files) add(path, blob);

  let raw = null;
  if (includeRaw) {
    // Raw media are NOT redacted. The review page says so before export.
    raw = {};
    for (const [kind, name, fallback] of [["video", "screen.webm", "video/webm"], ["audio", "mic.webm", "audio/webm"]]) {
      const chunks = await io.getChunks(id, kind);
      if (!chunks.length) continue;
      const type = (kind === "video" ? session.video?.mime : session.audio?.mime) || fallback;
      entries.push({ name: `raw_media/${name}`, data: new Blob(chunks.map((c) => c.blob), { type: type.split(";")[0] }) });
      raw[kind] = name;
    }
    entries.push({ name: "raw_media/README.txt", compress: true, data:
      "These are the original recordings. They are NOT redacted: anything removed or\n"
      + "blacked out in the review step may still be visible or audible here.\n"
      + "Times inside them match timeline.json (paused time is left out).\n" });
  }
  // Lets the reader check that no file in the bundle is missing or changed.
  const listed = [];
  for (const x of entries) listed.push({ path: x.name, ...(await digest(x.data)) });
  add("manifest.json", json({ schema: "auditor.bundle/1", session: id, project, exported_by: exportedBy,
                              checks: quality, files: listed }), true);
  return {
    entries,
    timeline,
    quality,
    summary: { markers: timeline.markers.length, segments: segments.length, keyframes: keyframes.length,
               inferred_tasks: timeline.inferred_tasks.length, unmarked: timeline.unmarked_feedback.length,
               raw_media: Boolean(includeRaw) },
  };
}
