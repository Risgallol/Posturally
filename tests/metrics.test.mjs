import test from "node:test";
import assert from "node:assert/strict";
import { DayTracker, compareToBaseline, drift, extractFeatures, makeBaseline } from "../public/slouch-app/js/metrics.js";

const MIN = 60_000;
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

function landmarks({ cx = 0.5, cy = 0.7, w = 0.4, tilt = 0, face = 1, yaw = 1, aspect = 4 / 3 } = {}) {
  const rad = (tilt * Math.PI) / 180, hx = (Math.cos(rad) * w) / 2 / aspect, hy = (Math.sin(rad) * w) / 2;
  const pose = [];
  pose[11] = { x: cx + hx, y: cy + hy, visibility: 1 };
  pose[12] = { x: cx - hx, y: cy - hy, visibility: 1 };
  const f = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.4 }));
  f[33] = { x: 0.5 - 0.05 * face * yaw, y: 0.4 }; f[263] = { x: 0.5 + 0.05 * face * yaw, y: 0.4 };
  f[10] = { x: 0.5, y: 0.4 - 0.1 * face }; f[152] = { x: 0.5, y: 0.4 + 0.1 * face };
  return [pose, f];
}
const feat = (o) => extractFeatures(...landmarks(o));

/** Feed samples at 1 Hz; returns the next time. */
function run(tr, from, ms, sample, start = new Date(2026, 0, 5, 9, 0)) {
  let t = from;
  for (; t < from + ms; t += 1000) tr.update(t, new Date(start.getTime() + t), sample);
  return t;
}
const sit = (extra = {}) => ({ present: true, features: feat(), judged: true, ...extra });
const away = { present: false };

test("tilt is measured in true degrees, with sign", () => {
  near(feat({ tilt: 10 }).tilt, 10);
  near(feat({ tilt: -10 }).tilt, -10);
});

test("hidden shoulders give no features", () => {
  const [p, f] = landmarks(); p[11].visibility = 0.1;
  assert.equal(extractFeatures(p, f), null);
  assert.equal(extractFeatures(undefined, undefined), null);
});

test("lean is relative to the calibrated tilt", () => {
  const base = makeBaseline([feat({ tilt: 4 }), feat({ tilt: 4 }), feat({ tilt: 30 })]);
  assert.equal(compareToBaseline(feat({ tilt: 6 }), base).leaning, false);
  assert.equal(compareToBaseline(feat({ tilt: 14 }), base).leaning, true);
});

test("closeness follows face size and ignores head turns", () => {
  const base = makeBaseline([feat()]);
  assert.equal(compareToBaseline(feat({ face: 1.3 }), base).tooClose, true);
  near(compareToBaseline(feat({ yaw: 0.6 }), base).closeness, 1);
});

test("no baseline or no face means no judgement", () => {
  assert.equal(compareToBaseline(feat(), null).leanDeg, null);
  const [p] = landmarks();
  assert.equal(compareToBaseline(extractFeatures(p, undefined), makeBaseline([feat()])).closeness, null);
});

test("short absences do not reset sitting time; a break does", () => {
  const tr = new DayTracker();
  let t = run(tr, 0, 10 * MIN, sit());
  t = run(tr, t, 30_000, away);
  t = run(tr, t, MIN, sit());
  assert.ok(tr.sittingMs > 10 * MIN);
  assert.equal(tr.data.breaks, 0);
  t = run(tr, t, 6 * MIN, away);
  assert.equal(tr.sittingMs, 0);
  assert.equal(tr.data.breaks, 1);
  assert.equal(tr.data.longBreaks, 1);
  run(tr, t, 1 * MIN, sit());
  assert.equal(tr.data.breaks, 1);
});

test("an empty chair at the start is not a break", () => {
  const tr = new DayTracker();
  run(tr, 0, 10 * MIN, away);
  assert.equal(tr.data.breaks, 0);
  assert.equal(tr.data.longBreaks, 0);
});

test("gaps between samples are not counted as sitting or as breaks", () => {
  const tr = new DayTracker();
  run(tr, 0, 5 * MIN, sit());
  const before = tr.sittingMs;
  tr.update(8 * MIN, new Date(2026, 0, 5, 9, 8), sit());
  assert.equal(tr.sittingMs, before);
  tr.update(30 * MIN, new Date(2026, 0, 5, 9, 30), sit());
  assert.equal(tr.sittingMs, 0);
  assert.equal(tr.data.breaks, 0);
});

test("only lasting movement is a posture shift", () => {
  const tr = new DayTracker();
  let t = run(tr, 0, MIN, sit());
  tr.update(t, new Date(2026, 0, 5, 9, 1), sit({ features: feat({ cx: 0.6 }) }));
  t = run(tr, t + 1000, MIN, sit());
  assert.equal(tr.data.shifts, 0);
  run(tr, t, MIN, sit({ features: feat({ cx: 0.6 }) }));
  assert.equal(tr.data.shifts, 1);
  assert.ok(tr.stillMs < MIN);
});

test("summary shares use calibrated time only, and data survives a reload", () => {
  const tr = new DayTracker();
  let t = run(tr, 0, 10 * MIN, sit({ judged: false, slouching: true }));
  t = run(tr, t, 10 * MIN, sit());
  run(tr, t, 10 * MIN, sit({ slouching: true, tooClose: true }));
  near(tr.summary().upright, 0.5, 0.01);
  near(tr.summary().tooClose, 0.5, 0.01);
  const again = new DayTracker({ saved: JSON.parse(JSON.stringify(tr.data)) });
  near(again.summary().upright, 0.5, 0.01);
});

test("a new day starts empty", () => {
  const tr = new DayTracker();
  run(tr, 0, MIN, sit());
  tr.update(2 * MIN, new Date(2026, 0, 6, 9, 0), sit());
  assert.equal(tr.data.day, "2026-01-06");
  assert.equal(tr.summary().presentMs, 0);
});

test("drift needs an hour, then compares start with now", () => {
  const b = (slot, upright) => ({ slot, upright, judged: 15 * MIN });
  assert.equal(drift([b(36, 1), b(37, 1), b(38, 0.5)]), null);
  near(drift([b(36, 1), b(37, 0.8), b(38, 0.5), b(39, 0.3)]), -0.5);
});
