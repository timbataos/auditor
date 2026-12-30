// Real Chromium test of the 1.3.0 additions: unsaved drawings survive page
// changes and tab close, Pause saves, keys while drawing, microphone state,
// before/after pictures and the export bundle. Same limits as
// toolbar-smoke.mjs: the tab picture is synthetic and the microphone is
// Chrome's fake device.
//
//   PLAYWRIGHT_DIR=/path/to/node_modules/playwright node tests/smoke/v13-smoke.mjs

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_DIR || "playwright");
const CHROME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = join(CHROME_DIR, "test-output");
mkdirSync(OUT, { recursive: true });

const results = { checks: [], info: {} };
let failed = 0;
function check(name, ok, detail = "") {
  results.checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 300) });
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` – ${String(detail).slice(0, 160)}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = (title, extra = "") => `<!doctype html><html><head><title>${title}</title>
<style>body{margin:0;min-height:100vh;font:16px system-ui;background:#fff}</style></head><body>
<script>if(location.pathname==="/web")document.body.classList.add("o_web_client")</script><h1 style="margin:20px">${title}</h1><div style="height:2000px;position:absolute;top:600px">tall</div><input id="txt" type="text" placeholder="type here">
<button id="btn" style="margin:20px;padding:10px">Page button</button>
<a id="next" href="/b.html">Next page</a> <a id="spa" href="#" onclick="history.pushState({}, '', '/spa/route');return false">SPA route</a>
${extra}<script>window.__clicks=0;document.getElementById('btn').addEventListener('click',()=>window.__clicks++);</script></body></html>`;
const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE(req.url.startsWith("/b") ? "Page B" : "Page A"));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const work = mkdtempSync(join(tmpdir(), "auditor-toolbar-"));
function makeExt(name, hostPerms) {
  const dir = join(work, name);
  cpSync(join(CHROME_DIR, "dist", "auditor-chrome"), dir, { recursive: true });
  const mf = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  if (hostPerms) mf.host_permissions = ["http://127.0.0.1/*"];
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(mf, null, 2));
  writeFileSync(join(dir, "test-tab-shim.js"), `(() => {
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    const m = c && c.video && c.video.mandatory;
    if (!m || m.chromeMediaSource !== "tab") return orig(c);
    const cv = document.createElement("canvas"); cv.width = 1000; cv.height = 700;
    const g = cv.getContext("2d"); let i = 0;
    setInterval(() => { i++; g.fillStyle = "#fff"; g.fillRect(0, 0, 1000, 700); g.fillStyle = "#000"; g.font = "40px sans-serif";
      g.fillText("Synthetic tab", 40, 90); g.fillStyle = "hsl(" + (i * 7 % 360) + ",80%,50%)"; g.fillRect(20 + (i % 40) * 3, 300, 24, 24); }, 33);
    return cv.captureStream(m.maxFrameRate || 30);
  };
  // Test hook: make the next screenshots fail, to prove a failed save keeps the drawing.
  let fail = false;
  chrome.runtime.onMessage.addListener((msg, _s, reply) => { if (msg && msg.to === "offscreen-test") { fail = !!msg.fail; reply({ ok: true }); } return false; });
  const conv = OffscreenCanvas.prototype.convertToBlob;
  OffscreenCanvas.prototype.convertToBlob = function (...a) { return fail ? Promise.reject(new Error("forced test failure")) : conv.apply(this, a); };
})();`);
  const html = readFileSync(join(dir, "offscreen.html"), "utf8");
  writeFileSync(join(dir, "offscreen.html"), html.replace('<script src="lib/draw.js">', '<script src="test-tab-shim.js"></script><script src="lib/draw.js">'));
  const id = [...createHash("sha256").update(dir).digest("hex").slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
  return { dir, id };
}

async function launch(ext, tag) {
  const ctx = await chromium.launchPersistentContext(join(work, `profile-${tag}`), {
    headless: true, channel: "chromium", viewport: { width: 1000, height: 700 },
    args: [`--disable-extensions-except=${ext.dir}`, `--load-extension=${ext.dir}`, `--allowlisted-extension-id=${ext.id}`,
      "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 10000 });
  const ctrl = await ctx.newPage();
  await ctrl.goto(`chrome-extension://${ext.id}/review.html`);
  const send = (cmd, extra = {}) => ctrl.evaluate(([c, e]) => chrome.runtime.sendMessage({ to: "background", cmd: c, ...e }), [cmd, extra]);
  const events = (sid) => ctrl.evaluate(async (s) => (await import(chrome.runtime.getURL("lib/db.js"))).getEvents(s), sid);
  const files = (sid) => ctrl.evaluate(async (s) => (await import(chrome.runtime.getURL("lib/db.js"))).listFiles(s), sid);
  const fileSize = (sid, path) => ctrl.evaluate(async ([s, p]) => (await (await import(chrome.runtime.getURL("lib/db.js"))).getFile(s, p))?.size ?? 0, [sid, path]);
  return { ctx, ctrl, send, events, files, fileSize, tabId: () => ctrl.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id) };
}

