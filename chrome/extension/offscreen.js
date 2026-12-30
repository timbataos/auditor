// Offscreen recorder: owns the media clock, the tab video and microphone
// recorders, keyframe sampling and screenshot rendering. Everything is
// written to IndexedDB as it is produced. Offscreen documents get only
// chrome.runtime messaging, so everything else comes from the worker.

import { MediaClock, round3, RECORDING, PAUSED } from "./lib/clock.js";
import * as db from "./lib/db.js";
import { makeEvent } from "./lib/events.js";
import { LevelLog, toDb } from "./lib/levels.js";
import { KeyframePlanner, THUMB_W, THUMB_H, SAMPLE_FPS, toGrey, keyframeName } from "./lib/keyframes.js";

const TARGET_FPS = 10;
const video = document.getElementById("v");
let rec = null;

function supported(types) {
  return types.find((t) => MediaRecorder.isTypeSupported(t)) || "";
}

function track(p) {
  const r = rec;
  r.pending.add(p);
  p.catch((e) => writeFailed(r, e)).finally(() => r.pending.delete(p));
  return p;
}

// A write that fails means evidence is being lost: say so while the user can
// still act (free disk space, stop and export what is saved).
function writeFailed(r, e) {
  console.error("auditor write failed", e);
  r.writeFailures++;
  if (r.writeFailures > 1) return;
  health(r, { storage: "failing" });
  db.updateSession(r.id, (s) => {
    (s.errors ||= []).push({ kind: "storage", message: `Saving failed: ${String(e?.name || e)}`.slice(0, 200), t: round3(r.clock.now()) });
  }).catch(() => {});
}

function health(r, change) {
  Object.assign(r.health, change);
  notify("recorder-health", { sessionId: r.id, health: { ...r.health } });
}

function log(type, fields = {}, t = undefined) {
  if (!rec) return null;
  const e = makeEvent(type, t ?? rec.clock.now(), fields);
  track(db.addEvent(rec.id, e));
  return e;
}

function addError(kind, message) {
  const t = rec ? round3(rec.clock.now()) : 0;
  return track(db.updateSession(rec.id, (s) => { (s.errors ||= []).push({ kind, message, t }); }));
}

function notify(type, extra = {}) {
  chrome.runtime.sendMessage({ to: "background", type, ...extra }).catch(() => {});
}

// ---------------------------------------------------------------- frames
function waitFrame(timeoutMs = 400) {
  return new Promise((resolve) => {
    let finished = false;
    const end = () => { if (!finished) { finished = true; resolve(); } };
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => end());
    setTimeout(end, timeoutMs);
  });
}

async function grabBitmap(r) {
  const trackV = r?.videoTrack;
  if (trackV && trackV.readyState === "live" && typeof ImageCapture !== "undefined") {
    try {
      const ic = new ImageCapture(trackV);
      return await Promise.race([
        ic.grabFrame(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("grabFrame timeout")), 700)),
      ]);
    } catch (_) { /* fall back to the video element */ }
  }
  if (video.readyState < 2) throw new Error("no video frame available");
  return createImageBitmap(video);
}

function canvasOf(w, h) {
  const c = new OffscreenCanvas(w, h);
  return [c, c.getContext("2d")];
}

async function renderPngs(bitmap, { shapes, viewport, element, markerId }) {
  const w = bitmap.width;
  const h = bitmap.height;
  const scale = viewport && viewport.width ? w / viewport.width : 1;
  const [c1, x1] = canvasOf(w, h);
  x1.drawImage(bitmap, 0, 0);
  const clean = await c1.convertToBlob({ type: "image/png" });
  const D = globalThis.AuditorDraw;
  D.drawShapes(x1, shapes || [], scale);
  if (element && element.bounds) D.drawElementBox(x1, element.bounds, scale);
  if (markerId != null) D.drawMarkerBadge(x1, markerId, Math.max(1, scale));
  const annotated = await c1.convertToBlob({ type: "image/png" });
  return { clean, annotated, width: w, height: h };
}

