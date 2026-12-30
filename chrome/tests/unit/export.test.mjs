import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PYTHON, CHROME_DIR } from "./helpers.mjs";
import { buildZip, crc32, safeZipPath } from "../../extension/lib/zip.js";
import { buildBundleEntries } from "../../extension/lib/export.js";
import { normalizeSegments } from "../../extension/lib/transcript.js";
import "../../extension/lib/page-info.js";

const P = globalThis.AuditorPageInfo;

function pyZipCheck(zipPath) {
  const code = `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
bad = z.testzip()
print(json.dumps({"bad": bad, "names": z.namelist(), "files": {n: z.read(n).decode("utf-8", "replace") for n in z.namelist() if n.endswith((".json", ".txt", ".md", ".html", ".srt"))}}))`;
  const r = spawnSync(PYTHON, ["-B", "-c", code, zipPath], { encoding: "utf8", maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("crc32 known value", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("zip is readable by Python zipfile, with stored and deflated entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "auditor-zip-"));
  try {
    const big = "Labas pasauli – ąčęėįšųūž ".repeat(400);
    const zip = await buildZip([
      { name: "a/readme.md", data: big, compress: true },
      { name: "a/img.png", data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) },
      { name: "a/blob.bin", data: new Blob([new Uint8Array(70000).fill(7)]) },
      { name: "a/../../evil.txt", data: "x" },
    ]);
    const p = join(dir, "t.zip");
    writeFileSync(p, Buffer.from(await zip.arrayBuffer()));
    const res = pyZipCheck(p);
    assert.equal(res.bad, null);
    assert.deepEqual(res.names, ["a/readme.md", "a/img.png", "a/blob.bin", "a/evil.txt"]);
    assert.equal(res.files["a/readme.md"], big);
    assert.ok(zip.size < 70000 + 2000, "text was compressed (the 70 kB blob is stored)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => safeZipPath("../.."));
  await assert.rejects(buildZip([{ name: "x", data: "1" }, { name: "./x", data: "2" }]));
});

// ----------------------------------------------------------- export
const SECRET_TEXT = "my card number is secret-777";
function fakeSession() {
  const segments = normalizeSegments([
    { start: 2, end: 4, text: "The save button should work." },
    { start: 21, end: 23, text: SECRET_TEXT },
    { start: 50, end: 52, text: "Inside the removed range." },
    { start: 80, end: 82, text: "Unmarked: the footer is broken." },
  ]);
  return {
    id: "S1", created_utc: "2026-12-01T10:00:00+00:00", state: "stopped", duration: 90, fps: 10,
    capture: { fps_requested_max: 10 }, start_url: "https://shop.test/cart", platform: { system: "Chrome extension" },
    mic: { status: "ok" }, errors: [], options: { keepQuery: false }, video: { mime: "video/webm;codecs=vp9" },
    transcript: { source: "manual", language: null, segments },
    keyframes: [{ file: "keyframes/kf_000000000ms.jpg", t: 0, reason: "first" },
                { file: "keyframes/kf_000050000ms.jpg", t: 50, reason: "scene" },
                { file: "keyframes/kf_000070000ms.jpg", t: 70, reason: "scene" }],
    review: {
      segments: { s0002: { drop: true } },
      markers: { 2: { drop: true }, 1: { drop_element: false, note: "Main issue" } },
      images: { "screenshots/m001_clean.png": { rects: [[1, 1, 5, 5]] }, "keyframes/kf_000070000ms.jpg": { drop: true } },
      time_ranges: [[45, 55]],
      hide_urls: true,
    },
  };
}
const EVENTS = [
  { type: "session_start", t: 0 },
  { type: "navigation", t: 1, url: "https://shop.test/cart" },
  { type: "marker", t: 3, id: 1, clean: "screenshots/m001_clean.png", annotated: "screenshots/m001_annotated.png",
    annotation_count: 0, element: { tag: "button", label: "Save", selector: "#save", bounds: { x: 1, y: 1, width: 2, height: 2 } },
    page: { url: "https://shop.test/cart", viewport: { width: 800, height: 600, device_pixel_ratio: 1 } } },
  { type: "marker", t: 22, id: 2, clean: "screenshots/m002_clean.png", annotated: "screenshots/m002_annotated.png", annotation_count: 0 },
  { type: "marker", t: 50, id: 3, clean: "screenshots/m003_clean.png", annotated: "screenshots/m003_annotated.png", annotation_count: 0 },
  { type: "stop", t: 90 },
];
function fakeIo(redactCalls) {
  const files = {};
  for (const n of ["m001", "m002", "m003"]) for (const k of ["clean", "annotated"]) {
    files[`screenshots/${n}_${k}.png`] = new Blob([`PNG-${n}-${k}`], { type: "image/png" });
  }
  for (const t of ["000000000", "000050000", "000070000"]) files[`keyframes/kf_${t}ms.jpg`] = new Blob([`JPG-${t}`]);
  return {
    getEvents: async () => structuredClone(EVENTS),
    getFile: async (_id, p) => files[p] || null,
    getChunks: async (_id, kind) => (kind === "video" ? [{ blob: new Blob(["v1"]) }, { blob: new Blob(["v2"]) }] : []),
    redactImage: async (blob, rects, mime) => { redactCalls.push({ rects, mime }); return new Blob(["REDACTED"], { type: mime }); },
    inlineImage: async (blob) => `data:image/jpeg;base64,${Buffer.from(await blob.text()).toString("base64")}`,
  };
}

test("bundle truly excludes removed content and paints over boxes", async () => {
  const calls = [];
  const { entries, timeline, summary } = await buildBundleEntries(fakeIo(calls), fakeSession());
  const names = entries.map((e) => e.name);
  for (const n of ["timeline.json", "transcript.txt", "transcript.srt", "session.json", "README_AI.md", "report.html",
                   "screenshots/m001_clean.png", "screenshots/m001_annotated.png", "keyframes/kf_000000000ms.jpg"]) {
    assert.ok(names.includes(`review_bundle/${n}`), `missing ${n}`);
  }
  // marker 2 dropped, marker 3 in removed range, keyframe at 50 in range, keyframe at 70 deselected
  for (const n of ["m002", "m003", "kf_000050000ms", "kf_000070000ms"]) assert.ok(!names.some((x) => x.includes(n)), `${n} leaked`);
  assert.ok(!names.some((n) => n.startsWith("raw_media/")));
  assert.deepEqual(timeline.markers.map((m) => m.id), [1]);
  assert.equal(timeline.markers[0].note, "Main issue");
  assert.equal(timeline.markers[0].page.url, null);
  assert.equal(calls.length, 1);
  const clean = entries.find((e) => e.name.endsWith("m001_clean.png")).data;
  assert.equal(await clean.text(), "REDACTED");

  const text = await Promise.all(entries.filter((e) => typeof e.data === "string").map((e) => e.data));
  const all = text.join("\n");
  assert.ok(!all.includes(SECRET_TEXT), "dropped speech leaked");
  assert.ok(!all.includes("Inside the removed range"), "speech in removed range leaked");
  assert.ok(!all.includes("shop.test"), "hidden URL leaked");
  assert.ok(!all.includes("PNG-m001-clean"), "unredacted image leaked into report");
  assert.ok(all.includes("Unmarked: the footer is broken."), "unmarked feedback kept");
  const report = entries.find((e) => e.name.endsWith("report.html")).data;
  assert.match(report, /Inferred tasks/);
  assert.match(report, /data:image\/jpeg;base64,/);
  assert.match(report, /&lt;button&gt;/);
  assert.equal(summary.markers, 1);
});

test("raw media is added only on request and labelled unredacted", async () => {
  const { entries } = await buildBundleEntries(fakeIo([]), fakeSession(), { includeRaw: true });
  const raw = entries.filter((e) => e.name.startsWith("raw_media/"));
  assert.deepEqual(raw.map((e) => e.name), ["raw_media/screen.webm", "raw_media/README.txt"]);
  assert.equal(await raw[0].data.text(), "v1v2");
  assert.match(raw[1].data, /NOT redacted/);
});

test("exported bundle zips and Python reads timeline.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "auditor-exp-"));
  try {
    const { entries } = await buildBundleEntries(fakeIo([]), fakeSession());
    const zip = await buildZip(entries);
    const p = join(dir, "b.zip");
    writeFileSync(p, Buffer.from(await zip.arrayBuffer()));
    const res = pyZipCheck(p);
    assert.equal(res.bad, null);
    const tl = JSON.parse(res.files["review_bundle/timeline.json"]);
    assert.equal(tl.schema, "auditor.timeline/1");
    assert.ok(Array.isArray(tl.inferred_tasks) && Array.isArray(tl.unmarked_feedback));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("URLs lose query, fragment and credentials by default", () => {
  assert.equal(P.sanitizeUrl("https://u:p@shop.test/a/b?token=1#x"), "https://shop.test/a/b");
  assert.equal(P.sanitizeUrl("https://shop.test/a?q=1#h", { keepQuery: true, keepHash: true }), "https://shop.test/a?q=1#h");
  assert.equal(P.sanitizeUrl("data:text/html,<b>secret</b>"), "data:");
  assert.equal(P.sanitizeUrl("not a url"), null);
  assert.equal(P.maskText("mail me at a.b@c.lt or +370 612 34567"), "mail me at [email] or [number]");
  assert.equal(P.sanitizeError("Failed https://api.test/x?key=abc at line"), "Failed https://api.test/x at line");
  assert.equal(P.sanitizeError("ws wss://h.test/s?token=1 closed"), "ws wss://h.test/s closed");
});

test("companion writes desktop-format transcript files", () => {
  const dir = mkdtempSync(join(tmpdir(), "auditor-comp-"));
  try {
    const audio = join(dir, "S1_mic.webm");
    writeFileSync(audio, "fake");
    const code = `
import sys; sys.path.insert(0, sys.argv[1])
import transcribe_audio as t
j, s = t.write_outputs(__import__("pathlib").Path(sys.argv[2]), [{"start": 1.0, "end": 2.5, "text": " hi  there "}], "faster-whisper:tiny", "en")
print(j); print(s)`;
    const r = spawnSync(PYTHON, ["-B", "-c", code, join(CHROME_DIR, "companion"), audio], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(readFileSync(join(dir, "S1_mic.transcript.json"), "utf8"));
    assert.deepEqual(data.segments, [{ id: "s0001", start: 1, end: 2.5, text: "hi there" }]);
    assert.match(readFileSync(join(dir, "S1_mic.srt"), "utf8"), /00:00:01,000 --> 00:00:02,500/);
    // Without faster-whisper installed it explains instead of failing silently.
    const r2 = spawnSync(PYTHON, ["-B", join(CHROME_DIR, "companion", "transcribe_audio.py"), audio], { encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /faster-whisper|not downloaded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
