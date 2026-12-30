// Monotonic media clock: seconds since recording start, paused time left out.
// Same rules as the desktop auditor/clock.py.

export const IDLE = "idle";
export const RECORDING = "recording";
export const PAUSED = "paused";
export const STOPPED = "stopped";

export class MediaClock {
  constructor(timeFn = () => performance.now() / 1000) {
    this._time = timeFn;
    this.state = IDLE;
    this._accumulated = 0;
    this._runStart = null;
    this._startMono = null;
  }

  start() {
    if (this.state !== IDLE) throw new Error(`cannot start from ${this.state}`);
    this._startMono = this._runStart = this._time();
    this._accumulated = 0;
    this.state = RECORDING;
    return 0;
  }

  pause() {
    if (this.state === RECORDING) {
      this._accumulated += this._time() - this._runStart;
      this._runStart = null;
      this.state = PAUSED;
    }
    return this._accumulated;
  }

  resume() {
    if (this.state === PAUSED) {
      this._runStart = this._time();
      this.state = RECORDING;
    }
    return this._accumulated;
  }

  stop() {
    if (this.state === RECORDING) this._accumulated += this._time() - this._runStart;
    if (this.state === RECORDING || this.state === PAUSED) {
      this._runStart = null;
      this.state = STOPPED;
    }
    return this._accumulated;
  }

  now() {
    if (this.state === RECORDING) return this._accumulated + (this._time() - this._runStart);
    if (this.state === PAUSED || this.state === STOPPED) return this._accumulated;
    return 0;
  }
}

export function round3(x) {
  return Math.round(Number(x) * 1000) / 1000;
}

export function timecode(seconds, millis = false) {
  let totalMs = Math.round(Math.max(0, Number(seconds) || 0) * 1000);
  const h = Math.floor(totalMs / 3_600_000);
  totalMs -= h * 3_600_000;
  const m = Math.floor(totalMs / 60_000);
  totalMs -= m * 60_000;
  const s = Math.floor(totalMs / 1000);
  const ms = totalMs - s * 1000;
  const base = `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return millis ? `${base}.${String(ms).padStart(3, "0")}` : base;
}
