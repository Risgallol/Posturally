// Connects the metrics module to the page: tiles, today's summary, break reminder, local storage.
import { DayTracker, compareToBaseline, dayKey, extractFeatures, makeBaseline } from "./metrics.js";

const STORE_KEY = "posturally-day";
const SAVE_MS = 15_000;
const RENDER_MS = 500;
const HOLD_MS = 2000; // a tile must be out of range this long before it changes colour

const $ = (id) => document.getElementById(id);
const pct = (v) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const duration = (ms) => {
  const min = Math.floor(ms / 60_000);
  return min < 1 ? "<1 min" : min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};
const clock = (slot) => `${String(Math.floor(slot / 4)).padStart(2, "0")}:${String((slot % 4) * 15).padStart(2, "0")}`;

function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)); } catch { return null; }
}

export function createInsights({ onBreakDue }) {
  let saved = load();
  if (saved && saved.day !== dayKey(new Date())) {
    try { localStorage.removeItem(STORE_KEY); } catch {}
    saved = null;
  }
  const tracker = new DayTracker({ saved });
  let baseline = null, calib = [];
  let breakAlerted = false;
  let lastSave = 0, lastRender = 0;
  let leanSince = null, closeSince = null;

  function save() {
    try { if (tracker.data) localStorage.setItem(STORE_KEY, JSON.stringify(tracker.data)); } catch {}
  }

  function setTile(id, text, warn) {
    $(id).textContent = text;
    $(id).closest(".tile").classList.toggle("is-warn", !!warn);
  }

  function clearTiles() {
    leanSince = closeSince = null;
    for (const id of ["tileDistance", "tileLean", "tileStill", "tileSitting"]) setTile(id, "—", false);
  }

  function renderDay() {
    const s = tracker.summary();
    $("dayUpright").textContent = pct(s.upright);
    $("dayClose").textContent = pct(s.tooClose);
    $("dayLean").textContent = pct(s.leaning);
    $("dayBreaks").textContent = s.longBreaks ? `${s.breaks} (${s.longBreaks} over 5 min)` : String(s.breaks);
    $("dayShifts").textContent = s.shiftsPerHour == null ? "—" : `${Math.round(s.shiftsPerHour)} / h`;
    const points = s.drift == null ? null : Math.round(s.drift * 100);
    $("dayDrift").textContent =
      points == null ? "Needs 1 h of data"
      : Math.abs(points) < 5 ? "Steady"
      : `${points > 0 ? "Up" : "Down"} ${Math.abs(points)} points`;

    const bars = s.timeline.filter((b) => b.judged >= 60_000);
    $("dayTimeline").replaceChildren(...bars.map((b) => {
      const el = document.createElement("span");
      el.style.height = `${Math.max(4, b.upright * 100)}%`;
      el.title = `${clock(b.slot)}: ${pct(b.upright)} upright`;
      return el;
    }));
    $("dayTimeline").hidden = bars.length === 0;
    $("dayTimeline").setAttribute("aria-label",
      bars.length ? `Upright time per 15 minutes: ${bars.map((b) => `${clock(b.slot)} ${pct(b.upright)}`).join(", ")}` : "No data yet");
    $("dayRange").textContent = bars.length
      ? `Upright time per 15 minutes, ${clock(bars[0].slot)} to ${clock(bars.at(-1).slot + 1)}`
      : "Calibrate, then sit for a minute to start the chart.";
  }

  $("clearDay").addEventListener("click", () => {
    tracker.clear(new Date());
    breakAlerted = false;
    try { localStorage.removeItem(STORE_KEY); } catch {}
    renderDay();
  });
  window.addEventListener("pagehide", save);
  renderDay();

  return {
    startCalibration() { baseline = null; calib = []; },
    addCalibrationFrame(pose, face, aspect) {
      const f = extractFeatures(pose, face, aspect);
      if (f) calib.push(f);
    },
    finishCalibration() { baseline = calib.length ? makeBaseline(calib) : null; calib = []; },

    cameraStarted() { baseline = null; calib = []; clearTiles(); },
    cameraStopped() { baseline = null; save(); clearTiles(); renderDay(); },

    /** Call once per processed frame. `slouching` is null until posture has been calibrated. */
    frame(now, { pose, face, aspect, slouching }) {
      const features = extractFeatures(pose, face, aspect);
      const present = !!(features || face);
      const cmp = compareToBaseline(features, baseline);
      tracker.update(now, new Date(), {
        present, features, slouching: !!slouching, judged: slouching != null && !!features,
        leaning: cmp.leaning, tooClose: cmp.tooClose,
      });

      const limitMs = Math.max(1, Number($("breakEvery").value) || 45) * 60_000;
      const due = tracker.sittingMs >= limitMs;
      if (!due) breakAlerted = false;
      else if (present && !breakAlerted) { breakAlerted = true; onBreakDue(); }

      leanSince = cmp.leaning ? leanSince ?? now : null;
      closeSince = cmp.tooClose ? closeSince ?? now : null;
      if (now - lastRender >= RENDER_MS) {
        lastRender = now;
        const c = cmp.closeness == null ? null : Math.round((cmp.closeness - 1) * 100);
        setTile("tileDistance",
          c == null ? "—" : Math.abs(c) < 8 ? "Good" : c > 0 ? `${c}% closer` : "Further back",
          closeSince != null && now - closeSince >= HOLD_MS);
        // The preview is mirrored, so the person's left is also on the left of the screen.
        setTile("tileLean",
          cmp.leanDeg == null ? "—" : !cmp.leaning ? "Level" : `${Math.round(Math.abs(cmp.leanDeg))}° ${cmp.leanDeg > 0 ? "left" : "right"}`,
          leanSince != null && now - leanSince >= HOLD_MS);
        setTile("tileStill", present ? duration(tracker.stillMs) : "Away", false);
        setTile("tileSitting", duration(tracker.sittingMs), due);
      }
      if (now - lastSave >= SAVE_MS) { lastSave = now; save(); renderDay(); }
      return { present, breakDue: due };
    },
  };
}
