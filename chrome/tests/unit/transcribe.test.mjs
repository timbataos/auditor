import test from "node:test";
import assert from "node:assert/strict";
import { createRunner } from "../../extension/lib/tx-runner.js";
import { TranscribeClient, TxError, cspAllows, consentOk, hasManualWork, isPrivateHost, mapSegments, parseEndpoint, newClientId } from "../../extension/lib/transcribe.js";
import { buildBundleEntries } from "../../extension/lib/export.js";
import { readFileSync } from "node:fs";

const TOKEN = "TOKEN-secret-0123456789-abcdefghijklmnop";
const SETTINGS = { enabled: true, endpoint: "http://100.64.10.20:18830", token: TOKEN, language: "auto", auto: true,
                   consent: { endpoint: "http://100.64.10.20:18830", at: "x" }, clientId: "cabcdefabcdefabcdef" };

// ------------------------------------------------------------ helpers
function memDb(sessions, chunks = {}) {
  const m = new Map(sessions.map((s) => [s.id, structuredClone(s)]));
  return {
    m,
    getSession: async (id) => structuredClone(m.get(id)),
    listSessions: async () => [...m.values()].map((s) => structuredClone(s)),
    getChunks: async (id, kind) => (chunks[id]?.[kind] || []).map((blob, n) => ({ blob, n })),
    updateSession: async (id, fn) => { const cur = m.get(id); if (!cur) return undefined; const r = fn(cur) || cur; m.set(id, r); return structuredClone(r); },
  };
}
const audioChunks = { s1: { audio: [new Blob([new Uint8Array(2000)])] } };
const baseSession = (over = {}) => ({ id: "s1", state: "stopped", duration: 30, audio: { mime: "audio/webm;codecs=opus", start_offset_s: 0.12 }, mic: { status: "ok" }, ...over });

// A scripted fake of the ROCK service.
function fakeService({ failSubmit, jobStates = [{ state: "running", progress: 0.4 }], result, token = TOKEN } = {}) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, auth: init.headers.Authorization, client: init.headers["X-Auditor-Client"], body: init.body, credentials: init.credentials });
    const json = (status, o) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    if (init.headers.Authorization !== `Bearer ${token}`) return json(401, { error: { code: "unauthorized", message: "no" } });
    if (init.method === "POST") return failSubmit ? failSubmit() : json(202, { id: "job1234567890abcd", state: "queued", progress: 0, duplicate: false });
    if (init.method === "GET" && u.pathname.startsWith("/v1/jobs/")) {
      const st = jobStates[Math.min(i++, jobStates.length - 1)];
      if (st.state === "done") return json(200, { id: "j", state: "done", progress: 1, result: result || { language: "en", duration: 20, model: "small", segments: [{ start: 1, end: 3, text: "hello" }] } });
      return json(200, { id: "j", state: st.state, progress: st.progress || 0, ...(st.error ? { error: st.error } : {}) });
    }
    if (init.method === "DELETE") return json(200, { ok: true });
    return json(404, {});
  };
  fn.calls = calls;
  return fn;
}
const mkRunner = (db, fetchFn, settings = SETTINGS, extra = {}) =>
  createRunner({ db, getSettings: async () => settings, fetchFn, isLive: async () => false, sleep: async () => {}, pollMs: 0, ...extra });
