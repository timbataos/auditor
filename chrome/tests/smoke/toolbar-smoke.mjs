// Real Chromium test of the 1.2.0 toolbar: toggle-to-save tools, button
// states, popup routing, navigation, failures and the stop race.
//
//   PLAYWRIGHT_DIR=/path/to/node_modules/playwright node tests/smoke/toolbar-smoke.mjs
//
// Limits, stated in the report as well:
//  - headless Chromium cannot capture a tab, so the tab picture is a
//    synthetic stream (as in smoke.mjs). Screenshot files, sizes and the
//    hide/restore of the toolbar are real; the pixels are synthetic.
//  - the test cannot click the toolbar button (that grants activeTab) or
//    press browser shortcuts. Shortcuts are checked as registered commands;
//    the popup path and the message path they share are exercised for real.
//  - variant A gets host_permissions so the overlay can be injected without the
//    click; variant B has none and shows what a user sees without access.
// Results go to test-output/toolbar-results.json.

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

// =========================================================== variant A
const A = makeExt("extA", true);
const h = await launch(A, "a");
const pageErrors = [];
h.ctx.on("page", (p) => { p.on("pageerror", (e) => { if (p.url().startsWith("chrome-extension://")) pageErrors.push(e.message); }); });
try {
  const cmds = (await h.ctrl.evaluate(() => chrome.commands.getAll())).filter((c) => c.name !== "_execute_action");
  check("seven commands are registered", cmds.length === 7, cmds.map((c) => c.name).join());
  const keyed = cmds.filter((c) => c.shortcut);
  results.info.shortcuts = cmds.map((c) => [c.name, c.shortcut || "unassigned"]);
  check("tool commands carry the suggested Ctrl+Shift+1..4", ["toggle-draw", "tool-arrow", "tool-circle", "tool-highlight"].every((n, i) => (cmds.find((c) => c.name === n)?.shortcut || "").replace(/\s/g, "").includes(`Shift+${i + 1}`)), JSON.stringify(results.info.shortcuts));
  check("no command is forced onto another extension", keyed.length <= 4);

  await h.ctrl.evaluate(() => chrome.storage.local.set({ options: { mic: false, captureErrors: false, keepQuery: false, keepHash: false } }));
  const page = await h.ctx.newPage();
  await page.goto(`${BASE}/a.html`);
  await page.bringToFront();
  const tabId = await h.tabId();
  const start = await h.send("start", { tabId });
  check("recording starts with toolbar on the recorded page", start?.ok && start.overlay === true, JSON.stringify(start));
  const sid = start.sessionId;
  check("toolbar visible at start with recording state and marker count", await page.locator(".bar").isVisible() && (await page.locator(".count").textContent()) === "#0" && await page.locator(".dot").isVisible());
  for (const t of ["pen", "arrow", "circle", "highlight"]) check(`toolbar has ${t} button, off at start`, (await page.locator(`button[data-tool="${t}"]`).getAttribute("aria-pressed")) === "false");

  const drag = async (x1, y1, x2, y2) => { await page.mouse.move(x1, y1); await page.mouse.down(); await page.mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 4 }); await page.mouse.move(x2, y2, { steps: 4 }); await page.mouse.up(); };
  const pressed = () => page.locator('button[data-tool][aria-pressed="true"]').count();
  const status = () => h.send("status");

  // ------------------------------------------------ every tool, toggle to save
  let n = 0;
  for (const t of ["pen", "arrow", "circle", "highlight"]) {
    const sel = `button[data-tool="${t}"]`;
    await page.locator(sel).click();
    const on = (await page.locator(sel).getAttribute("aria-pressed")) === "true" && (await bg(page, sel)) === RED;
    check(`${t}: first click turns the button red`, on, await bg(page, sel));
    check(`${t}: only one tool active`, (await pressed()) === 1);
    await page.evaluate(() => { window.__clicks = 0; });
    const bb = await page.locator("#btn").boundingBox();
    await page.mouse.click(bb.x + 10, bb.y + 10);
    if (t === "pen") await page.locator('button[data-a="undo"]').click(); // a click draws a dot with the pen
    check(`${t}: page input blocked while drawing`, (await page.evaluate(() => window.__clicks)) === 0 && (await page.locator("canvas").evaluate((c) => getComputedStyle(c).pointerEvents)) === "auto");
    await drag(150, 300 + n * 20, 350, 420 + n * 20);
    await sleep(400);
    check(`${t}: nothing saved until the second click`, (await markersOf(h, sid)).length === n);
    await page.locator(sel).click();
    await page.locator(".toast").filter({ hasText: `Marker #${n + 1} saved` }).waitFor({ timeout: 5000 }).catch(() => {});
    n++;
    const ms = await markersOf(h, sid);
    const m = ms[ms.length - 1];
    check(`${t}: second click saves marker #${n} with clean and annotated screenshots`, ms.length === n && m?.id === n && m.annotation_count === 1 && m.clean && m.annotated, JSON.stringify(m));
    const [cs, as] = [await h.fileSize(sid, m.clean), await h.fileSize(sid, m.annotated)];
    check(`${t}: screenshots exist and the annotated one differs`, cs > 500 && as > 500 && cs !== as, `${cs}/${as}`);
    const evs = await h.events(sid);
    const lastAdd = evs.filter((e) => e.type === "annotation_add").pop();
    check(`${t}: marker time follows the drawing, same event metadata`, m.t >= lastAdd.t && lastAdd.shape.kind === t && m.page?.viewport?.width === 1000, `${lastAdd.t}<=${m.t}`);
    check(`${t}: button back to normal, tool off, drawing cleared`, (await pressed()) === 0 && (await bg(page, sel)) !== RED
      && (await page.locator("canvas").evaluate((c) => getComputedStyle(c).pointerEvents)) === "none" && (await status()).pending === false);
    check(`${t}: toolbar shows count #${n}`, (await page.locator(".count").textContent()) === `#${n}`);
    await page.evaluate(() => { window.__clicks = 0; });
    await page.locator("#btn").click();
    check(`${t}: normal page input restored`, (await page.evaluate(() => window.__clicks)) === 1);
  }

  // ----------------------------------------------------- empty and switching
  await page.locator('button[data-tool="arrow"]').click();
  await page.locator('button[data-tool="arrow"]').click();
  await sleep(300);
  check("empty drawing: second click makes no marker", (await markersOf(h, sid)).length === n && (await pressed()) === 0);
  await page.locator('button[data-tool="pen"]').click();
  await page.locator('button[data-tool="circle"]').click();
  check("empty drawing: switching tool makes no marker", (await markersOf(h, sid)).length === n && (await pressed()) === 1);
  await drag(200, 300, 330, 400);
  await page.locator('button[data-tool="highlight"]').click();
  await page.locator(".toast").filter({ hasText: `Marker #${n + 1} saved` }).waitFor({ timeout: 5000 }).catch(() => {});
  n++;
  const afterSwitch = await markersOf(h, sid);
  check("switching tools saves a non-empty drawing, then activates the next", afterSwitch.length === n && (await pressed()) === 1
    && (await page.locator('button[data-tool="highlight"]').getAttribute("aria-pressed")) === "true" && afterSwitch[n - 1].annotation_count === 1);

  // ------------------------------------------------------- undo, clear, Esc
  await drag(200, 300, 330, 400); await drag(400, 300, 500, 400);
  await page.locator('button[data-a="undo"]').click();
  await page.locator('button[data-a="clear"]').click();
  check("undo and clear work while drawing, tool stays on", (await status()).pending === false && (await pressed()) === 1);
  await drag(200, 300, 330, 400);
  await page.keyboard.press("Escape");
  check("Esc never discards a drawing", (await status()).pending === true && (await pressed()) === 1);
  await page.locator('button[data-a="clear"]').click();
  await page.keyboard.press("Escape");
  check("Esc leaves an empty tool", (await pressed()) === 0);

  // ---------------------------------------------- popup and shortcut path
  const r1 = await h.send("toggle-tool", { tool: "circle" });
  check("popup/shortcut path: toggle-tool activates the same tool", r1?.ok && r1.tool === "circle" && (await page.locator('button[data-tool="circle"]').getAttribute("aria-pressed")) === "true", JSON.stringify(r1));
  check("status reports the active tool", (await status()).tool === "circle");
  await drag(200, 300, 330, 400);
  const mk = await h.send("mark");
  n++;
  check("Mark while a tool is on saves the drawing as the marker and clears it", mk?.ok && mk.id === n && (await pressed()) === 0 && (await status()).pending === false, JSON.stringify(mk));
  const popup = await h.ctx.newPage();
  await popup.goto(`chrome-extension://${A.id}/popup.html`);
  await popup.locator("#active").waitFor({ state: "visible" });
  check("popup shows tools and the shortcut list", (await popup.locator("[data-tool]").count()) === 4 && (await popup.locator("#shortcut-list li").count()) === 7);
  check("popup reports unassigned shortcuts honestly", (await popup.locator("#shortcut-note").textContent()).length > 0);
  await popup.locator("#tool-arrow").click();
  await sleep(500);
  check("popup tool button turns on the page tool", (await page.locator('button[data-tool="arrow"]').getAttribute("aria-pressed")) === "true");
  const popupB = await h.ctx.newPage(); // the popup closes itself after a tool click, as in Chrome
  await popupB.goto(`chrome-extension://${A.id}/popup.html`); await popupB.locator("#active").waitFor({ state: "visible" });
  check("popup shows the tool as pressed", (await popupB.locator("#tool-arrow").getAttribute("aria-pressed")) === "true");
  await drag(200, 300, 330, 400);
  await popupB.locator("#tool-arrow").click();
  await page.locator(".toast").filter({ hasText: `Marker #${n + 1} saved` }).waitFor({ timeout: 5000 }).catch(() => {});
  n++;
  check("popup second click saves the marker", (await markersOf(h, sid)).length === n && (await pressed()) === 0);

  // ------------------------------------------------- duplicate prevention
  const dup = await h.ctrl.evaluate(() => Promise.all([1, 2, 3].map(() => chrome.runtime.sendMessage({ to: "background", cmd: "mark" }))));
  await sleep(500);
  const okCount = dup.filter((r) => r.ok).length;
  n += okCount;
  check("simultaneous Mark requests save exactly one marker", okCount === 1 && (await markersOf(h, sid)).length === n, JSON.stringify(dup.map((r) => r.ok)));
  const ids = (await markersOf(h, sid)).map((m) => m.id);
  check("marker numbers are consecutive, no duplicates", ids.join() === Array.from({ length: n }, (_, i) => i + 1).join(), ids.join());

  // ------------------------------------------------------ failed commit, retry
  await page.locator('button[data-tool="pen"]').click();
  await drag(200, 300, 330, 400);
  await h.ctrl.evaluate(() => chrome.runtime.sendMessage({ to: "offscreen-test", fail: true }));
  await page.locator('button[data-tool="pen"]').click();
  await page.locator(".toast button", { hasText: "Retry" }).waitFor({ timeout: 8000 });
  const failToast = await page.locator(".toast").textContent();
  check("failed save: no marker, no 'saved' note, actionable retry", (await markersOf(h, sid)).length === n && !/Marker #\d+ saved/.test(failToast) && /not saved/i.test(failToast), failToast);
  check("failed save: drawing and tool are kept", (await status()).pending === true && (await pressed()) === 1);
  await h.ctrl.evaluate(() => chrome.runtime.sendMessage({ to: "offscreen-test", fail: false }));
  await page.locator(".toast button", { hasText: "Retry" }).click();
  await page.locator(".toast").filter({ hasText: `Marker #${n + 1} saved` }).waitFor({ timeout: 5000 }).catch(() => {});
  n++;
  const retried = await markersOf(h, sid);
  check("retry saves the same drawing once, with the next number", retried.length === n && retried[n - 1].id === n && retried[n - 1].annotation_count === 1 && (await pressed()) === 0);

  // ------------------------------------------------------------- pause
  await page.locator('button[data-a="pause"]').click();
  await sleep(400);
  check("Pause turns red and offers Resume", (await bg(page, 'button[data-a="pause"]')) === RED && (await page.locator('button[data-a="pause"]').textContent()) === "Resume");
  const paused = await h.send("mark");
  check("marker refused while paused", !paused.ok);
  await page.locator('button[data-a="pause"]').click();
  await sleep(400);
  check("Resume returns the normal colour", (await bg(page, 'button[data-a="pause"]')) !== RED && (await page.locator('button[data-a="pause"]').textContent()) === "Pause");

  // ---------------------------------------------------------- navigation
  await page.locator('button[data-tool="pen"]').click();
  await drag(200, 300, 330, 400);
  await page.locator("#spa").click({ force: true }).catch(() => {});
  await page.evaluate(() => history.pushState({}, "", "/spa/route")).catch(() => {});
  await sleep(800);
  check("single-page navigation keeps one toolbar and the drawing", (await page.locator("[data-auditor-overlay]").count()) === 1 && (await status()).pending === true);
  await page.locator('button[data-a="clear"]').click(); await page.locator('button[data-tool="pen"]').click();
  await page.evaluate(() => document.querySelector("[data-auditor-overlay]").remove());
  await sleep(500);
  check("toolbar removed by the page is put back", (await page.locator("[data-auditor-overlay]").count()) === 1 && await page.locator(".bar").isVisible());
  await page.locator("#next").click();
  await page.waitForURL(/b\.html/);
  await sleep(1500);
  check("toolbar returns after a full navigation", await page.locator(".bar").isVisible().catch(() => false) && (await page.locator("[data-auditor-overlay]").count()) === 1);
  check("toolbar count survives navigation", (await page.locator(".count").textContent()) === `#${n}`, await page.locator(".count").textContent());

  // -------------------------------------- missing toolbar: diagnose and restore
  const tabFor = await h.tabId();
  await h.ctrl.evaluate((t) => chrome.tabs.sendMessage(t, { to: "content", cmd: "teardown" }), tabFor);
  await sleep(300);
  const st0 = await status();
  check("status notices a missing toolbar", st0.active && st0.overlayAlive === false, JSON.stringify({ a: st0.overlayAlive }));
  const popup2 = await h.ctx.newPage();
  await popup2.goto(`chrome-extension://${A.id}/popup.html`);
  await popup2.locator("#overlay-warn").waitFor({ state: "visible", timeout: 5000 });
  await popup2.locator("#restore").click();
  await page.locator(".bar").waitFor({ state: "visible", timeout: 5000 });
  check("popup explains and restores a missing toolbar", await page.locator(".bar").isVisible() && (await popup2.locator("#overlay-why").textContent()).length > 10);
  check("restore does not duplicate the toolbar", (await page.locator("[data-auditor-overlay]").count()) === 1);

  // ------------------------------------------- stop race keeps the drawing
  await page.locator('button[data-tool="highlight"]').click();
  await page.keyboard.type("SECRET-TYPED-TEXT");
  await drag(200, 300, 330, 400);
  const before = (await markersOf(h, sid)).length;
  const [stopRes, markRes] = await Promise.all([h.send("stop"), h.send("mark").catch(() => ({ ok: false }))]);
  await sleep(1500);
  const finalMarkers = await markersOf(h, sid);
  check("Stop saves the unfinished drawing before ending", stopRes?.ok && stopRes.stopped && finalMarkers.length >= before + 1 && finalMarkers.some((m) => m.annotation_count === 1 && m.id === finalMarkers.length), JSON.stringify({ before, after: finalMarkers.length, mark: markRes.ok }));
  const ses = await h.ctrl.evaluate(async (s) => (await import(chrome.runtime.getURL("lib/db.js"))).getSession(s), sid);
  check("session stopped and marker count matches", ses.state === "stopped" && ses.marker_count === finalMarkers.length, `${ses.state} ${ses.marker_count}/${finalMarkers.length}`);
  check("no duplicate marker numbers after the race", new Set(finalMarkers.map((m) => m.id)).size === finalMarkers.length);
  const dump = JSON.stringify(await h.events(sid));
  check("typed keys and text are not recorded", !/SECRET-TYPED|SECRET/.test(dump) && !(await h.events(sid)).some((e) => e.type === "key" || e.type === "keydown"));
  check("toolbar gone after stop", (await page.locator("[data-auditor-overlay]").count()) === 0);
  check("recorder closed and badge cleared", (await h.ctrl.evaluate(() => chrome.action.getBadgeText({}))) === "");

  // hide/restore around capture, with a fresh recording
  const p2 = await h.ctx.newPage();
  await p2.goto(`${BASE}/a.html`); await p2.bringToFront();
  const s2 = await h.send("start", { tabId: await h.tabId() });
  await p2.evaluate(() => { window.__vis = []; const el = document.querySelector("[data-auditor-overlay]"); new MutationObserver(() => window.__vis.push(el.style.visibility || "visible")).observe(el, { attributes: true, attributeFilter: ["style"] }); });
  await h.send("mark");
  await sleep(400);
  const vis = await p2.evaluate(() => window.__vis);
  check("toolbar is hidden for the capture and restored after", vis.includes("hidden") && vis[vis.length - 1] === "visible", vis.join());
  await h.send("stop");
} catch (e) {
  check("toolbar test ran to the end", false, e.stack || e.message);
}
check("no errors in extension pages (variant A)", pageErrors.length === 0, pageErrors.join(" | "));
await h.ctx.close();

