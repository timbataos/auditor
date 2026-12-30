// Online keyframe planner: the desktop algorithm (auditor/keyframes.py
// plan_keyframes) run on frames sampled during recording, so no video
// decoder is needed at export time.

export const THUMB_W = 160;
export const THUMB_H = 90;
export const SAMPLE_FPS = 2;

export function changedFraction(a, b, level = 18) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > level) n++;
  return n / a.length;
}

// RGBA ImageData bytes -> grey Uint8Array (BT.601 luma, like ffmpeg format=gray).
export function toGrey(rgba) {
  const out = new Uint8Array(rgba.length / 4);
  for (let i = 0, j = 0; j < out.length; i += 4, j++) {
    out[j] = Math.round(0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]);
  }
  return out;
}

export class KeyframePlanner {
  constructor({ sampleFps = SAMPLE_FPS, periodicS = 30, sceneFrac = 0.015, settleFrac = 0.002,
                settleMaxS = 2, dupFrac = 0.003 } = {}) {
    Object.assign(this, { sampleFps, periodicS, sceneFrac, settleFrac, dupFrac });
    this.settleFrames = Math.max(1, Math.floor(settleMaxS * sampleFps));
    this.kept = [];
    this.keptThumbs = [];
    this.i = 0;
    this.ref = this.prev = null;
    this.prevT = 0;
    this.pending = null;
    this.nextPeriodic = periodicS;
  }

  _keep(t, thumb, reason, out) {
    if (this.keptThumbs.some((k) => changedFraction(thumb, k) < this.dupFrac)) return;
    this.keptThumbs.push(thumb);
    const k = { t: Math.round(t * 1000) / 1000, reason };
    this.kept.push(k);
    out.push(k);
  }

  // Feed one grey thumbnail; returns keyframes chosen at this step. The
  // caller saves the current full frame for each (a settled scene frame is
  // equal to the current one by definition).
  // `t` is media time of this frame (default i / sampleFps, as on desktop).
  push(cur, t) {
    const out = [];
    const i = this.i++;
    if (t === undefined) t = i / this.sampleFps;
    if (i === 0) {
      this._keep(t, cur, "first", out);
      this.ref = this.prev = cur;
      this.prevT = t;
      return out;
    }
    if (this.pending === null && changedFraction(cur, this.ref) > this.sceneFrac) this.pending = i;
    if (this.pending !== null) {
      const settled = i > this.pending && changedFraction(cur, this.prev) <= this.settleFrac;
      if (settled || i - this.pending >= this.settleFrames) {
        const [tj, frame] = settled ? [this.prevT, this.prev] : [t, cur];
        this._keep(tj, frame, "scene", out);
        this.ref = frame;
        this.pending = null;
      }
    }
    if (this.periodicS && t >= this.nextPeriodic) {
      this._keep(t, cur, "periodic", out);
      this.nextPeriodic += this.periodicS;
    }
    this.prev = cur;
    this.prevT = t;
    return out;
  }
}

// Same cap as desktop: at most maxFrames, preferring scene frames, evenly spread.
export function capKeyframes(kept, maxFrames = 60) {
  if (kept.length <= maxFrames) return [...kept].sort((a, b) => a.t - b.t);
  const scenes = kept.filter((k) => k.reason !== "periodic");
  const pool = scenes.length >= maxFrames ? scenes : kept;
  const idx = new Set();
  for (let n = 0; n < maxFrames; n++) idx.add(Math.round((n * (pool.length - 1)) / (maxFrames - 1)));
  return [...idx].sort((a, b) => a - b).map((j) => pool[j]).sort((a, b) => a.t - b.t);
}

export function keyframeName(t) {
  return `kf_${String(Math.round(t * 1000)).padStart(9, "0")}ms.jpg`;
}
