// Service worker: starts and stops recordings on the user's request, routes
// commands between popup, page overlay and offscreen recorder, and stops
// safely when the tab closes or capture is lost. Its state lives in
// chrome.storage.session, because Chrome may restart the worker at any time.

import { newSessionId } from "./lib/events.js";
import * as db from "./lib/db.js";
import { createRunner } from "./lib/tx-runner.js";
import { DEFAULTS as TX_DEFAULTS, TranscribeClient, TxError, consentOk, cspAllows, parseEndpoint } from "./lib/transcribe.js";

const OFFSCREEN = "offscreen.html";
const CONTENT_FILES = ["lib/draw.js", "lib/page-info.js", "content.js"];
const DEFAULT_OPTIONS = { mic: true, keepQuery: false, keepHash: false, captureErrors: false };

// ---------------------------------------------------------- transcription
export async function getTxSettings() {
  const { transcribe } = await chrome.storage.local.get("transcribe");
  return { ...TX_DEFAULTS, ...(transcribe || {}) };
}

const txRunner = createRunner({
  db,
  getSettings: getTxSettings,
  fetchFn: (...a) => fetch(...a),
  isLive: async (id) => (await getState())?.sessionId === id,
  // An extension API call on every update keeps the worker awake while a job runs.
  onChange: () => { chrome.storage.session.set({ txTick: Date.now() }).catch(() => {}); },
});

chrome.storage.onChanged.addListener(async (ch, area) => {
  if (area === "local" && ch.transcribe && !consentOk(await getTxSettings())) txRunner.abortAll();
});

// Start transcription after a recording ends, only if the user turned it on and agreed.
async function autoTranscribe(sessionId) {
  try {
    const settings = await getTxSettings();
    if (settings.auto && consentOk(settings)) await txRunner.start(sessionId, { auto: true });
  } catch (_) { /* no audio, or not allowed: nothing to do */ }
}

async function txTest(msg) {
  const p = parseEndpoint(msg.endpoint || "");
  if (!p.ok) throw new TxError("bad_endpoint", p.error, false);
  if (!cspAllows(chrome.runtime.getManifest().content_security_policy.extension_pages, p.origin)) {
    throw new TxError("csp", `This extension build may only connect to the addresses in its manifest. Add ${p.origin} to connect-src in manifest.json (or rebuild with AUDITOR_TX_CONNECT) and reload the extension.`, false);
  }
  const client = new TranscribeClient({ endpoint: msg.endpoint, token: msg.token || "", clientId: msg.clientId || "" });
  const h = await client.health();
  return { model: h.model, device: h.device, languages: h.languages, limits: h.limits, origin: p.origin };
}

// ------------------------------------------------------------------ state
async function getState() {
  return (await chrome.storage.session.get("active")).active || null;
}
async function setState(active) {
  if (active) await chrome.storage.session.set({ active });
  else await chrome.storage.session.remove("active");
  await updateBadge(active);
}
export async function getOptions() {
  const { options } = await chrome.storage.local.get("options");
  return { ...DEFAULT_OPTIONS, ...(options || {}) };
}

// Change fields of the current recording's state. Re-reads first and does
// nothing if that recording has ended meanwhile, so a slow action can never
// bring back a stopped recording or undo a pause.
async function patchState(sessionId, patch) {
  const cur = await getState();
  if (!cur || cur.sessionId !== sessionId) return null;
  const next = { ...cur, ...patch };
  await setState(next);
  return next;
}

async function updateBadge(active) {
  if (!active) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }
  const paused = active.state === "paused";
  await chrome.action.setBadgeBackgroundColor({ color: paused ? "#8a6d00" : "#c4002f" });
  await chrome.action.setBadgeText({ text: paused ? "II" : active.overlay === false ? "REC!" : "REC" });
  await chrome.action.setTitle({ title: paused ? "Auditor: paused" : "Auditor: recording this tab" });
}

