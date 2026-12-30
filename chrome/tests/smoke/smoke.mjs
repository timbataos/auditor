// Real Chromium smoke test of the built extension.
//
//   PLAYWRIGHT_DIR=/path/to/node_modules/playwright node tests/smoke/smoke.mjs
//
// Test-only differences from a real install (the test cannot click the
// toolbar button, which is what grants activeTab):
//  - a copy of dist/auditor-chrome gets host_permissions for http://127.0.0.1/*
//    so the overlay can be injected;
//  - Chromium runs with --allowlisted-extension-id so tabCapture works
//    without the click, and with a fake microphone/camera.
// Results go to test-output/smoke-results.json.

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_DIR || "playwright");
const CHROME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = join(CHROME_DIR, "test-output");
const PYTHON = process.env.AUDITOR_PY || "python3";
mkdirSync(OUT, { recursive: true });

const results = { checks: [], info: {} };
let failed = 0;
function check(name, ok, detail = "") {
  results.checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 300) });
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` – ${String(detail).slice(0, 160)}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ test site
const PAGE = (title, extra = "") => `<!doctype html><html><head><title>${title}</title>
<style>body{margin:0;min-height:100vh;font:16px system-ui;background:#fff}#anim{width:120px;height:120px;margin:20px}</style></head><body>
<h1 style="margin:20px">${title}</h1>
<label for="pw" style="margin:20px">Password</label><input id="pw" type="password">
<input id="email" type="text" placeholder="Email">
<button id="save" aria-label="Save order" style="margin:20px;padding:10px">Save</button>
<a id="next" href="/b.html?token=SECRET123#frag">Next page</a>
<div id="anim"></div>${extra}
<script>let i=0;setInterval(()=>{document.getElementById('anim').style.background='hsl('+((i+=7)%360)+',80%,50%)'},33);
document.getElementById('save').addEventListener('click',()=>setTimeout(()=>{null.boom()},0));</script></body></html>`;
const server = createServer((req, res) => {
  const name = req.url.split("?")[0];
  const body = name === "/b.html" ? PAGE("Page B") : PAGE("Shop page A");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ------------------------------------------------------- test extension
const work = mkdtempSync(join(tmpdir(), "auditor-smoke-"));
const EXT = join(work, "ext");
cpSync(join(CHROME_DIR, "dist", "auditor-chrome"), EXT, { recursive: true });
const mf = JSON.parse(readFileSync(join(EXT, "manifest.json"), "utf8"));
mf.host_permissions = ["http://127.0.0.1/*"];
writeFileSync(join(EXT, "manifest.json"), JSON.stringify(mf, null, 2));
// Headless Chromium cannot capture tabs ("Requested device not found", even
// in a minimal probe). Unless SMOKE_REAL_TAB=1 (use with SMOKE_HEADED=1 on a
// desktop), the test copy swaps only the tab video for a synthetic 1000x700
// stream that honours maxFrameRate the way tabCapture does. Microphone,
// recorders, storage, overlay, markers and export all run for real.
const SIMULATED_TAB = !process.env.SMOKE_REAL_TAB;
if (SIMULATED_TAB) {
  writeFileSync(join(EXT, "test-tab-shim.js"), `(() => {
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    const m = c && c.video && c.video.mandatory;
    if (!m || m.chromeMediaSource !== "tab") return orig(c);
    const cv = document.createElement("canvas"); cv.width = 1000; cv.height = 700;
    const g = cv.getContext("2d"); let i = 0;
    setInterval(() => { i++; const scene = Math.floor(i / 150) % 3;
      g.fillStyle = ["#ffffff", "#d0d8ff", "#ffe0c0"][scene]; g.fillRect(0, 0, 1000, 700);
      g.fillStyle = "#000"; g.font = "48px sans-serif"; g.fillText("Synthetic tab, scene " + scene, 40, 90);
      g.fillStyle = "hsl(" + (i * 7 % 360) + ",80%,50%)"; g.fillRect(20 + (i % 40) * 3, 300, 24, 24); }, 33);
    return cv.captureStream(m.maxFrameRate || 30);
  };
})();`);
  const html = readFileSync(join(EXT, "offscreen.html"), "utf8");
  writeFileSync(join(EXT, "offscreen.html"), html.replace('<script src="lib/draw.js">', '<script src="test-tab-shim.js"></script><script src="lib/draw.js">'));
}
results.info.tab_capture = SIMULATED_TAB ? "simulated: synthetic stream replaces tab video (headless cannot capture tabs)" : "real tabCapture";
const EXT_ID = [...createHash("sha256").update(EXT).digest("hex").slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");

const ctx = await chromium.launchPersistentContext(join(work, "profile"), {
  headless: !process.env.SMOKE_HEADED,
  channel: "chromium",
  acceptDownloads: true,
  viewport: { width: 1000, height: 700 },
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--allowlisted-extension-id=${EXT_ID}`,
         "--use-fake-ui-for-media-stream", ...(process.env.SMOKE_NO_FAKE_DEVICE ? [] : ["--use-fake-device-for-media-stream"]), "--autoplay-policy=no-user-gesture-required", ...(process.env.SMOKE_ARGS ? process.env.SMOKE_ARGS.split(" ") : [])],
});
const pageErrors = [];
ctx.on("page", (p) => {
  p.on("console", (m) => { if (m.type() === "error" && p.url().startsWith("chrome-extension://")) pageErrors.push(`${p.url()}: ${m.text()}`); });
  p.on("pageerror", (e) => { if (p.url().startsWith("chrome-extension://")) pageErrors.push(`${p.url()}: ${e.message}`); });
});

