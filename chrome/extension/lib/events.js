// Event whitelist. Like desktop auditor/session.py there is no keyboard
// event type: shortcuts are logged only as the action they trigger.

import { round3 } from "./clock.js";

export const EVENT_TYPES = new Set([
  "session_start", "pause", "resume", "stop",
  "marker", "screenshot", "click",
  "annotation_add", "annotation_undo", "annotation_clear", "draw_mode",
  "mic_error", "display_error", "display_changed", "encoder_warning", "note",
  // Chrome only
  "navigation", "browser_error", "tab_closed", "capture_lost", "overlay_unavailable", "marker_context",
]);
export const FORBIDDEN_KEYS = new Set([
  "key", "keys", "keycode", "text_input", "typed", "keystroke", "char",
  "value", "password", "cookie", "cookies", "headers", "body", "payload",
]);

export function makeEvent(type, t, fields = {}) {
  if (!EVENT_TYPES.has(type)) throw new Error(`event type not allowed: ${type}`);
  if (typeof t !== "number" || !Number.isFinite(t)) throw new Error("event needs numeric media time 't'");
  const bad = Object.keys(fields).filter((k) => FORBIDDEN_KEYS.has(k.toLowerCase()));
  if (bad.length) throw new Error(`field not allowed in events: ${bad.join(", ")}`);
  return { ...fields, type, t: round3(t) }; // fields can never overwrite type or t
}

// Shown wherever a marker was made from a drawing the tester had not saved.
export function rescuedText(reason) {
  const why = { page_changed: "the page changed", paused: "you paused" }[reason] || "the recording ended";
  return `Saved automatically because ${why} before this drawing was saved. `
    + "The picture was taken when drawing began and may show the Auditor toolbar.";
}

export function newSessionId(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const rand = Math.random().toString(16).slice(2, 6);
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${rand}`;
}