async function settle(db, id, states = ["done", "failed", "cancelled", "done_empty", "needs_decision", "done_kept"]) {
  for (let i = 0; i < 400; i++) {
    const t = (await db.getSession(id)).transcription;
    if (t && states.includes(t.state)) return t;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("did not settle: " + JSON.stringify((await db.getSession(id)).transcription));
}

// ----------------------------------------------------------- endpoints
test("endpoint must be private; only the origin is kept", () => {
  assert.equal(parseEndpoint("http://100.64.10.20:18830/some/path?x=1").origin, "http://100.64.10.20:18830");
  assert.equal(parseEndpoint("http://127.0.0.1:5000").ok, true);
  assert.equal(parseEndpoint("https://rock.tail1234.ts.net").ok, true);
  for (const bad of ["https://api.openai.com", "http://8.8.8.8:80", "http://192.168.1.4", "http://100.63.0.1", "http://100.128.0.1", "http://evil.ts.net.example.com",
                     "http://user:pw@100.64.10.20", "ftp://100.64.10.20", "not a url", "", "http://localhost.evil.com"]) {
    assert.equal(parseEndpoint(bad).ok, false, bad);
  }
  assert.equal(isPrivateHost("100.64.0.0"), true);
  assert.equal(isPrivateHost("100.127.255.255"), true);
});

test("csp check follows the manifest policy", () => {
  const csp = readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8");
  const policy = JSON.parse(csp).content_security_policy.extension_pages;
  assert.ok(!cspAllows(policy, "http://100.64.10.20:18830"));
  assert.ok(cspAllows(policy, "http://127.0.0.1:45123"));
  assert.ok(!cspAllows(policy, "http://100.64.10.21:18830"));
  assert.ok(!cspAllows(policy, "https://example.com"));
  assert.ok(!/\*\.|https:\/\/\*/.test(policy.match(/connect-src[^;]*/)[0]), "no broad connect-src");
});

test("manifest keeps narrow permissions", () => {
  const m = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(m.version, pkg.version);
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual([...m.permissions].sort(), ["activeTab", "offscreen", "scripting", "storage", "tabCapture"]);
  assert.equal(m.host_permissions, undefined);
  // Site access is asked per site, by the user, from the popup; never granted at install.
  assert.deepEqual(m.optional_host_permissions, ["http://*/*", "https://*/*"]);
});

test("consent is per endpoint", () => {
  assert.ok(consentOk(SETTINGS));
  assert.ok(!consentOk({ ...SETTINGS, enabled: false }));
  assert.ok(!consentOk({ ...SETTINGS, token: "" }));
  assert.ok(!consentOk({ ...SETTINGS, consent: null }));
  assert.ok(!consentOk({ ...SETTINGS, endpoint: "http://100.64.10.20:18831" }), "changed address needs new consent");
  assert.match(newClientId(), /^c[0-9a-f]{30}$/);
});

// -------------------------------------------------------- time mapping
test("segments map to media time with the audio start offset", () => {
  const r = mapSegments([{ start: 1, end: 2.5, text: "a" }, { start: 10, end: 12, text: "b" }], 0.25, 60);
  assert.deepEqual(r.segments.map((s) => [s.start, s.end]), [[1.25, 2.75], [10.25, 12.25]]);
});

test("pauses: audio excludes paused time, so media time is audio time plus the offset", () => {
  // Session: 0-5 s speech, paused 20 s of wall time, 5-10 s speech. Media time has no gap.
  const audioSegs = [{ start: 0.5, end: 4.5, text: "before pause" }, { start: 5.5, end: 9.5, text: "after pause" }];
  const r = mapSegments(audioSegs, 0.05, 10);
  assert.equal(r.segments[1].start, 5.55);
  assert.ok(r.segments.every((s) => s.end <= 10.5));
});

test("mapping clamps, drops impossible segments and survives bad offsets", () => {
  const r = mapSegments([{ start: -1, end: 2, text: "neg" }, { start: 5, end: 3, text: "backwards" }, { start: NaN, end: 3, text: "nan" },
                         { start: 29, end: 40, text: "tail" }, { start: 80, end: 81, text: "beyond" }], undefined, 30);
  assert.deepEqual(r.segments.map((s) => s.text), ["tail"]);
  assert.ok(r.segments[0].end <= 30.5);
  assert.equal(r.dropped, 4);
  assert.equal(mapSegments([{ start: 1, end: 2, text: "x" }], "bad", 0).segments[0].start, 1);
});

test("manual work detection protects typed, imported and edited transcripts", () => {
  assert.equal(hasManualWork({}), false);
  assert.equal(hasManualWork({ transcript: { source: "manual", segments: [{ id: "s0001" }] } }), true);
  assert.equal(hasManualWork({ transcript: { source: "imported:x.srt", segments: [{ id: "s0001" }] } }), true);
  assert.equal(hasManualWork({ transcript: { source: "rock-faster-whisper:small", segments: [{ id: "s0001" }] } }), false);
  assert.equal(hasManualWork({ transcript: { source: "rock-faster-whisper:small", segments: [{ id: "s0001" }] }, review: { segments: { s0001: { text: "fixed" } } } }), true);
  assert.equal(hasManualWork({ transcript: { source: "rock-faster-whisper:small", segments: [{ id: "s0001" }] }, review: { segments: { s0001: { drop: true } } } }), true);
});

// ------------------------------------------------------------- client
test("client sends the token only as a header and never echoes it in errors", async () => {
  const f = fakeService({ token: "other" });
  const c = new TranscribeClient({ endpoint: SETTINGS.endpoint, token: TOKEN, clientId: SETTINGS.clientId, fetchFn: f });
  await assert.rejects(c.health(), (e) => { assert.equal(e.code, "unauthorized"); assert.ok(!e.message.includes(TOKEN)); assert.equal(e.retryable, false); return true; });
  assert.equal(f.calls[0].credentials, "omit");
  assert.ok(!f.calls[0].path.includes(TOKEN));
});

test("client refuses a public endpoint before any request", () => {
  assert.throws(() => new TranscribeClient({ endpoint: "https://api.example.com", token: TOKEN, clientId: "x", fetchFn: () => { throw new Error("must not fetch"); } }), /private/i);
});

test("unreachable service gives an actionable message", async () => {
  const c = new TranscribeClient({ endpoint: SETTINGS.endpoint, token: TOKEN, clientId: "x", fetchFn: async () => { throw new TypeError("Failed to fetch"); } });
  await assert.rejects(c.health(), (e) => e.code === "unreachable" && /Tailscale/.test(e.message) && !e.message.includes(TOKEN));
});

// ------------------------------------------------------------- runner
test("old V1 session (no transcription field) can be transcribed", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService({ jobStates: [{ state: "running", progress: 0.5 }, { state: "done" }] });
  const run = mkRunner(db, f);
  assert.deepEqual(await run.start("s1"), { started: true });
  const t = await settle(db, "s1");
  assert.equal(t.state, "done");
  const s = await db.getSession("s1");
  assert.equal(s.transcript.source, "rock-faster-whisper:small");
  assert.deepEqual([s.transcript.segments[0].start, s.transcript.segments[0].end], [1.12, 3.12]);
  assert.equal(s.transcript.segments[0].id, "s0001");
  assert.ok(f.calls.some((c) => c.method === "DELETE"), "result removed from server");
  assert.ok(!JSON.stringify(s).includes(TOKEN), "token not stored in the session");
  const post = f.calls.find((c) => c.method === "POST");
  assert.equal(post.client, SETTINGS.clientId);
});