// -------------------------------------------------------------- offscreen
async function hasOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return ctx.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN,
    reasons: ["USER_MEDIA"],
    justification: "Record the tab picture and the microphone the user chose to record.",
  });
  // The document's module script may not be listening yet; wait until it answers.
  for (let i = 0; i < 50; i++) {
    try {
      const r = await chrome.runtime.sendMessage({ to: "offscreen", cmd: "status" });
      if (r && r.ok) return;
    } catch (_) { /* not ready */ }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("The recorder did not start.");
}

async function toOffscreen(cmd, extra = {}) {
  const res = await chrome.runtime.sendMessage({ to: "offscreen", cmd, ...extra });
  if (!res || !res.ok) throw new Error(res?.error || "recorder did not answer");
  return res;
}

// ---------------------------------------------------------------- overlay
// Why the toolbar could not be placed, in words the popup can act on.
export function classifyInjectError(message, url) {
  const m = String(message || "");
  if (/^(chrome|edge|about|devtools|view-source|chrome-extension):/i.test(url || "")
      || /chrome\.google\.com\/webstore|chromewebstore\.google\.com/i.test(url || "")
      || /gallery|chrome:\/\/|extensions gallery/i.test(m)) return "restricted";
  if (/cannot access|permission|activeTab|host/i.test(m)) return "permission";
  return "error";
}

// Place the toolbar. Returns { ok, why }. A loading page or a navigation in
// progress can refuse the first try, so retry a few times before reporting.
async function injectOverlay(tabId) {
  let last = null;
  let url = "";
  try { url = (await chrome.tabs.get(tabId)).url || ""; } catch (_) { /* tab gone */ }
  for (let i = 0; i < 3; i++) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
      last = null;
      break;
    } catch (e) {
      last = e;
      if (classifyInjectError(e?.message, url) !== "error" && i >= 1) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (last) return { ok: false, why: classifyInjectError(last.message, url) };
  // Page-world error listener only when the user opted in.
  if ((await getOptions()).captureErrors) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["errors-main.js"], world: "MAIN" }).catch(() => {});
  }
  return { ok: true, why: null };
}

async function toTab(tabId, msg, timeoutMs = 1500) {
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, { to: "content", ...msg }),
      new Promise((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
    ]);
  } catch (_) {
    return undefined;
  }
}

async function pushState(active) {
  if (!active) return;
  let t = 0;
  try { t = (await toOffscreen("status")).t || 0; } catch (_) { /* recorder gone */ }
  const options = await getOptions();
  await toTab(active.tabId, { cmd: "state", state: active.state, t, markers: active.markers || 0, health: active.health || null,
                              barPos: active.barPos || null, collapsed: Boolean(active.collapsed),
                              options: { keepQuery: options.keepQuery, keepHash: options.keepHash,
                                         captureErrors: options.captureErrors } });
}

// What the user must know about the recording right now, or null.
export function healthWarning(h) {
  if (h?.storage === "failing") return "Saving is failing. Free disk space, then Stop and export what was saved.";
  if (h?.mic === "error") return "The microphone did not start: your voice is NOT being recorded.";
  if (h?.mic === "lost") return "The microphone stopped: your voice is no longer being recorded.";
  if (h?.mic === "silent") return "No sound from the microphone for a while. Check that it is not muted.";
  return null;
}

async function onHealth(sessionId, h) {
  const before = (await getState())?.health;
  const next = await patchState(sessionId, { health: h });
  if (!next) return;
  await pushState(next);
  const warning = healthWarning(h);
  if (warning && warning !== healthWarning(before) && next.overlay) await toTab(next.tabId, { cmd: "flash", text: warning, error: true });
}

// ------------------------------------------------------------------ start
// Reserved before any await: a second Start must never reach the failure
// path below, which closes the recorder of the first one.
let starting = false;
async function start(tabId, opts = {}) {
  if (starting) throw new Error("A recording is already starting.");
  starting = true;
  try { return await startNow(tabId, opts); } finally { starting = false; }
}

