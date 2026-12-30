// Sessions list, recovery, transcript import, review/redaction and export.

import * as db from "./lib/db.js";
import { timecode } from "./lib/clock.js";
import { makeTranscript, parseAny } from "./lib/transcript.js";
import { mergeContext, normalizeEdits } from "./lib/redaction.js";
import { CATEGORIES, categoryLabel, suggestCategory } from "./lib/findings.js";
import { matchSpeech } from "./lib/timeline.js";
import { rescuedText } from "./lib/events.js";
import { buildBundleEntries } from "./lib/export.js";
import { buildZip } from "./lib/zip.js";
import { capKeyframes } from "./lib/keyframes.js";
import { initSettings, initSessionPanel, stopTxPolling } from "./tx-ui.js";
import { hasManualWork } from "./lib/transcribe.js";
import { assess } from "./lib/quality.js";
import { applyWords, parseWords } from "./lib/words.js";

const $ = (id) => document.getElementById(id);
const VERSION = chrome.runtime.getManifest().version;
let current = null; // session record
let edits = null;
const urls = [];

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k);
  return n;
}
function blobUrl(blob) {
  const u = URL.createObjectURL(blob);
  urls.push(u);
  return u;
}
function freeUrls() { while (urls.length) URL.revokeObjectURL(urls.pop()); }
function download(blob, name) {
  const a = el("a", { href: blobUrl(blob), download: name });
  document.body.append(a);
  a.click();
  a.remove();
}

// null = nothing recording; UNKNOWN = could not ask (then no session may be
// deleted or recovered, since one of them might still be recording).
const UNKNOWN = Symbol("unknown");
async function liveSessionId() {
  try {
    const st = await chrome.runtime.sendMessage({ to: "background", cmd: "status" });
    if (!st || !st.ok) return UNKNOWN;
    return st.active ? st.sessionId : null;
  } catch (_) { return UNKNOWN; }
}

// ------------------------------------------------------------------ list
async function showList() {
  await flushEdits();
  current = null;
  stopTxPolling();
  freeUrls();
  $("list-view").classList.remove("hidden");
  $("session-view").classList.add("hidden");
  $("back").classList.add("hidden");
  document.title = "Sessions – Auditor";
  const [sessions, live] = await Promise.all([db.listSessions(), liveSessionId()]);
  const body = $("sessions");
  body.replaceChildren();
  $("none").classList.toggle("hidden", sessions.length > 0);
  for (const s of sessions) {
    const active = s.state === "recording" || s.state === "paused";
    const interrupted = active && s.id !== live && live !== UNKNOWN;
    const actions = el("div", { class: "row" });
    if (s.id === live) actions.append(el("span", { class: "err" }, "Recording now"));
    else if (active && live === UNKNOWN) actions.append(el("span", { class: "warn" }, "State unknown – reopen this page"));
    else if (interrupted) {
      actions.append(el("button", { type: "button", onclick: async () => { await db.recoverSession(s.id); showList(); } }, "Recover"));
    } else {
      actions.append(el("button", { type: "button", onclick: () => { location.hash = s.id; } }, "Review and export"));
    }
    if (s.id !== live && !(active && live === UNKNOWN)) {
      actions.append(el("button", { type: "button", class: "danger", onclick: async () => {
        if (confirm(`Delete session ${s.id} and all its recordings from this browser?`)) { await db.deleteSession(s.id); showList(); }
      } }, "Delete"));
    }
    body.append(el("tr", {},
      el("td", {}, s.id, el("br"), el("span", { class: "muted" }, String(s.created_utc || "").replace("T", " ").slice(0, 19))),
      el("td", {}, timecode(s.duration || 0)),
      el("td", {}, String(s.marker_count || 0)),
      el("td", { class: interrupted ? "warn" : "" }, interrupted ? "interrupted" : s.state),
      el("td", {}, actions)));
  }
  if (navigator.storage?.estimate) {
    const est = await navigator.storage.estimate();
    $("usage").textContent = `Using about ${Math.round((est.usage || 0) / 1e6)} MB.`;
  }
}

