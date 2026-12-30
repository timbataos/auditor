// Upgrade and rollback in the same folder: record with the packaged 1.2.0,
// replace the files with the current build, then go back. Recordings must open and export
// in both directions. Same limits as toolbar-smoke.mjs.
//
//   PLAYWRIGHT_DIR=... node tests/smoke/upgrade-smoke.mjs   (after npm run build)

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
<h1 style="margin:20px">${title}</h1><input id="txt" type="text" placeholder="type here">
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
// Put a version into the one folder Chrome loads from, as the owner would.
function makeExt(name, hostPerms, from) {
  const dir = join(work, name);
  rmSync(dir, { recursive: true, force: true });
  cpSync(from, dir, { recursive: true });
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

const { execFileSync } = await import("node:child_process");
const zip12 = process.env.AUDITOR_UPGRADE_FROM || join(CHROME_DIR, "dist", "auditor-chrome-1.2.0.zip");
if (!existsSync(zip12)) { console.log("FAIL set AUDITOR_UPGRADE_FROM to the previous installable ZIP (or provide 1.2.0 in dist/)"); process.exit(1); }
const unpacked = join(work, "pkg12");
mkdirSync(unpacked);
execFileSync(process.env.AUDITOR_PY || "python3", ["-I", "-m", "zipfile", "-e", zip12, unpacked]);
const OLD = join(unpacked, "auditor-chrome");
const NEW = join(CHROME_DIR, "dist", "auditor-chrome");
const OLD_VERSION = JSON.parse(readFileSync(join(OLD,"manifest.json"),"utf8")).version;
const NEW_VERSION = JSON.parse(readFileSync(join(NEW,"manifest.json"),"utf8")).version;
if (OLD_VERSION === NEW_VERSION) throw new Error("upgrade test needs different versions");

async function run(from, fn) {
  const ext = makeExt("installed", true, from);
  const h = await launch(ext, "upgrade"); // same folder and same browser profile each time
  try { return await fn(h, ext); } finally { await h.ctx.close(); }
}
async function record(h) {
  await h.ctrl.evaluate(() => chrome.storage.local.set({ options: { mic: true, captureErrors: false, keepQuery: false, keepHash: false } }));
  const page = await h.ctx.newPage();
  await page.goto(`${BASE}/a.html`);
  await page.bringToFront();
  const start = await h.send("start", { tabId: await h.tabId() });
  await sleep(2500);
  const mark = await h.send("mark");
  await sleep(2600);
  await h.send("stop");
  await page.close();
  return { sid: start.sessionId, ok: start.ok && mark.ok };
}
async function exportSession(h, ext, sid) {
  const rev = await h.ctx.newPage();
  rev.on("dialog", (d) => d.accept());
  await rev.goto(`chrome-extension://${ext.id}/review.html#${sid}`);
  await rev.locator("#markers .card").first().waitFor();
  const download = rev.waitForEvent("download", { timeout: 60000 });
  await rev.click("#export");
  const path = join(work, `${sid}-${Date.now()}.zip`);
  await (await download).saveAs(path);
  const names = execFileSync(process.env.AUDITOR_PY || "python3", ["-I", "-c", "import zipfile,sys;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))", path]).toString();
  await rev.close();
  return names;
}
const version = (h) => h.ctrl.evaluate(() => chrome.runtime.getManifest().version);

try {
  const old = await run(OLD, async (h) => {
    check(`${OLD_VERSION} package loads`, (await version(h)) === OLD_VERSION, await version(h));
    const r = await record(h);
    check(`recorded a marker with ${OLD_VERSION}`, r.ok);
    return r.sid;
  });
  const neu = await run(NEW, async (h, ext) => {
    check(`upgraded to ${NEW_VERSION} in the same folder`, (await version(h)) === NEW_VERSION, await version(h));
    const names = await exportSession(h, ext, old);
    check(`${OLD_VERSION} recording opens and exports in ${NEW_VERSION}`, /m001_clean\.png/.test(names) && /findings\.md/.test(names));
    const r = await record(h);
    check(`recorded a marker with ${NEW_VERSION}`, r.ok);
    check(`${NEW_VERSION} recording has before/after pictures`, /m001_before\.jpg[\s\S]*m001_after\.jpg|m001_after\.jpg[\s\S]*m001_before\.jpg/.test(await exportSession(h, ext, r.sid)));
    return r.sid;
  });
  await run(OLD, async (h, ext) => {
    check(`rolled back to ${OLD_VERSION}`, (await version(h)) === OLD_VERSION);
    for (const [label, sid] of [[OLD_VERSION, old], [NEW_VERSION, neu]]) {
      check(`after rollback the ${label} recording still exports`, /m001_clean\.png/.test(await exportSession(h, ext, sid)));
    }
  });
} catch (e) {
  check("upgrade test ran to the end", false, e.stack || e.message);
}
server.close();
results.passed = results.checks.filter((c) => c.ok).length;
writeFileSync(join(OUT, "upgrade-results.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify({ passed: results.passed, failed, total: results.checks.length }));
process.exit(failed ? 1 : 0);
