// Sessions page: transcription settings and the per-session transcribe panel.
// The token is read only to fill the (masked) field and to test a connection;
// it is never shown, logged or put in an export.

import * as db from "./lib/db.js";
import { LANGUAGES, DEFAULTS, ACTIVE_STATES, newClientId, parseEndpoint, cspAllows, consentOk } from "./lib/transcribe.js";

const $ = (id) => document.getElementById(id);
const send = (cmd, extra = {}) => chrome.runtime.sendMessage({ to: "background", cmd, ...extra });

async function load() {
  const { transcribe } = await chrome.storage.local.get("transcribe");
  return { ...DEFAULTS, ...(transcribe || {}) };
}
async function save(settings) {
  if (!settings.clientId) settings.clientId = newClientId();
  await chrome.storage.local.set({ transcribe: settings });
  return settings;
}

function fillLanguages(sel, value) {
  sel.replaceChildren(...LANGUAGES.map(([v, label]) => Object.assign(document.createElement("option"), { value: v, textContent: label, selected: v === value })));
}

export async function initSettings() {
  const st = await load();
  fillLanguages($("tx-default-lang"), st.language);
  $("tx-endpoint").value = st.endpoint;
  $("tx-token").value = st.token;
  $("tx-enabled").checked = st.enabled;
  $("tx-auto").checked = st.auto;
  const syncConsent = () => {
    const p = parseEndpoint($("tx-endpoint").value);
    const need = $("tx-enabled").checked && p.ok && st.consent?.endpoint !== p.origin;
    $("tx-consent-row").classList.toggle("hidden", !need);
    $("tx-consent-origin").textContent = p.ok ? p.origin : "";
  };
  for (const id of ["tx-endpoint", "tx-enabled"]) $(id).addEventListener("input", syncConsent);
  $("tx-local").addEventListener("click", () => {
    $("tx-endpoint").value = "http://127.0.0.1:18830";
    $("tx-endpoint").dispatchEvent(new Event("input"));
    $("tx-token").focus();
  });
  syncConsent();
  const status = (t, bad = false) => { $("tx-settings-status").textContent = t; $("tx-settings-status").className = bad ? "err" : "muted"; };

  $("tx-test").addEventListener("click", async () => {
    status("Testing…");
    const cur = await load();
    const r = await send("tx-test", { endpoint: $("tx-endpoint").value, token: $("tx-token").value.trim(), clientId: cur.clientId || (await save(cur)).clientId });
    if (r?.ok) status(`Connected. Model ${r.model} on ${r.device}; limit ${Math.round(r.limits.max_audio_seconds / 60)} min per recording.`);
    else status(r?.error || "No answer from the extension.", true);
  });

  $("tx-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const p = parseEndpoint($("tx-endpoint").value);
    const enabled = $("tx-enabled").checked;
    if ($("tx-endpoint").value.trim() && !p.ok) return status(p.error, true);
    if (p.ok && !cspAllows(chrome.runtime.getManifest().content_security_policy.extension_pages, p.origin)) {
      return status(`This build cannot connect to ${p.origin}. The public edition supports transcription on your own computer only. For a private company service, use a separately configured internal build.`, true);
    }
    const cur = await load();
    let consent = cur.consent;
    if (enabled && p.ok && consent?.endpoint !== p.origin) {
      if (!$("tx-consent").checked) return status("Tick the agreement box to allow sending audio to this address.", true);
      consent = { endpoint: p.origin, at: new Date().toISOString() };
    }
    if (!p.ok || consent?.endpoint !== p.origin) consent = null;
    const next = await save({ ...cur, enabled: enabled && Boolean(p.ok) && Boolean($("tx-token").value.trim()), endpoint: p.ok ? p.origin : "",
      token: $("tx-token").value.trim(), language: $("tx-default-lang").value, auto: $("tx-auto").checked, consent });
    $("tx-endpoint").value = next.endpoint;
    status(enabled && !next.enabled ? "Saved, but sending stays off: enter a valid address and token." : next.enabled ? "Saved. Microphone audio can now be sent to this service." : "Saved. Nothing will be sent.");
    Object.assign(st, next);
    syncConsent();
  });

  $("tx-forget").addEventListener("click", async () => {
    const cur = await load();
    await save({ ...cur, token: "", enabled: false, consent: null });
    $("tx-token").value = ""; $("tx-enabled").checked = false;
    syncConsent();
    status("Token removed. Nothing will be sent.");
  });
}