// --------------------------------------------------------------- session
let saveTimer = null;
let pendingSave = null; // writes the latest edits now
function saveEdits() {
  clearTimeout(saveTimer);
  const id = current.id;
  const snapshot = JSON.parse(JSON.stringify(edits));
  pendingSave = () => { pendingSave = null; return db.updateSession(id, (s) => { s.review = snapshot; }); };
  saveTimer = setTimeout(flushEdits, 300);
}
// Called before leaving a session, so a quick click never loses the last edit.
async function flushEdits() {
  clearTimeout(saveTimer);
  await pendingSave?.();
}
addEventListener("pagehide", () => { flushEdits(); });

async function renderChecks() {
  const s = await db.getSession(current.id);
  const chunks = s.mic?.status === "off" ? null : (await db.getChunks(s.id, "audio")).map(({ n, t }) => ({ n, t }));
  const found = assess(s, { audioChunks: chunks, removed: edits.time_ranges });
  $("checks").replaceChildren(...(found.length ? found.map((f) => el("li", { class: f.level === "problem" ? "warn" : "muted" }, f.message))
    : [el("li", { class: "muted" }, "No gaps found in the saved audio and transcript. This does not prove every word is right.")]));
  return found;
}

async function showSession(id) {
  await flushEdits();
  freeUrls();
  const s = await db.getSession(id);
  if (!s) { location.hash = ""; return; }
  const live = await liveSessionId();
  if (s.id === live) { alert("This session is still recording. Stop it first."); location.hash = ""; return; }
  if (live === UNKNOWN && (s.state === "recording" || s.state === "paused")) {
    alert("Could not check whether this session is still recording. Reopen this page."); location.hash = ""; return;
  }
  if (s.state === "recording" || s.state === "paused") await db.recoverSession(id);
  current = await db.getSession(id);
  edits = normalizeEdits(current.review);
  document.title = `${id} – Auditor`;
  $("list-view").classList.add("hidden");
  $("session-view").classList.remove("hidden");
  $("back").classList.remove("hidden");

  const c = current.capture || {};
  const fm = c.fps_measured || {};
  $("s-meta").textContent = `Session ${id} · ${timecode(current.duration || 0)} · ${current.marker_count || 0} markers · `
    + `tab ${c.width || "?"}×${c.height || "?"} px · frame rate asked ≤${c.fps_requested_max ?? 10}, reported ${c.fps_reported ?? "?"}, `
    + `measured ${fm.mean ?? "?"} average · microphone: ${current.mic?.status || "off"}`;
  $("s-errors").replaceChildren(...(current.errors || []).map((e) => el("p", { class: "warn" }, `${e.kind}: ${e.message}`)));

  const [video, audio, events] = await Promise.all([db.getChunks(id, "video"), db.getChunks(id, "audio"), db.getEvents(id)]);
  $("s-video").src = video.length ? blobUrl(new Blob(video.map((x) => x.blob), { type: "video/webm" })) : "";
  $("s-audio").src = audio.length ? blobUrl(new Blob(audio.map((x) => x.blob), { type: "audio/webm" })) : "";
  $("s-audio").classList.toggle("hidden", !audio.length);
  $("dl-audio").disabled = !audio.length;
  $("cmd").textContent = `python3 transcribe_audio.py "${id}_mic.webm" --model small --language lt`;
  current._events = mergeContext(events);
  await loadProject();
  renderSegments();
  await initSessionPanel(current, { onTranscriptChanged: reloadTranscript });
  await renderMarkers();
  await renderKeyframes();
  renderLeaveOut();
  await renderChecks();
}

// The project name carries over to recordings made after you typed it, never
// to older ones, which may belong to another client.
async function loadProject() {
  const { project = {} } = await chrome.storage.local.get("project");
  const { since, ...last } = project;
  if (!Object.keys(edits.project || {}).length && since && Date.parse(current.created_utc) >= since) edits.project = last;
  $("p-name").value = edits.project.name || "";
  $("p-build").value = edits.project.build || "";
  if (edits.project.name || edits.project.build) saveEdits();
}
for (const [id, key] of [["p-name", "name"], ["p-build", "build"]]) {
  $(id).addEventListener("input", () => {
    edits.project = { ...edits.project, [key]: $(id).value };
    chrome.storage.local.set({ project: { ...edits.project, since: Date.now() } });
    saveEdits();
  });
}

