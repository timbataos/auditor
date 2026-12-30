import { test } from "node:test";
import assert from "node:assert/strict";
import { desktop, HAVE_DESKTOP, pythonHas, rng } from "./helpers.mjs";
import { MediaClock, timecode } from "../../extension/lib/clock.js";
import { buildTimeline, matchSpeech } from "../../extension/lib/timeline.js";
import { normalizeSegments, toSrt, toTxt, parseSrt, parseManual, parseAny } from "../../extension/lib/transcript.js";
import { normalizeEdits, applySegments, applyEvents, applyKeyframes } from "../../extension/lib/redaction.js";
import { KeyframePlanner, capKeyframes, changedFraction, keyframeName, THUMB_W, THUMB_H } from "../../extension/lib/keyframes.js";
import { makeEvent } from "../../extension/lib/events.js";

const MANIFEST = { id: "20261201-101010-abcd", created_utc: "2026-12-01T10:10:10+00:00", duration: 95.5, fps: 10,
                   screen: { width: 1280, height: 720 }, platform: { system: "Chrome extension" },
                   mic: { status: "ok" }, state: "stopped", errors: [{ kind: "mic", message: "glitch", t: 3 }] };
const EVENTS = [
  { type: "session_start", t: 0, fps: 10 },
  { type: "click", t: 4.2, x: 100, y: 200, button: "left" },
  { type: "annotation_add", t: 5.0, shape: { id: 1, kind: "arrow", points: [[1, 2], [30, 40]] } },
  { type: "marker", t: 10.0, id: 1, clean: "screenshots/m001_clean.png", annotated: "screenshots/m001_annotated.png", annotation_count: 1 },
  { type: "pause", t: 20.0 },
  { type: "resume", t: 20.0 },
  { type: "annotation_undo", t: 21.0 },
  { type: "click", t: 38.5, x: 5, y: 6, button: "right" },
  { type: "marker", t: 40.0, id: 2, clean: "screenshots/m002_clean.png", annotated: "screenshots/m002_annotated.png", annotation_count: 0 },
  { type: "mic_error", t: 41.0, message: "Microphone stopped" },
  { type: "annotation_clear", t: 50.0 },
  { type: "marker", t: 90.0, id: 3, annotation_count: 0 },
  { type: "stop", t: 95.5 },
];
const SEGMENTS = normalizeSegments([
  { start: 1.0, end: 3.0, text: "Opening the page now." },
  { start: 7.7, end: 9.4, text: "This button should be blue. It is grey." },
  { start: 11.2, end: 14.6, text: "  The   label is   wrong  " },
  { start: 33.0, end: 36.2, text: "Neveikia išsaugojimas, reikia pataisyti." },
  { start: 41.5, end: 44.0, text: "Fine here." },
  { start: 60.0, end: 64.0, text: "Unrelated: the footer is missing a link and " + "very long words ".repeat(12) },
  { start: 70.0, end: 71.0, text: "ok" },
]);
const KEYFRAMES = [{ file: "keyframes/kf_000000000ms.jpg", t: 0, reason: "first" },
                   { file: "keyframes/kf_000012000ms.jpg", t: 12, reason: "scene" },
                   { file: "keyframes/kf_000088000ms.jpg", t: 88, reason: "periodic" }];

test("clock excludes paused time", () => {
  let now = 100;
  const c = new MediaClock(() => now);
  assert.equal(c.now(), 0);
  c.start(); now = 105;
  assert.equal(c.now(), 5);
  c.pause(); now = 200;
  assert.equal(c.now(), 5);
  c.resume(); now = 202.5;
  assert.equal(c.now(), 7.5);
  assert.equal(c.stop(), 7.5);
  now = 300;
  assert.equal(c.now(), 7.5);
  assert.throws(() => c.start());
});

test("timecode matches desktop format", () => {
  assert.equal(timecode(0), "0:00:00");
  assert.equal(timecode(3725.4567, true), "1:02:05.457");
  assert.equal(timecode(-3), "0:00:00");
});

test("speech matching never reaches past the next marker", () => {
  const [by, unmarked] = matchSpeech([{ id: 1, t: 10 }, { id: 2, t: 20 }], [
    { id: "a", start: 21, end: 22, text: "x" }, { id: "b", start: 15, end: 16, text: "y" }, { id: "c", start: 80, end: 81, text: "z" }]);
  assert.deepEqual(by.get(1).map((s) => s.id), ["b"]);
  assert.deepEqual(by.get(2).map((s) => s.id), ["a"]);
  assert.deepEqual(unmarked.map((s) => s.id), ["c"]);
});