test("nothing is sent without enabled + consent", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService();
  for (const s of [{ ...SETTINGS, enabled: false }, { ...SETTINGS, consent: null }, { ...SETTINGS, token: "" }]) {
    await assert.rejects(mkRunner(db, f, s).start("s1"), (e) => e.code === "not_enabled");
  }
  assert.equal(f.calls.length, 0);
});

test("audio-less and live sessions are refused", async () => {
  const db = memDb([baseSession({ id: "s2" }), baseSession({ id: "s3", state: "recording" })], { s3: audioChunks.s1 });
  const f = fakeService();
  await assert.rejects(mkRunner(db, f).start("s2"), (e) => e.code === "no_audio");
  await assert.rejects(mkRunner(db, f).start("s3"), (e) => e.code === "still_recording");
  await assert.rejects(createRunner({ db, getSettings: async () => SETTINGS, fetchFn: f, isLive: async () => true, sleep: async () => {} }).start("s2"), /./);
  assert.equal(f.calls.length, 0);
});

test("duplicate start while a job runs does nothing", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService({ jobStates: [{ state: "running" }, { state: "running" }, { state: "done" }] });
  const run = mkRunner(db, f);
  const [a, b] = [await run.start("s1"), await run.start("s1")];
  assert.equal(a.started, true);
  assert.equal(b.duplicate, true);
  await settle(db, "s1");
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
});

test("failure shows a clear error and Retry works", async () => {
  const db = memDb([baseSession()], audioChunks);
  const bad = fakeService({ jobStates: [{ state: "failed", error: { code: "engine_failed", message: "x" } }] });
  await mkRunner(db, bad).start("s1");
  let t = await settle(db, "s1");
  assert.equal(t.state, "failed");
  assert.match(t.error.message, /failed while transcribing/);
  assert.equal(t.attempts, 1);
  const good = fakeService({ jobStates: [{ state: "done" }] });
  await mkRunner(db, good).start("s1");
  t = await settle(db, "s1");
  assert.equal(t.state, "done");
  assert.equal(t.attempts, 2);
  assert.equal(t.error, null);
});