async function startNow(tabId, opts) {
  if (await getState()) throw new Error("A recording is already running. Stop it first.");
  const options = { ...(await getOptions()), ...opts };
  const tab = await chrome.tabs.get(tabId);
  const inj = await injectOverlay(tabId);
  const overlay = inj.ok;
  const sessionId = newSessionId();
  let res;
  try {
    let page = null;
    if (overlay) page = await toTab(tabId, { cmd: "hello", options });
    // The popup or shortcut that sent us here is the user gesture Chrome needs.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    await ensureOffscreen();
    res = await toOffscreen("start", {
      streamId, sessionId, mic: Boolean(options.mic), appVersion: chrome.runtime.getManifest().version,
      viewport: page?.viewport || null, url: page?.url ?? null,
      options: { keepQuery: options.keepQuery, keepHash: options.keepHash, captureErrors: options.captureErrors },
    });
  } catch (e) {
    // Nothing is recording: remove the toolbar and the recorder page.
    if (overlay) await toTab(tabId, { cmd: "teardown" }, 800);
    if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => {});
    throw e;
  }
  const active = { sessionId, tabId, windowId: tab.windowId, state: "recording", markers: 0, overlay, overlayWhy: inj.why,
                   health: res.health || null, startedAt: Date.now() };
  await setState(active);
  if (!overlay) await toOffscreen("log", { event: { type: "overlay_unavailable", fields: {
    message: "Chrome does not allow the toolbar on this page. Use the popup or shortcuts." } } }).catch(() => {});
  await pushState(active);
  const warning = healthWarning(active.health);
  if (warning && overlay) await toTab(tabId, { cmd: "flash", text: warning, error: true });
  return { sessionId, overlay, overlayWhy: inj.why, mic: res.mic, settings: res.settings, warning };
}

// ------------------------------------------------------------- controls
async function pauseToggle() {
  const active = await getState();
  if (!active) return { active: false };
  // Pause first: the user may need it to keep something private out of the
  // video. An unfinished drawing is then saved from the picture taken when it
  // began, never from the screen as it is now.
  const res = await toOffscreen(active.state === "paused" ? "resume" : "pause");
  const next = await patchState(active.sessionId, { state: res.state });
  if (next) await pushState(next);
  if (next?.state === "paused") await rescueDraft("paused");
  return { state: res.state };
}

// One stop at a time: a second Stop (double click, shortcut plus button,
// tab closing while capture ends) waits for the first, so the recorder is
// never closed while it is still saving.
let stopping = null;
let closing = false;      // the recorder is being closed: no new markers
let inflightMark = null;  // the marker being saved, if any
function stop(reason, message) {
  if (!stopping) {
    stopping = (async () => {
      const active = await getState();
      if (!active) return { active: false };
      // Save an unfinished drawing first, and let a marker already in
      // progress finish. Then refuse new markers while the recorder closes.
      if (reason !== "tab_closed") {
        for (let attempt = 1; ; attempt++) {
          await inflightMark?.catch(() => {});
          const ping = active.overlay ? await toTab(active.tabId, { cmd: "ping" }, 800) : undefined;
          if (!ping?.alive || !ping.pending) break;
          const r = await toTab(active.tabId, { cmd: "commit-pending" }, 20000);
          if (r && r.ok !== false) break;
          // A Mark sent at the same moment is saving this drawing: wait for it.
          if (attempt < 5 && (inflightMark || /being saved/.test(r?.error || ""))) {
            await new Promise((res) => setTimeout(res, 200));
            continue;
          }
          // Never end the recording and lose the drawing: say why, keep recording.
          throw new Error(`Your drawing is not saved yet (${r?.error || "no answer"}). Fix that or press Clear, then Stop.`);
        }
        await inflightMark?.catch(() => {});
      }
      closing = true;
      let res = {};
      try { res = await toOffscreen("stop", { reason, message }); } catch (_) { /* recorder already gone */ }
      await finish(active);
      return { stopped: true, sessionId: active.sessionId, duration: res.duration };
    })().finally(() => { stopping = null; closing = false; });
  }
  return stopping;
}