test("timeline is identical to the desktop implementation", { skip: !HAVE_DESKTOP && "desktop code not found" }, () => {
  const js = buildTimeline(MANIFEST, EVENTS, SEGMENTS, KEYFRAMES);
  const py = desktop("build_timeline", { manifest: MANIFEST, events: EVENTS, segments: SEGMENTS, keyframes: KEYFRAMES });
  assert.deepEqual(js, py);
  assert.equal(js.schema, "auditor.timeline/1");
  assert.ok(js.inferred_tasks.length >= 3);
  assert.ok(js.unmarked_feedback.length >= 1, "unmarked speech is kept");
});

test("timeline carries Chrome page facts as observed data", () => {
  const ev = [
    { type: "navigation", t: 2, url: "https://example.test/a" },
    { type: "browser_error", t: 3, error_kind: "script", message: "TypeError: x", source: "https://example.test/app.js:3" },
    { type: "marker", t: 4, id: 1, element: { tag: "button", label: "Save", selector: "#save", bounds: { x: 1, y: 2, width: 3, height: 4 } },
      page: { url: "https://example.test/a", viewport: { width: 800, height: 600, device_pixel_ratio: 2 } } },
  ];
  const tl = buildTimeline(MANIFEST, ev, []);
  assert.equal(tl.markers[0].element.selector, "#save");
  assert.equal(tl.markers[0].page.viewport.width, 800);
  assert.deepEqual(tl.observations.map((o) => o.kind), ["navigation", "browser_error", "marker"]);
  assert.equal(tl.inferred_tasks[0].confidence, "low");
});

test("transcript writers match desktop", { skip: !HAVE_DESKTOP && "desktop code not found" }, () => {
  const raw = [{ start: 3.2, end: 1, text: "b  c" }, { start: 0.5, end: 2.25, text: "a" }, { start: 9, end: 10, text: "  " },
               { start: 3725.4567, end: 3726, text: "late" }];
  const markers = [{ id: 1, t: 0.5 }, { id: 2, t: 100 }];
  const segs = normalizeSegments(raw);
  const py = desktop("transcript", { segments: raw, markers });
  assert.deepEqual(segs, py.segments);
  assert.equal(toSrt(segs), py.srt);
  assert.equal(toTxt(segs, markers), py.txt);
});

test("SRT, JSON and manual transcripts import", () => {
  const segs = normalizeSegments([{ start: 1.5, end: 3, text: "Hello there" }, { start: 62, end: 65.004, text: "Second line" }]);
  assert.deepEqual(normalizeSegments(parseSrt(toSrt(segs))), segs);
  const desktopJson = JSON.stringify({ source: "faster-whisper:small", language: "lt", segments: segs });
  const p = parseAny(desktopJson, "t.json");
  assert.equal(p.source, "faster-whisper:small");
  assert.equal(p.language, "lt");
  const m = parseManual("0:05 First thing\nnot a line\n1:02:03.5 Later thing\n[0:10] Middle");
  assert.deepEqual(m.map((s) => [s.start, s.end]), [[5, 10], [10, 3723.5], [3723.5, 3728.5]]);
  assert.equal(parseAny("0:01 hi").source, "manual");
  assert.throws(() => parseAny('{"nope": 1}'));
});

const EDITS = {
  segments: { s0002: { drop: true }, s0003: { text: "edited   text" }, s0005: { text: "  " } },
  markers: { 2: { drop: true }, 3: { note: "check footer" } },
  images: { "screenshots/m001_clean.png": { drop: true }, "keyframes/kf_000012000ms.jpg": { drop: true }, "keyframe:88.000": { drop: false } },
  time_ranges: [[59, 65]],
  hide_click_positions: true,
};

test("redaction matches desktop and drops what the user removed", { skip: !HAVE_DESKTOP && "desktop code not found" }, () => {
  const edits = normalizeEdits(EDITS);
  const js = { segments: applySegments(SEGMENTS, edits), events: applyEvents(EVENTS, edits) };
  // Desktop keys keyframes by "keyframe:<t>", Chrome by file path; compare the shared parts.
  const py = desktop("redaction", { edits: EDITS, segments: SEGMENTS, events: EVENTS, keyframes: [] });
  assert.deepEqual(js.segments, py.segments);
  assert.deepEqual(js.events, py.events);
  assert.ok(!js.events.some((e) => e.type === "marker" && e.id === 2));
  assert.ok(js.events.every((e) => e.type !== "click" || e.x === null));
  assert.equal(js.events.find((e) => e.id === 1).clean, undefined);
  const kfs = applyKeyframes(KEYFRAMES, edits);
  assert.deepEqual(kfs.map((k) => k.t), [0, 88]);
});

