// Microphone level history: one loudness value per second of media time, so
// later checks can tell silence from speech that got no words.
// Values are whole dBFS (-100..0); null means the second was not measured.

export const SILENT_DB = -55;   // quieter than this is silence
export const SOUND_DB = -40;    // louder than this may be speech
export const SILENT_WARN_S = 20;       // nothing heard since the start
export const QUIET_WARN_S = 180;       // heard before: long pauses are normal

export function toDb(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const rms = samples.length ? Math.sqrt(sum / samples.length) : 0;
  return rms > 0 ? Math.max(-100, Math.min(0, Math.round(20 * Math.log10(rms)))) : -100;
}

export class LevelLog {
  constructor() {
    this.values = [];
    this.quietSince = null;
    this.silent = false;
    this.heard = false;
  }

  // Add one reading at media time t. Returns true or false when the
  // "microphone is silent" state changes, otherwise null.
  add(t, db) {
    const i = Math.max(0, Math.floor(t));
    while (this.values.length < i) this.values.push(null);
    this.values[i] = this.values[i] == null ? db : Math.max(this.values[i], db);
    if (db > SILENT_DB) {
      this.heard = true;
      this.quietSince = null;
      if (this.silent) { this.silent = false; return false; }
      return null;
    }
    if (this.quietSince === null) this.quietSince = t;
    if (!this.silent && t - this.quietSince >= (this.heard ? QUIET_WARN_S : SILENT_WARN_S)) { this.silent = true; return true; }
    return null;
  }
}