try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 10000 });
  check("service worker loads", sw.url().includes(EXT_ID), sw.url());
  const ctrl = await ctx.newPage();
  await ctrl.goto(`chrome-extension://${EXT_ID}/review.html`);
  // Chrome APIs are driven from an extension page (the worker's evaluate
  // context does not expose every API).
  const api = { evaluate: (fn, arg) => ctrl.evaluate(fn, arg) };
  const cmds = await api.evaluate(() => chrome.commands.getAll());
  const named = cmds.filter((c) => c.name !== "_execute_action");
  check("seven commands registered (1.2: Ctrl+Shift+1..4 suggested for the tools)", named.length === 7 && named.filter((c) => c.shortcut).length === 4, JSON.stringify(named.map((c) => [c.name, c.shortcut])));

  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
  check("popup renders idle state", await popup.locator("#start").isVisible());
  await popup.close();
  const send = (cmd, extra = {}) => ctrl.evaluate(([c, e]) => chrome.runtime.sendMessage({ to: "background", cmd: c, ...e }), [cmd, extra]);
  const dbCall = (fn, ...args) => ctrl.evaluate(async ([f, a]) => {
    const db = await import(chrome.runtime.getURL("lib/db.js"));
    return db[f](...a);
  }, [fn, args]);
  await ctrl.evaluate(() => chrome.storage.local.set({ options: { mic: true, captureErrors: true, keepQuery: false, keepHash: false } }));

  // ------------------------------------------------------ main recording
  const page = await ctx.newPage();
  await page.goto(`${BASE}/a.html?session=XYZ#top`);
  await page.bringToFront();
  const tabId = await api.evaluate(async (u) => (await chrome.tabs.query({ url: u + "/*" }))[0]?.id, BASE);
  const t0 = Date.now();
  const startRes = await send("start", { tabId });
  check("recording starts", startRes?.ok, JSON.stringify(startRes));
  results.info.start = startRes;
  check("overlay injected with toolbar", await page.locator('button[data-a="mark"]').isVisible({ timeout: 3000 }).catch(() => false));
  const badge = await api.evaluate(() => chrome.action.getBadgeText({}));
  check("badge shows REC", badge === "REC", badge);

  await page.fill("#pw", "hunter2-SECRET");
  await page.fill("#email", "tester@example.com");
  await sleep(1500);
  await page.locator('button[data-a="mark"]').click();
  await sleep(1500);

  // draw an arrow and a circle, undo one, add a pen line
  // 1.2: a tool is on until its second click; Clear keeps the tool on and an empty switch makes no marker.
  await page.locator('button[data-tool="arrow"]').click();
  await page.mouse.move(300, 300); await page.mouse.down(); await page.mouse.move(400, 350, { steps: 5 }); await page.mouse.move(500, 420, { steps: 5 }); await page.mouse.up();
  await page.locator('button[data-a="clear"]').click();
  await page.locator('button[data-tool="circle"]').click();
  await page.mouse.move(200, 450); await page.mouse.down(); await page.mouse.move(320, 520, { steps: 5 }); await page.mouse.up();
  await page.locator('button[data-a="undo"]').click();
  await page.locator('button[data-tool="pen"]').click();
  await page.mouse.move(600, 200); await page.mouse.down(); await page.mouse.move(650, 260, { steps: 8 }); await page.mouse.move(700, 210, { steps: 8 }); await page.mouse.up();
  // while drawing, the page must not get the click
  const clicked = await page.evaluate(() => { window.__hit = 0; document.body.addEventListener("click", () => window.__hit++, true); document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("[data-auditor-overlay]")) window.__docSaw = (window.__docSaw || 0) + 1; }); return true; });
  await page.mouse.click(700, 600);
  const hitWhileDrawing = await page.evaluate(() => window.__hit);
  check("drawing layer blocks page input while on", clicked && hitWhileDrawing === 0, `page clicks=${hitWhileDrawing}`);
  const m2 = await send("mark");
  check("marker via popup/command path", m2?.ok && m2.saved, JSON.stringify(m2));
  await page.mouse.click(700, 600);
  check("input passes through when drawing is off", (await page.evaluate(() => window.__hit)) === 1);

  // pick an element
  await page.locator('button[data-a="pick"]').click();
  await page.locator("#save").click();
  await sleep(1500);
  // a real click on Save throws a page error (captured only because the option is on)
  await page.locator("#save").click();
  await sleep(500);

  // pause 2 s
  await page.locator('button[data-a="pause"]').click();
  await sleep(300);
  check("badge shows paused", (await api.evaluate(() => chrome.action.getBadgeText({}))) === "II");
  const markPaused = await send("mark");
  check("marker refused while paused", markPaused && !markPaused.ok, markPaused?.error);
  await sleep(2000);
  await page.locator('button[data-a="pause"]').click();
  const pausedMs = 2300;
  await sleep(1000);

  // same-tab navigation
  await page.locator("#next").click();
  await page.waitForURL(/b\.html/);
  await sleep(2000);
  check("toolbar returns after same-tab navigation", await page.locator('button[data-a="mark"]').isVisible().catch(() => false));
  // shortcut (informational: headless Chromium may not route browser accelerators)
  await page.keyboard.press("Alt+Shift+M");
  await sleep(1500);
  const st = await send("status");
  results.info.shortcut_marker = st.markers >= 4 ? "fired" : "did not fire in headless test";
  await sleep(1500);
  const wallS = (Date.now() - t0) / 1000;
  // Two stops at once (double click / shortcut + button) must save once, fully.
  const [stopA, stopB] = await Promise.all([send("stop"), send("stop")]);
  const stopRes = stopA?.stopped ? stopA : stopB;
  check("double stop is safe", stopA?.ok && stopB?.ok && stopA.sessionId === stopB.sessionId, JSON.stringify([stopA, stopB]));
  check("recording stops", stopRes?.ok && stopRes.stopped, JSON.stringify(stopRes));
  const id = stopRes.sessionId;
  await sleep(500);
  check("badge cleared and offscreen closed", (await api.evaluate(() => chrome.action.getBadgeText({}))) === ""
    && (await api.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length)) === 0);

  // --------------------------------------------------------- inspect data
  const s = await dbCall("getSession", id);
  const events = await dbCall("getEvents", id);
  const files = await dbCall("listFiles", id);
  const chunkInfo = await ctrl.evaluate(async (sid) => {
    const db = await import(chrome.runtime.getURL("lib/db.js"));
    const v = await db.getChunks(sid, "video");
    const a = await db.getChunks(sid, "audio");
    const blob = new Blob(v.map((c) => c.blob), { type: "video/webm" });
    const vid = document.createElement("video");
    vid.muted = true;
    vid.src = URL.createObjectURL(blob);
    const meta = await new Promise((r) => { vid.onloadedmetadata = () => r({ w: vid.videoWidth, h: vid.videoHeight }); vid.onerror = () => r({ error: true }); setTimeout(() => r({ timeout: true }), 5000); });
    return { video: v.length, audio: a.length, videoBytes: blob.size, audioBytes: a.reduce((n, c) => n + c.blob.size, 0), meta };
  }, id);
  results.info.session = { state: s.state, duration: s.duration, capture: s.capture, mic: s.mic, video: s.video, audio: s.audio,
                           markers: s.marker_count, keyframes: s.keyframes.length, errors: s.errors };
  results.info.chunks = chunkInfo;
  check("session stopped cleanly", s.state === "stopped");
  check("duration leaves out paused time", Math.abs(s.duration - (wallS - pausedMs / 1000)) < 2.0, `duration=${s.duration} wall=${wallS.toFixed(1)} paused≈${pausedMs / 1000}`);
  check(`frame rate capped at 10, reported${SIMULATED_TAB ? " (simulated)" : ""}`, (s.capture.fps_reported ?? 0) <= 10.5, `reported=${s.capture.fps_reported}`);
  check(`frame rate measured ≈10 on a 30 fps page${SIMULATED_TAB ? " (simulated)" : ""}`, s.capture.fps_measured?.mean >= 7 && s.capture.fps_measured.mean <= 10.5,
        JSON.stringify(s.capture.fps_measured));
  check(`tab captured at viewport size${SIMULATED_TAB ? " (simulated)" : ""}`, s.capture.width >= 900 && s.capture.height >= 600, `${s.capture.width}x${s.capture.height}`);
  check("video chunks stored and playable", chunkInfo.video >= 5 && chunkInfo.meta.w > 0, JSON.stringify(chunkInfo));
  check("microphone recorded separately", chunkInfo.audio >= 5 && s.mic.status === "ok", JSON.stringify(s.mic));
  const markers = events.filter((e) => e.type === "marker");
  check("markers saved with screenshots", markers.length >= 3 && markers.slice(0, 3).every((m) => files.includes(m.clean) && files.includes(m.annotated)),
        markers.map((m) => m.id).join(","));
  const picked = markers.find((m) => m.element);
  check("picked element details", picked && picked.element.tag === "button" && picked.element.label === "Save order"
        && picked.element.selector === "#save" && picked.element.bounds.width > 0, JSON.stringify(picked?.element));
  check("marker page URL drops query and fragment", markers[0].page?.url === `${BASE}/a.html`, markers[0].page?.url);
  check("marker records viewport", markers[0].page?.viewport?.width === 1000, JSON.stringify(markers[0].page?.viewport));
  const nav = events.filter((e) => e.type === "navigation");
  check("navigation logged without token", nav.length >= 1 && nav.every((n) => !String(n.url).includes("SECRET123")) && nav[0].url === `${BASE}/b.html`, JSON.stringify(nav));
  const adds = events.filter((e) => e.type === "annotation_add").map((e) => e.shape.kind);
  check("drawing events logged (arrow, circle, pen) with undo", adds.join() === "arrow,circle,pen,pen" && events.some((e) => e.type === "annotation_undo"), adds.join());
  check("clicks logged as position only", events.some((e) => e.type === "click" && Number.isInteger(e.x)) && events.filter((e) => e.type === "click").every((e) => Object.keys(e).filter((k) => k !== "target").sort().join() === "button,t,type,x,y"
    && (!e.target || Object.keys(e.target).every((k) => ["tag", "label", "name"].includes(k)))));
  check("pause and resume logged", events.some((e) => e.type === "pause") && events.some((e) => e.type === "resume"));
  const berr = events.filter((e) => e.type === "browser_error");
  check("opt-in page error captured", berr.length >= 1, JSON.stringify(berr[0] || null));
  const dump = JSON.stringify({ s, events, files });
  check("no typed text, password or e-mail stored", !/hunter2|SECRET|tester@example/.test(dump));
  check("key frames saved", s.keyframes.length >= 1 && s.keyframes.every((k) => files.includes(k.file)), s.keyframes.map((k) => `${k.t}:${k.reason}`).join(" "));

  const px = await ctrl.evaluate(async ([sid, m1, m2]) => {
    const db = await import(chrome.runtime.getURL("lib/db.js"));
    async function pixel(path, x, y) {
      const bmp = await createImageBitmap(await db.getFile(sid, path));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext("2d");
      g.drawImage(bmp, 0, 0);
      return { w: bmp.width, rgb: Array.from(g.getImageData(Math.round(x * bmp.width), Math.round(y * bmp.height), 1, 1).data).slice(0, 3) };
    }
    const sizes = async (p) => (await db.getFile(sid, p)).size;
    return {
      cleanTopRight: await pixel(m1.clean, 0.97, 0.03),
      annTopRight: await pixel(m1.annotated, 0.97, 0.03),
      m2CleanSize: await sizes(m2.clean), m2AnnSize: await sizes(m2.annotated),
      m2AnnBadge: await pixel(m2.annotated, 0.03, 0.04),
    };
  }, [id, markers[0], markers[1]]);
  results.info.pixels = px;
  if (SIMULATED_TAB) results.info.toolbar_hidden_in_clean = "not testable with a synthetic stream";
  else check("clean screenshot hides the toolbar", px.cleanTopRight.rgb.every((v) => v > 240), JSON.stringify(px.cleanTopRight));
  check("annotated screenshot differs (drawings and badge)", px.m2AnnSize !== px.m2CleanSize && px.m2AnnBadge.rgb.every((v) => v < 90), JSON.stringify(px.m2AnnBadge));

  // --------------------------------------------- review, redact, export
  await ctrl.evaluate(async ([sid, mk1]) => {
    const db = await import(chrome.runtime.getURL("lib/db.js"));
    const tr = await import(chrome.runtime.getURL("lib/transcript.js"));
    await db.updateSession(sid, (x) => {
      x.transcript = tr.makeTranscript(tr.parseAny("0:01 The save button should be green\n0:03 my pin is 4321-PRIVATE\n0:30 Unmarked note: footer is broken").segments, "manual");
      x.review = { segments: { s0002: { drop: true } }, markers: { 2: { drop: true } },
                   images: { [mk1.clean]: { rects: [[0, 0, 60, 60]] }, [mk1.annotated]: { rects: [[0, 0, 60, 60]] } },
                   time_ranges: [], hide_click_positions: true };
    });
  }, [id, markers[0]]);
  await ctrl.goto(`chrome-extension://${EXT_ID}/review.html#${id}`);
  await ctrl.locator("#export").waitFor();
  await sleep(1000);
  check("review page lists transcript and markers", (await ctrl.locator("#segments .seg").count()) === 3 && (await ctrl.locator("#markers .card").count()) >= 3);
  const [dl] = await Promise.all([ctrl.waitForEvent("download", { timeout: 30000 }), ctrl.locator("#export").click()]);
  const zipPath = join(OUT, "smoke-export.zip");
  await dl.saveAs(zipPath);
  results.info.export_status = await ctrl.locator("#export-status").textContent();
  const py = spawnSync(PYTHON, ["-B", "-c", `
import json, sys, zipfile, base64
z = zipfile.ZipFile(sys.argv[1])
names = z.namelist()
tl = json.loads(z.read("review_bundle/timeline.json"))
txt = "".join(z.read(n).decode("utf-8", "replace") for n in names if n.endswith((".json", ".txt", ".srt", ".md", ".html")))
png = base64.b64encode(z.read("review_bundle/screenshots/m001_clean.png")).decode()
print(json.dumps({"bad": z.testzip(), "names": names, "markers": [m["id"] for m in tl["markers"]], "schema": tl["schema"],
  "unmarked": [u["text"] for u in tl["unmarked_feedback"]], "tasks": len(tl["inferred_tasks"]), "private": "PRIVATE" in txt,
  "clicks": [o for o in tl["observations"] if o["kind"] == "click"][:2], "png": png}))`, zipPath], { encoding: "utf8", maxBuffer: 64 << 20 });
  const zr = JSON.parse(py.stdout || "{}");
  if (py.status !== 0) console.log(py.stderr);
  check("export zip valid", zr.bad === null && zr.schema === "auditor.timeline/1", py.stderr.slice(-200));
  const want = ["report.html", "timeline.json", "transcript.txt", "transcript.srt", "session.json", "README_AI.md", "screenshots/m001_clean.png", "screenshots/m001_annotated.png"];
  check("export has all bundle files", want.every((n) => zr.names.includes(`review_bundle/${n}`)) && zr.names.some((n) => n.startsWith("review_bundle/keyframes/")), zr.names?.join(" "));
  check("removed marker and speech are not in export", !zr.names.some((n) => n.includes("m002")) && !zr.markers.includes(2) && zr.private === false, `markers=${zr.markers}`);
  check("unmarked feedback kept, tasks inferred", zr.unmarked.some((t) => t.includes("footer")) && zr.tasks >= 1, JSON.stringify(zr.unmarked));
  check("click positions hidden on request", zr.clicks.every((c) => c.x === null));
  check("no raw media unless asked", !zr.names.some((n) => n.startsWith("raw_media/")));
  const black = await ctrl.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext("2d");
    g.drawImage(bmp, 0, 0);
    return [Array.from(g.getImageData(30, 30, 1, 1).data).slice(0, 3), Array.from(g.getImageData(200, 300, 1, 1).data).slice(0, 3)];
  }, zr.png);
  check("blacked-out area is black in exported PNG", black[0].every((v) => v === 0) && !black[1].every((v) => v === 0), JSON.stringify(black));

  // ------------------------------------------------------------ tab close
  const p2 = await ctx.newPage();
  await p2.goto(`${BASE}/a.html`);
  await p2.bringToFront();
  const tab2 = await api.evaluate(async (u) => (await chrome.tabs.query({ url: u + "/a.html" })).at(-1)?.id, BASE);
  const s2 = await send("start", { tabId: tab2 });
  check("second recording starts", s2?.ok, JSON.stringify(s2));
  await sleep(2500);
  await p2.close();
  await sleep(2500);
  const afterClose = await send("status");
  const ses2 = await dbCall("getSession", s2.sessionId);
  const ev2 = await dbCall("getEvents", s2.sessionId);
  check("closing the tab stops and saves", !afterClose.active && ses2.state === "stopped"
        && ev2.some((e) => e.type === "tab_closed" || e.type === "capture_lost"), `${ses2.state} ${ev2.map((e) => e.type).join(",")}`);

  // ------------------------------------------------------------- recovery
  const p3 = await ctx.newPage();
  await p3.goto(`${BASE}/a.html`);
  await p3.bringToFront();
  const tab3 = await api.evaluate(async (u) => (await chrome.tabs.query({ url: u + "/a.html" })).at(-1)?.id, BASE);
  const s3 = await send("start", { tabId: tab3 });
  await sleep(3000);
  await api.evaluate(() => chrome.offscreen.closeDocument()); // simulate a crash of the recorder
  await sleep(500);
  const st3 = await send("status");
  const before = await dbCall("getSession", s3.sessionId);
  check("interrupted recording detected", !st3.active && st3.interrupted === s3.sessionId && before.state === "recording", JSON.stringify(st3));
  await ctrl.goto(`chrome-extension://${EXT_ID}/review.html`);
  await ctrl.locator("#sessions tr").first().waitFor();
  const recoverBtn = ctrl.locator("button", { hasText: "Recover" });
  check("Sessions page offers Recover", (await recoverBtn.count()) === 1);
  await recoverBtn.click();
  await sleep(800);
  const rec3 = await dbCall("getSession", s3.sessionId);
  const ch3 = await ctrl.evaluate(async (sid) => (await (await import(chrome.runtime.getURL("lib/db.js"))).getChunks(sid, "video")).length, s3.sessionId);
  check("recovered session keeps saved media", rec3.state === "recovered" && ch3 >= 2 && rec3.duration > 1, `chunks=${ch3} duration=${rec3.duration}`);
  await p3.close();

  // ------------------------------------------------------ restricted page
  const p4 = await ctx.newPage();
  await p4.goto("chrome://version");
  await p4.bringToFront();
  const tab4 = await api.evaluate(async () => (await chrome.tabs.query({ active: true })).find((t) => t.id !== undefined)?.id);
  const s4 = await send("start", { tabId: tab4 });
  results.info.restricted_page = s4?.ok ? { started: true, overlay: s4.overlay } : { started: false, error: s4?.error };
  if (s4?.ok) { await sleep(1500); await send("stop"); }
  check("restricted page: no toolbar, clear outcome", s4 && (!s4.ok || s4.overlay === false), JSON.stringify(results.info.restricted_page));

  check("no errors in extension pages", pageErrors.length === 0, pageErrors.join(" | "));
} catch (e) {
  check("smoke test ran to the end", false, e.stack || e.message);
} finally {
  results.summary = { passed: results.checks.filter((c) => c.ok).length, failed, total: results.checks.length };
  writeFileSync(join(OUT, "smoke-results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results.summary));
  await ctx.close().catch(() => {});
  server.close();
  rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
