// ATUL Speed Watch — server-side delivery engine.
// Orders are stored in a JSON file. The engine recomputes each order's progress
// from its schedule (createdAt + profile) so delivery "advances" even when no
// browser/tab is open. Runs on an interval inside server.mjs.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const IST = 330 * 60_000;

// Hard cap: no single drop may exceed this many units, regardless of profile.
const MAX_DROP = 250;
// Per-profile minimum drop floors (applied inside the specific schedules).
const FLOOR_STEALTH = 100;
const FLOOR_SCURVE = 100;
const FLOOR_CUSTOM = 100;

// Per-profile pace shapes — [endFraction, multiplier] applied to the base drop
// size as the order progresses, so each mode has its own distinct curve.
const SHAPES = {
  safe: [[1, 1]],
  normal: [[0.5, 0.8], [1, 1.2]],
  turbo: [[0.35, 1.9], [0.7, 1.1], [1, 0.45]],
  micro: [[1, 1]],
};

function paceAt(profile, frac) {
  const phases = profile ? SHAPES[profile] : undefined;
  if (!phases) return 1;
  let m = phases[phases.length - 1][1];
  for (let i = 0; i < phases.length; i++) {
    if (frac <= phases[i][0]) {
      m = phases[i][1];
      break;
    }
  }
  return m;
}

const PROFILES = {
  safe: { minDrop: 50, maxDrop: 100, minGap: 30, maxGap: 45 },
  normal: { minDrop: 100, maxDrop: 170, minGap: 15, maxGap: 30 },
  turbo: { minDrop: 200, maxDrop: 350, minGap: 8, maxGap: 15 },
  micro: { minDrop: 40, maxDrop: 70, minGap: 5, maxGap: 10 },
  scurve: { minDrop: 100, maxDrop: 170, minGap: 15, maxGap: 30 },
  stealth: { minDrop: 6, maxDrop: 12, minGap: 1, maxGap: 4 },
  rand45: { minDrop: 100, maxDrop: 250, minGap: 45, maxGap: 45 },
  mini10: { minDrop: 10, maxDrop: 50, minGap: 1, maxGap: 5 },
  organic10: { minDrop: 10, maxDrop: 40, minGap: 2, maxGap: 6 },
  scurve10: { minDrop: 10, maxDrop: 50, minGap: 3, maxGap: 8 },
  safest: { minDrop: 5, maxDrop: 20, minGap: 6, maxGap: 12 },
};

function isNight(t) {
  const h = new Date(t + IST).getUTCHours();
  return h >= 0 && h < 6;
}

function profileParams(o) {
  if (o.profile === "custom") {
    const minDrop = Math.max(FLOOR_CUSTOM, Number(o.cMinDrop) || 100);
    const maxDrop = Math.max(minDrop, Number(o.cMaxDrop) || 170);
    const minGap = Math.max(1, Number(o.cMinGap) || 15);
    const maxGap = Math.max(minGap, Number(o.cMaxGap) || 30);
    return { minDrop, maxDrop, minGap, maxGap };
  }
  return PROFILES[o.profile] || PROFILES.normal;
}

const SCURVE_PER_1000 = 15 * 60_000;
const SCURVE_MIN = 30 * 60_000; // minimum S-curve window (R1)
const SCURVE_MAX = 7 * 24 * 3600_000; // cap at 7 days (allows custom 48h windows)
const SCURVE_STEEP = 12;
const SCURVE_SLOT = 15 * 60_000;
const SCURVE_BATCH_MIN = 100;
const SCURVE_BATCH_MAX = 250;
const SCURVE_TARGET_AVG = 172;
const BATCH_MIN_QTY = 100;

