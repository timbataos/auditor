// Completeness checks for a recording and its transcript. Each finding says
// only what the stored data shows; where it cannot be checked, it says so.
// level: "problem" = evidence is or may be missing; "note" = good to know.

import { timecode } from "./clock.js";
import { SILENT_DB, SOUND_DB } from "./levels.js";
import { ACTIVE_STATES, SOURCE_PREFIX } from "./transcribe.js";

const MIN_RUN_S = 5;     // this much sound without words is worth a look
const JOIN_GAP_S = 2;
const MAX_GAPS = 8;

/** Stretches of sound that no transcript line covers, as [from, to] seconds. */
export function uncoveredSound(levels, segments) {
  const covered = (i) => segments.some((s) => s.start - 1.5 < i + 1 && s.end + 1.5 > i);
  const runs = [];
  let cur = null;
  (levels || []).forEach((db, i) => {
    if (db == null || db <= SOUND_DB || covered(i)) return;
    if (cur && i - cur.to <= JOIN_GAP_S) { cur.to = i + 1; cur.loud++; } else runs.push(cur = { from: i, to: i + 1, loud: 1 });
  });
  return runs.filter((r) => r.loud >= MIN_RUN_S).map((r) => [r.from, r.to]);
}

const overlaps = (from, to, ranges) => ranges.some(([a, b]) => from <= Number(b) && to >= Number(a));

/**
 * session: stored record. audioChunks: [{n, t}] or null when not loaded.
 * removed: time ranges the user leaves out; nothing is reported about them.
 */
export function assess(session, { audioChunks = null, removed = [] } = {}) {
  const out = [];
  const add = (level, code, message, extra = {}) => out.push({ level, code, message, ...extra });
  const mic = session.mic?.status || "off";
  const duration = Number(session.duration) || 0;
  const errors = session.errors || [];

  const t = session.transcription || {};
  // First: the most likely thing to wait for or fix. No service details here,
  // because these lines also go into the export.
  const segments = session.transcript?.segments || [];
  if (ACTIVE_STATES.includes(t.state)) add("problem", "tx_running", "Transcription is still running.");
  // A failed run matters only while there is no transcript to export.
  else if (t.state === "failed" && !segments.length) add("problem", "tx_failed", "The last transcription failed. Press Retry before you export.");
  else if (t.state === "needs_decision") add("problem", "tx_pending", "A new transcript is waiting for you to accept or discard it.");
  if (session.recovered) add("problem", "recovered", "The recording was interrupted. The last seconds may be missing.");
  if (errors.some((e) => e.kind === "storage")) add("problem", "storage", "Chrome could not save some data while recording. Parts may be missing.");
  if (errors.some((e) => e.kind === "capture_lost" || e.kind === "tab_closed")) {
    add("note", "ended_early", "The recording ended because the tab was closed or capture stopped.");
  }
  if (mic === "off") { add("note", "no_mic", "The microphone was off: this recording has no speech."); return out; }
  if (mic === "error") { add("problem", "mic_error", "The microphone did not start: no speech was recorded."); return out; }
  if (mic === "lost") add("problem", "mic_lost", "The microphone stopped during the recording. Speech after that is missing.");

  const offset = Number(session.audio?.start_offset_s) || 0;
  if (audioChunks) {
    if (!audioChunks.length) { add("problem", "no_audio", "No microphone audio was saved."); return out; }
    const ns = audioChunks.map((c) => c.n);
    if (ns.some((n, i) => n !== i)) add("problem", "audio_gap", "Parts of the microphone audio are missing in storage.");
    const last = Math.max(...audioChunks.map((c) => Number(c.t) || 0));
    if (duration - last > 5) {
      add("problem", "audio_short", `Saved audio ends at ${timecode(last)}, but the recording ran to ${timecode(duration)}.`);
    }
  }

  const levels = session.mic_levels || null;
  const measured = levels ? levels.filter((v) => v != null) : [];
  const silent = measured.length >= 5 && measured.every((v) => v <= SILENT_DB);
  if (silent) add("problem", "silent", "The microphone recorded only silence. Check that it was not muted.");

  if (!segments.length) {
    if (!silent && t.state === "done_empty") add("problem", "no_words", "The audio has sound, but transcription found no words.");
    else if (!silent && !ACTIVE_STATES.includes(t.state)) add("problem", "no_transcript", "There is no transcript, so spoken feedback is not in the report.");
    return out;
  }
  const expected = duration - offset;
  const { audio_seconds: read, dropped, source } = session.transcript;
  if (String(source || "").startsWith(SOURCE_PREFIX) && Number.isFinite(read) && expected - read > Math.max(5, expected * 0.03)) {
    add("problem", "truncated", `The service read only ${timecode(read)} of about ${timecode(expected)} of audio.`);
  }
  if (dropped) add("note", "dropped_lines", `${dropped} transcript line(s) fell outside the recording and were left out.`);
  if (!measured.length) {
    add("note", "unchecked", "Cannot check for missed speech: this recording has no microphone level history.");
    return out;
  }
  const gaps = uncoveredSound(levels, segments).filter(([a, b]) => !overlaps(a, b, removed));
  for (const [from, to] of gaps.slice(0, MAX_GAPS)) {
    add("problem", "uncovered", `Sound from ${timecode(from)} to ${timecode(to)} has no words. Listen: it may be missed speech or noise.`, { from, to });
  }
  if (gaps.length > MAX_GAPS) add("problem", "uncovered_more", `${gaps.length - MAX_GAPS} more stretches of sound have no words.`);
  return out;
}
