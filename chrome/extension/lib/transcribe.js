// Automatic transcription through the private transcription service. Pure helpers and
// the HTTP client live here so they can be unit tested without Chrome.
//
// Rules this module enforces:
//  - nothing is sent unless the user turned it on AND agreed once for this
//    exact endpoint (consentOk);
//  - the endpoint must be a private address (Tailscale 100.64.0.0/10,
//    *.ts.net or loopback); public hosts are refused;
//  - the token is only ever put in the Authorization header: it is never
//    returned in errors, logged, or exported.

export const LANGUAGES = [["auto", "Detect language"], ["en", "English"], ["lt", "Lithuanian"], ["es", "Spanish"]];
export const DEFAULTS = { enabled: false, endpoint: "", token: "", language: "auto", auto: true, consent: null, clientId: "" };
export const ACTIVE_STATES = ["uploading", "queued", "running"];
export const SOURCE_PREFIX = "rock-faster-whisper";

// ------------------------------------------------------------- settings
export function newClientId(rand = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  return "c" + [...rand(15)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isPrivateHost(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost") return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b, c, d] = m.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return false;
    return a === 127 || (a === 100 && b >= 64 && b <= 127);
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(h);
}

/** Returns {ok, origin} or {ok:false, error}. Only the origin is kept: no path, query or credentials. */
export function parseEndpoint(text) {
  let u;
  try { u = new URL(String(text).trim()); } catch (_) { return { ok: false, error: "That is not a web address. Example: http://127.0.0.1:18830" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "Use an http:// or https:// address." };
  if (u.username || u.password) return { ok: false, error: "Do not put a user name or password in the address." };
  if (!isPrivateHost(u.hostname)) return { ok: false, error: "Only private addresses are allowed (Tailscale 100.64.0.0/10, *.ts.net or this computer)." };
  return { ok: true, origin: u.origin };
}

/** Does the extension's content security policy let pages connect to this origin? */
export function cspAllows(csp, origin) {
  const m = String(csp || "").match(/connect-src([^;]*)/);
  if (!m) return false;
  const u = new URL(origin);
  return m[1].trim().split(/\s+/).some((src) => {
    if (src === origin) return true;
    const p = src.match(/^(https?):\/\/([^:/]+)(?::(\*|\d+))?$/);
    return p && p[1] + ":" === u.protocol && p[2] === u.hostname && (p[3] === "*" || (p[3] || (u.protocol === "http:" ? "80" : "443")) === (u.port || (u.protocol === "http:" ? "80" : "443")));
  });
}

export function consentOk(settings) {
  if (!settings?.enabled || !settings.token) return false;
  const p = parseEndpoint(settings.endpoint);
  return p.ok && settings.consent?.endpoint === p.origin;
}

// ------------------------------------------------------- time mapping
/**
 * Turn server segments (seconds from the start of the uploaded audio) into
 * session media time. MediaRecorder leaves paused time out of the audio and
 * the session clock leaves it out too, so the only shift is the moment the
 * microphone recorder began (audio.start_offset_s). Anything past the end of
 * the recording is clamped; speech that starts after the end is dropped.
 */
export function mapSegments(segments, audioStartOffset, sessionDuration, audioSeconds = null) {
  const off = Number.isFinite(Number(audioStartOffset)) ? Number(audioStartOffset) : 0;
  const limit = Number.isFinite(Number(sessionDuration)) && sessionDuration > 0 ? Number(sessionDuration) : Infinity;
  const out = [];
  let dropped = 0;
  for (const s of segments || []) {
    const start = Number(s.start), end = Number(s.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) { dropped++; continue; }
    if (audioSeconds != null && start > audioSeconds + 1) { dropped++; continue; }
    const ms = start + off, me = end + off;
    if (ms > limit + 1) { dropped++; continue; }
    out.push({ start: Math.max(0, ms), end: Math.min(Math.max(me, ms), limit === Infinity ? me : limit + 0.5), text: s.text });
  }
  return { segments: out, dropped };
}

/** Manual work that an automatic result must not silently overwrite. */
export function hasManualWork(session) {
  const segs = session?.transcript?.segments || [];
  if (!segs.length) return false;
  const src = String(session.transcript.source || "");
  if (!src.startsWith(SOURCE_PREFIX)) return true;           // typed, imported or companion output
  const e = session.review?.segments || {};
  // Emptying a line is an edit too.
  return Object.values(e).some((x) => x && (x.drop || typeof x.text === "string"));
}

const words = (segments) => (segments || []).reduce((n, s) => n + String(s.text || "").split(/\s+/).filter(Boolean).length, 0);

/** A new result with far fewer words than the transcript we have may be incomplete. */
export function muchShorter(next, current) {
  const had = words(current);
  return had >= 20 && words(next) < had * 0.7;
}

// ------------------------------------------------------------- errors
export function explainHttp(status, code, serverMessage) {
  const m = {
    unauthorized: "The service rejected the token. Pair again: run 'python -m auditor_transcribe pair' on the transcription computer and paste the new token.",
    locked: "Too many wrong tokens. Wait a minute, then check the token.",
    bad_host: "The service did not accept this address. Check the endpoint.",
    bad_origin: "The service did not accept this extension. Add its origin to allowed_origins on the server.",
    too_large: "The recording is larger than the service accepts.",
    queue_full: "The service is busy. Try again in a few minutes.",
    owner_limit: "You already have the most jobs the service allows. Wait for one to finish or cancel it.",
    unsupported_media: "The service did not accept this audio format.",
    too_long: "The recording is longer than the service accepts.",
    bad_audio: "The service could not read the audio. The recording may be damaged.",
    engine_failed: "The service failed while transcribing. Try again; if it repeats, check the service log.",
    timeout: "Transcription took too long and was stopped. Try again.",
    gpu_unavailable: "The service has no free GPU memory.",
  }[code];
  return m || `The service answered ${status}. Check the service log.`;
}

export class TxError extends Error {
  constructor(code, message, retryable = true) { super(message); this.code = code; this.retryable = retryable; }
}

// ------------------------------------------------------------- client
export class TranscribeClient {
  constructor({ endpoint, token, clientId, fetchFn = (...a) => fetch(...a) }) {
    const p = parseEndpoint(endpoint);
    if (!p.ok) throw new TxError("bad_endpoint", p.error, false);
    this.origin = p.origin;
    this.fetch = fetchFn;
    this._token = token;
    this._client = clientId;
  }

  async _call(method, path, { body, signal, timeoutMs = 20000 } = {}) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener("abort", onAbort);
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await this.fetch(this.origin + path, {
        method, body, signal: ctl.signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: { Authorization: `Bearer ${this._token}`, "X-Auditor-Client": this._client },
      });
    } catch (e) {
      if (signal?.aborted) throw new TxError("cancelled", "Cancelled.", false);
      throw new TxError("unreachable", ctl.signal.aborted
        ? "The service did not answer in time. Check that it is running; if you use Tailscale, check the connection."
        : "Cannot reach the transcription service. Check that it is running; if you use Tailscale, check the connection.");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    let data = null;
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    if (!res.ok) {
      const code = data?.error?.code || `http_${res.status}`;
      throw new TxError(code, explainHttp(res.status, code, data?.error?.message), !["unauthorized", "bad_host", "bad_origin", "too_large", "unsupported_media"].includes(code));
    }
    if (!data || typeof data !== "object") throw new TxError("bad_response", "The service sent an unreadable answer.");
    return data;
  }

  health(signal) { return this._call("GET", "/v1/health", { signal }); }
  submit(blob, language, signal) {
    return this._call("POST", `/v1/jobs?language=${encodeURIComponent(language)}`, { body: blob, signal, timeoutMs: 10 * 60 * 1000 });
  }
  status(id, signal) { return this._call("GET", `/v1/jobs/${encodeURIComponent(id)}`, { signal }); }
  remove(id) { return this._call("DELETE", `/v1/jobs/${encodeURIComponent(id)}`); }
}