function renderSegments() {
  const box = $("segments");
  const segs = current.transcript?.segments || [];
  $("tr-status").textContent = segs.length
    ? `${segs.length} segments from ${current.transcript.source}. Untick any you want left out; you can fix wording too.`
    : "No transcript yet.";
  box.replaceChildren(...segs.map((s) => {
    const e = edits.segments[s.id] || {};
    const ta = el("textarea", { rows: 2, "aria-label": `Text at ${timecode(s.start)}` });
    ta.value = e.text ?? s.text;
    ta.addEventListener("input", () => {
      edits.segments[s.id] = { ...(edits.segments[s.id] || {}), text: ta.value === s.text ? undefined : ta.value };
      saveEdits();
    });
    const keep = el("input", { type: "checkbox", "aria-label": `Keep speech at ${timecode(s.start)}` });
    keep.checked = !e.drop;
    const row = el("div", { class: "seg" + (e.drop ? " dropped" : "") }, el("span", { class: "muted" }, timecode(s.start)), ta,
      el("label", {}, keep, "Keep"));
    keep.addEventListener("change", () => {
      edits.segments[s.id] = { ...(edits.segments[s.id] || {}), drop: !keep.checked };
      row.classList.toggle("dropped", !keep.checked);
      saveEdits();
    });
    return row;
  }));
}

// A transcription finished in the background: show it, keeping the edits box in step.
async function reloadTranscript() {
  const fresh = await db.getSession(current.id);
  if (!fresh || !current || fresh.id !== current.id) return;
  current.transcript = fresh.transcript;
  current.review = fresh.review;
  current.transcript_backup = fresh.transcript_backup;
  // Take the new line edits, but keep marker notes typed a moment ago.
  edits.segments = normalizeEdits(fresh.review).segments;
  if (pendingSave) saveEdits();
  renderSegments();
  await renderChecks();
}

async function setTranscript(parsed) {
  const t = makeTranscript(parsed.segments, parsed.source, parsed.language);
  if (!t.segments.length) throw new Error("No speech lines found in that text.");
  if (hasManualWork(await db.getSession(current.id)) && !confirm("This session already has a transcript you typed, imported or edited. Replace it?")) return;
  await flushEdits();
  edits.segments = {}; // ids change with a new transcript
  await db.updateSession(current.id, (s) => {
    if (s.transcript?.segments?.length) s.transcript_backup = { transcript: s.transcript, segment_edits: s.review?.segments || {} };
    s.transcript = t;
    s.review = { ...edits };
  });
  current.transcript = t;
  renderSegments();
  await renderChecks();
}

