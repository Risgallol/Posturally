// Posture metrics: pure logic, no DOM or camera access, so it can be unit-tested.
// Landmarks are MediaPipe normalised coordinates of the unmirrored camera image.

export const DEFAULTS = {
  leanDeg: 7,            // shoulder tilt away from baseline that counts as leaning
  closeRatio: 1.25,      // face this much larger than baseline counts as too close
  shiftDist: 0.15,       // movement (in shoulder widths) that counts as a posture shift
  shiftTiltDeg: 6,
  shiftSettleMs: 1000,   // the new position must last this long
  breakMs: 60_000,       // away this long = a break
  longBreakMs: 5 * 60_000,
  maxGapMs: 2000,        // longer gaps between samples are unknown time, not sitting time
};

const DEG = 180 / Math.PI;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Returns null when the shoulders are not reliably visible. `aspect` = video width / height. */
export function extractFeatures(pose, face, aspect = 4 / 3) {
  const l = pose?.[11], r = pose?.[12];
  if (!l || !r) return null;
  if ((l.visibility ?? 1) < 0.5 || (r.visibility ?? 1) < 0.5) return null;
  const dx = (l.x - r.x) * aspect, dy = l.y - r.y;
  const width = Math.hypot(dx, dy);
  if (width < 0.02) return null;

  let eyeSpan = null, faceHeight = null;
  if (face?.length > 263) {
    const dist = (a, b) => Math.hypot((a.x - b.x) * aspect, a.y - b.y);
    eyeSpan = dist(face[33], face[263]);
    faceHeight = dist(face[10], face[152]);
  }
  return {
    x: ((l.x + r.x) / 2) * aspect,
    y: (l.y + r.y) / 2,
    width,
    tilt: Math.atan2(dy, Math.abs(dx)) * DEG, // positive = the person's left shoulder is lower
    eyeSpan,
    faceHeight,
  };
}

/** Median of the calibration frames; fields that were never seen stay null. */
export function makeBaseline(samples) {
  const out = {};
  for (const k of ["tilt", "width", "eyeSpan", "faceHeight"]) {
    const xs = samples.map((s) => s?.[k]).filter(Number.isFinite);
    out[k] = xs.length ? median(xs) : null;
  }
  return out;
}

/** Lean and screen distance relative to the calibrated position. */
export function compareToBaseline(f, base, opts = DEFAULTS) {
  if (!f || !base) return { leanDeg: null, leaning: false, closeness: null, tooClose: false };
  const leanDeg = Number.isFinite(base.tilt) ? f.tilt - base.tilt : null;
  // Turning shrinks eye span and nodding shrinks face height, so the larger ratio is the safer one.
  const ratios = [];
  if (f.eyeSpan && base.eyeSpan) ratios.push(f.eyeSpan / base.eyeSpan);
  if (f.faceHeight && base.faceHeight) ratios.push(f.faceHeight / base.faceHeight);
  const closeness = ratios.length ? Math.max(...ratios) : null;
  return {
    leanDeg,
    leaning: leanDeg != null && Math.abs(leanDeg) >= opts.leanDeg,
    closeness,
    tooClose: closeness != null && closeness >= opts.closeRatio,
  };
}

