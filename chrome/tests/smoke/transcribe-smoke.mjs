// End-to-end test of automatic transcription: real Chromium with the built
// extension, a real recording (fake microphone playing a speech file), a real
// transcription service with the real multilingual model on a loopback port.
//
//   PLAYWRIGHT_DIR=/path/to/node_modules/playwright node tests/smoke/transcribe-smoke.mjs
//
// Test-only differences from a real install: the tab picture is a synthetic
// stream (headless Chromium cannot capture tabs), as in smoke.mjs; the service
// listens on 127.0.0.1 (allowed only by the test flag allow_loopback).
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_DIR || "playwright");
const CHROME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO = join(CHROME_DIR, "..");
const SVC = join(REPO, "transcribe-service");
const OUT = join(CHROME_DIR, "test-output");
const FFMPEG = readdirSync(join(REPO, ".venv/lib/python3.14/site-packages/imageio_ffmpeg/binaries")).filter((n) => n.startsWith("ffmpeg")).map((n) => join(REPO, ".venv/lib/python3.14/site-packages/imageio_ffmpeg/binaries", n))[0];
const SPEECH = process.env.AUDITOR_SPEECH_FIXTURE || join(SVC, "tests", "fixtures", "jfk.wav");
if (!existsSync(SPEECH)) throw new Error("Set AUDITOR_SPEECH_FIXTURE to an approximately 11-second English WAV containing the test word country; see transcribe-service/tests/fixtures/README.md");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { checks: [], info: {} };
let failed = 0;
function check(name, ok, detail = "") {
  results.checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 300) });
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` – ${String(detail).slice(0, 180)}` : ""}`);
}
const freePort = () => new Promise((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

// ------------------------------------------------------------ service
const work = mkdtempSync(join(tmpdir(), "auditor-tx-smoke-"));
const PORT = await freePort();
const TOKEN = randomBytes(32).toString("base64url");
mkdirSync(join(work, "secrets"), { mode: 0o700 });
writeFileSync(join(work, "secrets", "token"), TOKEN + "\n", { mode: 0o600 });
writeFileSync(join(work, "config.json"), JSON.stringify({ host: "127.0.0.1", port: PORT, allow_loopback: true, token_file: join(work, "secrets", "token"),
  spool_dir: join(work, "spool"), log_file: join(work, "service.log"), cpu_threads: 3, nice: 5, result_ttl_s: 600 }));
let svc = null;
async function startService() {
  svc = spawn(join(SVC, ".venv/bin/python"), ["-m", "auditor_transcribe", "serve", "--config", join(work, "config.json")], { cwd: SVC, stdio: ["ignore", "pipe", "pipe"] });
  let err = ""; svc.stderr.on("data", (d) => (err += d));
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/v1/health`); if (r.status === 401) return; } catch (_) { /* not yet */ }
    if (svc.exitCode != null) throw new Error("service exited: " + err.slice(-400));
    await sleep(200);
  }
  throw new Error("service did not start");
}
async function stopService() { if (svc && svc.exitCode == null) { svc.kill("SIGTERM"); await new Promise((r) => svc.once("exit", r)); } }
const serviceLog = () => (existsSync(join(work, "service.log")) ? readFileSync(join(work, "service.log"), "utf8") : "");
const spoolFiles = () => (existsSync(join(work, "spool")) ? readdirSync(join(work, "spool")) : []);

// -------------------------------------------------------- test audio
function webm(args, name) {
  const p = join(work, name);
  const r = spawnSync(FFMPEG, ["-y", "-loglevel", "error", ...args, "-ac", "1", "-c:a", "libopus", "-b:a", "32k", "-f", "webm", p]);
  if (r.status !== 0) throw new Error(String(r.stderr));
  return readFileSync(p);
}
const oldAudio = webm(["-i", SPEECH], "old.webm");                       // 11 s of speech
const longAudio = webm(["-stream_loop", "5", "-i", SPEECH], "long.webm"); // ~66 s: long enough to cancel