async function finish(active) {
  await setState(null);
  if (active) autoTranscribe(active.sessionId);
  if (active) await toTab(active.tabId, { cmd: "teardown" }, 800);
  if (await hasOffscreen()) {
    try { await chrome.offscreen.closeDocument(); } catch (_) { /* already closed */ }
  }
}

// One marker at a time. A second request while one is being saved is
// refused, never queued, so a double click or shortcut plus button cannot
// make two markers from one drawing.
function mark(element) {
  if (inflightMark) return Promise.reject(new Error("A marker is already being saved."));
  inflightMark = markNow(element).finally(() => { inflightMark = null; });
  return inflightMark;
}

async function markNow(element) {
  const active = await getState();
  if (!active) throw new Error("Not recording.");
  if (closing) throw new Error("Recording is stopping.");
  if (active.state !== "recording") throw new Error("Recording is paused. Resume to place a marker.");
  const { id, t } = await toOffscreen("mark-begin");
  // Ask the overlay for drawings and page facts, and to hide itself so the
  // clean screenshot shows only the page.
  let prep;
  let res;
  let failure = null;
  try {
    prep = active.overlay ? await toTab(active.tabId, { cmd: "prepare-capture", element: element || null }, 4000) : undefined;
    // Without the toolbar's answer the clean picture may show it and the drawing would be missed: do not save.
    if (active.overlay && !prep?.hidden) throw new Error("The toolbar did not answer. Click the page, then try again.");
    res = await toOffscreen("mark-capture", {
      id, t, fresh: Boolean(prep?.hidden),
      shapes: prep?.shapes || [], page: prep?.page || null, element: prep?.element || element || null,
    });
    if (!res.saved) failure = new Error("The screenshot could not be saved.");
  } catch (e) {
    failure = e;
    await toOffscreen("mark-abort", { id }).catch(() => {});
  } finally {
    // Always un-hide: prepare-capture may have hidden the toolbar even if its answer timed out.
    // The saved note appears only when the recorder confirmed the marker.
    if (active.overlay) {
      await toTab(active.tabId, failure ? { cmd: "restore", error: true, retry: Boolean(prep?.shapes?.length), flash: `Marker not saved: ${failure.message}${prep?.shapes?.length ? " Your drawing is kept." : ""}` }
                       : { cmd: "restore", flash: `Marker #${id} saved`, committed: Boolean(prep?.shapes?.length), id });
    }
  }
  if (failure) throw failure;
  await patchState(active.sessionId, { markers: id });
  return res;
}

// Make the marker from the held copy of a drawing the page can no longer save.
async function rescueDraft(reason) {
  await inflightMark?.catch(() => {});
  const active = await getState();
  if (!active || closing) return { saved: false };
  let res;
  try { res = await toOffscreen("draft-save", { reason }); } catch (e) { return { saved: false, error: String(e.message || e) }; }
  if (res.saved) {
    const next = await patchState(active.sessionId, { markers: res.id });
    if (next?.overlay) {
      await pushState(next);
      // After a page change the new toolbar holds no drawing; after Pause this one does.
      await toTab(next.tabId, reason === "paused"
        ? { cmd: "restore", committed: true, id: res.id, flash: `Marker #${res.id} saved` }
        : { cmd: "flash", text: `The page changed: your drawing was saved as marker #${res.id}.` });
    }
  }
  return { saved: Boolean(res.saved), id: res.id };
}

async function logEvent(type, fields) {
  if (!(await getState())) return { logged: false };
  return toOffscreen("log", { event: { type, fields } });
}

// Draw, Arrow, Circle and Highlight share one path for the popup, the
// toolbar and the shortcuts. The overlay does the work; it can take a while
// when the second click saves a marker.
const TOOLS = new Set(["pen", "arrow", "circle", "highlight"]);
async function toggleTool(tool) {
  if (!TOOLS.has(tool)) throw new Error(`unknown tool ${tool}`);
  const active = await getState();
  if (!active) return { active: false };
  if (closing) throw new Error("Recording is stopping.");
  if (!active.overlay) throw new Error("Drawing needs the toolbar, which Chrome did not allow on this page. Click Show toolbar in the popup.");
  const res = await toTab(active.tabId, { cmd: "toggle-tool", tool }, 20000);
  if (!res) throw new Error("The toolbar did not answer. Click Show toolbar in the popup.");
  if (res.ok === false) throw new Error(res.error);
  return res;
}

