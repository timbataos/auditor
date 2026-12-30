import { test } from "node:test";
import assert from "node:assert/strict";
import "../../extension/lib/page-info.js";
import { LevelLog, toDb } from "../../extension/lib/levels.js";
import { assess, uncoveredSound } from "../../extension/lib/quality.js";
import { applyWords, parseWords } from "../../extension/lib/words.js";
import { applyEvents, emptyEdits, mergeContext } from "../../extension/lib/redaction.js";
import { buildFindings, suggestCategory } from "../../extension/lib/findings.js";
import { buildTimeline } from "../../extension/lib/timeline.js";
import { buildBundleEntries } from "../../extension/lib/export.js";
import { hasManualWork, muchShorter } from "../../extension/lib/transcribe.js";
import { createHash } from "node:crypto";

const P = globalThis.AuditorPageInfo;
const codes = (list) => list.map((x) => x.code);
const auto = (segments) => ({ source: "rock-faster-whisper:small", segments });
const seg = (start, end, text, i = 1) => ({ id: `s000${i}`, start, end, text });
const base = (extra = {}) => ({ id: "s1", duration: 60, mic: { status: "ok" }, audio: { start_offset_s: 0 }, errors: [], ...extra });
const chunks = (n) => Array.from({ length: n }, (_, i) => ({ n: i, t: i + 1 }));

test("level log: silence is reported once, sound clears it, unmeasured stays null", () => {
  const l = new LevelLog();
  assert.equal(toDb(new Float32Array(10)), -100);
  assert.equal(l.add(0, -80), null);
  assert.equal(l.add(25, -80), true);
  assert.equal(l.add(26, -80), null);
  assert.equal(l.add(27, -20), false);
  assert.equal(l.values[10], null);
  assert.equal(l.values[27], -20);
  // Once heard, a short pause is not reported.
  assert.equal(l.add(28, -80), null);
  assert.equal(l.add(100, -80), null);
  assert.equal(l.add(209, -80), true);
});

test("sound without words is found; covered and quiet seconds are not", () => {
  const levels = Array(60).fill(-80);
  for (let i = 5; i < 15; i++) levels[i] = -20;
  for (let i = 30; i < 40; i++) levels[i] = -20;
  assert.deepEqual(uncoveredSound(levels, [seg(5, 15, "hello")]), [[30, 40]]);
  const s = base({ mic_levels: levels, transcript: { ...auto([seg(5, 15, "hello")]), audio_seconds: 60 } });
  assert.deepEqual(codes(assess(s, { audioChunks: chunks(60) })), ["uncovered"]);
  assert.deepEqual(codes(assess(s, { audioChunks: chunks(60), removed: [[25, 45]] })), []);
});

test("truncated, silent, missing and unchecked cases are told apart", () => {
  const words = auto([seg(1, 2, "hi")]);
  assert.ok(codes(assess(base({ transcript: { ...words, audio_seconds: 20 } }))).includes("truncated"));
  // A later failed or discarded run says nothing about the stored transcript.
  const later = codes(assess(base({ transcript: words, transcription: { state: "failed", audio_seconds: 20 } })));
  assert.ok(!later.includes("tx_failed") && !later.includes("truncated"));
  assert.ok(codes(assess(base({ transcript: words }))).includes("unchecked"));
  assert.ok(codes(assess(base({ mic_levels: Array(60).fill(-90) }))).includes("silent"));
  assert.deepEqual(codes(assess(base({ mic: { status: "off" } }))), ["no_mic"]);
  assert.ok(codes(assess(base(), { audioChunks: [{ n: 0, t: 1 }, { n: 2, t: 59 }] })).includes("audio_gap"));
  assert.ok(codes(assess(base(), { audioChunks: chunks(20) })).includes("audio_short"));
  const failed = assess(base({ transcription: { state: "failed", error: { message: "http://100.1.2.3 refused" } } }));
  assert.equal(failed[0].code, "tx_failed");
  assert.ok(!JSON.stringify(failed).includes("100.1.2.3"));
});

test("emptied lines count as manual work; a much shorter result is noticed", () => {
  assert.equal(hasManualWork({ transcript: auto([seg(0, 1, "a")]), review: { segments: { s0001: { text: "" } } } }), true);
  const long = [seg(0, 9, Array(30).fill("w").join(" "))];
  assert.equal(muchShorter([seg(0, 1, "w w")], long), true);
  assert.equal(muchShorter(long, long), false);
  assert.equal(muchShorter([], [seg(0, 1, "few words")]), false);
});

test("project words replace whole words in any alphabet", () => {
  const rules = parseWords("odo => Odoo\nsąskaita=>Sąskaita\nbroken line");
  assert.equal(rules.length, 2);
  assert.equal(applyWords("Odo and odometer, sąskaita", rules), "Odoo and odometer, Sąskaita");
});

const odooDoc = { body: { classList: { contains: (c) => c === "o_web_client" } }, querySelector: () => null };