// ---------------------------------------------------------- per-session
const STATE_TEXT = {
  uploading: "Sending the microphone audio…", queued: "Waiting in the service queue…", running: "Transcribing…",
  done: "Transcript added.", done_empty: "No speech was found in the microphone audio. Nothing was changed.",
  done_kept: "Your transcript was kept.", cancelled: "Cancelled.", needs_decision: "",
};

let timer = null;
export function stopTxPolling() { clearInterval(timer); timer = null; }

/** hooks: {getSession(), onTranscriptChanged()} */
export async function initSessionPanel(session, hooks) {
  stopTxPolling();
  const st = await load();
  fillLanguages($("tx-lang"), session.transcription?.language || st.language);
  let wasActive = false;
  const render = async () => {
    const s = (await db.getSession(session.id)) || session;
    const t = s.transcription || null;
    const active = t && ACTIVE_STATES.includes(t.state);
    const hasAudio = Boolean(s.audio) && s.mic?.status !== "off";
    const allowed = consentOk(await load());
    $("tx-run").textContent = t?.state === "failed" ? "Retry" : s.transcript?.segments?.length ? "Transcribe again" : "Transcribe";
    $("tx-run").disabled = active || !allowed || !hasAudio;
    $("tx-lang").disabled = active;
    $("tx-cancel").classList.toggle("hidden", !active);
    $("tx-progress").classList.toggle("hidden", !active);
    $("tx-progress").value = Math.round((t?.progress || 0) * 100);
    $("tx-summary").textContent = !hasAudio ? "This session has no microphone audio to transcribe."
      : !allowed ? "Automatic transcription is off. Turn it on in “Automatic transcription” above, or use the other ways below."
      : "Audio goes to your configured transcription service. The included service removes its audio spool after decoding.";
    const msg = $("tx-state");
    msg.className = t?.state === "failed" ? "err" : "muted";
    msg.textContent = t?.state === "failed" ? `${t.error?.message || "Transcription failed."}${t.error?.retryable === false ? "" : " You can press Retry."}`
      : t?.state === "needs_decision" ? "" : (STATE_TEXT[t?.state] || "") + (active && t.progress ? ` ${Math.round(t.progress * 100)}%` : "")
        + (t?.state === "done" && t.detected_language ? ` Language: ${t.detected_language}.` : "")
        + (t?.dropped ? ` ${t.dropped} line(s) outside the recording were left out.` : "");
    const pending = t?.state === "needs_decision" && t.pending_result;
    $("tx-decision").classList.toggle("hidden", !pending);
    $("tx-decision-title").textContent = t?.shorter
      ? "The new transcript is much shorter than the one you have. It may be incomplete."
      : "A new transcript is ready, but this session already has one you typed, imported or edited.";
    if (pending) $("tx-decision-info").textContent = `${t.pending_result.segments.length} new lines, language ${t.pending_result.language || "unknown"}. Your current transcript has ${s.transcript?.segments?.length || 0} lines.`;
    $("tx-restore").classList.toggle("hidden", !s.transcript_backup);
    if (wasActive && !active) await hooks.onTranscriptChanged();
    wasActive = Boolean(active);
  };
  // Always watch the record while this page is open: a job may start at any moment (automatic mode).
  timer = setInterval(render, 1000);
  const act = async (cmd, extra = {}) => {
    const r = await send(cmd, { sessionId: session.id, ...extra });
    if (!r?.ok) { $("tx-state").className = "err"; $("tx-state").textContent = r?.error || "The extension did not answer."; }
    return r;
  };
  $("tx-run").onclick = async () => {
    $("tx-run").disabled = true;
    const r = await act("tx-start", { language: $("tx-lang").value });
    await render();
  };
  $("tx-cancel").onclick = async () => { await act("tx-cancel"); await render(); };
  $("tx-apply").onclick = async () => { await act("tx-apply"); await hooks.onTranscriptChanged(); await render(); };
  $("tx-keep").onclick = async () => { await act("tx-discard"); await render(); };
  $("tx-restore").onclick = async () => { await act("tx-restore"); await hooks.onTranscriptChanged(); await render(); };
  await send("tx-resume");   // carry on with a job the worker lost when it restarted
  await render();
}