// ---------------------------------------------------------- extension
const EXT = join(work, "ext");
cpSync(join(CHROME_DIR, "dist", "auditor-chrome"), EXT, { recursive: true });
writeFileSync(join(EXT, "test-tab-shim.js"), `(() => {
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    const m = c && c.video && c.video.mandatory;
    if (!m || m.chromeMediaSource !== "tab") return orig(c);
    const cv = document.createElement("canvas"); cv.width = 1000; cv.height = 700;
    const g = cv.getContext("2d"); let i = 0;
    setInterval(() => { i++; g.fillStyle = "#fff"; g.fillRect(0, 0, 1000, 700); g.fillStyle = "hsl(" + (i * 7 % 360) + ",80%,50%)"; g.fillRect(20 + (i % 40) * 3, 300, 24, 24); }, 33);
    return cv.captureStream(m.maxFrameRate || 30);
  };
})();`);
writeFileSync(join(EXT, "offscreen.html"), readFileSync(join(EXT, "offscreen.html"), "utf8").replace('<script src="lib/draw.js">', '<script src="test-tab-shim.js"></script><script src="lib/draw.js">'));
const mf = JSON.parse(readFileSync(join(EXT, "manifest.json"), "utf8"));
mf.host_permissions = ["http://127.0.0.1/*"]; // test-only: lets the overlay be injected without a toolbar click
writeFileSync(join(EXT, "manifest.json"), JSON.stringify(mf, null, 2));
const EXT_ID = [...createHash("sha256").update(EXT).digest("hex").slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");

const pageSrv = (await import("node:http")).createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<!doctype html><title>Test page</title><h1>Hello</h1><button id=b>Go</button>"); });
await new Promise((r) => pageSrv.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${pageSrv.address().port}`;

const pageErrors = [];
let ctx;
try {
  await startService();
  const logBase = serviceLog().length;
  ctx = await chromium.launchPersistentContext(join(work, "profile"), {
    headless: true, channel: "chromium", acceptDownloads: true, viewport: { width: 1000, height: 700 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--allowlisted-extension-id=${EXT_ID}`, "--use-fake-ui-for-media-stream",
           "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${SPEECH}`, "--autoplay-policy=no-user-gesture-required"],
  });
  ctx.on("page", (p) => {
    p.on("console", (m) => { if (m.type() === "error" && p.url().startsWith("chrome-extension://")) pageErrors.push(`${p.url()}: ${m.text()}`); });
    p.on("pageerror", (e) => { if (p.url().startsWith("chrome-extension://")) pageErrors.push(`${p.url()}: ${e.message}`); });
    p.on("dialog", (d) => { results.info.dialogs = [...(results.info.dialogs || []), d.message().slice(0, 100)]; d.accept(); });
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 10000 });
  const rev = await ctx.newPage();
  const goList = async () => { await rev.goto(`chrome-extension://${EXT_ID}/review.html`); await rev.waitForSelector("#tx-settings"); };
  await goList();
  const send = (cmd, extra = {}) => rev.evaluate(([c, e]) => chrome.runtime.sendMessage({ to: "background", cmd: c, ...e }), [cmd, extra]);
  const dbCall = (fn, ...args) => rev.evaluate(async ([f, a]) => (await import(chrome.runtime.getURL("lib/db.js")))[f](...a), [fn, args]);
  const storedSettings = () => rev.evaluate(async () => (await chrome.storage.local.get("transcribe")).transcribe || null);
  const putSession = (s, chunks) => rev.evaluate(async ([sess, b64]) => {
    const db = await import(chrome.runtime.getURL("lib/db.js"));
    await db.putSession(sess);
    for (const [n, b] of b64.entries()) await db.addChunk(sess.id, "audio", n, n, new Blob([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))], { type: "audio/webm" }));
  }, [s, chunks.map((c) => c.toString("base64"))]);
  const v1 = (id, dur) => ({ format_version: 1, app_version: "1.0.0 (chrome)", id, created_utc: "2026-12-01T10:00:00+00:00", state: "stopped", duration: dur,
    mic: { status: "ok" }, audio: { mime: "audio/webm;codecs=opus", file: "audio/mic.webm", start_offset_s: 0.1 }, capture: {}, marker_count: 0, errors: [], keyframes: [] });

  // -------- 1. settings: nothing is sent until the user agrees
  check("fresh install: transcription off, no token stored", (await storedSettings()) === null);
  await putSession(v1("v1-old-session", 11), [oldAudio]);
  await rev.goto(`chrome-extension://${EXT_ID}/review.html#v1-old-session`);
  await rev.waitForSelector("#tx-run");
  check("V1 session shows Transcribe disabled while off", await rev.locator("#tx-run").isDisabled());
  check("off: the service saw no request", serviceLog().length === logBase);
  await goList();
  await rev.locator("#tx-settings summary").click();
  await rev.fill("#tx-endpoint", "https://api.example.com");
  await rev.fill("#tx-token", TOKEN);
  await rev.check("#tx-enabled");
  await rev.click("#tx-save");
  check("public address refused", /private/i.test(await rev.textContent("#tx-settings-status")));
  await rev.fill("#tx-endpoint", `http://127.0.0.1:${PORT}`);
  await rev.fill("#tx-token", "wrong-token-wrong-token-wrong-token-xx");
  await rev.click("#tx-test");
  await waitFor(rev, "#tx-settings-status", /rejected|Cannot|token/i);
  check("wrong token: clear message", /rejected the token/i.test(await rev.textContent("#tx-settings-status")), await rev.textContent("#tx-settings-status"));
  await rev.fill("#tx-token", TOKEN);
  await rev.click("#tx-save");
  check("saving needs the agreement box", /agreement/i.test(await rev.textContent("#tx-settings-status")) && !(await storedSettings())?.enabled);
  await rev.click("#tx-test");
  await waitFor(rev, "#tx-settings-status", /Connected/i, 15000);
  check("test connection reports model", /Model small/.test(await rev.textContent("#tx-settings-status")), await rev.textContent("#tx-settings-status"));
  await rev.check("#tx-consent");
  await rev.click("#tx-save");
  await waitFor(rev, "#tx-settings-status", /Saved\. Microphone audio/i);
  const st1 = await storedSettings();
  check("opt-in stored once for this address", st1.enabled && st1.consent?.endpoint === `http://127.0.0.1:${PORT}` && st1.clientId.length >= 16);

  // -------- 2. old V1 session transcribed from the Sessions page
  await rev.goto(`chrome-extension://${EXT_ID}/review.html#v1-old-session`);
  await rev.waitForSelector("#tx-run:not([disabled])");
  await rev.selectOption("#tx-lang", "auto");
  const t0 = Date.now();
  await rev.click("#tx-run");
  await waitCount(rev, "#segments .seg", 1);
  const old = await dbCall("getSession", "v1-old-session");
  const text = old.transcript.segments.map((s) => s.text).join(" ").toLowerCase();
  results.info.old_session_seconds = Math.round((Date.now() - t0) / 100) / 10;
  check("old session transcribed without re-recording", text.includes("country") && old.transcript.source === "rock-faster-whisper:small", text.slice(0, 120));
  check("language detected as English", old.transcript.language === "en", old.transcript.language);
  check("old-session times = audio time + start offset (0.1 s)", old.transcript.segments[0].start >= 0.1 && old.transcript.segments[0].start < 2.5
        && old.transcript.segments.at(-1).end <= 11.5, JSON.stringify(old.transcript.segments.map((s) => [s.start, s.end])));
  await waitFor(rev, "#tx-state", /Transcript added/i);
  check("server forgot the job and holds no audio", spoolFiles().length === 0);
  check("service log has no token, client id or query", !serviceLog().includes(TOKEN) && !/language=|X-Auditor|Bearer/.test(serviceLog()));

  // -------- 3. manual edits are preserved / replaced only on request
  await rev.fill("#segments .seg textarea", "I fixed this line by hand");
  await rev.waitForTimeout(700);
  await rev.click("#tx-run");
  await rev.waitForSelector("#tx-decision:not(.hidden)", { timeout: 120000 });
  check("edited transcript is not overwritten: asks first", (await dbCall("getSession", "v1-old-session")).transcript.segments.length > 0
        && (await dbCall("getSession", "v1-old-session")).review.segments.s0001.text === "I fixed this line by hand");
  await rev.click("#tx-keep");
  check("Keep mine leaves edits", (await dbCall("getSession", "v1-old-session")).transcription.state === "done_kept");
  await rev.click("#tx-run");
  await rev.waitForSelector("#tx-decision:not(.hidden)", { timeout: 120000 });
  await rev.click("#tx-apply");
  await rev.waitForSelector("#tx-restore:not(.hidden)");
  const replaced = await dbCall("getSession", "v1-old-session");
  check("Replace works and keeps a backup", Object.keys(replaced.review.segments).length === 0 && replaced.transcript_backup);
  await rev.click("#tx-restore");
  await waitFor(rev, "#segments .seg textarea", /I fixed this line by hand/, 10000, "value");
  const restored = await dbCall("getSession", "v1-old-session");
  check("Restore brings the hand-edited line back", restored.review.segments.s0001?.text === "I fixed this line by hand" && !restored.transcript_backup);

  // -------- 4. duplicate jobs, cancel
  await putSession(v1("v1-long-session", 66), [longAudio]);
  await rev.goto(`chrome-extension://${EXT_ID}/review.html#v1-long-session`);
  await rev.waitForSelector("#tx-run:not([disabled])");
  const posts0 = (serviceLog().match(/POST \/v1\/jobs 20\d/g) || []).length;
  const [d1, d2] = await Promise.all([send("tx-start", { sessionId: "v1-long-session" }), send("tx-start", { sessionId: "v1-long-session" })]);
  check("second start while running is ignored", [d1, d2].filter((r) => r.started).length === 1 && [d1, d2].some((r) => r.duplicate), JSON.stringify([d1, d2]));
  await waitFor(rev, "#tx-state", /Transcribing|Waiting/i, 30000);
  check("progress is visible and Cancel offered", await rev.locator("#tx-cancel").isVisible() && await rev.locator("#tx-progress").isVisible());
  await rev.click("#tx-cancel");
  await waitFor(rev, "#tx-state", /Cancelled/i, 30000);
  await sleep(500);
  check("cancel: one job was made, state cancelled, audio gone", (serviceLog().match(/POST \/v1\/jobs 20\d/g) || []).length === posts0 + 1
        && (await dbCall("getSession", "v1-long-session")).transcription.state === "cancelled" && spoolFiles().length === 0
        && /DELETE \/v1\/jobs\//.test(serviceLog()));
  check("export is allowed while no transcript exists (warning only when running)", await rev.locator("#export").isEnabled());

  // -------- 5. failure and Retry
  await stopService();
  await rev.click("#tx-run");
  await waitFor(rev, "#tx-state", /Cannot reach/i, 30000);
  check("service down: actionable error + Retry offered", /Tailscale/.test(await rev.textContent("#tx-state")) && (await rev.textContent("#tx-run")) === "Retry", await rev.textContent("#tx-state"));
  await startService();
  await rev.selectOption("#tx-lang", "es");
  await rev.click("#tx-run");
  await waitFor(rev, "#tx-state", /Transcribing|Waiting|Sending/i, 30000);
  const exportDone = rev.waitForEvent("download", { timeout: 60000 });
  await rev.click("#export");
  const dl = await exportDone;
  const zipPath = join(work, "export-pending.zip");
  await dl.saveAs(zipPath);
  check("export while pending asked first", (results.info.dialogs || []).some((m) => /still running/i.test(m)), JSON.stringify(results.info.dialogs));
  await rev.click("#tx-cancel");
  await waitFor(rev, "#tx-state", /Cancelled/i, 30000);
  await rev.selectOption("#tx-lang", "auto");

  // -------- 6. real recording with a pause, automatic transcription on stop
  await ctrlSettingsAuto(rev);
  const page = await ctx.newPage();
  await page.goto(BASE + "/a.html");
  await page.bringToFront();
  const tabId = await rev.evaluate(async (u) => (await chrome.tabs.query({ url: u + "/*" }))[0]?.id, BASE);
  const wall0 = Date.now();
  const started = await send("start", { tabId });
  check("recording starts with microphone", started.ok && started.mic?.status === "recording", JSON.stringify(started.mic));
  await sleep(5000);
  await send("pause-toggle");
  await sleep(6000);                                   // paused: 6 s of wall time that must not appear in the transcript
  await send("pause-toggle");
  await sleep(5000);
  const stop = await send("stop");
  const wallS = (Date.now() - wall0) / 1000;
  const sid = stop.sessionId;
  check("recording stopped", stop.ok && stop.stopped, JSON.stringify(stop));
  let sess = await dbCall("getSession", sid);
  check("duration leaves out the pause", Math.abs(sess.duration - (wallS - 6)) < 2.5, `duration=${sess.duration} wall=${wallS.toFixed(1)}`);
  // auto-transcribe started by the service worker, with no Sessions page open for this session
  for (let i = 0; i < 600; i++) {
    sess = await dbCall("getSession", sid);
    if (["done", "failed", "done_empty", "needs_decision"].includes(sess.transcription?.state)) break;
    await sleep(200);
  }
  check("automatic transcription ran after Stop", sess.transcription?.auto === true && sess.transcription?.state === "done", JSON.stringify(sess.transcription).slice(0, 200));
  const segs = sess.transcript?.segments || [];
  results.info.recorded = { duration: sess.duration, offset: sess.audio?.start_offset_s, segments: segs };
  const audioDur = await rev.evaluate(async (id) => {
    const db = await import(chrome.runtime.getURL("lib/db.js"));
    const chunks = await db.getChunks(id, "audio");
    const a = document.createElement("audio");
    a.src = URL.createObjectURL(new Blob(chunks.map((c) => c.blob), { type: "audio/webm" }));
    return await new Promise((r) => { a.onloadedmetadata = () => r(a.duration); setTimeout(() => r(-1), 4000); });
  }, sid);
  results.info.recorded.audio_duration_reported = audioDur;
  check("microphone audio excludes the paused time (≈ session duration)", Math.abs(sess.duration - Number((await audioSeconds(rev, sid, FFMPEG, work)).toFixed(2))) < 1.5, `session=${sess.duration}`);
  check("transcript lines exist, ordered, inside the recording", segs.length >= 1 && segs.every((s, i) => s.start >= 0 && s.end <= sess.duration + 0.6 && s.end >= s.start && (i === 0 || s.start >= segs[i - 1].start)),
        JSON.stringify(segs.map((s) => [s.start, s.end])));
  check("speech starts near the beginning of the recording", segs[0].start < 3.5, String(segs[0]?.start));
  check("recognised the spoken words", /americans|country|ask not/i.test(segs.map((s) => s.text).join(" ")), segs.map((s) => s.text).join(" ").slice(0, 100));

  // -------- 7. export carries no secret
  const rev2 = rev;
  await rev2.goto(`chrome-extension://${EXT_ID}/review.html#${sid}`);
  await rev2.waitForSelector("#export");
  await rev2.waitForSelector("#segments .seg");
  const dl2p = rev2.waitForEvent("download", { timeout: 60000 });
  await rev2.click("#export");
  const zip2 = join(work, "export-final.zip");
  await (await dl2p).saveAs(zip2);
  for (const [label, z] of [["pending", zipPath], ["final", zip2]]) {
    const scan = spawnSync("python3", ["-I", "-c", `
import zipfile,sys
z=zipfile.ZipFile(sys.argv[1]); bad=[]
for n in z.namelist():
    d=z.read(n)
    for needle in sys.argv[2:]:
        if needle.encode() in d: bad.append((n,needle[:6]))
print(len(z.namelist()), bad)`, z, TOKEN, `127.0.0.1:${PORT}`, "clientId", "job_id"], { encoding: "utf8" });
    check(`${label} export has no token, address, client id or job id`, /\[\]/.test(scan.stdout) && scan.status === 0, scan.stdout.trim());
  }
  const srt = spawnSync("python3", ["-I", "-c", "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);print(z.read([n for n in z.namelist() if n.endswith('transcript.srt')][0]).decode())", zip2], { encoding: "utf8" }).stdout;
  check("export transcript.srt has timestamped lines", /-->/.test(srt), srt.slice(0, 80).replace(/\n/g, " | "));

  // -------- 8. wrong token after pairing
  await rev2.evaluate(async () => { const { transcribe } = await chrome.storage.local.get("transcribe"); await chrome.storage.local.set({ transcribe: { ...transcribe, token: "wrong-token-wrong-token-wrong-token-xx" } }); });
  const bad = await send("tx-start", { sessionId: "v1-old-session" });
  await sleep(1500);
  const afterBad = await dbCall("getSession", "v1-old-session");
  check("rejected token: job fails with pairing hint, not retryable", afterBad.transcription.state === "failed" && /Pair again/.test(afterBad.transcription.error.message) && afterBad.transcription.error.retryable === false, JSON.stringify(afterBad.transcription.error));
  check("service log shows 401 and still no token", /GET|POST/.test(serviceLog()) && /401/.test(serviceLog()) && !serviceLog().includes(TOKEN));
  check("no extension page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  check("spool empty at the end", spoolFiles().length === 0, spoolFiles().join());
} catch (e) {
  failed++;
  console.log("FAIL unexpected:", e.stack || e);
  results.checks.push({ name: "unexpected error", ok: false, detail: String(e.stack || e).slice(0, 500) });
} finally {
  await ctx?.close().catch(() => {});
  await stopService().catch(() => {});
  pageSrv.close();
  writeFileSync(join(OUT, "transcribe-smoke-results.json"), JSON.stringify({ ...results, passed: results.checks.filter((c) => c.ok).length, failed }, null, 2));
  console.log(`\n${results.checks.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}


async function waitFor(rev, selector, re, timeout = 30000, prop = "textContent") {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await rev.locator(selector).first()[prop === "value" ? "inputValue" : "textContent"]().catch(() => "");
    if (re.test(v || "")) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${selector} ${re}; last: ${String(v).slice(0, 120)}`);
    await sleep(150);
  }
}
async function waitCount(rev, selector, min, timeout = 120000) {
  const end = Date.now() + timeout;
  while ((await rev.locator(selector).count()) < min) { if (Date.now() > end) throw new Error("timeout counting " + selector); await sleep(200); }
}

async function ctrlSettingsAuto(rev) {
  await rev.evaluate(async () => { const { transcribe } = await chrome.storage.local.get("transcribe"); await chrome.storage.local.set({ transcribe: { ...transcribe, auto: true } }); });
}
async function audioSeconds(rev, sid, ffmpeg, work) {
  const b64 = await rev.evaluate(async (id) => {
    const db = await import(chrome.runtime.getURL("lib/db.js"));
    const chunks = await db.getChunks(id, "audio");
    const buf = new Uint8Array(await new Blob(chunks.map((c) => c.blob)).arrayBuffer());
    let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  }, sid);
  const p = join(work, "recorded.webm");
  writeFileSync(p, Buffer.from(b64, "base64"));
  const r = spawnSync(ffmpeg, ["-i", p, "-f", "null", "-"], { encoding: "utf8" });
  const m = [...r.stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : -1;
}
