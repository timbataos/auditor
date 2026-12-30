import { timecode } from "./lib/clock.js";
import { listSessions } from "./lib/db.js";
import { consentOk } from "./lib/transcribe.js";

const $ = (id) => document.getElementById(id);
const msgEl = $("msg");

function send(cmd, extra = {}) {
  return chrome.runtime.sendMessage({ to: "background", cmd, ...extra });
}
function show(text) { msgEl.textContent = text || ""; }

async function micPermission() {
  try { return (await navigator.permissions.query({ name: "microphone" })).state; } catch (_) { return "unknown"; }
}

async function loadOptions() {
  const { options = {} } = await chrome.storage.local.get("options");
  $("opt-mic").checked = options.mic !== false;
  $("opt-query").checked = Boolean(options.keepQuery);
  $("opt-errors").checked = Boolean(options.captureErrors);
  await refreshMic();
}
async function saveOptions() {
  const q = $("opt-query").checked;
  await chrome.storage.local.set({ options: {
    mic: $("opt-mic").checked, keepQuery: q, keepHash: q, captureErrors: $("opt-errors").checked } });
  await refreshMic();
}
async function refreshMic() {
  const state = await micPermission();
  const wanted = $("opt-mic").checked;
  $("mic-state").textContent = !wanted ? "" : state === "granted" ? "(allowed)" : state === "denied" ? "(blocked in Chrome settings)" : "(not allowed yet)";
  $("mic-help").classList.toggle("hidden", !wanted || state === "granted");
}
for (const id of ["opt-mic", "opt-query", "opt-errors"]) $(id).addEventListener("change", saveOptions);
$("allow-mic").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") }));

let timer = null;
function render(st) {
  $("idle").classList.toggle("hidden", st.active);
  $("active").classList.toggle("hidden", !st.active);
  clearInterval(timer);
  if (!st.active) return;
  const paused = st.state === "paused";
  $("state-label").textContent = paused ? "❚❚ Paused" : "● Recording";
  $("state-label").className = paused ? "warn" : "err";
  $("pause").textContent = paused ? "Resume" : "Pause";
  $("pause").classList.toggle("on", paused);
  $("mark").disabled = paused;
  for (const b of document.querySelectorAll("[data-tool]")) b.setAttribute("aria-pressed", String(b.dataset.tool === st.tool));
  $("active-info").textContent = `${st.markers || 0} markers · session ${st.sessionId}`;
  $("health-warn").textContent = st.warning || "";
  const missing = st.overlay === false || st.overlayAlive === false;
  $("overlay-warn").classList.toggle("hidden", !missing);
  if (missing) {
    $("overlay-why").textContent = st.overlayWhy === "restricted"
      ? "Chrome does not allow the toolbar on this kind of page. Use these buttons and the shortcuts."
      : "The toolbar is not on the page. This popup was opened on the recorded tab, so Chrome may allow it now.";
    $("allow-site").classList.toggle("hidden", st.overlayWhy === "restricted");
  }
  const t0 = st.t || 0;
  const at = performance.now();
  const tick = () => { $("time").textContent = timecode(paused ? t0 : t0 + (performance.now() - at) / 1000); };
  tick();
  if (!paused) timer = setInterval(tick, 250);
}

let autoRestored = false;
async function refresh() {
  let st = await send("status");
  // Opening the popup renews Chrome's access to this tab: bring the toolbar back if it is missing.
  if (st?.active && !autoRestored && (st.overlay === false || st.overlayAlive === false) && st.overlayWhy !== "restricted") {
    autoRestored = true;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === st.tabId) { await send("restore-overlay"); st = await send("status"); }
  }
  render(st || { active: false });
  if (st?.interrupted) $("interrupted").classList.remove("hidden");
  else {
    const sessions = await listSessions().catch(() => []);
    const stale = sessions.some((s) => (s.state === "recording" || s.state === "paused") && s.id !== st?.sessionId);
    $("interrupted").classList.toggle("hidden", !stale);
  }
}