// S-Curve v2 (organic, 15-min batches): batch SIZES follow a bell shape
// (small -> peak in the middle -> small again), so the cumulative graph is a
// smooth S. Times follow a ~15-min grid with small jitter (about 13-18 min)
// plus an occasional longer pause, so batches never land on an exact clock
// pattern. Every batch is 100..250 units (except a single-batch order smaller
// than that), sizes sum exactly to quantity, and the plan is seeded per order
// so refreshes never change it.
function sCurveSchedule(o) {
  const q = o.quantity;
  const seed = (hashInt(o.id || "") ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);

  // Single batch for small orders — splitting would break the 100 minimum.
  if (q <= SCURVE_BATCH_MAX) {
    const t = o.createdAt + Math.round((13 + rnd() * 5) * 60_000);
    return [{ t, amount: q, likes: o.likes || 0, cumulative: q }];
  }

  const minN = Math.ceil(q / SCURVE_BATCH_MAX);
  const maxN = Math.floor(q / SCURVE_BATCH_MIN);
  let N = Math.min(maxN, Math.max(minN, Math.round(q / SCURVE_TARGET_AVG)));

  // If a delivery window was chosen, keep the batch count from quantity (so
  // the bell shape survives) and spread by widening gaps. If the window is
  // too short for 100..250 batches on a 15-min grid, the window must extend
  // (e.g. 5000 views need at least 20 batches = 5 hours).
  let baseGap = SCURVE_SLOT;
  if (o.durationMs) {
    const window = Math.min(SCURVE_MAX, Math.max(SCURVE_MIN, o.durationMs));
    if (window >= N * SCURVE_SLOT) baseGap = window / N;
  }

  // Bell weights: peak in the middle, about half at the ends, with jitter so
  // no two orders share the same shape.
  const weights = [];
  let wSum = 0;
  for (let i = 0; i < N; i++) {
    const x = (i + 0.5) / N;
    const bell = Math.exp(-((x - 0.5) * (x - 0.5)) / (2 * 0.28 * 0.28));
    const w = (0.38 + 0.62 * bell) * (0.88 + rnd() * 0.24);
    weights.push(w);
    wSum += w;
  }

  // Sizes from weights, clamped to [100,250] with redistribution so sum = q.
  const sizes = clampSizes(
    weights.map((w) => (w / wSum) * q),
    q,
    SCURVE_BATCH_MIN,
    SCURVE_BATCH_MAX
  );
  // Avoid two identical consecutive sizes (looks mechanical): nudge one and
  // compensate on another batch so the total stays exact.
  for (let i = 1; i < N; i++) {
    if (sizes[i] === sizes[i - 1]) {
      const delta = sizes[i] < SCURVE_BATCH_MAX ? 1 : -1;
      if (sizes[i] + delta >= SCURVE_BATCH_MIN && sizes[i] + delta <= SCURVE_BATCH_MAX) {
        sizes[i] += delta;
        for (let j = N - 1; j >= 0; j--) {
          if (j !== i && sizes[j] - delta >= SCURVE_BATCH_MIN && sizes[j] - delta <= SCURVE_BATCH_MAX) {
            sizes[j] -= delta;
            break;
          }
        }
      }
    }
  }

  const ticks = [];
  let cum = 0;
  let likesAcc = 0;
  let t = o.createdAt;
  for (let i = 0; i < N; i++) {
    // ~15-min grid with jitter; ~10% of gaps get an extra session pause.
    let gap = baseGap * (0.88 + rnd() * 0.24);
    if (i > 1 && i < N - 1 && rnd() < 0.1) gap += (10 + rnd() * 8) * 60_000;
    t += Math.round(gap);
    if (o.night === "pause" && isNight(t)) {
      const d = new Date(t + IST);
      d.setUTCHours(7, 0, 0, 0);
      let nt = d.getTime() - IST;
      if (nt <= t) nt += 86_400_000;
      t = nt;
    }
    cum += sizes[i];
    const likes = i === N - 1 ? (o.likes || 0) - likesAcc : Math.round((sizes[i] / q) * (o.likes || 0));
    likesAcc += likes;
    ticks.push({ t, amount: sizes[i], likes, cumulative: cum });
  }
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

// Round + clamp raw sizes to integers in [min,max] summing exactly to q.
function clampSizes(raw, q, min, max) {
  const sizes = raw.map((v) => Math.max(min, Math.min(max, Math.round(v))));
  for (let iter = 0; iter < 10000; iter++) {
    const sum = sizes.reduce((a, b) => a + b, 0);
    if (sum === q) break;
    const diff = q - sum;
    const order = sizes.map((s, i) => i).sort((a, b) => sizes[b] - sizes[a]);
    let moved = false;
    for (const idx of diff > 0 ? order : [...order].reverse()) {
      if (diff > 0 && sizes[idx] < max) {
        sizes[idx]++;
        moved = true;
        break;
      }
      if (diff < 0 && sizes[idx] > min) {
        sizes[idx]--;
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }
  return sizes;
}

const STEALTH_PER_1000 = 20 * 60_000;
const STEALTH_MIN = 10 * 60_000;
const STEALTH_MAX = 8 * 3600_000;

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Simple string hash used to seed per-order randomness.
function hashInt(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Stealth delivery: mimics a real human. Small organic batches, session-based
// activity separated by long gaps, randomized timing, natural ramp/taper, and
// no late-night pushing. Hard for human/AI heuristics to flag as bot work.
function stealthSchedule(o) {
  const q = o.quantity;
  const duration = Math.min(STEALTH_MAX, Math.max(STEALTH_MIN, (q / 1000) * STEALTH_PER_1000));
  const rnd = mulberry32((o.createdAt || 0) ^ 0x5f3759df);

  const batches = Math.max(20, Math.min(500, Math.round(q / 18)));
  const sizes = [];
  let raw = 0;
  for (let i = 0; i < batches; i++) {
    const s = 6 + rnd() * 90;
    sizes.push(s);
    raw += s;
  }
  const scale = q / raw;

  const sessionCount = Math.max(3, Math.min(10, Math.round(batches / 55)));
  const centers = [];
  for (let s = 0; s < sessionCount; s++) {
    centers.push((s + 0.15 + rnd() * 0.7) / (sessionCount - 0.35));
  }
  centers.sort((a, b) => a - b);

  const ticks = [];
  let delivered = 0;
  for (let i = 0; i < batches; i++) {
    const p = i / batches;
    let si = 0;
    let best = Infinity;
    for (let s = 0; s < centers.length; s++) {
      const d = Math.abs(centers[s] - p);
      if (d < best) {
        best = d;
        si = s;
      }
    }
    const off = (rnd() + rnd() + rnd() - 1.5) * 0.04;
    const frac = Math.max(0.01, Math.min(0.99, centers[si] + off));
    let t = o.createdAt + Math.round(frac * duration);

    if (isNight(t)) {
      const d = new Date(t + IST);
      d.setUTCHours(7, 0, 0, 0);
      let nt = d.getTime() - IST;
      if (nt <= t) nt += 86_400_000;
      const f2 = (nt - o.createdAt) / duration;
      if (f2 > 0 && f2 < 1) t = nt;
    }

    let amount = Math.round(sizes[i] * scale);
    if (delivered + amount > q) amount = q - delivered;
    if (amount <= 0) break;

    const nightSlow = o.night === "slow" && isNight(t) ? 0.5 : 1;
    const drop = Math.min(MAX_DROP, Math.max(FLOOR_STEALTH, Math.round(amount * nightSlow)));
    delivered += drop;
    if (delivered > q) delivered = q;

    ticks.push({
      t,
      amount: drop,
      likes: Math.round((drop / q) * (o.likes || 0)),
      cumulative: Math.min(delivered, q),
    });
    if (delivered >= q) break;
  }
  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

function timedSchedule(o) {
  const q = o.quantity;
  const dur = Math.max(60_000, o.durationMs || 3600_000);
  const n = Math.max(8, Math.min(240, Math.round(q / 150)));
  const baseAmount = Math.floor(q / n);
  const rnd = mulberry32((o.createdAt || 0) ^ (o.durationMs || 0) ^ 0x9e3779b9);
  const ticks = [];
  let cum = 0;
  for (let i = 1; i <= n; i++) {
    const x = i / n;
    const t = i === 1 ? o.createdAt + 60_000 : o.createdAt + Math.round(x * dur);
    let amount = baseAmount;
    if (i === n || cum + baseAmount >= q) amount = q - cum;
    if (amount <= 0) break;
    amount = Math.max(1, Math.round(amount * (0.85 + rnd() * 0.3)));
    if (cum + amount > q) amount = q - cum;
    cum += amount;
    const nightSlow = o.night === "slow" && isNight(t) ? 0.5 : 1;
    const drop = Math.max(1, Math.round(amount * nightSlow));
    ticks.push({
      t,
      amount: drop,
      likes: Math.round((drop / q) * (o.likes || 0)),
      cumulative: Math.min(cum, q),
    });
    if (cum >= q) break;
  }
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

function humanAutoSchedule(o) {
  const q = o.quantity;
  const baseDur = (q / 1000) * 1.5 * 3600_000;
  const dur = Math.max(2 * 3600_000, Math.min(18 * 3600_000, baseDur));
  const n = Math.max(10, Math.min(200, Math.round(q / 120)));
  const baseAmount = q / n;
  const rnd = mulberry32((o.createdAt || 0) ^ 0xabcdef01);
  const ticks = [];
  let cum = 0;
  for (let i = 1; i <= n; i++) {
    const f = (rnd() + rnd()) / 2;
    const t = o.createdAt + Math.round(f * dur);
    let amount = Math.max(1, Math.round(baseAmount * (0.7 + rnd() * 0.6)));
    if (cum + amount > q) amount = q - cum;
    if (amount <= 0) break;
    cum += amount;
    const nightSlow = o.night === "slow" && isNight(t) ? 0.5 : 1;
    const drop = Math.max(1, Math.round(amount * nightSlow));
    ticks.push({
      t,
      amount: drop,
      likes: Math.round((drop / q) * (o.likes || 0)),
      cumulative: Math.min(cum, q),
    });
    if (cum >= q) break;
  }
  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

// Organic, human-like delivery. Session clusters, jittered batch sizes, natural
// ramp-up/down, unpredictable total window. Seeded by order id + createdAt so
// it's stable across renders yet unique per order.
function organicSchedule(o) {
  const q = o.quantity;
  let seed = (o.createdAt || 0) ^ (typeof o.id === "string" ? o.id.length * 2654435761 : 0);
  const rnd = mulberry32(seed);

  const baseHours = (q / 1000) * (1 + rnd() * 1.8);
  const dur = Math.max(2 * 3600_000, Math.min(20 * 3600_000, baseHours * 3600_000));
  const sessions = 3 + Math.floor(rnd() * 5);

  const centers = [];
  let acc = 0.06 + rnd() * 0.1;
  for (let s = 0; s < sessions; s++) {
    centers.push(acc);
    acc += 0.14 + rnd() * 0.22;
  }
  const lastC = centers[centers.length - 1] || 1;
  for (let s = 0; s < centers.length; s++) centers[s] = centers[s] / (lastC * 1.15);

  const maxFit = Math.max(1, Math.floor(dur / (18 * 60_000)));
  const n = Math.max(1, Math.min(maxFit, Math.round(q / 120)));
  const baseAmount = q / n;
  const ticks = [];
  let cum = 0;
  let lastT = 0;

  for (let i = 0; i < n; i++) {
    const p = i / n;
    let si = 0;
    let best = Infinity;
    for (let s = 0; s < centers.length; s++) {
      const d = Math.abs(centers[s] - p);
      if (d < best) { best = d; si = s; }
    }
    const jitter = (rnd() + rnd() + rnd() - 1.5) * 0.08;
    const f = Math.max(0.02, Math.min(0.98, centers[si] + jitter));
    let t = o.createdAt + Math.round(f * dur);

    const isFirst = lastT === 0;
    if (isFirst) {
      t = o.createdAt + 60_000;
    } else {
      if (t - lastT < 15 * 60_000) {
        t = lastT + (15 + rnd() * 15) * 60_000;
      }
      // Avoid deep-night pushes (except the very first 1-minute drop).
      if (isNight(t)) {
        const d = new Date(t + IST);
        d.setUTCHours(7, 0, 0, 0);
        let nt = d.getTime() - IST;
        if (nt <= t) nt += 86_400_000;
        const f2 = (nt - o.createdAt) / dur;
        if (f2 > 0 && f2 < 1) t = nt;
      }
    }
    lastT = t;

    let amount = Math.max(1, Math.round(baseAmount * (0.55 + rnd() * 0.9)));
    if (cum + amount > q) amount = q - cum;
    if (amount <= 0) break;
    cum += amount;
    const nightSlow = o.night === "slow" && isNight(t) ? 0.5 : 1;
    const drop = Math.min(MAX_DROP, Math.max(q >= 100 ? FLOOR_STEALTH : 1, Math.round(amount * nightSlow)));
    ticks.push({ t, amount: drop, likes: Math.round((drop / q) * (o.likes || 0)), cumulative: Math.min(cum, q) });
    if (cum >= q) break;
  }

  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

// Organic 10: human-like delivery with small (10–40) unit drops grouped into
// activity sessions, natural ramp-up/ramp-down, jittered timing and occasional
// quiet breaks. The total window scales with quantity. Seeded per order.
function organic10Schedule(o) {
  const q = o.quantity;
  const seed = (((typeof o.id === "string" && o.id) ? hashInt(o.id) : 0) ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);
  const sessions = 3 + Math.floor(rnd() * 4); // 3–6 sessions
  const ticks = [];
  let cum = 0;
  let t = o.createdAt;
  for (let s = 0; s < sessions; s++) {
    const ramp = 0.5 + 0.9 * Math.sin((Math.PI * (s + 0.5)) / sessions);
    const dropsInSession = Math.max(2, Math.round(rnd() * 4));
    for (let d = 0; d < dropsInSession; d++) {
      if (cum >= q) break;
      let amount = Math.round((10 + rnd() * 30) * (0.7 + 0.6 * ramp));
      amount = Math.max(10, Math.min(40, amount));
      if (cum + amount > q) amount = q - cum;
      t += (2 + rnd() * 4) * 60_000;
      if (o.night === "pause" && isNight(t)) {
        const dd = new Date(t + IST);
        dd.setUTCHours(7, 0, 0, 0);
        let nt = dd.getTime() - IST;
        if (nt <= t) nt += 86_400_000;
        t = nt;
      }
      cum += amount;
      ticks.push({ t, amount, likes: Math.round((amount / q) * (o.likes || 0)), cumulative: Math.min(cum, q) });
    }
    if (s < sessions - 1 && cum < q) t += (8 + rnd() * 17) * 60_000;
  }
  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

// S-curve 10: classic sigmoid cumulative shape but with tiny 10–50 unit drops.
function scurve10Schedule(o) {
  const q = o.quantity;
  const seed = (((typeof o.id === "string" && o.id) ? hashInt(o.id) : 0) ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);
  if (q <= 50) {
    return [{ t: o.createdAt + 60_000, amount: q, likes: o.likes || 0, cumulative: q }];
  }
  const n = Math.max(6, Math.min(80, Math.round(q / 25)));
  const sizes = clampSizes(Array.from({ length: n }, () => 10 + rnd() * 40), q, 10, 50);
  const frac = (x) => {
    const raw = (v) => 1 / (1 + Math.exp(-12 * (v - 0.5)));
    return (raw(x) - raw(0)) / (raw(1) - raw(0));
  };
  const dur = Math.max(30 * 60_000, Math.round((q / 100) * 6 * 60_000));
  const ticks = [];
  let cum = 0;
  for (let i = 0; i < n; i++) {
    const x = (i + 1) / n;
    let t = o.createdAt + Math.round(frac(x) * dur);
    if (i > 0) {
      const prevT = ticks[i - 1].t;
      if (t < prevT + 3 * 60_000) t = prevT + (3 + rnd() * 5) * 60_000;
    }
    if (o.night === "pause" && isNight(t)) {
      const d = new Date(t + IST);
      d.setUTCHours(7, 0, 0, 0);
      let nt = d.getTime() - IST;
      if (nt <= t) nt += 86_400_000;
      t = nt;
    }
    cum += sizes[i];
    ticks.push({ t, amount: sizes[i], likes: Math.round((sizes[i] / q) * (o.likes || 0)), cumulative: Math.min(cum, q) });
  }
  ticks.sort((a, b) => a.t - b.t);
  let lastT = o.createdAt;
  for (const tk of ticks) {
    if (tk.t < lastT + 3 * 60_000) tk.t = lastT + 3 * 60_000;
    lastT = tk.t;
  }
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

// Safest: extremely slow, human-like delivery. Hard rate cap of 3000 units per
// 24h (~125/hour). Tiny 5–20 unit drops, session clusters with long quiet gaps,
// ramp-up/down and a night pause, so it looks like a real person's browsing and
// is the least likely to be flagged. The window scales so that 3000 units takes
// ~24h (proportionally longer for bigger orders).
function safestSchedule(o) {
  const q = o.quantity;
  const seed = (((typeof o.id === "string" && o.id) ? hashInt(o.id) : 0) ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);
  const RATE_PER_DAY = 3000;
  const dur = Math.max(6 * 3600_000, Math.round((q / RATE_PER_DAY) * 24 * 3600_000));
  const sessions = 4 + Math.floor(rnd() * 4); // 4–7 sessions spread over the day
  const ticks = [];
  let cum = 0;
  let t = o.createdAt;

  for (let s = 0; s < sessions; s++) {
    const ramp = 0.5 + 0.9 * Math.sin((Math.PI * (s + 0.5)) / sessions);
    const dropsInSession = 8 + Math.floor(rnd() * 10); // ~8–17 tiny drops per session
    for (let d = 0; d < dropsInSession; d++) {
      if (cum >= q) break;
      let amount = Math.round((5 + rnd() * 15) * (0.7 + 0.6 * ramp));
      amount = Math.max(5, Math.min(20, amount));
      if (cum + amount > q) amount = q - cum;
      t += (6 + rnd() * 6) * 60_000;
      if (o.night === "pause" && isNight(t)) {
        const dd = new Date(t + IST);
        dd.setUTCHours(7, 0, 0, 0);
        let nt = dd.getTime() - IST;
        if (nt <= t) nt += 86_400_000;
        t = nt;
      }
      cum += amount;
      ticks.push({ t, amount, likes: Math.round((amount / q) * (o.likes || 0)), cumulative: Math.min(cum, q) });
    }
    if (s < sessions - 1 && cum < q) t += (30 + rnd() * 60) * 60_000;
  }

  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = q;
  return ticks;
}

function schedule(o) {
  // S-Curve always keeps its sigmoid shape — manual duration never overrides it.
  if (o.profile === "scurve") return sCurveSchedule(o);
  if (o.profile === "organic10") return organic10Schedule(o);
  if (o.profile === "scurve10") return scurve10Schedule(o);
  if (o.profile === "safest") return safestSchedule(o);
  if (o.autoHuman) return organicSchedule(o);
  if (o.durationMs) return timedSchedule(o);
  if (o.profile === "stealth") return organicSchedule(o);
  const p = profileParams(o);
  const ticks = [];
  let t = o.createdAt; // first drop lands at +60s below
  let cumulative = 0;
  let rnd = 7;
  let first = true;
  while (cumulative < o.quantity) {
    rnd = (rnd * 9301 + 49297) % 233280;
    const r = rnd / 233280;
    let gapMin = p.minGap;
    let gapMax = p.maxGap;
    let amountMin = p.minDrop;
    let amountMax = p.maxDrop;
    if (o.humanize) {
      if (r < 0.08) {
        gapMin += 40;
        gapMax += 90;
      } else if (r < 0.2) {
        gapMin = Math.max(1, p.minGap / 4);
        gapMax = Math.max(gapMin + 1, p.minGap / 2);
        amountMax = Math.round(p.maxDrop * 1.6);
      } else {
        gapMin *= 0.7;
        gapMax *= 1.5;
      }
    }
    // First drop lands ~1 minute after placing (original behaviour); after that,
    // apply the per-mode gap.
    t += first ? 60_000 : (gapMin + r * (gapMax - gapMin)) * 60000;
    first = false;

    // Night "pause" mode: push the drop past the 12AM–6AM window.
    if (o.night === "pause" && isNight(t)) {
      const d = new Date(t + IST);
      d.setUTCHours(7, 0, 0, 0);
      t = d.getTime() - IST;
      if (t <= 0) break;
    }
    const frac = Math.min(1, cumulative / o.quantity);
    const amount = Math.round((amountMin + r * (amountMax - amountMin)) * paceAt(o.profile, frac));
    if (amount <= 0) break;
    const nightSlow = o.night === "slow" && isNight(t) ? 0.5 : 1;
    let drop = Math.min(MAX_DROP, Math.max(1, Math.round(amount * nightSlow)));
    if (o.profile === "normal") drop = Math.min(170, Math.max(100, drop));
    if (o.profile === "turbo") drop = Math.max(100, drop);
    cumulative += drop;
    ticks.push({
      t,
      amount: drop,
      likes: Math.round((drop / o.quantity) * (o.likes || 0)),
      cumulative: Math.min(cumulative, o.quantity),
    });
  }
  if (ticks.length > 0) ticks[ticks.length - 1].cumulative = o.quantity;
  return ticks;
}

export function computeProgress(o, now) {
  const ticks = schedule(o);
  const done = ticks.filter((k) => k.t <= now);
  const cancelled = !!o.cancelled;
  const last = done[done.length - 1];
  // Freeze delivered/likes at cancellation time instead of wiping to 0 (R2).
  const cut = cancelled && o.cancelledAt ? o.cancelledAt : now;
  const doneTicks = cancelled ? ticks.filter((k) => k.t <= cut) : done;
  const lastDelivered = doneTicks[doneTicks.length - 1];
  const delivered = cancelled
    ? Math.min(o.quantity, lastDelivered ? lastDelivered.cumulative : 0)
    : Math.min(o.quantity, last ? last.cumulative : 0);
  const status = cancelled
    ? "cancelled"
    : delivered >= o.quantity
      ? "completed"
      : delivered === 0
        ? "pending"
        : "in progress";
  return { delivered, status, remains: o.quantity - delivered };
}

export function createEngine({ dir, file = "orders.json" }) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  let orders = [];

  function load() {
    try {
      orders = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
    } catch {
      orders = [];
    }
  }
  function save() {
    try {
      writeFileSync(path, JSON.stringify(orders, null, 2));
    } catch {
      /* ignore */
    }
  }

  load();

  return {
    path,
    load,
    save,
    getOrders() {
      return orders;
    },
    upsert(o) {
      const i = orders.findIndex((x) => x.id === o.id);
      if (i >= 0) orders[i] = { ...orders[i], ...o };
      else orders.push(o);
      save();
      return o;
    },
    remove(id) {
      orders = orders.filter((x) => x.id !== id);
      save();
    },
    advance(now) {
      let changed = false;
      for (const o of orders) {
        if (o.cancelled) continue;
        const s = computeProgress(o, now);
        if (o.delivered !== s.delivered) {
          o.delivered = s.delivered;
          changed = true;
        }
        if (s.status === "completed" && o.completedAt === undefined) {
          o.completedAt = now;
          changed = true;
        }
        if (o.statusTxt !== s.status) {
          o.statusTxt = s.status;
          changed = true;
        }
      }
      if (changed) save();
      return { orders: orders.length, advanced: changed };
    },
  };
}