test("Chrome-only redactions remove URLs, elements and page errors", () => {
  const edits = normalizeEdits({ hide_urls: true, drop_browser_errors: true, markers: { 1: { drop_element: true } } });
  const out = applyEvents([
    { type: "navigation", t: 1, url: "https://x.test/" },
    { type: "browser_error", t: 2, error_kind: "script", message: "m", source: "s" },
    { type: "marker", t: 3, id: 1, element: { tag: "a" }, page: { url: "https://x.test/", viewport: {} } },
  ], edits);
  assert.equal(out.length, 2);
  assert.equal(out[0].url, null);
  assert.equal(out[1].element, undefined);
  assert.equal(out[1].page.url, null);
});

function syntheticThumbs(n, seed) {
  const r = rng(seed);
  const screens = [0, 1, 2].map(() => Uint8Array.from({ length: THUMB_W * THUMB_H }, () => Math.floor(r() * 256)));
  const plan = [];
  for (let i = 0; i < n; i++) {
    // screen 0, change to 1 at i=8 (two transition frames), back to 0 at 30, to 2 at 50
    let base = i < 8 ? 0 : i < 30 ? 1 : i < 50 ? 0 : 2;
    const t = new Uint8Array(screens[base]);
    if (i === 8 || i === 9) for (let k = 0; k < t.length; k += 3) t[k] = 255 - t[k]; // still changing
    for (let k = 0; k < 5; k++) t[Math.floor(r() * t.length)] ^= 1; // tiny noise
    plan.push(t);
  }
  return plan;
}

test("online keyframe planner matches desktop plan_keyframes", { skip: !(HAVE_DESKTOP && pythonHas("numpy")) && "desktop/numpy not available" }, () => {
  const thumbs = syntheticThumbs(140, 7);
  const planner = new KeyframePlanner({ sampleFps: 2, periodicS: 30 });
  const online = thumbs.flatMap((t) => planner.push(t));
  const py = desktop("keyframes", { thumbs: thumbs.map((t) => Array.from(t)), sample_fps: 2, periodic_s: 30 });
  assert.deepEqual(capKeyframes(online), py);
  assert.ok(online.some((k) => k.reason === "scene"));
  assert.ok(!online.some((k) => k.t >= 15 && k.t < 25 && k.reason === "scene"), "returning to a seen screen adds nothing");
});

test("keyframe helpers", () => {
  assert.equal(changedFraction(new Uint8Array([0, 0, 0, 0]), new Uint8Array([0, 19, 18, 255])), 0.5);
  assert.equal(keyframeName(12.3456), "kf_000012346ms.jpg");
  const many = Array.from({ length: 100 }, (_, i) => ({ t: i, reason: i % 2 ? "scene" : "periodic" }));
  const capped = capKeyframes(many, 10);
  assert.equal(capped.length, 10);
  assert.ok(capped.every((k) => k.reason === "scene") === false || capped.length === 10);
});

test("events reject keyboard and form data", () => {
  assert.deepEqual(makeEvent("click", 1.23456, { x: 1, y: 2, button: "left" }), { type: "click", t: 1.235, x: 1, y: 2, button: "left" });
  assert.throws(() => makeEvent("keydown", 1));
  assert.throws(() => makeEvent("click", 1, { key: "a" }));
  assert.throws(() => makeEvent("marker", 1, { value: "secret" }));
  assert.throws(() => makeEvent("note", NaN));
  assert.deepEqual(makeEvent("click", 2, { type: "stop", t: 99, x: 1 }), { type: "click", t: 2, x: 1 });
});

test("hiding page addresses also masks URLs inside error messages", () => {
  const edits = normalizeEdits({ hide_urls: true });
  const [e] = applyEvents([{ type: "browser_error", t: 1, error_kind: "script",
    message: "WebSocket wss://api.test/live failed; see https://x.test/a/b", source: "https://x.test/app.js:1" }], edits);
  assert.equal(e.message, "WebSocket [url] failed; see [url]");
  assert.equal(e.source, null);
});