export function dayKey(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

const emptyDay = (day) => ({ v: 1, day, shifts: 0, breaks: 0, longBreaks: 0, buckets: {} });
const emptyBucket = () => ({ present: 0, judged: 0, slouch: 0, lean: 0, close: 0 });

export class DayTracker {
  constructor({ saved = null, opts = {} } = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.data = saved?.v === 1 && saved.day && saved.buckets ? saved : null;
    this.resetLive();
  }

  resetLive() {
    this.last = null;         // time of the previous sample
    this.sittingMs = 0;       // since the last break
    this.stillMs = 0;         // since the last posture shift
    this.awaySince = null;
    this.breakCounted = false;
    this.longCounted = false;
    this.anchor = null;
    this.movedSince = null;
  }

  clear(date) {
    this.data = emptyDay(dayKey(date));
    this.resetLive();
  }

  /**
   * @param {number} t     monotonic ms
   * @param {Date}   date  wall clock, picks the day and the 15-minute bucket
   * @param {object} s     { present, features, slouching, leaning, tooClose, judged }
   */
  update(t, date, s) {
    const key = dayKey(date);
    if (this.data?.day !== key) this.data = emptyDay(key);

    let dt = this.last == null ? 0 : Math.max(0, t - this.last);
    this.last = t;
    if (dt > this.opts.maxGapMs) {
      // Tab asleep or camera off: we did not see what happened.
      if (dt >= this.opts.longBreakMs) this.sittingMs = 0;
      this.stillMs = 0;
      this.awaySince = null;
      this.anchor = null;
      this.movedSince = null;
      dt = 0;
    }

    if (!s.present) return this.#away(t);

    this.awaySince = null;
    this.breakCounted = this.longCounted = false;
    this.sittingMs += dt;
    this.stillMs += dt;
    if (s.features) this.#trackShift(t, s.features);

    const slot = Math.floor((date.getHours() * 60 + date.getMinutes()) / 15);
    const b = (this.data.buckets[slot] ??= emptyBucket());
    b.present += dt;
    if (s.judged) {
      b.judged += dt;
      if (s.slouching) b.slouch += dt;
      if (s.leaning) b.lean += dt;
      if (s.tooClose) b.close += dt;
    }
  }

  #away(t) {
    this.awaySince ??= t;
    const away = t - this.awaySince;
    if (away >= this.opts.breakMs && !this.breakCounted) {
      this.breakCounted = true;
      if (this.sittingMs > 0) this.data.breaks++;
      this.hadSat = this.sittingMs > 0;
      this.sittingMs = this.stillMs = 0;
      this.anchor = null;
    }
    if (away >= this.opts.longBreakMs && !this.longCounted) {
      this.longCounted = true;
      if (this.hadSat) this.data.longBreaks++;
    }
  }

  #trackShift(t, f) {
    if (!this.anchor) { this.anchor = f; return; }
    const a = this.anchor;
    const moved =
      Math.hypot(f.x - a.x, f.y - a.y) / a.width > this.opts.shiftDist ||
      Math.abs(f.width / a.width - 1) > this.opts.shiftDist ||
      Math.abs(f.tilt - a.tilt) > this.opts.shiftTiltDeg;
    if (!moved) { this.movedSince = null; return; }
    this.movedSince ??= t;
    if (t - this.movedSince >= this.opts.shiftSettleMs) {
      this.data.shifts++;
      this.stillMs = 0;
      this.anchor = f;
      this.movedSince = null;
    }
  }

  summary() {
    const d = this.data;
    const total = emptyBucket();
    const timeline = [];
    for (const slot of Object.keys(d?.buckets ?? {}).map(Number).sort((a, b) => a - b)) {
      const b = d.buckets[slot];
      for (const k in total) total[k] += b[k];
      timeline.push({ slot, judged: b.judged, upright: b.judged ? 1 - b.slouch / b.judged : null });
    }
    const share = (ms) => (total.judged ? ms / total.judged : null);
    return {
      presentMs: total.present,
      upright: total.judged ? 1 - total.slouch / total.judged : null,
      leaning: share(total.lean),
      tooClose: share(total.close),
      breaks: d?.breaks ?? 0,
      longBreaks: d?.longBreaks ?? 0,
      // A rate from the first few minutes would be noise.
      shiftsPerHour: total.present >= 10 * 60_000 ? d.shifts / (total.present / 3_600_000) : null,
      timeline,
      drift: drift(timeline),
    };
  }
}

/** Change in upright share between the first and latest 30 judged minutes; null until there is an hour. */
export function drift(timeline, windowMs = 30 * 60_000) {
  const judged = timeline.filter((b) => b.judged > 0);
  if (judged.reduce((n, b) => n + b.judged, 0) < 2 * windowMs) return null;
  const take = (bs) => {
    let left = windowMs, good = 0;
    for (const b of bs) {
      const ms = Math.min(left, b.judged);
      good += ms * b.upright;
      left -= ms;
      if (left <= 0) break;
    }
    return good / windowMs;
  };
  return take([...judged].reverse()) - take(judged);
}