async function renderMarkers() {
  const box = $("markers");
  const markers = current._events.filter((e) => e.type === "marker");
  if (!markers.length) { box.replaceChildren(el("p", { class: "muted" }, "No markers were placed.")); return; }
  const cards = [];
  const [said] = matchSpeech(markers, current.transcript?.segments || []);
  for (const m of markers) {
    const me = edits.markers[String(m.id)] || {};
    const figs = el("div", { class: "thumbs" });
    for (const k of ["before", "annotated", "clean", "after"]) {
      if (!m[k]) continue;
      const blob = await db.getFile(current.id, m[k]);
      if (!blob) continue;
      const rects = edits.images[m[k]]?.rects?.length || 0;
      const extra = [];
      if (k === "before" || k === "after") {
        extra.push(el("button", { type: "button", onclick: () => redact([m[k]]).then(renderMarkers) }, `Black out ${k}…`));
      }
      figs.append(el("figure", {}, el("img", { src: blobUrl(blob), alt: `Marker ${m.id} ${k} screenshot` }),
        el("figcaption", {}, `${k}${rects ? ` · ${rects} black box(es)` : ""}`), ...extra));
    }
    const note = el("textarea", { rows: 2, "aria-label": `Note for marker ${m.id}` });
    note.value = me.note ?? m.note ?? "";
    note.addEventListener("input", () => { edits.markers[String(m.id)] = { ...(edits.markers[String(m.id)] || {}), note: note.value }; saveEdits(); });
    const keep = el("input", { type: "checkbox" });
    keep.checked = !me.drop;
    const card = el("div", { class: "card" + (me.drop ? " dropped" : "") });
    keep.addEventListener("change", () => {
      edits.markers[String(m.id)] = { ...(edits.markers[String(m.id)] || {}), drop: !keep.checked };
      card.classList.toggle("dropped", !keep.checked);
      saveEdits();
    });
    const facts = [];
    if (m.page?.url) facts.push(el("div", { class: "muted" }, `Page: ${m.page.url}`));
    if (m.element) {
      const keepEl = el("input", { type: "checkbox" });
      keepEl.checked = !me.drop_element;
      keepEl.addEventListener("change", () => {
        edits.markers[String(m.id)] = { ...(edits.markers[String(m.id)] || {}), drop_element: !keepEl.checked };
        saveEdits();
      });
      facts.push(el("div", { class: "muted" }, `Element: <${m.element.tag}> “${m.element.label}” · ${m.element.selector}`));
      facts.push(el("label", {}, keepEl, "Keep element details"));
    }
    const guess = suggestCategory(`${note.value} ${(said.get(m.id) || []).map((x) => x.text).join(" ")}`);
    const cat = el("select", {},
      el("option", { value: "" }, guess ? `Not set (words suggest: ${categoryLabel(guess)})` : "Not set"),
      CATEGORIES.map(([v, label]) => el("option", { value: v }, label)));
    cat.value = me.category || "";
    cat.addEventListener("change", () => { edits.markers[String(m.id)] = { ...(edits.markers[String(m.id)] || {}), category: cat.value }; saveEdits(); });
    if (m.before || m.after) {
      facts.push(el("div", { class: "muted" }, "If you black out part of a marker picture, “before” and “after” are left out of the export unless you black them out too."));
    }
    if (m.rescued) facts.push(el("div", { class: "muted" }, rescuedText(m.rescued)));
    const redactBtn = el("button", { type: "button", onclick: () => redact([m.clean, m.annotated].filter(Boolean)).then(renderMarkers) }, "Black out areas…");
    card.append(el("h3", {}, `Marker #${m.id} at ${timecode(m.t, true)}`), ...facts, figs,
      el("label", {}, keep, "Keep this marker"), el("label", {}, "Category ", cat), note, el("div", { class: "row", style: "margin-top:.4rem" }, redactBtn));
    cards.push(card);
  }
  box.replaceChildren(...cards);
}

async function renderKeyframes() {
  const box = $("keyframes");
  const kfs = capKeyframes(current.keyframes || []);
  if (!kfs.length) { box.replaceChildren(el("p", { class: "muted" }, "No key frames.")); return; }
  const figs = [];
  for (const k of kfs) {
    const blob = await db.getFile(current.id, k.file);
    if (!blob) continue;
    const img = edits.images[k.file] || {};
    const keep = el("input", { type: "checkbox" });
    keep.checked = !img.drop;
    const fig = el("figure", { class: img.drop ? "dropped" : "" }, el("img", { src: blobUrl(blob), alt: `Page at ${timecode(k.t)}` }));
    keep.addEventListener("change", () => {
      edits.images[k.file] = { ...(edits.images[k.file] || {}), drop: !keep.checked };
      fig.classList.toggle("dropped", !keep.checked);
      saveEdits();
    });
    const rects = img.rects?.length || 0;
    fig.append(el("figcaption", {}, el("label", {}, keep, `${timecode(k.t)} · ${k.reason}${rects ? ` · ${rects} box(es)` : ""}`),
      el("button", { type: "button", onclick: () => redact([k.file]).then(renderKeyframes) }, "Black out…")));
    figs.push(fig);
  }
  box.replaceChildren(...figs);
}

function parseTime(s) {
  const parts = String(s).trim().split(":").map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return NaN;
  return parts.reduce((a, p) => a * 60 + p, 0);
}