test("Odoo context keeps only checked identifiers", () => {
  const url = "https://x.test/web#id=42&model=sale.order&view_type=form&action=7&token=SECRET&cids=1";
  assert.equal(P.odooContext(url, null), null, "a /web path alone is not Odoo");
  assert.deepEqual(P.odooContext(url, odooDoc), { model: "sale.order", view_type: "form", action: "7", id: "42" });
  assert.deepEqual(P.odooContext("https://x.test/odoo/sales/15", odooDoc), { id: "15" });
  assert.equal(P.odooContext("https://x.test/web?model=a.b&id=1", null), null);
  assert.equal(P.odooContext("https://x.test/web#model=<script>&id=abc", odooDoc), null);
});

const marker = { type: "marker", t: 20, id: 1, clean: "c.png", annotated: "a.png", before: "b.jpg", before_t: 18,
                 page: { url: "https://x.test/web", odoo: { model: "res.partner", id: "3" } }, annotation_count: 1 };
const events = [marker, { type: "marker_context", t: 22, id: 1, after: "f.jpg", after_t: 22 },
                { type: "click", t: 19, x: 1, y: 2, button: "left", target: { tag: "button", label: "Confirm" } }];

test("after frames join their marker; redaction covers before and after", () => {
  const merged = mergeContext(events);
  assert.equal(merged[0].after, "f.jpg");
  assert.ok(!merged.some((e) => e.type === "marker_context"));
  const run = (change) => { const ed = emptyEdits(); change(ed); return applyEvents(merged, ed)[0]; };
  assert.equal(run(() => {}).before, "b.jpg");
  const boxed = run((ed) => { ed.images["c.png"] = { rects: [[0, 0, 5, 5]] }; });
  assert.ok(!boxed.before && !boxed.after, "unboxed context frames are left out");
  const own = run((ed) => { ed.images["c.png"] = { rects: [[0, 0, 5, 5]] }; ed.images["b.jpg"] = { rects: [[0, 0, 5, 5]] }; });
  assert.equal(own.before, "b.jpg");
  assert.ok(!own.after);
  assert.ok(!run((ed) => { ed.time_ranges = [[21, 23]]; }).after);
  const hidden = run((ed) => { ed.hide_urls = true; });
  assert.ok(!hidden.page.odoo && hidden.page.url === null);
  const one = emptyEdits(); one.drop_labels = ["Confirm"];
  assert.ok(!applyEvents(merged, one).find((e) => e.type === "click").target);
  const ed = emptyEdits(); ed.hide_click_positions = true;
  assert.ok(!applyEvents(merged, ed).find((e) => e.type === "click").target);
});

test("category suggestions use whole words in three languages", () => {
  assert.equal(suggestCategory("This button doesn't work"), "bug");
  assert.equal(suggestCategory("Čia reikia kito mygtuko"), "change");
  assert.equal(suggestCategory("Man nepatinka šitas vaizdas"), "rejected");
  assert.equal(suggestCategory("Muy bien"), "positive");
  assert.equal(suggestCategory("Kodėl taip"), "question");
  assert.equal(suggestCategory("the debugger page"), null);
});

test("findings keep observed apart from suggested", () => {
  const t = buildTimeline({ id: "s1", duration: 60 }, applyEvents(mergeContext(events), emptyEdits()),
    [seg(20, 23, "This is broken")]);
  const md = buildFindings(t, { project: { name: "Shop" }, quality: [{ level: "problem", message: "Check me" }] });
  const [observed, suggested] = md.split("### Suggested (not stated as a requirement)");
  assert.match(observed, /# Findings – Shop[\s\S]*Check me[\s\S]*Bug \(suggested from words – verify\)[\s\S]*This is broken/);
  assert.match(observed, /model=res\.partner, id=3/);
  assert.match(observed, /Buttons clicked just before: "Confirm"/);
  assert.match(suggested, /Acceptance check:/);
});

test("export: findings, context frames and a manifest whose hashes match every file", async () => {
  const blob = (s) => new Blob([s]);
  const io = {
    getEvents: async () => events, getFile: async (_id, p) => blob(p),
    getChunks: async () => [], redactImage: async (b) => b, inlineImage: async () => "data:image/jpeg;base64,AA==",
  };
  const session = base({ mic: { status: "off" }, review: { project: { name: "Shop", build: "9.1" }, markers: { 1: { category: "change" } } } });
  const { entries, timeline } = await buildBundleEntries(io, session, {});
  const byName = new Map(entries.map((e) => [e.name.replace("review_bundle/", ""), e.data]));
  for (const f of ["findings.md", "manifest.json", "b.jpg", "f.jpg", "report.html"]) assert.ok(byName.has(f), f);
  assert.equal(timeline.markers[0].category, "change");
  assert.deepEqual(timeline.markers[0].frame_times, { before: 18, after: 22 });
  const manifest = JSON.parse(byName.get("manifest.json"));
  assert.equal(manifest.files.length, entries.length - 1);
  assert.deepEqual(manifest.project, { name: "Shop", build: "9.1" });
  for (const f of manifest.files) {
    const bytes = Buffer.from(await new Blob([entries.find((e) => e.name === f.path).data]).arrayBuffer());
    assert.equal(createHash("sha256").update(bytes).digest("hex"), f.sha256, f.path);
  }
});
