// Runs transcription jobs for sessions. One runner lives in the service
// worker, so a session can never have two jobs from this browser, whichever
// page asked. Progress is stored in the session record (session.transcription),
// which the Sessions page reads. Dependencies are injected so tests can run
// it without Chrome.

import { makeTranscript } from "./transcript.js";
import { ACTIVE_STATES, SOURCE_PREFIX, TranscribeClient, TxError, consentOk, explainHttp, hasManualWork, mapSegments, muchShorter } from "./transcribe.js";

const POLL_MS = 1500;
const MAX_POLL_FAILS = 6;

export function createRunner({ db, getSettings, fetchFn, isLive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
                               now = () => new Date().toISOString(), onChange = () => {}, pollMs = POLL_MS }) {
  const running = new Map(); // session id -> AbortController

  const patch = async (id, fields) => {
    const s = await db.updateSession(id, (cur) => { cur.transcription = { ...(cur.transcription || {}), ...fields }; return cur; });
    onChange(id, s?.transcription);
    return s;
  };

  async function start(id, { language, auto = false, resume = false } = {}) {
    // Reserve the session at once (before any await), so two quick requests
    // can never both start a job.
    if (running.has(id)) return { started: false, duplicate: true };
    const ctl = new AbortController();
    running.set(id, ctl);
    let job;
    try {
      const settings = await getSettings();
      if (!consentOk(settings)) {
        throw new TxError("not_enabled", "Turn on transcription in the settings and agree to send microphone audio to the transcription service first.", false);
      }
      const session = await db.getSession(id);
      if (!session) throw new TxError("no_session", "That session no longer exists.", false);
      if (session.state === "recording" || session.state === "paused" || (await isLive(id))) {
        throw new TxError("still_recording", "Stop the recording first.", false);
      }
      const chunks = await db.getChunks(id, "audio");
      if (!chunks.length) throw new TxError("no_audio", "This session has no microphone audio.", false);
      const prev = session.transcription || {};
      const lang = language || prev.language || settings.language || "auto";
      const keepJob = resume && ACTIVE_STATES.includes(prev.state) && prev.job_id && prev.state !== "uploading";
      job = { session, chunks, settings, lang, keepJob: keepJob ? prev.job_id : null };
    } catch (e) {
      running.delete(id);
      throw e;
    }
    // Not awaited: the caller gets an answer at once and watches the session record.
    run(id, job.session, job.chunks, job.settings, job.lang, auto, ctl, job.keepJob).finally(() => running.delete(id));
    return { started: true };
  }

  async function run(id, session, chunks, settings, language, auto, ctl, resumeJob) {
    let client;
    let jobId = resumeJob;
    try {
      client = new TranscribeClient({ endpoint: settings.endpoint, token: settings.token, clientId: settings.clientId, fetchFn });
      await patch(id, { state: resumeJob ? "queued" : "uploading", language, auto, error: null, progress: 0, job_id: resumeJob || null,
                        started_utc: now(), attempts: ((session.transcription?.attempts) || 0) + (resumeJob ? 0 : 1), pending_result: null });
      if (!jobId) {
        if (!consentOk(await getSettings())) throw new TxError("cancelled", "Cancelled.", false); // settings changed while we were getting ready
        const mime = String(session.audio?.mime || "audio/webm").split(";")[0];
        const job = await client.submit(new Blob(chunks.map((c) => c.blob), { type: mime }), language, ctl.signal);
        jobId = job.id;
        await patch(id, { job_id: jobId, state: job.state === "running" ? "running" : "queued", duplicate: Boolean(job.duplicate) });
      }
      let fails = 0;
      for (;;) {
        if (ctl.signal.aborted) throw new TxError("cancelled", "Cancelled.", false);
        let st;
        try {
          st = await client.status(jobId, ctl.signal);
          fails = 0;
        } catch (e) {
          if (e.code === "cancelled") throw e;
          if (e.code === "not_found") throw new TxError("job_lost", "The service no longer has this job (it may have restarted). Press Retry.");
          if (++fails >= MAX_POLL_FAILS || !e.retryable) throw e;
          await sleep(pollMs * 2);
          continue;
        }
        if (st.state === "done") return await finish(id, client, jobId, st.result);
        if (st.state === "failed") throw new TxError(st.error?.code || "engine_failed", explainHttp(0, st.error?.code, st.error?.message));
        if (st.state === "cancelled") throw new TxError("cancelled", "Cancelled.", false);
        await patch(id, { state: st.state, progress: st.progress || 0 });
        await sleep(pollMs);
      }
    } catch (e) {
      if (e.code === "cancelled" || ctl.signal.aborted) {
        if (client && jobId) client.remove(jobId).catch(() => {});
        await patch(id, { state: "cancelled", error: null, job_id: null, finished_utc: now() });
        return;
      }
      await patch(id, { state: "failed", job_id: jobId && e.code !== "job_lost" ? jobId : null,
                        error: { code: e.code || "failed", message: String(e.message || e).slice(0, 300), retryable: e.retryable !== false },
                        finished_utc: now() });
    }
  }

  async function finish(id, client, jobId, result) {
    const first = await db.getSession(id);
    const { segments, dropped } = mapSegments(result.segments, first.audio?.start_offset_s, first.duration, result.duration);
    const source = `${SOURCE_PREFIX}:${result.model || "small"}`;
    client.remove(jobId).catch(() => {}); // the server forgets the result right away
    const base = { job_id: null, finished_utc: now(), progress: 1, detected_language: result.language || null, model: result.model || null, dropped };
    if (!segments.length) return patch(id, { ...base, state: "done_empty", error: null });
    const candidate = { source, language: result.language || null, segments, dropped,
                        audio_seconds: Number.isFinite(result.duration) ? result.duration : null };
    // One transaction: replace only if nothing of value would be lost.
    await db.updateSession(id, (s) => {
      const shorter = muchShorter(segments, s.transcript?.segments);
      if (hasManualWork(s) || shorter) {
        s.transcription = { ...(s.transcription || {}), ...base, state: "needs_decision", shorter, error: null, pending_result: candidate };
      } else {
        if (s.transcript?.segments?.length) s.transcript_backup = { transcript: s.transcript, segment_edits: s.review?.segments || {} };
        s.transcript = fromResult(candidate);
        s.review = { ...(s.review || {}), segments: {} };
        s.transcription = { ...(s.transcription || {}), ...base, state: "done", error: null, pending_result: null };
      }
      return s;
    });
    onChange(id);
  }

  // What the service read is stored with the text it produced (and so is
  // backed up and restored with it).
  function fromResult(c) {
    return { ...makeTranscript(c.segments, c.source, c.language), audio_seconds: c.audio_seconds ?? null, dropped: c.dropped || 0 };
  }

  // Replace the session transcript. The old transcript and its edits are
  // kept once, so "Restore previous" can undo a replacement.
  async function applyTranscript(id, cand, keepBackup) {
    await db.updateSession(id, (s) => {
      if (keepBackup && s.transcript) s.transcript_backup = { transcript: s.transcript, segment_edits: s.review?.segments || {} };
      s.transcript = fromResult(cand);
      s.review = { ...(s.review || {}), segments: {} }; // segment ids change with a new transcript
      return s;
    });
  }

  async function applyPending(id) {
    const s = await db.getSession(id);
    const cand = s?.transcription?.pending_result;
    if (!cand) throw new TxError("nothing_pending", "There is no new transcript waiting.", false);
    await applyTranscript(id, cand, true);
    await patch(id, { state: "done", pending_result: null });
  }

  async function discardPending(id) {
    await patch(id, { state: "done_kept", pending_result: null });
  }

  async function restorePrevious(id) {
    await db.updateSession(id, (s) => {
      if (!s.transcript_backup) return s;
      s.transcript = s.transcript_backup.transcript;
      s.review = { ...(s.review || {}), segments: s.transcript_backup.segment_edits || {} };
      delete s.transcript_backup;
      return s;
    });
    await patch(id, { state: "done_kept" });
  }

  async function cancel(id) {
    const ctl = running.get(id);
    if (ctl) { ctl.abort(); return { cancelling: true }; }
    const s = await db.getSession(id);
    const t = s?.transcription;
    if (t && ACTIVE_STATES.includes(t.state)) {
      // An orphan: the worker restarted. Tell the service, then clear it.
      const settings = await getSettings();
      if (t.job_id && consentOk(settings)) {
        try { await new TranscribeClient({ endpoint: settings.endpoint, token: settings.token, clientId: settings.clientId, fetchFn }).remove(t.job_id); } catch (_) { /* best effort */ }
      }
      await patch(id, { state: "cancelled", job_id: null, error: null, finished_utc: now() });
      return { cancelling: false, cleared: true };
    }
    return { cancelling: false };
  }

  // After the service worker restarts, carry on with jobs that were in flight.
  async function resumeAll() {
    const settings = await getSettings();
    if (!consentOk(settings)) return 0;
    let n = 0;
    for (const s of await db.listSessions()) {
      if (ACTIVE_STATES.includes(s.transcription?.state) && !running.has(s.id)) {
        try { await start(s.id, { resume: true, auto: s.transcription.auto }); n++; } catch (_) { /* reported on the session */ }
      }
    }
    return n;
  }

  // Settings were turned off or the token removed: stop everything in flight.
  function abortAll() { for (const c of running.values()) c.abort(); }

  return { abortAll, start, cancel, applyPending, discardPending, restorePrevious, resumeAll, isRunning: (id) => running.has(id) };
}