async function act(cmd, extra) {
  show("");
  const res = await send(cmd, extra);
  if (!res?.ok) show(res?.error || "Something went wrong.");
  await refresh();
  return res;
}

$("start").addEventListener("click", async () => {
  $("start").disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) throw new Error("No tab to record.");
    if ($("opt-mic").checked && (await micPermission()) !== "granted") {
      show("Microphone is not allowed yet, so only the tab will be recorded.");
    }
    const res = await send("start", { tabId: tab.id, options: { mic: $("opt-mic").checked } });
    if (!res?.ok) {
      const m = String(res?.error || "");
      show(/Chrome pages|cannot be captured|invoked/i.test(m)
        ? "Chrome does not allow recording this page. Open a normal web page and try again."
        : m || "Could not start.");
    } else if (!res.overlay) {
      show("Recording. Chrome does not allow the toolbar on this page; use these buttons or the shortcuts.");
    } else if (res.warning) {
      show(res.warning);
    } else {
      window.close();
    }
  } catch (e) {
    show(e.message);
  } finally {
    $("start").disabled = false;
    await refresh();
  }
});
$("mark").addEventListener("click", () => act("mark"));
for (const b of document.querySelectorAll("[data-tool]")) {
  b.addEventListener("click", async () => {
    const res = await act("toggle-tool", { tool: b.dataset.tool });
    if (res?.ok) window.close();
  });
}
$("allow-site").addEventListener("click", async () => {
  // Explicit opt-in for one site only; Chrome shows its own permission prompt.
  const st = await send("status");
  try {
    const tab = await chrome.tabs.get(st.tabId);
    const origin = new URL(tab.url).origin;
    if (!/^https?:/.test(origin)) throw new Error("This page cannot be allowed.");
    const ok = await chrome.permissions.request({ origins: [`${origin}/*`] });
    show(ok ? `Allowed on ${new URL(origin).host}. Removing it: chrome://extensions > Auditor > Site access.` : "Not allowed.");
    if (ok) await send("restore-overlay");
  } catch (e) { show(e.message); }
  await refresh();
});
$("pause").addEventListener("click", () => act("pause-toggle"));
$("stop").addEventListener("click", async () => {
  const res = await act("stop");
  if (res?.ok && res.sessionId) chrome.tabs.create({ url: chrome.runtime.getURL(`review.html#${res.sessionId}`) });
});
$("restore").addEventListener("click", () => act("restore-overlay"));
$("sessions").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("review.html") }));
$("shortcuts").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));

// Chrome leaves a suggested shortcut unassigned when another program or
// extension uses it, and says nothing. Show which ones work.
const SUGGEST = { "toggle-draw": "Ctrl+Shift+1", "tool-arrow": "Ctrl+Shift+2", "tool-circle": "Ctrl+Shift+3", "tool-highlight": "Ctrl+Shift+4" };
async function showShortcuts() {
  let cmds = [];
  try { cmds = (await chrome.commands.getAll()).filter((c) => c.name !== "_execute_action"); } catch (_) { return; }
  const list = $("shortcut-list");
  list.textContent = "";
  let unset = 0;
  for (const c of cmds) {
    const li = document.createElement("li");
    li.textContent = `${c.description}: ${c.shortcut || "not set"}`;
    if (!c.shortcut) { unset++; if (SUGGEST[c.name]) li.textContent += ` (try ${SUGGEST[c.name]})`; }
    list.appendChild(li);
  }
  $("shortcut-note").textContent = unset
    ? `${unset} shortcut${unset > 1 ? "s are" : " is"} not set. Use Shortcuts below to assign them.`
    : "All shortcuts are set. They work while Chrome has focus.";
  $("shortcut-box").classList.toggle("hidden", !cmds.length);
}
showShortcuts();

chrome.storage.local.get("transcribe").then(({ transcribe }) => {
  if (consentOk(transcribe)) $("privacy-note").textContent = `Microphone audio is sent to ${new URL(transcribe.endpoint).host} for transcription${transcribe.auto ? " when you stop" : ""}.`;
});
loadOptions();
refresh();