async function status() {
  const active = await getState();
  if (!active) return { active: false };
  let rec = null;
  try { rec = await toOffscreen("status"); } catch (_) { /* gone */ }
  if (!rec || !rec.active) {
    // Recorder vanished (browser crash, extension reload): clear our state;
    // the review page offers recovery for the saved data.
    await setState(null);
    return { active: false, interrupted: active.sessionId };
  }
  const ping = active.overlay ? await toTab(active.tabId, { cmd: "ping" }, 800) : undefined;
  return { active: true, ...active, t: rec.t, state: rec.state, markers: rec.markers ?? active.markers,
           health: rec.health || active.health, warning: healthWarning(rec.health || active.health),
           overlayAlive: Boolean(ping?.alive), tool: ping?.tool || null, pending: Boolean(ping?.pending) };
}

// ------------------------------------------------------------- messages
const ANNOTATION_TYPES = new Set(["annotation_add", "annotation_undo", "annotation_clear", "draw_mode"]);
const FROM_PAGE = new Set(["mark", "pause-toggle", "stop", "toggle-draw", "toggle-tool", "annotation", "click", "browser_error", "hello-again",
  "draft-begin", "draft", "bar-prefs"]);

function isExtensionPage(sender) {
  // Content scripts report the web page's URL; our own pages report ours.
  return sender.id === chrome.runtime.id && typeof sender.url === "string"
    && sender.url.startsWith(chrome.runtime.getURL(""));
}