function renderLeaveOut() {
  $("hide-clicks").checked = Boolean(edits.hide_click_positions);
  $("hide-urls").checked = Boolean(edits.hide_urls);
  $("drop-errors").checked = Boolean(edits.drop_browser_errors);
  const labels = [...new Set(current._events.filter((e) => e.type === "click" && e.target?.label).map((e) => e.target.label))];
  $("labels-box").classList.toggle("hidden", !labels.length);
  $("labels").replaceChildren(...labels.map((label) => {
    const keep = el("input", { type: "checkbox" });
    keep.checked = !edits.drop_labels.includes(label);
    keep.addEventListener("change", () => {
      edits.drop_labels = edits.drop_labels.filter((x) => x !== label);
      if (!keep.checked) edits.drop_labels.push(label);
      saveEdits();
    });
    return el("label", {}, keep, label);
  }));
  $("ranges").replaceChildren(...edits.time_ranges.map(([a, b], i) => el("div", { class: "row" },
    `${timecode(a)} – ${timecode(b)}`,
    el("button", { type: "button", onclick: async () => { edits.time_ranges.splice(i, 1); saveEdits(); renderLeaveOut(); await flushEdits(); renderChecks(); } }, "Remove"))));
}
$("hide-clicks").addEventListener("change", (e) => { edits.hide_click_positions = e.target.checked; saveEdits(); });
$("hide-urls").addEventListener("change", (e) => { edits.hide_urls = e.target.checked; saveEdits(); });
$("drop-errors").addEventListener("change", (e) => { edits.drop_browser_errors = e.target.checked; saveEdits(); });
$("r-add").addEventListener("click", () => {
  const a = parseTime($("r-from").value);
  const b = parseTime($("r-to").value);
  if (!(a >= 0) || !(b >= a)) { alert("Enter times like 0:10 and 0:25, with the second not before the first."); return; }
  edits.time_ranges.push([a, b]);
  $("r-from").value = $("r-to").value = "";
  saveEdits();
  renderLeaveOut();
  renderChecks();
});

// ------------------------------------------------------------- redaction
// Boxes are drawn on the first image and stored, in image pixels, for every
// listed image (a marker's clean and annotated shots share coordinates).
async function redact(paths) {
  const blob = await db.getFile(current.id, paths[0]);
  if (!blob) return;
  const bmp = await createImageBitmap(blob);
  const dlg = $("redact");
  const cv = $("redact-canvas");
  cv.width = bmp.width;
  cv.height = bmp.height;
  const ctx = cv.getContext("2d");
  let rects = [...(edits.images[paths[0]]?.rects || [])];
  let drag = null;
  const draw = () => {
    ctx.drawImage(bmp, 0, 0);
    ctx.fillStyle = "#000";
    for (const [x, y, w, h] of rects) ctx.fillRect(x, y, w, h);
    if (drag?.cur) {
      ctx.strokeStyle = "#ff2d55";
      ctx.lineWidth = Math.max(2, bmp.width / 500);
      ctx.strokeRect(...norm(drag.start, drag.cur));
    }
  };
  const pt = (e) => {
    const r = cv.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * cv.width, ((e.clientY - r.top) / r.height) * cv.height];
  };
  const norm = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])];
  const down = (e) => { drag = { start: pt(e), cur: null }; cv.setPointerCapture(e.pointerId); };
  const move = (e) => { if (drag) { drag.cur = pt(e); draw(); } };
  const up = () => {
    if (drag?.cur) {
      const r = norm(drag.start, drag.cur).map(Math.round);
      if (r[2] > 2 && r[3] > 2) rects.push(r);
    }
    drag = null;
    draw();
  };
  cv.addEventListener("pointerdown", down);
  cv.addEventListener("pointermove", move);
  cv.addEventListener("pointerup", up);
  $("redact-undo").onclick = () => { rects.pop(); draw(); };
  $("redact-clear").onclick = () => { rects = []; draw(); };
  draw();
  dlg.showModal();
  await new Promise((resolve) => {
    $("redact-done").onclick = () => dlg.close();
    dlg.addEventListener("close", resolve, { once: true });
  });
  cv.removeEventListener("pointerdown", down);
  cv.removeEventListener("pointermove", move);
  cv.removeEventListener("pointerup", up);
  bmp.close();
  for (const p of paths) edits.images[p] = { ...(edits.images[p] || {}), rects: rects.map((r) => [...r]) };
  saveEdits();
}