const RED = "rgb(224, 16, 63)";
const bg = (page, sel) => page.locator(sel).evaluate((el) => getComputedStyle(el).backgroundColor);
const markersOf = async (h, sid) => (await h.events(sid)).filter((e) => e.type === "marker");

const A = makeExt("ext13", true);
const h = await launch(A, "v13");
const pageErrors = [];
h.ctx.on("page", (p) => { p.on("pageerror", (e) => pageErrors.push(e.message)); });
const session = (sid) => h.ctrl.evaluate(async (s) => (await import(chrome.runtime.getURL("lib/db.js"))).getSession(s), sid);
try {
  await h.ctrl.evaluate(() => chrome.storage.local.set({ options: { mic: true, captureErrors: false, keepQuery: false, keepHash: false } }));
  const page = await h.ctx.newPage();
  await page.goto(`${BASE}/web#id=7&model=sale.order&view_type=form&secret=NOPE`);
  await page.bringToFront();
  const tabId = await h.tabId();
  const start = await h.send("start", { tabId });
  check("recording starts with microphone", start?.ok && start.mic?.status === "recording", JSON.stringify(start?.mic));
  const sid = start.sessionId;
  const drag = async (x1, y1, x2, y2) => { await page.mouse.move(x1, y1); await page.mouse.down(); await page.mouse.move(x2, y2, { steps: 6 }); await page.mouse.up(); };
  const tool = (t) => page.locator(`button[data-tool="${t}"]`);
  const pressed = async () => page.locator('button[data-tool][aria-pressed="true"]').evaluateAll((l) => l.map((b) => b.dataset.tool).join());
  const count = () => page.locator(".count").textContent();
  const waitCount = async (n) => { for (let i = 0; i < 80 && (await count()) !== `#${n}`; i++) await sleep(100); return (await count()) === `#${n}`; };
  await sleep(2500);
  check("toolbar shows the microphone is on", (await page.locator(".chip.mic").textContent()) === "Mic on", await page.locator(".chip.mic").textContent());

  // Toolbar pictures for a human to look at, and a narrow window.
  await page.screenshot({ path: join(OUT, "v13-toolbar.png"), clip: { x: 0, y: 0, width: 1000, height: 120 } });
  await tool("pen").click();
  await page.screenshot({ path: join(OUT, "v13-toolbar-drawing.png"), clip: { x: 0, y: 0, width: 1000, height: 140 } });
  await page.setViewportSize({ width: 390, height: 700 });
  await sleep(300);
  const box = await page.locator(".bar").boundingBox();
  check("toolbar fits a narrow window", box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  await page.screenshot({ path: join(OUT, "v13-toolbar-narrow.png") });
  await page.setViewportSize({ width: 1000, height: 700 });
  await tool("pen").click();

  // Keys while drawing.
  await tool("pen").click();
  await page.keyboard.press("2");
  check("key 2 switches to Arrow while drawing", (await pressed()) === "arrow", await pressed());
  await page.locator('button[data-color="#30d158"]').click();
  await drag(200, 200, 320, 260);
  await drag(220, 300, 340, 360);
  await page.keyboard.press("z");
  const wheelBefore = await page.evaluate(() => scrollY);
  await page.mouse.move(500, 400); await page.mouse.wheel(0, 400); await sleep(300);
  check("scrolling is held while a drawing is unsaved", (await page.evaluate(() => scrollY)) === wheelBefore);
  await page.keyboard.press("Enter");
  check("Enter saves the drawing as a marker", await waitCount(1), await count());
  await sleep(2800);
  let marks = await markersOf(h, sid);
  check("undo by key left one shape", marks[0]?.annotation_count === 1, JSON.stringify(marks[0]?.annotation_count));
  const adds = (await h.events(sid)).filter((e) => e.type === "annotation_add");
  check("chosen colour is used", adds[0]?.shape.color === "#30d158", adds[0]?.shape.color);
  check("marker has a before picture with an earlier time", marks[0]?.before && marks[0].before_t <= marks[0].t, `${marks[0]?.before_t} <= ${marks[0]?.t}`);
  const ctx1 = (await h.events(sid)).find((e) => e.type === "marker_context" && e.id === 1);
  check("after picture arrives about 2 s later", ctx1 && ctx1.after_t - marks[0].t >= 1.5 && (await h.fileSize(sid, ctx1.after)) > 1000, JSON.stringify(ctx1));
  check("Odoo identifiers kept, other address data not", marks[0]?.page?.odoo?.model === "sale.order" && marks[0].page.odoo.id === "7" && !JSON.stringify(marks[0].page).includes("NOPE"), JSON.stringify(marks[0]?.page));

  await page.locator("#btn").click();
  await sleep(300);
  const clicks = (await h.events(sid)).filter((e) => e.type === "click");
  check("button click records its label", clicks.some((c) => c.target?.label === "Page button"), JSON.stringify(clicks.at(-1)));

  // Pause saves an unfinished drawing; tools wait for Resume.
  await tool("circle").click();
  await drag(300, 300, 420, 380);
  await page.locator('button[data-a="pause"]').click();
  check("Pause saves the unfinished drawing first", await waitCount(2), await count());
  for (let i = 0; i < 30 && (await h.send("status")).state !== "paused"; i++) await sleep(100);
  check("then pauses", (await h.send("status")).state === "paused");
  marks = await markersOf(h, sid);
  const pauseAt = (await h.events(sid)).find((e) => e.type === "pause")?.t;
  check("the picture is from before Pause, not taken after it", marks[1]?.rescued === "paused" && marks[1].t <= pauseAt, `${marks[1]?.t} <= ${pauseAt}`);
  await tool("pen").click();
  check("tools do not start while paused", (await pressed()) === "" && /Resume/.test(await page.locator(".toast").textContent()), await page.locator(".toast").textContent());
  await page.locator('button[data-a="pause"]').click();
  await sleep(500);

  // Collapse and position survive a page load.
  await page.locator('button[data-a="collapse"]').click();
  check("collapsed toolbar hides the tools, keeps Mark and Stop", !(await tool("pen").isVisible()) && await page.locator('button[data-a="mark"]').isVisible() && await page.locator('button[data-a="stop"]').isVisible());
  const grip = await page.locator(".grip").boundingBox();
  await drag(grip.x + 10, grip.y + 10, 110, 510);
  await sleep(300);
  const placed = await page.locator(".bar").boundingBox();
  await page.goto(`${BASE}/b.html`);
  await page.locator(".bar").waitFor();
  await sleep(800);
  const after = await page.locator(".bar").boundingBox();
  check("toolbar keeps its place after a page load", Math.abs(after.x - placed.x) < 3 && Math.abs(after.y - placed.y) < 3, JSON.stringify([placed, after]));
  check("and stays collapsed", !(await tool("pen").isVisible()));
  await page.locator('button[data-a="collapse"]').click();

  // A drawing survives a page load.
  await tool("highlight").click();
  await drag(200, 200, 400, 300);
  await sleep(500);
  await page.goto(`${BASE}/a.html`);
  await page.locator(".bar").waitFor();
  check("page load: the unsaved drawing becomes a marker", await waitCount(3), await count());
  marks = await markersOf(h, sid);
  check("rescued marker says so and keeps the old page", marks[2]?.rescued === "page_changed" && marks[2].page?.url === `${BASE}/b.html` && (await h.fileSize(sid, marks[2].annotated)) > 1000, JSON.stringify(marks[2]));

  // A cleared drawing is not rescued.
  await tool("pen").click();
  await drag(200, 200, 300, 300);
  await page.keyboard.press("Delete");
  await sleep(500);
  await page.goto(`${BASE}/b.html`);
  await page.locator(".bar").waitFor();
  await sleep(1500);
  check("a cleared drawing makes no marker", (await markersOf(h, sid)).length === 3);

  // A drawing survives closing the tab.
  await tool("arrow").click();
  await drag(200, 200, 400, 300);
  await sleep(500);
  await page.close();
  let s;
  for (let i = 0; i < 100; i++) { s = await session(sid); if (s.state === "stopped") break; await sleep(100); }
  marks = await markersOf(h, sid);
  check("tab closed: recording saved with the unsaved drawing", s.state === "stopped" && marks.length === 4 && marks[3].rescued === "stopped", `${s.state} ${marks.length}`);
  check("microphone level history is stored", Array.isArray(s.mic_levels) && s.mic_levels.some((v) => v != null && v > -55), JSON.stringify(s.mic_levels?.slice(0, 8)));

  // Review page and export.
  const rev = await h.ctx.newPage();
  const dialogs = [];
  rev.on("dialog", (d) => { dialogs.push(d.message()); d.accept(); });
  await rev.goto(`chrome-extension://${A.id}/review.html#${sid}`);
  await rev.locator("#checks li").first().waitFor();
  check("review page lists completeness checks", /no transcript/i.test(await rev.locator("#checks").textContent()), await rev.locator("#checks").textContent());
  await rev.fill("#p-name", "Smoke shop");
  await rev.selectOption("#markers .card select >> nth=0", "bug");
  await rev.locator("#tr-manual").evaluate((n) => { n.closest("details").open = true; });
  await rev.fill("#tr-manual", "0:01 the odo button is broken");
  await rev.click("#tr-manual-save");
  await rev.locator("#words").evaluate((n) => { n.closest("details").open = true; });
  await rev.fill("#words", "odo => Odoo");
  await rev.click("#words-apply");
  check("project words change the shown line", (await rev.locator("#segments textarea").first().inputValue()).includes("Odoo button"));
  await rev.setViewportSize({ width: 390, height: 800 });
  const overflow = await rev.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check("review page fits a narrow window", overflow <= 2, overflow);
  await rev.setViewportSize({ width: 1100, height: 800 });
  await rev.screenshot({ path: join(OUT, "v13-review.png"), fullPage: true });
  // Store assets from a real extension page, with only synthetic smoke-test data.
  await rev.setViewportSize({ width: 1280, height: 800 });
  await rev.evaluate(() => window.scrollTo(0,0));
  await rev.screenshot({ path: join(OUT, "store-review.png") });
  await rev.locator("#markers").evaluate(n => n.scrollIntoView({block:"start"}));
  await rev.screenshot({ path: join(OUT, "store-markers.png") });
  await rev.locator("#segments").evaluate(n => n.scrollIntoView({block:"start"}));
  await rev.screenshot({ path: join(OUT, "store-transcript.png") });

  const download = rev.waitForEvent("download", { timeout: 60000 });
  await rev.click("#export");
  const zip = join(OUT, "v13-export.zip");
  await (await download).saveAs(zip);
  const { execFileSync } = await import("node:child_process");
  const py = process.env.AUDITOR_PY || "python3";
  const out = JSON.parse(execFileSync(py, ["-I", "-c", `
import zipfile, json, hashlib, sys
z = zipfile.ZipFile(sys.argv[1])
m = json.loads(z.read("review_bundle/manifest.json"))
bad = [f["path"] for f in m["files"] if hashlib.sha256(z.read(f["path"])).hexdigest() != f["sha256"]]
print(json.dumps({"names": z.namelist(), "bad": bad, "findings": z.read("review_bundle/findings.md").decode()}))`, zip]).toString());
  check("manifest hashes match the files in the ZIP", out.bad.length === 0, out.bad.join());
  check("bundle has findings and before/after pictures", out.names.some((n) => n.endsWith("_before.jpg")) && out.names.some((n) => n.endsWith("_after.jpg")));
  check("findings carry project, category and corrected words", /Findings – Smoke shop/.test(out.findings) && /Category: Bug \(set by the tester\)/.test(out.findings) && /Odoo button/.test(out.findings));
  check("no extension or page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (e) {
  check("v1.3 test ran to the end", false, e.stack || e.message);
}
await h.ctx.close();
server.close();
results.passed = results.checks.filter((c) => c.ok).length;
results.failed = failed;
writeFileSync(join(OUT, "v13-results.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify({ passed: results.passed, failed, total: results.checks.length }));
process.exit(failed ? 1 : 0);