// ------------------------------------------------------------- keyframes
async function sampleKeyframe() {
  if (!rec || rec.clock.state !== RECORDING || video.readyState < 2 || rec.sampling) return;
  rec.sampling = true;
  try {
    const t = rec.clock.now();
    keepRecent(rec, t);
    rec.thumbCtx.drawImage(video, 0, 0, THUMB_W, THUMB_H);
    const grey = toGrey(rec.thumbCtx.getImageData(0, 0, THUMB_W, THUMB_H).data);
    const kept = rec.planner.push(grey, t);
    for (const k of kept) {
      // Label the image with the moment it was taken (a settled scene's
      // planner time can be one sample earlier), so time-range redaction
      // matches what the picture shows.
      k.t = Math.round(t * 1000) / 1000;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const s = Math.min(1, 1600 / vw);
      const [c, ctx] = canvasOf(Math.round(vw * s), Math.round(vh * s));
      ctx.drawImage(video, 0, 0, c.width, c.height);
      const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
      const file = `keyframes/${keyframeName(k.t)}`;
      await track(db.putFile(rec.id, file, blob));
      await track(db.updateSession(rec.id, (m) => { (m.keyframes ||= []).push({ file, t: k.t, reason: k.reason }); }));
    }
  } catch (e) {
    console.warn("keyframe sample failed", e);
  } finally {
    if (rec) rec.sampling = false;
  }
}

// ------------------------------------------------------- before / after
const CONTEXT_W = 1280;
const RING = 7;           // about 3.5 s at two samples a second
const BEFORE_GAP_S = 1.5;
const AFTER_MS = 2000;

async function keepRecent(r, t) {
  try {
    const bmp = await createImageBitmap(video, { resizeWidth: Math.min(CONTEXT_W, video.videoWidth), resizeQuality: "medium" });
    if (rec !== r || r.clock.state !== RECORDING) { bmp.close(); return; }
    r.ring.push({ t: round3(t), bmp });
    while (r.ring.length > RING) r.ring.shift().bmp.close();
  } catch (_) { /* no frame yet */ }
}

function dropRecent(r) {
  for (const f of r.ring.splice(0)) f.bmp.close();
  for (const timer of r.afterTimers) clearTimeout(timer);
  r.afterTimers.clear();
}

// Draws at once (the source may be closed later), encodes afterwards.
function contextJpeg(source, width, height) {
  const s = Math.min(1, CONTEXT_W / width);
  const [c, ctx] = canvasOf(Math.round(width * s), Math.round(height * s));
  ctx.drawImage(source, 0, 0, c.width, c.height);
  return c.convertToBlob({ type: "image/jpeg", quality: 0.8 });
}

// The picture from shortly before the marker: for a drawing, the moment it
// began; otherwise a recent sample.
async function beforeFrame(r, t, draft) {
  if (draft) {
    const bmp = await draft.frame;
    return bmp ? { t: draft.t, blob: await contextJpeg(bmp, bmp.width, bmp.height) } : null;
  }
  const f = r.ring.findLast((x) => x.t <= t - BEFORE_GAP_S) || r.ring.find((x) => x.t <= t - 0.5);
  return f ? { t: f.t, blob: await contextJpeg(f.bmp, f.bmp.width, f.bmp.height) } : null;
}

function scheduleAfter(r, id, prefix) {
  const timer = setTimeout(() => {
    r.afterTimers.delete(timer);
    if (rec !== r || r.stopping || r.clock.state !== RECORDING || video.readyState < 2) return;
    const t = round3(r.clock.now());
    const path = `screenshots/${prefix}_after.jpg`;
    track(contextJpeg(video, video.videoWidth, video.videoHeight).then(async (blob) => {
      await db.putFile(r.id, path, blob);
      await db.addEvent(r.id, makeEvent("marker_context", t, { id, after: path, after_t: t }));
    }));
  }, AFTER_MS);
  r.afterTimers.add(timer);
}