test("wrong token: failed, not retryable, token absent from the record", async () => {
  const db = memDb([baseSession()], audioChunks);
  await mkRunner(db, fakeService({ token: "different" })).start("s1");
  const t = await settle(db, "s1");
  assert.equal(t.state, "failed");
  assert.equal(t.error.code, "unauthorized");
  assert.equal(t.error.retryable, false);
  assert.ok(!JSON.stringify(await db.getSession("s1")).includes(TOKEN));
});

test("unreachable service during polling gives up after retries but keeps the job id for Retry", async () => {
  const db = memDb([baseSession()], audioChunks);
  let n = 0;
  const f = async (url, init) => {
    if (init.method === "POST") return new Response(JSON.stringify({ id: "job1234567890abcd", state: "queued", progress: 0 }), { status: 202 });
    n++; throw new TypeError("Failed to fetch");
  };
  await mkRunner(db, f).start("s1");
  const t = await settle(db, "s1");
  assert.equal(t.state, "failed");
  assert.equal(t.error.code, "unreachable");
  assert.equal(n, 6);
  assert.equal(t.job_id, "job1234567890abcd");
});

test("lost job (service restarted) asks for Retry", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = async (url, init) => init.method === "POST"
    ? new Response(JSON.stringify({ id: "job1234567890abcd", state: "queued" }), { status: 202 })
    : new Response(JSON.stringify({ error: { code: "not_found", message: "No such job." } }), { status: 404 });
  await mkRunner(db, f).start("s1");
  const t = await settle(db, "s1");
  assert.equal(t.error.code, "job_lost");
  assert.equal(t.job_id, null);
});

test("cancel aborts, tells the service and ends as cancelled", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService({ jobStates: [{ state: "running", progress: 0.1 }] });
  const slow = createRunner({ db, getSettings: async () => SETTINGS, fetchFn: f, isLive: async () => false, pollMs: 5,
                              sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  await slow.start("s1");
  await settle(db, "s1", ["running"]);
  assert.deepEqual(await slow.cancel("s1"), { cancelling: true });
  const t = await settle(db, "s1", ["cancelled"]);
  assert.equal(t.state, "cancelled");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(f.calls.some((c) => c.method === "DELETE"));
  assert.equal(slow.isRunning("s1"), false);
});

test("manual edits are preserved: result waits for a decision, replace keeps a backup, restore undoes it", async () => {
  const typed = { source: "manual", language: null, segments: [{ id: "s0001", start: 1, end: 2, text: "my words" }] };
  const db = memDb([baseSession({ transcript: typed, review: { segments: { s0001: { text: "my fixed words" } } } })], audioChunks);
  const run = mkRunner(db, fakeService({ jobStates: [{ state: "done" }] }));
  await run.start("s1");
  let t = await settle(db, "s1");
  assert.equal(t.state, "needs_decision");
  assert.equal((await db.getSession("s1")).transcript.source, "manual", "not replaced yet");
  await run.discardPending("s1");
  assert.equal((await db.getSession("s1")).transcript.source, "manual");
  // again, then replace
  await run.start("s1"); await settle(db, "s1", ["needs_decision"]);
  await run.applyPending("s1");
  let s = await db.getSession("s1");
  assert.equal(s.transcript.source, "rock-faster-whisper:small");
  assert.deepEqual(s.review.segments, {});
  assert.equal(s.transcript_backup.transcript.source, "manual");
  await run.restorePrevious("s1");
  s = await db.getSession("s1");
  assert.equal(s.transcript.source, "manual");
  assert.equal(s.review.segments.s0001.text, "my fixed words");
  assert.equal(s.transcript_backup, undefined);
});

test("an earlier automatic transcript with no edits is replaced without asking", async () => {
  const auto = { source: "rock-faster-whisper:small", language: "en", segments: [{ id: "s0001", start: 0, end: 1, text: "old" }] };
  const db = memDb([baseSession({ transcript: auto })], audioChunks);
  await mkRunner(db, fakeService({ jobStates: [{ state: "done" }] })).start("s1");
  assert.equal((await settle(db, "s1")).state, "done");
  assert.equal((await db.getSession("s1")).transcript.segments[0].text, "hello");
});

test("silence yields done_empty and changes nothing", async () => {
  const db = memDb([baseSession()], audioChunks);
  await mkRunner(db, fakeService({ jobStates: [{ state: "done" }], result: { language: "en", duration: 5, model: "small", segments: [] } })).start("s1");
  assert.equal((await settle(db, "s1")).state, "done_empty");
  assert.equal((await db.getSession("s1")).transcript, undefined);
});

test("worker restart: an active job is resumed without uploading again", async () => {
  const db = memDb([baseSession({ transcription: { state: "running", job_id: "job1234567890abcd", language: "en", auto: true } })], audioChunks);
  const f = fakeService({ jobStates: [{ state: "done" }] });
  assert.equal(await mkRunner(db, f).resumeAll(), 1);
  assert.equal((await settle(db, "s1")).state, "done");
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
});

test("orphan job can be cancelled after a restart", async () => {
  const db = memDb([baseSession({ transcription: { state: "running", job_id: "job1234567890abcd" } })], audioChunks);
  const f = fakeService();
  const r = await mkRunner(db, f).cancel("s1");
  assert.equal(r.cleared, true);
  assert.equal((await db.getSession("s1")).transcription.state, "cancelled");
  assert.ok(f.calls.some((c) => c.method === "DELETE"));
});

test("upload carries only the audio chunks", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService({ jobStates: [{ state: "done" }] });
  await mkRunner(db, f).start("s1");
  await settle(db, "s1");
  const post = f.calls.find((c) => c.method === "POST");
  assert.ok(post.body instanceof Blob);
  assert.equal(post.body.size, 2000);
  assert.equal(post.body.type, "audio/webm");
});