// =========================================================== variant B
const B = makeExt("extB", false);
const hb = await launch(B, "b");
try {
  await hb.ctrl.evaluate(() => chrome.storage.local.set({ options: { mic: false } }));
  const page = await hb.ctx.newPage();
  await page.goto(`${BASE}/a.html`); await page.bringToFront();
  const tabId = await hb.tabId();
  const start = await hb.send("start", { tabId });
  results.info.no_access_start = start;
  check("without site access: recording starts, no toolbar, reason given", start?.ok && start.overlay === false && start.overlayWhy === "permission", JSON.stringify(start));
  check("without site access: nothing is injected", (await page.locator("[data-auditor-overlay]").count()) === 0);
  const popup = await hb.ctx.newPage();
  await popup.goto(`chrome-extension://${B.id}/popup.html`);
  await popup.locator("#overlay-warn").waitFor({ state: "visible", timeout: 5000 });
  check("popup says what to do and offers Show toolbar and per-site allow", await popup.locator("#restore").isVisible() && await popup.locator("#allow-site").isVisible() && (await popup.locator("#overlay-why").textContent()).length > 10);
  const t = await hb.send("toggle-tool", { tool: "pen" });
  check("drawing without a toolbar gives a clear error", !t.ok && /toolbar/i.test(t.error || ""), t.error);
  const m = await hb.send("mark");
  check("Mark and Stop still work from the popup path", m?.ok && m.saved === true, JSON.stringify(m));
  const stop = await hb.send("stop");
  check("stop works without a toolbar", stop?.ok && stop.stopped);
  const mf = JSON.parse(readFileSync(join(B.dir, "manifest.json"), "utf8"));
  check("no host access is granted at install", mf.host_permissions === undefined && mf.optional_host_permissions.length === 2);
} catch (e) {
  check("variant B ran to the end", false, e.stack || e.message);
}
await hb.ctx.close();
server.close();
results.info.tab_capture = "simulated: synthetic stream replaces tab video (headless cannot capture tabs)";
results.info.keyboard = "browser shortcuts were not pressed (headless); commands checked by registration, the shared message path is exercised";
results.passed = results.checks.filter((c) => c.ok).length;
results.failed = failed;
writeFileSync(join(OUT, "toolbar-results.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify({ passed: results.passed, failed, total: results.checks.length }));
process.exit(failed ? 1 : 0);