// ---------------------------------------------------------------- export
async function redactImage(blob, rects, mime) {
  const bmp = await createImageBitmap(blob);
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext("2d");
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  ctx.fillStyle = "#000";
  for (const [x, y, w, h] of rects) ctx.fillRect(Math.floor(x), Math.floor(y), Math.ceil(w) + 1, Math.ceil(h) + 1);
  return c.convertToBlob(mime === "image/jpeg" ? { type: mime, quality: 0.9 } : { type: "image/png" });
}

async function inlineImage(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const s = Math.min(1, 1280 / bmp.width);
    const c = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s));
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    const jpg = await c.convertToBlob({ type: "image/jpeg", quality: 0.8 });
    return await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(jpg);
    });
  } catch (_) {
    return null;
  }
}

export const browserIo = {
  getEvents: db.getEvents, getFile: db.getFile, getChunks: db.getChunks, redactImage, inlineImage,
};

$("export").addEventListener("click", async () => {
  const raw = $("incl-raw").checked;
  if (raw && !confirm("Raw video and audio are NOT redacted. Anything you removed or blacked out may still show in them. Include them?")) return;
  await flushEdits();
  const problems = (await renderChecks()).filter((f) => f.level === "problem");
  if (problems.length && !confirm(`This export may be incomplete:\n\n${problems.slice(0, 6).map((f) => `• ${f.message}`).join("\n")}\n\nExport anyway? The report will list these.`)) return;
  $("export").disabled = true;
  $("export-status").textContent = "Building…";
  try {
    clearTimeout(saveTimer);
    await db.updateSession(current.id, (s) => { s.review = JSON.parse(JSON.stringify(edits)); });
    const session = await db.getSession(current.id);
    const { entries, summary } = await buildBundleEntries(browserIo, session,
      { includeRaw: raw, exportedBy: `Auditor for Chrome ${VERSION}` });
    const zip = await buildZip(entries);
    download(zip, `auditor_${current.id}_review.zip`);
    $("export-status").textContent = `Saved: ${summary.markers} markers, ${summary.segments} speech segments, `
      + `${summary.keyframes} key frames, ${summary.inferred_tasks} inferred tasks${raw ? ", raw media" : ""} (${Math.round(zip.size / 1e5) / 10} MB).`;
  } catch (e) {
    $("export-status").textContent = `Export failed: ${e.message}`;
  } finally {
    $("export").disabled = false;
  }
});

$("dl-audio").addEventListener("click", async () => {
  const chunks = await db.getChunks(current.id, "audio");
  if (chunks.length) download(new Blob(chunks.map((c) => c.blob), { type: "audio/webm" }), `${current.id}_mic.webm`);
});
$("tr-file").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try { await setTranscript(parseAny(await f.text(), f.name)); } catch (err) { $("tr-status").textContent = `Could not read that file: ${err.message}`; }
  e.target.value = "";
});
$("tr-manual-save").addEventListener("click", async () => {
  try { await setTranscript(parseAny($("tr-manual").value, "manual")); } catch (err) { $("tr-status").textContent = err.message; }
});
$("back").addEventListener("click", () => { location.hash = ""; });

chrome.storage.local.get("words").then(({ words }) => { $("words").value = words || ""; });
$("words").addEventListener("change", () => chrome.storage.local.set({ words: $("words").value }));
$("words-apply").addEventListener("click", () => {
  const rules = parseWords($("words").value);
  let changed = 0;
  for (const s of current.transcript?.segments || []) {
    const before = edits.segments[s.id]?.text ?? s.text;
    const after = applyWords(before, rules);
    if (after === before) continue;
    edits.segments[s.id] = { ...(edits.segments[s.id] || {}), text: after };
    changed++;
  }
  if (changed) { saveEdits(); renderSegments(); }
  $("words-status").textContent = rules.length ? `${changed} line(s) changed.` : "No rules found. Write them like: odo => Odoo";
});

function route() {
  const id = decodeURIComponent(location.hash.slice(1));
  if (id) showSession(id); else showList();
}
addEventListener("hashchange", route);
initSettings().catch((e) => console.error("settings", e));
route();