// ------------------------------------------------------------ mic level
function startLevelMeter(r) {
  try {
    const ac = new AudioContext();
    const analyser = ac.createAnalyser();
    analyser.fftSize = 2048;
    ac.createMediaStreamSource(r.micStream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    r.audioContext = ac;
    r.levelTimer = setInterval(() => {
      if (rec !== r || r.clock.state !== RECORDING) { r.levels.quietSince = null; return; }
      // A suspended context reads zeros: that is "not measured", not silence.
      if (ac.state !== "running") { ac.resume().catch(() => {}); return; }
      analyser.getFloatTimeDomainData(buf);
      const changed = r.levels.add(r.clock.now(), toDb(buf));
      if (changed !== null && r.health.mic !== "lost") health(r, { mic: changed ? "silent" : "ok" });
    }, 100);
  } catch (e) {
    console.warn("level meter unavailable", e);
  }
}

// ----------------------------------------------------------- frame rate
function frameCount() {
  const st = rec.videoTrack.stats;
  if (st && typeof st.totalFrames === "number") return ["track.stats", st.totalFrames];
  const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
  if (q && q.totalVideoFrames) return ["video.playbackQuality", q.totalVideoFrames];
  return ["video.frameCallback", rec.rvfcFrames];
}

function startFpsProbe() {
  const countFrame = () => {
    if (!rec) return;
    rec.rvfcFrames++;
    video.requestVideoFrameCallback(countFrame);
  };
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(countFrame);
  let last = null;
  rec.fpsTimer = setInterval(() => {
    if (!rec || rec.clock.state !== RECORDING) { last = null; return; }
    const [method, n] = frameCount();
    const now = performance.now();
    if (last && last.method === method) {
      const frames = n - last.n;
      const secs = (now - last.at) / 1000;
      rec.fps.samples++;
      rec.fps.max = Math.max(rec.fps.max, frames / secs);
      rec.fps.frames += frames;
      rec.fps.secs += secs;
      rec.fps.method = method;
    }
    last = { method, n, at: now };
  }, 1000);
}

function fpsSummary() {
  const f = rec.fps;
  if (!f.samples || !f.secs) return { mean: null, max_1s: null, method: null, note: "not measured" };
  return {
    mean: Math.round((f.frames / f.secs) * 10) / 10,
    max_1s: Math.round(f.max * 10) / 10,
    seconds_measured: Math.round(f.secs),
    method: f.method,
    note: "Frames delivered by Chrome while recording. Chrome sends a new frame only when the page changes, "
        + "so a still page measures below 10; one-second peaks can exceed 10 slightly because of timer jitter.",
  };
}

// --------------------------------------------------------------- start
async function start(msg) {
  if (rec) throw new Error("already recording");
  const vp = msg.viewport || { width: 1920, height: 1080, device_pixel_ratio: 1 };
  const maxW = Math.max(640, Math.round(vp.width * (vp.device_pixel_ratio || 1)));
  const maxH = Math.max(360, Math.round(vp.height * (vp.device_pixel_ratio || 1)));
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: msg.streamId,
                          maxFrameRate: TARGET_FPS, maxWidth: maxW, maxHeight: maxH } },
  });
  const videoTrack = stream.getVideoTracks()[0];
  let settings = videoTrack.getSettings();
  if (settings.frameRate && settings.frameRate > TARGET_FPS + 0.5) {
    try { await videoTrack.applyConstraints({ frameRate: { max: TARGET_FPS } }); } catch (_) { /* reported below */ }
    settings = videoTrack.getSettings();
  }
  video.srcObject = stream;
  await video.play().catch(() => {});

  const id = msg.sessionId;
  const clock = new MediaClock();
  rec = {
    id, clock, stream, videoTrack, micStream: null, vRec: null, aRec: null, pending: new Set(),
    planner: new KeyframePlanner({ sampleFps: SAMPLE_FPS }), sampling: false, markerCount: 0,
    rvfcFrames: 0, fps: { samples: 0, max: 0, frames: 0, secs: 0, method: null }, stopping: false,
    ring: [], afterTimers: new Set(), levels: new LevelLog(), writeFailures: 0, health: { mic: msg.mic ? "ok" : "off", storage: "ok" },
  };
  const [, tctx] = canvasOf(THUMB_W, THUMB_H);
  rec.thumbCtx = tctx;

  const manifest = {
    format_version: 1,
    app_version: `${msg.appVersion || "?"} (chrome)`,
    id,
    created_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    state: "recording",
    platform: { system: "Chrome extension", browser: (navigator.userAgent.match(/Chrome\/[\d.]+/) || ["Chrome"])[0] },
    fps: TARGET_FPS,
    capture: { source: "tab", fps_requested_max: TARGET_FPS, fps_reported: settings.frameRate ?? null,
               width: settings.width ?? null, height: settings.height ?? null },
    duration: 0,
    screen: { width: settings.width ?? null, height: settings.height ?? null,
              viewport: vp, source: "browser tab" },
    mic: { status: msg.mic ? "starting" : "off" },
    start_url: msg.url ?? null,
    options: msg.options || {},
    marker_count: 0,
    errors: [],
    keyframes: [],
    timestamps: "All times are seconds of media time since recording start, excluding pauses.",
  };
  rec.manifest = manifest;
  await db.putSession(manifest);

  // Microphone (separate recorder). Permission must already be granted on
  // the extension's microphone page; offscreen documents cannot ask.
  if (msg.mic) {
    try {
      rec.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const label = rec.micStream.getAudioTracks()[0]?.label || "microphone";
      manifest.mic = { status: "recording", device: label.slice(0, 80) };
    } catch (e) {
      manifest.mic = { status: "error", message: `${e.name}: ${e.message}`.slice(0, 200) };
      rec.health.mic = "error";
    }
  }

  clock.start();
  log("session_start", { fps: TARGET_FPS, url: msg.url ?? null }, 0);
  if (manifest.mic.status === "error") {
    log("mic_error", { message: manifest.mic.message });
    manifest.errors.push({ kind: "mic", message: manifest.mic.message, t: 0 });
  }

  const vType = supported(["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]);
  rec.vRec = new MediaRecorder(stream, { mimeType: vType, videoBitsPerSecond: 2_500_000 });
  manifest.video = { mime: rec.vRec.mimeType || vType, file: "video/screen.webm" };
  let vn = 0;
  rec.vRec.ondataavailable = (e) => { if (e.data && e.data.size) track(db.addChunk(id, "video", vn++, clock.now(), e.data)); };
  rec.vRec.onerror = (e) => { log("encoder_warning", { kind: "video", message: String(e.error?.message || e.type) }); };
  rec.vRec.onstart = () => { manifest.video.start_offset_s = round3(clock.now()); };
  rec.vRec.start(1000);

  if (rec.micStream) {
    const aType = supported(["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]);
    rec.aRec = new MediaRecorder(rec.micStream, { mimeType: aType, audioBitsPerSecond: 64_000 });
    manifest.audio = { mime: rec.aRec.mimeType || aType, file: "audio/mic.webm" };
    let an = 0;
    rec.aRec.ondataavailable = (e) => { if (e.data && e.data.size) track(db.addChunk(id, "audio", an++, clock.now(), e.data)); };
    rec.aRec.onstart = () => { manifest.audio.start_offset_s = round3(clock.now()); };
    rec.aRec.onerror = (e) => {
      if (!rec) return;
      log("encoder_warning", { kind: "audio", message: String(e.error?.message || e.type) });
      addError("mic", "The microphone recorder failed.");
      health(rec, { mic: "lost" });
    };
    rec.aRec.start(1000);
    startLevelMeter(rec);
    const micTrack = rec.micStream.getAudioTracks()[0];
    micTrack.onended = () => {
      if (!rec) return;
      log("mic_error", { message: "Microphone stopped (unplugged or permission removed)." });
      addError("mic", "Microphone stopped during recording.");
      health(rec, { mic: "lost" });
      track(db.updateSession(id, (s) => { s.mic = { ...s.mic, status: "lost" }; }));
    };
  }

  videoTrack.onended = () => { stop("capture_lost", "Tab capture ended: tab closed, capture stopped, or permission removed."); };
  rec.sampler = setInterval(sampleKeyframe, 1000 / SAMPLE_FPS);
  startFpsProbe();
  rec.saveTimer = setInterval(() => {
    if (!rec) return;
    const d = round3(rec.clock.now());
    const fps = fpsSummary();
    const levels = rec.levels.values.slice();
    track(db.updateSession(id, (s) => { s.duration = d; s.capture.fps_measured = fps; if (levels.length) s.mic_levels = levels; }));
  }, 3000);

  await db.updateSession(id, (s) => ({ ...s, mic: manifest.mic, errors: manifest.errors, video: manifest.video, audio: manifest.audio }));
  // Offsets arrive on recorder start; store them shortly after.
  setTimeout(() => rec && rec.id === id && track(db.updateSession(id, (s) => { s.video = manifest.video; s.audio = manifest.audio; })), 1500);
  return { sessionId: id, settings: { width: settings.width, height: settings.height, frameRate: settings.frameRate }, mic: manifest.mic, health: { ...rec.health } };
}

// ------------------------------------------------------------- control
function pause() {
  if (!rec || rec.clock.state !== RECORDING) return { state: rec?.clock.state };
  for (const r of [rec.vRec, rec.aRec]) if (r && r.state === "recording") r.pause();
  rec.clock.pause();
  // Nothing taken after Pause, and nothing from before it reused after it.
  dropRecent(rec);
  log("pause");
  return { state: PAUSED, t: rec.clock.now() };
}

function resume() {
  if (!rec || rec.clock.state !== PAUSED) return { state: rec?.clock.state };
  rec.clock.resume();
  for (const r of [rec.vRec, rec.aRec]) if (r && r.state === "paused") r.resume();
  log("resume");
  return { state: RECORDING, t: rec.clock.now() };
}

function stopRecorder(r) {
  return new Promise((resolve) => {
    if (!r || r.state === "inactive") return resolve();
    r.addEventListener("stop", () => setTimeout(resolve, 0), { once: true });
    try { r.stop(); } catch (_) { resolve(); }
  });
}

function stop(reason, message) {
  if (!rec) return Promise.resolve({ stopped: false });
  // A second stop waits for the first one to finish saving.
  if (!rec.stopPromise) rec.stopPromise = doStop(rec, reason, message);
  return rec.stopPromise;
}

async function doStop(r, reason, message) {
  r.stopping = true;
  await Promise.allSettled([...r.pending]); // a marker in progress clears its own draft
  await track(saveDraft(r, "stopped")).catch(() => {});
  if (reason) {
    log(reason, message ? { message } : {});
    addError(reason, message || reason);
  }
  clearInterval(r.sampler);
  clearInterval(r.saveTimer);
  clearInterval(r.fpsTimer);
  clearInterval(r.levelTimer);
  dropRecent(r);
  r.audioContext?.close().catch(() => {});
  // Freeze media time at the encoder stop request, not after final chunks,
  // event delivery and IndexedDB writes finish. On a slow machine those
  // operations can take seconds although neither recorder is still capturing.
  const duration = round3(r.clock.stop());
  await Promise.all([stopRecorder(r.vRec), stopRecorder(r.aRec)]);
  while (r.pending.size) await Promise.allSettled([...r.pending]); // includes markers being captured
  log("stop", {}, duration);
  const fps = fpsSummary();
  while (r.pending.size) await Promise.allSettled([...r.pending]);
  for (const s of [r.stream, r.micStream]) s?.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  await db.updateSession(r.id, (s) => {
    // The recorder start offsets are known by now; keep them even for very short recordings.
    if (r.manifest?.audio) s.audio = { ...(s.audio || {}), ...r.manifest.audio };
    if (r.manifest?.video) s.video = { ...(s.video || {}), ...r.manifest.video };
    s.state = "stopped";
    s.duration = duration;
    s.marker_count = r.markerCount;
    s.capture.fps_measured = fps;
    if (s.mic?.status === "recording") s.mic.status = "ok";
    if (r.levels.values.length) s.mic_levels = r.levels.values;
  });
  rec = null;
  notify("recorder-stopped", { sessionId: r.id, reason: reason || "user" });
  return { stopped: true, sessionId: r.id, duration };
}

// --------------------------------------------------------------- drafts
// A drawing that is not saved yet is held here too, with the picture taken
// when it began. If the page goes away before the user saves (new page,
// closed tab, lost capture), the marker is made from these, so it is not lost.
function draftBegin() {
  if (!rec || rec.stopping || rec.clock.state !== RECORDING) return { held: false };
  const frame = video.readyState >= 2 ? createImageBitmap(video).catch(() => null) : Promise.resolve(null);
  rec.draft = { t: round3(rec.clock.now()), frame, shapes: [], page: null };
  return { held: true };
}

function draftUpdate(msg) {
  if (!rec || rec.stopping) return { held: false };
  const shapes = msg.shapes || [];
  if (!shapes.length) { rec.draft = null; return { held: false }; }
  if (!rec.draft) draftBegin();
  if (!rec.draft) return { held: false };
  rec.draft.shapes = shapes;
  rec.draft.page ||= msg.page || null;
  return { held: true };
}

async function saveDraft(r, reason) {
  const d = r.draft;
  if (!d || !d.shapes.length) return { saved: false, empty: true };
  r.draft = null;
  const bmp = await d.frame;
  if (!bmp) return { saved: false };
  const id = ++r.markerCount;
  try {
    const png = await renderPngs(bmp, { shapes: d.shapes, viewport: d.page?.viewport, markerId: id });
    const prefix = `m${String(id).padStart(3, "0")}`;
    // No note: that field is the tester's. Pages explain `rescued` themselves.
    const event = { id, annotation_count: d.shapes.length, rescued: reason,
                    clean: `screenshots/${prefix}_clean.png`, annotated: `screenshots/${prefix}_annotated.png` };
    if (d.page) event.page = d.page;
    await db.putFile(r.id, event.clean, png.clean);
    await db.putFile(r.id, event.annotated, png.annotated);
    await db.addEvent(r.id, makeEvent("marker", d.t, event));
    const n = r.markerCount;
    await db.updateSession(r.id, (s) => { s.marker_count = Math.max(s.marker_count || 0, n); });
    return { saved: true, id };
  } catch (e) {
    if (r.markerCount === id) r.markerCount--;
    r.draft ||= d;
    throw e;
  }
}

// -------------------------------------------------------------- markers
function markBegin() {
  if (!rec || rec.stopping || rec.clock.state !== RECORDING) throw new Error("not recording");
  rec.markerCount++;
  return { id: rec.markerCount, t: round3(rec.clock.now()) };
}

// A marker that could not be saved leaves no trace and gives its number
// back, so the retry gets the same number. Only the newest can be undone.
function markAbort(id) {
  if (rec && rec.markerCount === id) rec.markerCount--;
  return { aborted: true };
}

function markCapture(msg) {
  if (!rec) throw new Error("not recording");
  // Tracked, so stop() waits for the screenshot and marker event.
  return track(captureMarker(rec, msg));
}

async function captureMarker(r, msg) {
  const { id, t } = msg;
  const prefix = `m${String(id).padStart(3, "0")}`;
  const event = { id, annotation_count: (msg.shapes || []).length };
  if (msg.element) event.element = msg.element;
  if (msg.page) event.page = msg.page;
  let shot = false;
  // Chosen first, before newer frames push older ones out. Never fails the marker.
  const before = beforeFrame(r, t, (msg.shapes || []).length ? r.draft : null).catch(() => null);
  try {
    if (msg.fresh) await waitFrame();
    const bmp = await grabBitmap(r);
    const png = await renderPngs(bmp, { shapes: msg.shapes, viewport: msg.page?.viewport, element: msg.element, markerId: id });
    bmp.close?.();
    event.clean = `screenshots/${prefix}_clean.png`;
    event.annotated = `screenshots/${prefix}_annotated.png`;
    await db.putFile(r.id, event.clean, png.clean);
    await db.putFile(r.id, event.annotated, png.annotated);
    shot = true;
    const b = await before;
    if (b) {
      await db.putFile(r.id, `screenshots/${prefix}_before.jpg`, b.blob);
      event.before = `screenshots/${prefix}_before.jpg`;
      event.before_t = b.t;
    }
  } catch (e) {
    await db.addEvent(r.id, makeEvent("display_error", t, { message: `screenshot failed: ${e.message}`.slice(0, 200) }));
  }
  if (!shot) {
    // No marker event without its screenshots; the caller reports the failure and may retry.
    if (r.markerCount === id) r.markerCount--;
    return { id, t, saved: false };
  }
  await db.addEvent(r.id, makeEvent("marker", t, event));
  if (event.annotation_count) r.draft = null;
  if (!r.stopping) scheduleAfter(r, id, prefix);
  const n = r.markerCount;
  await db.updateSession(r.id, (s) => { s.marker_count = Math.max(s.marker_count || 0, n); });
  return { id, t, saved: Boolean(event.clean) };
}

// ------------------------------------------------------------- messages
async function handle(msg) {
  switch (msg.cmd) {
    case "start": return start(msg);
    case "pause": return pause();
    case "resume": return resume();
    case "stop": return stop(msg.reason, msg.message);
    case "mark-begin": return markBegin();
    case "mark-capture": return markCapture(msg);
    case "mark-abort": return markAbort(msg.id);
    case "draft-begin": return draftBegin();
    case "draft": return draftUpdate(msg);
    case "draft-clear": if (rec) rec.draft = null; return {};
    case "draft-save": {
      if (!rec || rec.stopping) return { saved: false };
      return track(saveDraft(rec, msg.reason));
    }
    case "log": {
      if (!rec) return { logged: false };
      if (msg.event.type === "click" && rec.clock.state !== RECORDING) return { logged: false };
      return { logged: Boolean(log(msg.event.type, msg.event.fields || {})) };
    }
    case "status":
      return rec ? { active: true, sessionId: rec.id, state: rec.clock.state, t: rec.clock.now(), markers: rec.markerCount, health: { ...rec.health } }
                 : { active: false };
    default: throw new Error(`unknown command ${msg.cmd}`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.to !== "offscreen") return false;
  handle(msg).then((r) => sendResponse({ ok: true, ...r }),
                   (e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
  return true;
});

// Tell the service worker we are ready (it may have restarted since).
notify("offscreen-ready");