// ------------------------------------------------------------- export
test("export bundle never contains the token, endpoint or job data", async () => {
  const session = baseSession({ transcription: { state: "done", job_id: "job1234567890abcd", language: "en" }, transcript_backup: { transcript: { segments: [] } },
    transcript: { source: "rock-faster-whisper:small", language: "en", segments: [{ id: "s0001", start: 1, end: 2, text: "hello world" }] }, created_utc: "2026-12-02T00:00:00+00:00" });
  const io = { getEvents: async () => [], getFile: async () => null, getChunks: async () => [], redactImage: async (b) => b, inlineImage: async () => null };
  const { entries } = await buildBundleEntries(io, session);
  for (const e of entries) {
    const text = typeof e.data === "string" ? e.data : e.data instanceof Blob ? "" : String(e.data);
    for (const needle of [TOKEN, "100.64.10.20", "job1234567890abcd", "transcript_backup", "clientId"]) assert.ok(!text.includes(needle), `${e.name} has ${needle}`);
  }
  assert.ok(entries.some((e) => e.name.endsWith("transcript.srt") && String(e.data).includes("hello world")));
});

test("two simultaneous starts make exactly one job (race)", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService({ jobStates: [{ state: "running" }, { state: "done" }] });
  const run = mkRunner(db, f);
  const rs = await Promise.all([run.start("s1"), run.start("s1"), run.start("s1")]);
  assert.equal(rs.filter((r) => r.started).length, 1);
  await settle(db, "s1");
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
});

test("a refused start frees the session for a later start", async () => {
  const db = memDb([baseSession()], audioChunks);
  const run = mkRunner(db, fakeService({ jobStates: [{ state: "done" }] }), { ...SETTINGS, consent: null });
  await assert.rejects(run.start("s1"));
  assert.equal(run.isRunning("s1"), false);
});

test("turning transcription off aborts a job in flight", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService({ jobStates: [{ state: "running", progress: 0.1 }] });
  const run = createRunner({ db, getSettings: async () => SETTINGS, fetchFn: f, isLive: async () => false, pollMs: 5,
                             sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  await run.start("s1");
  await settle(db, "s1", ["running"]);
  run.abortAll();
  assert.equal((await settle(db, "s1", ["cancelled"])).state, "cancelled");
});

test("a result never overwrites edits made while the job ran", async () => {
  const db = memDb([baseSession()], audioChunks);
  const f = fakeService({ jobStates: [{ state: "running" }, { state: "done" }] });
  const run = mkRunner(db, f, SETTINGS, { sleep: async () => { // the user types a transcript during the job
    await db.updateSession("s1", (s) => { s.transcript = { source: "manual", segments: [{ id: "s0001", start: 1, end: 2, text: "typed" }] }; return s; }); } });
  await run.start("s1");
  assert.equal((await settle(db, "s1")).state, "needs_decision");
  assert.equal((await db.getSession("s1")).transcript.segments[0].text, "typed");
});