async function handleMessage(msg, sender) {
  const active = await getState();
  if (!isExtensionPage(sender)) {
    // Content script: only overlay commands, only from the recorded tab's top frame.
    if (!FROM_PAGE.has(msg.cmd) || !active || sender.tab?.id !== active.tabId || sender.frameId !== 0) return { ignored: true };
  }
  switch (msg.cmd) {
    case "start": return start(msg.tabId, msg.options || {});
    case "stop": return stop();
    case "pause-toggle": return pauseToggle();
    case "mark": return mark(msg.element);
    case "toggle-tool": return toggleTool(msg.tool);
    case "toggle-draw": return toggleTool("pen");
    case "status": return status();
    case "tx-start": return txRunner.start(msg.sessionId, { language: msg.language });
    case "tx-cancel": return txRunner.cancel(msg.sessionId);
    case "tx-apply": await txRunner.applyPending(msg.sessionId); return {};
    case "tx-discard": await txRunner.discardPending(msg.sessionId); return {};
    case "tx-restore": await txRunner.restorePrevious(msg.sessionId); return {};
    case "tx-resume": return { resumed: await txRunner.resumeAll() };
    case "tx-test": return txTest(msg);
    case "restore-overlay": {
      // The popup was opened on the recorded tab, which renews activeTab.
      if (!active) return { active: false };
      const inj = await injectOverlay(active.tabId);
      const next = await patchState(active.sessionId, { overlay: inj.ok, overlayWhy: inj.why });
      if (inj.ok && next) await pushState(next);
      return { overlay: inj.ok, overlayWhy: inj.why };
    }
    case "annotation":
      if (!ANNOTATION_TYPES.has(msg.type)) return { ignored: true };
      return logEvent(msg.type, msg.fields || {});
    case "click": {
      const t = msg.target;
      const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
      const target = t && typeof t === "object"
        ? { tag: str(t.tag, 20), label: str(t.label, 60), ...(t.name ? { name: str(t.name, 64) } : {}) } : null;
      return logEvent("click", { x: msg.x, y: msg.y, button: msg.button, ...(target ? { target } : {}) });
    }
    case "draft-begin": return active ? toOffscreen("draft-begin") : { held: false };
    case "draft": return active ? toOffscreen("draft", { shapes: msg.shapes || [], page: msg.page || null }) : { held: false };
    case "bar-prefs": {
      if (!active) return { active: false };
      const patch = {};
      if (Number.isFinite(msg.x) && Number.isFinite(msg.y)) patch.barPos = { x: Math.round(msg.x), y: Math.round(msg.y) };
      if (typeof msg.collapsed === "boolean") patch.collapsed = msg.collapsed;
      await patchState(active.sessionId, patch);
      return {};
    }
    case "browser_error": return logEvent("browser_error", msg.fields);
    case "hello-again": {
      await logEvent("navigation", { url: msg.url ?? null });
      const next = active.overlay === false ? await patchState(active.sessionId, { overlay: true, overlayWhy: null }) : active;
      if (next) await pushState(next);
      // A new copy of the toolbar means the old page, and any drawing on it, is gone.
      rescueDraft("page_changed").catch(() => {});
      return { ok: true };
    }
    default: throw new Error(`unknown command ${msg.cmd}`);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to !== "background") return false;
  if (msg.type === "recorder-stopped") {
    if (!isExtensionPage(sender)) return false;
    // Capture ended on its own (tab closed, permission removed, crash).
    getState().then((a) => (a && a.sessionId === msg.sessionId ? finish(a) : null)).catch(() => {});
    return false;
  }
  if (msg.type === "recorder-health") {
    if (isExtensionPage(sender)) onHealth(msg.sessionId, msg.health).catch(() => {});
    return false;
  }
  if (msg.type === "offscreen-ready") return false;
  handleMessage(msg, sender).then((r) => sendResponse({ ok: true, ...r }),
                                  (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});

// Shortcuts and popup buttons call the same functions as the toolbar.
const COMMAND_TOOLS = { "toggle-draw": "pen", "tool-arrow": "arrow", "tool-circle": "circle", "tool-highlight": "highlight" };
chrome.commands.onCommand.addListener(async (command) => {
  try {
    const active = await getState();
    if (!active) return;
    if (command === "mark") await mark();
    else if (COMMAND_TOOLS[command]) await toggleTool(COMMAND_TOOLS[command]);
    else if (command === "pause") await pauseToggle();
    else if (command === "stop") await stop();
  } catch (e) {
    const a = await getState();
    if (a?.overlay) await toTab(a.tabId, { cmd: "flash", text: String(e.message || e), error: true });
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const active = await getState();
  if (active && active.tabId === tabId) await stop("tab_closed", "The recorded tab was closed.");
});

// Same-tab navigation: the tab picture keeps recording; try to bring back
// the toolbar. activeTab access may end on navigation to another site, in
// which case the user clicks the extension icon to restore it.
// Pages that load normally fire "complete"; single-page apps such as Odoo
// change the address without a new document, so the toolbar stays. Either
// way, check that it is there. If Chrome refuses (activeTab ends when the
// tab moves to another site), the popup says what to do.
const checking = new Set();
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== "complete" && !info.url) return;
  const active = await getState();
  if (!active || active.tabId !== tabId || checking.has(tabId) || closing) return;
  checking.add(tabId);
  try {
    if (info.status !== "complete") {
      const ping = await toTab(tabId, { cmd: "ping" }, 600);
      if (ping?.alive) return;
    }
    const inj = await injectOverlay(tabId);
    if (!inj.ok) {
      if (active.overlay !== false) {
        await logEvent("navigation", { url: null });
        await logEvent("overlay_unavailable", { message: "Toolbar could not return after navigation." });
      }
      await patchState(active.sessionId, { overlay: false, overlayWhy: inj.why });
      await rescueDraft("page_changed");
    }
    // On success the new content script sends "hello-again" with its URL.
  } finally {
    checking.delete(tabId);
  }
});

txRunner.resumeAll().catch(() => {});
chrome.runtime.onStartup.addListener(() => setState(null));
chrome.runtime.onInstalled.addListener(() => setState(null));
