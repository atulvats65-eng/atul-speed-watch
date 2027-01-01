// ATUL Speed Watch — core engine: services, scheduling, progress, and
// localStorage-backed order storage. Self-contained (no external backend).

import { useSyncExternalStore } from "react";

export type ServiceKind = "views" | "likes" | "followers" | "comments" | "shares" | "saves" | "reposts";

export interface Service {
  id: string;
  name: string;
  category: string;
  kind: ServiceKind;
  rate: number; // ₹ per 1000
  min: number;
  max: number;
  /** Provider service ID (when imported from an SMM API). */
  svcId?: string;
}

// Dashboard: services are user-defined (added manually on the Services page or
// imported from the SMM API). See `store.ts` (`useServices`/`addService`). No
// hardcoded defaults — only services the user adds are shown.

export type SpeedProfile = "safe" | "normal" | "turbo" | "micro" | "scurve" | "stealth" | "rand45" | "mini10" | "organic10" | "scurve10" | "safest" | "custom" | "aiSafe";
export type NightMode = "none" | "pause" | "slow";

export interface ProfileParams {
  minDrop: number;
  maxDrop: number;
  minGap: number;
  maxGap: number;
  label: string;
}

export const PROFILES: Record<Exclude<SpeedProfile, "custom">, ProfileParams> = {
  // Original panel timing restored (per-mode gaps & drops).
  safe: { minDrop: 50, maxDrop: 100, minGap: 30, maxGap: 45, label: "Safe" },
  normal: { minDrop: 100, maxDrop: 170, minGap: 15, maxGap: 30, label: "Normal" },
  turbo: { minDrop: 200, maxDrop: 350, minGap: 8, maxGap: 15, label: "Turbo" },
  micro: { minDrop: 40, maxDrop: 70, minGap: 5, maxGap: 10, label: "Micro Fast" },
  scurve: { minDrop: 100, maxDrop: 170, minGap: 15, maxGap: 30, label: "S-Curve" },
  stealth: { minDrop: 6, maxDrop: 12, minGap: 1, maxGap: 4, label: "Stealth" },
  // Every 45 minutes, deliver a random batch of 100–250 units.
  rand45: { minDrop: 100, maxDrop: 250, minGap: 45, maxGap: 45, label: "Random 45min" },
  // Mini 10: tiny 10+ unit drops spaced randomly every 1–5 minutes.
  mini10: { minDrop: 10, maxDrop: 50, minGap: 1, maxGap: 5, label: "Mini 10" },
  // Organic 10: human-like sessions of 10+ unit drops, ramping up/down.
  organic10: { minDrop: 10, maxDrop: 40, minGap: 2, maxGap: 6, label: "Organic 10" },
  // S-curve 10: sigmoid shape but tiny 10–50 unit drops (soft curve).
  scurve10: { minDrop: 10, maxDrop: 50, minGap: 3, maxGap: 8, label: "S-Curve 10" },
  // Safest: extremely slow, human-like — ≤3000 views per 24h, tiny drops,
  // long gaps, session-based, night pause. Least likely to be flagged.
  safest: { minDrop: 5, maxDrop: 20, minGap: 6, maxGap: 12, label: "Safest" },
  // aiSafe: AI se undetectable, session-based human-like delivery.
  // Batch 10-30 units, starting long gap, sessions with long gaps between them.
  aiSafe: { minDrop: 10, maxDrop: 30, minGap: 3, maxGap: 8, label: "AI Safe (Human-like)" },
};

export interface Order {
  id: string;
  serviceId: string;
  serviceName: string;
  kind: ServiceKind;
  link: string;
  quantity: number;
  likes: number; // bonus likes dripped alongside (0 = none)
  charge: number;
  createdAt: number;
  userKey?: string; // which panel user owns this order
  profile?: SpeedProfile;
  cMinDrop?: number;
  cMaxDrop?: number;
  cMinGap?: number;
  cMaxGap?: number;
  night?: NightMode;
  humanize?: boolean;
  cancelled?: boolean;
  /** When the order was cancelled (ms epoch). Used to freeze delivered/likes at
   *  that moment instead of wiping published to 0 (R2). */
  cancelledAt?: number;
  /** Optional fixed completion window (ms from createdAt). When set, the order
   *  is scheduled to finish in exactly this time instead of using the profile's
   *  natural pace. */
  durationMs?: number;
  /** Bot-safe "auto time": picks an unpredictable window and delivers with
   *  irregular, human-like timing so automation heuristics can't flag it. */
  autoHuman?: boolean;
  /** Provider batch plan (R1). When set, the order is sent to the provider as
   *  separate action=add batches by the server-side dispatcher. */
  batches?: Batch[];
  /** When true, the UI labels this order as "simulated" (no provider key). */
  simulated?: boolean;
  /** Provider service id used for action=add (svcId of the service). */
  providerServiceId?: string;
  /** Configured likes provider service id (if `likesServiceId` is set). */
  likesServiceId?: string;
  /** Provider's order id when the order was placed with the SMM provider. */
  providerOrderId?: string;
  /** Units actually confirmed delivered by the provider (may be less than quantity). */
  providerDelivered?: number;
  /** Whether this order has been refilled at least once. */
  refilled?: boolean;
  /** How many times this order has been refilled. */
  refillCount?: number;
}

export function profileParams(o: Order): ProfileParams {
  if (o.profile === "custom") {
    const minDrop = Math.max(FLOOR_CUSTOM, o.cMinDrop ?? 100);
    const maxDrop = Math.max(minDrop, o.cMaxDrop ?? 170);
    const minGap = Math.max(1, o.cMinGap ?? 15);
    const maxGap = Math.max(minGap, o.cMaxGap ?? 30);
    return { minDrop, maxDrop, minGap, maxGap, label: "Custom" };
  }
  return PROFILES[o.profile ?? "normal"];
}

const SCURVE_PER_1000 = 15 * 60_000; // ~15 min per 1000 units (2x faster)
const SCURVE_MIN = 30 * 60_000; // minimum S-curve window (R1)
const SCURVE_MAX = 7 * 24 * 3600_000; // cap at 7 days (allows 48h custom windows)
const SCURVE_STEEP = 12;
const SCURVE_SLOT = 15 * 60_000; // nominal gap between S-curve batches
const SCURVE_BATCH_MIN = 100;
const SCURVE_BATCH_MAX = 250;
const SCURVE_TARGET_AVG = 172; // target average batch size

// Hard cap: no single drop may exceed this many units, regardless of profile.
const MAX_DROP = 250;
// Per-profile minimum drop floors (applied inside the specific schedules).
const FLOOR_STEALTH = 100;
const FLOOR_SCURVE = 100;
const FLOOR_CUSTOM = 100;

// Each standard profile gets a distinct "pace shape". Phases are
// [endFraction, multiplier] — the multiplier is applied to the base drop size as
// the order progresses, giving every mode its own delivery curve.
//  - safe:   even / steady
//  - normal: mild acceleration (slow → slightly faster)
//  - turbo:  front-loaded burst (starts big, tapers off)
//  - micro:  dense & even (tiny drops, near-flat line)
const SHAPES: Record<string, [number, number][]> = {
  safe: [[1, 1]],
  normal: [[0.5, 0.8], [1, 1.2]],
  turbo: [[0.35, 1.9], [0.7, 1.1], [1, 0.45]],
  micro: [[1, 1]],
};

function paceAt(profile: string | undefined, frac: number): number {
  const phases = profile ? SHAPES[profile] : undefined;
  if (!phases) return 1;
  let m = phases[phases.length - 1]![1];
  for (const [f, mult] of phases) {
    if (frac <= f) {
      m = mult;
      break;
    }
  }
  return m;
}

// S-Curve delivery: cumulative delivered follows a sigmoid (slow ramp-up, fast
// middle, tapering tail). No per-tick floor — small increments are accumulated
// and released only when they reach minBatch (~1% of q, capped 1..100). The
// S-Curve v2 (organic, 15-min batches): batch SIZES follow a bell shape
// (small -> peak in the middle -> small again), so the cumulative graph is a
// smooth S. Times follow a ~15-min grid with small jitter (about 13-18 min)
// plus an occasional longer pause, so batches never land on an exact clock
// pattern. Every batch is 100..250 units (except a single-batch order smaller
// than that), sizes sum exactly to quantity, and the plan is seeded per order
// so refreshes never change it.
function sCurveSchedule(o: Order): Tick[] {
  const q = o.quantity;
  const seed = (hashInt(o.id || "") ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);

  // Single batch for small orders — splitting would break the 100 minimum.
  if (q <= SCURVE_BATCH_MAX) {
    const t = o.createdAt + Math.round((13 + rnd() * 5) * 60_000);
    return [{ t, amount: q, likes: o.likes, cumulative: q }];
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
  const weights: number[] = [];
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
      const delta = sizes[i]! < SCURVE_BATCH_MAX ? 1 : -1;
      if (sizes[i]! + delta >= SCURVE_BATCH_MIN && sizes[i]! + delta <= SCURVE_BATCH_MAX) {
        sizes[i]! += delta;
        for (let j = N - 1; j >= 0; j--) {
          if (j !== i && sizes[j]! - delta >= SCURVE_BATCH_MIN && sizes[j]! - delta <= SCURVE_BATCH_MAX) {
            sizes[j]! -= delta;
            break;
          }
        }
      }
    }
  }

  const ticks: Tick[] = [];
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
    cum += sizes[i]!;
    const likes = i === N - 1 ? o.likes - likesAcc : Math.round((sizes[i]! / q) * o.likes);
    likesAcc += likes;
    ticks.push({ t, amount: sizes[i]!, likes, cumulative: cum });
  }
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}

// Round + clamp raw sizes to integers in [min,max] summing exactly to q.
function clampSizes(raw: number[], q: number, min: number, max: number): number[] {
  const sizes = raw.map((v) => Math.max(min, Math.min(max, Math.round(v))));
  for (let iter = 0; iter < 10000; iter++) {
    const sum = sizes.reduce((a, b) => a + b, 0);
    if (sum === q) break;
    const diff = q - sum;
    const order = sizes.map((s, i) => i).sort((a, b) => sizes[b]! - sizes[a]!);
    let moved = false;
    for (const idx of diff > 0 ? order : [...order].reverse()) {
      if (diff > 0 && sizes[idx]! < max) {
        sizes[idx]!++;
        moved = true;
        break;
      }
      if (diff < 0 && sizes[idx]! > min) {
        sizes[idx]!--;
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }
  return sizes;
}

// Distribute likes across ticks so they sum exactly to `totalLikes`, using the
// largest-remainder method (proportional to each tick's views). This avoids the
// rounding-to-zero problem when likes are small relative to quantity. Ticks are
// returned unchanged except their `likes` field.
function distributeLikes(ticks: Tick[], totalLikes: number): Tick[] {
  if (ticks.length === 0) return ticks;
  if (totalLikes <= 0) {
    return ticks.map((t) => ({ ...t, likes: 0 }));
  }
  const totalViews = ticks.reduce((a, t) => a + t.amount, 0) || 1;
  // Exact proportional target per tick.
  const exact = ticks.map((t) => (t.amount / totalViews) * totalLikes);
  // Floor, then distribute the leftover by largest fractional remainder.
  const base = exact.map((v) => Math.floor(v));
  let rem = totalLikes - base.reduce((a, b) => a + b, 0);
  if (rem > 0) {
    const order = exact
      .map((v, i) => ({ i, frac: v - Math.floor(v) }))
      .sort((a, b) => b.frac - a.frac);
    for (let k = 0; k < rem; k++) {
      base[order[k % order.length]!.i]!++;
    }
  }
  return ticks.map((t, i) => ({ ...t, likes: base[i]! }));
}


// Organic 10: human-like delivery with small (10–40) unit drops grouped into
// activity sessions, natural ramp-up/ramp-down, jittered timing and occasional
// quiet breaks. Drops are guaranteed to sum exactly to q (each ≥10), so batches
// keep the same sizes when passed through mergeToMin.
function organic10Schedule(o: Order): Tick[] {
  const q = o.quantity;
  const seed = (hashInt(o.id || "") ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);

  const sessions = 3 + Math.floor(rnd() * 4); // 3–6 sessions
  // Determine how many drops to emit (roughly q/20, at least sessions).
  const targetDrops = Math.max(sessions * 3, Math.round(q / 20));
  // Random sizes in [10,40], then clamped so sum === q.
  const raw = Array.from({ length: targetDrops }, () => 10 + rnd() * 30);
  const sizes = clampSizes(raw, q, 10, 40);

  const ticks: Tick[] = [];
  let cum = 0;
  let t = o.createdAt;
  let si = 0;
  for (let s = 0; s < sessions; s++) {
    const ramp = 0.5 + 0.9 * Math.sin((Math.PI * (s + 0.5)) / sessions);
    const dropsInSession = Math.max(2, Math.round(rnd() * 4) + 1);
    for (let d = 0; d < dropsInSession; d++) {
      if (si >= sizes.length || cum >= q) break;
      const amount = sizes[si]!;
      si++;
      t += (2 + rnd() * 4) * 60_000;
      if (o.night === "pause" && isNight(t)) {
        const dd = new Date(t + IST);
        dd.setUTCHours(7, 0, 0, 0);
        let nt = dd.getTime() - IST;
        if (nt <= t) nt += 86_400_000;
        t = nt;
      }
      cum += amount;
      ticks.push({ t, amount, likes: Math.round((amount / q) * o.likes), cumulative: Math.min(cum, q) });
    }
    if (s < sessions - 1 && cum < q) t += (8 + rnd() * 17) * 60_000;
  }

  // If any drops remain (more sessions needed), append them at the end.
  while (si < sizes.length && cum < q) {
    const amount = sizes[si]!;
    si++;
    t += (2 + rnd() * 4) * 60_000;
    cum += amount;
    ticks.push({ t, amount, likes: Math.round((amount / q) * o.likes), cumulative: Math.min(cum, q) });
  }

  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}

// Safest: extremely slow, human-like delivery. Hard rate cap of 3000 units per
// 24h (~125/hour). Tiny 5–20 unit drops, session clusters with long quiet gaps,
// ramp-up/down and a night pause, so it looks like a real person's browsing and
// is the least likely to be flagged. The window scales so that 3000 units takes
// ~24h (proportionally longer for bigger orders).
function safestSchedule(o: Order): Tick[] {
  const q = o.quantity;
  const seed = (hashInt(o.id || "") ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);

  const sessions = 4 + Math.floor(rnd() * 3); // 4–6 sessions
  const targetDrops = Math.max(sessions * 2, Math.round(q / 18));
  // Sizes in [10,20] so batches land between 10 and 20.
  const raw = Array.from({ length: targetDrops }, () => 10 + rnd() * 10);
  const sizes = clampSizes(raw, q, 10, 20);

  const ticks: Tick[] = [];
  let cum = 0;
  let t = o.createdAt;
  let si = 0;
  for (let s = 0; s < sessions; s++) {
    const dropsInSession = Math.max(4, Math.ceil(sizes.length / sessions));
    for (let d = 0; d < dropsInSession; d++) {
      if (si >= sizes.length || cum >= q) break;
      const amount = sizes[si]!;
      si++;
      // ~3000/day → a drop every ~5 min on average.
      t += (4 + rnd() * 6) * 60_000;
      if (o.night === "pause" && isNight(t)) {
        const dd = new Date(t + IST);
        dd.setUTCHours(7, 0, 0, 0);
        let nt = dd.getTime() - IST;
        if (nt <= t) nt += 86_400_000;
        t = nt;
      }
      cum += amount;
      ticks.push({ t, amount, likes: Math.round((amount / q) * o.likes), cumulative: Math.min(cum, q) });
    }
    if (s < sessions - 1 && cum < q) t += (20 + rnd() * 20) * 60_000;
  }
  while (si < sizes.length && cum < q) {
    const amount = sizes[si]!;
    si++;
    t += (4 + rnd() * 6) * 60_000;
    cum += amount;
    ticks.push({ t, amount, likes: Math.round((amount / q) * o.likes), cumulative: Math.min(cum, q) });
  }
  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}


// S-curve 10: classic sigmoid cumulative shape but with tiny 10–50 unit drops.
function scurve10Schedule(o: Order): Tick[] {
  const q = o.quantity;
  const seed = (hashInt(o.id || "") ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);
  if (q <= 50) {
    return [{ t: o.createdAt + 60_000, amount: q, likes: o.likes, cumulative: q }];
  }
  const n = Math.max(6, Math.min(80, Math.round(q / 25)));
  const sizes = clampSizes(
    Array.from({ length: n }, () => 10 + rnd() * 40),
    q,
    10,
    50
  );
  const frac = (x: number) => {
    const raw = (v: number) => 1 / (1 + Math.exp(-12 * (v - 0.5)));
    return (raw(x) - raw(0)) / (raw(1) - raw(0));
  };
  const dur = Math.max(30 * 60_000, Math.round((q / 100) * 6 * 60_000));
  const ticks: Tick[] = [];
  let cum = 0;
  for (let i = 0; i < n; i++) {
    const x = (i + 1) / n;
    let t = o.createdAt + Math.round(frac(x) * dur);
    if (i > 0) {
      const prevT = ticks[i - 1]!.t;
      if (t < prevT + 3 * 60_000) t = prevT + (3 + rnd() * 5) * 60_000;
    }
    if (o.night === "pause" && isNight(t)) {
      const d = new Date(t + IST);
      d.setUTCHours(7, 0, 0, 0);
      let nt = d.getTime() - IST;
      if (nt <= t) nt += 86_400_000;
      t = nt;
    }
    cum += sizes[i]!;
    ticks.push({ t, amount: sizes[i]!, likes: Math.round((sizes[i]! / q) * o.likes), cumulative: Math.min(cum, q) });
  }
  ticks.sort((a, b) => a.t - b.t);
  // Enforce a minimum 3-minute gap (including after the first drop) so the
  // sigmoid's steep middle never lands two batches together and the first one
  // doesn't hit at t=0.
  let lastT = o.createdAt;
  for (const tk of ticks) {
    if (tk.t < lastT + 3 * 60_000) tk.t = lastT + 3 * 60_000;
    lastT = tk.t;
  }
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}

const STEALTH_PER_1000 = 20 * 60_000; // ~20 min per 1000 units (2x faster)
const STEALTH_MIN = 10 * 60_000;
const STEALTH_MAX = 8 * 3600_000;

// Simple string hash used to seed per-order randomness.
function hashInt(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Deterministic PRNG (mulberry32) so the same order always produces the same
// schedule — consistent with the rest of the engine.
function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Organic, human-like delivery. Builds session clusters with variable spacing,
// jittered batch sizes, natural ramp-up/down and unpredictable total window.
// Seeded by order id + createdAt so it's stable across renders yet unique per
// order — much harder for bot / human heuristics to fingerprint.
function organicSchedule(o: Order): Tick[] {
  const q = o.quantity;
  let seed = o.createdAt ^ (typeof o.id === "string" ? o.id.length * 2654435761 : 0);
  const rnd = mulberry32(seed);

  const baseHours = (q / 1000) * (1 + rnd() * 1.8);
  const dur = Math.max(2 * 3600_000, Math.min(20 * 3600_000, baseHours * 3600_000));
  const sessions = 3 + Math.floor(rnd() * 5); // 3–7 sessions

  const centers: number[] = [];
  let acc = 0.06 + rnd() * 0.1;
  for (let s = 0; s < sessions; s++) {
    centers.push(acc);
    acc += 0.14 + rnd() * 0.22;
  }
  const lastC = centers[centers.length - 1]! || 1;
  for (let s = 0; s < centers.length; s++) centers[s] = centers[s]! / (lastC * 1.15);

  // Bound batches so they fit inside the window with a 15-min min gap AND keep
  // each batch >= 100 — prevents stall while keeping human cadence.
  const maxFit = Math.max(1, Math.floor(dur / (18 * 60_000)));
  const n = Math.max(1, Math.min(maxFit, Math.round(q / 120)));
  const baseAmount = q / n;
  const ticks: Tick[] = [];
  let cum = 0;
  let lastT = 0;

  for (let i = 0; i < n; i++) {
    const p = i / n;
    let si = 0;
    let best = Infinity;
    for (let s = 0; s < centers.length; s++) {
      const d = Math.abs(centers[s]! - p);
      if (d < best) { best = d; si = s; }
    }
    const jitter = (rnd() + rnd() + rnd() - 1.5) * 0.08;
    const f = Math.max(0.02, Math.min(0.98, centers[si]! + jitter));
    let t = o.createdAt + Math.round(f * dur);

    const isFirst = lastT === 0;
    if (isFirst) {
      t = o.createdAt + 60_000;
    } else {
      // Enforce a minimum 15-minute gap between consecutive drops (human-like).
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
    // Human-like batches stay >= 100 (when the order is big enough) — no tiny drops.
    const drop = Math.min(MAX_DROP, Math.max(q >= 100 ? FLOOR_STEALTH : 1, Math.round(amount * nightSlow)));
    ticks.push({ t, amount: drop, likes: Math.round((drop / q) * o.likes), cumulative: Math.min(cum, q) });
    if (cum >= q) break;
  }

  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}

// Stealth delivery: mimics a real human. Small organic batches, session-based
// activity separated by long gaps, randomized timing, natural ramp-up/taper,
// and no late-night pushing. Hard for human/AI heuristics to flag as bot work.
function stealthSchedule(o: Order): Tick[] {
  return organicSchedule(o);
}

function stealthScheduleLegacy(o: Order): Tick[] {
  const q = o.quantity;
  const duration = Math.min(STEALTH_MAX, Math.max(STEALTH_MIN, (q / 1000) * STEALTH_PER_1000));
  const rnd = mulberry32(o.createdAt ^ 0x5f3759df);

  // --- organic batch sizes (small, variable) ---
  const batches = Math.max(20, Math.min(500, Math.round(q / 18)));
  const sizes: number[] = [];
  let raw = 0;
  for (let i = 0; i < batches; i++) {
    const s = 6 + rnd() * 90;
    sizes.push(s);
    raw += s;
  }
  const scale = q / raw;

  // --- session centers (increasing, jittered) ---
  const sessionCount = Math.max(3, Math.min(10, Math.round(batches / 55)));
  const centers: number[] = [];
  for (let s = 0; s < sessionCount; s++) {
    centers.push((s + 0.15 + rnd() * 0.7) / (sessionCount - 0.35));
  }
  centers.sort((a, b) => a - b);

  const ticks: Tick[] = [];
  let delivered = 0;
  for (let i = 0; i < batches; i++) {
    const p = i / batches;
    let si = 0;
    let best = Infinity;
    for (let s = 0; s < centers.length; s++) {
      const d = Math.abs(centers[s]! - p);
      if (d < best) {
        best = d;
        si = s;
      }
    }
    const off = (rnd() + rnd() + rnd() - 1.5) * 0.04;
    const frac = Math.max(0.01, Math.min(0.99, centers[si]! + off));
    let t = o.createdAt + Math.round(frac * duration);

    // avoid mid-night delivery — looks human
    if (isNight(t)) {
      const d = new Date(t + IST);
      d.setUTCHours(7, 0, 0, 0);
      let nt = d.getTime() - IST;
      if (nt <= t) nt += 86_400_000;
      const f2 = (nt - o.createdAt) / duration;
      if (f2 > 0 && f2 < 1) {
        t = nt;
      }
    }

    let amount = Math.round(sizes[i]! * scale);
    if (delivered + amount > q) amount = q - delivered;
    if (amount <= 0) break;

    const nightSlow = o.night === "slow" && isNight(t) ? 0.5 : 1;
    const drop = Math.min(MAX_DROP, Math.max(FLOOR_STEALTH, Math.round(amount * nightSlow)));
    delivered += drop;
    if (delivered > q) delivered = q;

    ticks.push({
      t,
      amount: drop,
      likes: Math.round((drop / q) * o.likes),
      cumulative: Math.min(delivered, q),
    });
    if (delivered >= q) break;
  }
  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}

export interface Tick {
  t: number;
  amount: number;
  likes: number;
  cumulative: number;
}

const IST = 330 * 60_000; // India time (UTC+5:30)

function isNight(t: number): boolean {
  const h = new Date(t + IST).getUTCHours();
  return h >= 0 && h < 6;
}

// Fixed-duration schedule: delivers the whole quantity evenly across the chosen
// completion window so the order finishes in exactly that time and never stalls.
// Deterministic (seeded) so progress is stable across re-renders.
function timedSchedule(o: Order): Tick[] {
  const q = o.quantity;
  const dur = Math.max(60_000, o.durationMs ?? 3600_000);
  const n = Math.max(8, Math.min(240, Math.round(q / 150)));
  const baseAmount = Math.floor(q / n);
  const rnd = mulberry32(o.createdAt ^ (o.durationMs ?? 0) ^ 0x9e3779b9);
  const ticks: Tick[] = [];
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
      likes: Math.round((drop / q) * o.likes),
      cumulative: Math.min(cum, q),
    });
    if (cum >= q) break;
  }
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}

// Bot-safe auto scheduling: picks an unpredictable completion window (based on
// quantity but jittered) and delivers with irregular, human-like spread so the
// order doesn't look machine-generated. Deterministic (seeded).
function humanAutoSchedule(o: Order): Tick[] {
  return organicSchedule(o);
}

export function schedule(o: Order): Tick[] {
  const ticks = scheduleRaw(o);
  // Redistribute likes so they sum exactly to order.likes (no rounding zeros),
  // proportional to each batch's share of the total views.
  return distributeLikes(ticks, o.likes || 0);
}

// aiSafe: AI undetectable, fully random human-like delivery.
// Rules:
//   - Start: 7 minute gap before first batch
//   - Batch size: ALWAYS 10-30 units (never below 10)
//   - Gap between batches: random 6-10 minutes (no long gaps)
//   - No repeating pattern - every order is unique
//   - 3000 views takes approx 15-20 hours
function aiSafeSchedule(o: Order): Tick[] {
  const q = o.quantity;
  const seed = (hashInt(o.id || "") ^ ((o.createdAt || 0) >>> 0)) >>> 0;
  const rnd = mulberry32(seed || 1);

  // Starting gap: 7 minutes before first delivery
  const startGap = 7 * 60_000;

  const ticks: Tick[] = [];
  let cum = 0;
  let t = o.createdAt + startGap;

  while (cum < q) {
    // Random batch size 10-30 units (never below 10)
    let amount = Math.round(10 + rnd() * 20);
    if (amount < 10) amount = 10;
    if (amount > 30) amount = 30;

    // Don't exceed remaining quantity
    if (cum + amount > q) amount = q - cum;
    if (amount <= 0) break;

    cum += amount;
    ticks.push({
      t,
      amount,
      likes: Math.round((amount / q) * (o.likes || 0)),
      cumulative: Math.min(cum, q),
    });

    if (cum < q) {
      // Random gap between batches: 6-10 minutes only (no long gaps)
      const gap = 6 + rnd() * 4;
      t += gap * 60_000;
    }
  }

  ticks.sort((a, b) => a.t - b.t);
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = q;
  return ticks;
}

function scheduleRaw(o: Order): Tick[] {
  // S-Curve always keeps its sigmoid shape — manual duration never overrides it.
  if (o.profile === "scurve") return sCurveSchedule(o);
  if (o.profile === "organic10") return organic10Schedule(o);
  if (o.profile === "scurve10") return scurve10Schedule(o);
  if (o.profile === "safest") return safestSchedule(o);
  if (o.autoHuman) return humanAutoSchedule(o);
  if (o.durationMs) return timedSchedule(o);
  if (o.profile === "stealth") return stealthSchedule(o);
  if (o.profile === "aiSafe") return aiSafeSchedule(o);
  const p = profileParams(o);
  const ticks: Tick[] = [];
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
      // Anti-detection: make delivery look organic/random.
      if (r < 0.08) {
        // occasional longer pause
        gapMin += 40;
        gapMax += 90;
      } else if (r < 0.2) {
        // burst: two drops close together, slightly bigger
        gapMin = Math.max(1, p.minGap / 4);
        gapMax = Math.max(gapMin + 1, p.minGap / 2);
        amountMax = Math.round(p.maxDrop * 1.6);
      } else {
        // jitter around the base range
        gapMin *= 0.7;
        gapMax *= 1.5;
      }
    }

    // First drop lands ~1 minute after placing (original behaviour); after that,
    // apply the per-mode gap.
    t += first ? 60_000 : (gapMin + r * (gapMax - gapMin)) * 60_000;
    first = false;

    // Night "pause" mode: if the next drop would land in 12AM–6AM, push it past
    // the night window (07:00 UTC = 12:30 IST, matching the server engine) and
    // keep ticks monotonic.
    if (o.night === "pause" && isNight(t)) {
      const d = new Date(t + IST);
      d.setUTCHours(7, 0, 0, 0);
      const next = d.getTime() - IST;
      if (next > t) t = next;
      else break;
    }
    const frac = Math.min(1, cumulative / o.quantity);
    const amount = Math.round((amountMin + r * (amountMax - amountMin)) * paceAt(o.profile, frac));
    if (amount <= 0) break;

    const nightSlow = o.night === "slow" && isNight(t) ? 0.5 : 1;
    let drop = Math.min(MAX_DROP, Math.max(1, Math.round(amount * nightSlow)));
    if (o.profile === "normal") drop = Math.min(170, Math.max(100, drop));
    if (o.profile === "turbo") drop = Math.max(100, drop);
    // Clamp the final drop so we never overshoot q (keeps sum exactly = q).
    if (cumulative + drop > o.quantity) drop = o.quantity - cumulative;
    if (drop <= 0) break;
    cumulative += drop;
    ticks.push({
      t,
      amount: drop,
      likes: Math.round((drop / o.quantity) * o.likes),
      cumulative: Math.min(cumulative, o.quantity),
    });
  }
  if (ticks.length > 0) ticks[ticks.length - 1]!.cumulative = o.quantity;
  return ticks;
}

export type Status = "pending" | "in progress" | "completed" | "cancelled";

// A "batch" is one provider order (action=add) that the panel will send at time
// `t`. Batches are produced from the schedule by merging small ticks up to the
// provider's per-service minimum (mergeToMin).
export interface Batch {
  index: number;
  t: number;
  quantity: number;
  likes: number;
  state?: "scheduled" | "sending" | "sent" | "failed" | "cancelled";
  /** Which provider (0-based index into extraProviders) this batch goes to. */
  providerIndex?: number;
  providerOrderId?: string;
  providerStatus?: string;
  attempts?: number;
  lastError?: string;
}

// Minimum/maximum provider batch size (per user requirement).
export const BATCH_MIN_QTY = 100;
export const BATCH_MAX_QTY = 250;

// Merge ticks into batches of at least `min` units and at most `max` units.
// Batches above `max` are split. The remainder is carried forward; the last
// batch absorbs leftover if it stays <= max. The sum of batch quantities always
// equals the sum of the input tick amounts.
export function mergeToMin(ticks: Tick[], min: number, max: number = BATCH_MAX_QTY): Batch[] {
  const floor = Math.max(1, Math.floor(min || 1));
  const cap = Math.max(1, Math.floor(max || BATCH_MAX_QTY));
  const batches: Batch[] = [];
  let acc = 0;
  let accLikes = 0;
  let firstT = 0;
  for (const tk of ticks) {
    // A single tick larger than cap must be split into multiple batches.
    let remaining = tk.amount;
    let likesTotal = tk.likes;
    while (remaining > 0) {
      if (acc === 0) firstT = tk.t;
      const space = cap - acc;
      if (acc >= floor && space <= 0) {
        batches.push({ index: batches.length, t: firstT, quantity: acc, likes: accLikes });
        acc = 0;
        accLikes = 0;
        continue;
      }
      const take = Math.min(remaining, space > 0 ? space : cap);
      acc += take;
      accLikes += Math.round((take / tk.amount) * likesTotal);
      remaining -= take;
      if (acc >= floor) {
        batches.push({ index: batches.length, t: firstT, quantity: acc, likes: accLikes });
        acc = 0;
        accLikes = 0;
      }
    }
  }
  if (acc > 0) {
    if (batches.length > 0) {
      const lastB = batches[batches.length - 1]!;
      if (lastB.quantity + acc <= cap) {
        // Merge leftover into last batch if it fits
        lastB.quantity += acc;
        lastB.likes += accLikes;
      } else if (acc < floor) {
        // Leftover is below floor — split it across existing batches instead of
        // creating a sub-floor batch that providers may reject.
        let remaining = acc;
        let bi = batches.length - 1;
        while (remaining > 0 && bi >= 0) {
          const b = batches[bi]!;
          const space = cap - b.quantity;
          if (space > 0) {
            const take = Math.min(remaining, space);
            b.quantity += take;
            b.likes += Math.round((take / acc) * accLikes);
            remaining -= take;
          }
          bi--;
        }
      } else {
        batches.push({ index: batches.length, t: firstT, quantity: acc, likes: accLikes });
      }
    } else {
      batches.push({ index: 0, t: firstT, quantity: acc, likes: accLikes });
    }
  }
  return batches;
}


// Assign round-robin provider indices to batches so each batch goes to a
// different provider (provider 0, provider 1, provider 2, provider 0, ...).
// If there are no extra providers, all batches get providerIndex undefined
// (use the main provider).
export function assignProviderIndices(
  batches: Batch[],
  extraProviders: { url: string; key: string }[] = [],
): Batch[] {
  if (extraProviders.length === 0) return batches;
  return batches.map((b, i) => ({
    ...b,
    providerIndex: i % extraProviders.length,
  }));
}

// Calculate how many units remain to be delivered for refill purposes.
// Returns remaining units and the last batch index used.
export function calcRefillRemaining(o: Order, now: number): {
  remaining: number;
  deliveredByProvider: number;
  lastBatchIndex: number;
} {
  const providerDelivered = Math.min(o.providerDelivered ?? 0, o.quantity);
  const remaining = Math.max(0, o.quantity - providerDelivered);
  const lastBatchIdx = o.batches ? o.batches.length - 1 : -1;
  return { remaining, deliveredByProvider: providerDelivered, lastBatchIndex: lastBatchIdx };
}

// Create refill batches for the remaining units, continuing provider rotation
// from where the last batch left off.
export function createRefillBatches(
  o: Order,
  extraProviders: { url: string; key: string }[] = [],
): Batch[] {
  const { remaining } = calcRefillRemaining(o, Date.now());
  if (remaining <= 0) return [];

  // Build a synthetic tick for the remaining quantity at now + 1 min
  const tick: Tick = {
    t: Date.now() + 60_000,
    amount: remaining,
    likes: Math.round((remaining / o.quantity) * (o.likes || 0)),
    cumulative: o.quantity,
  };

  const batches = mergeToMin([tick], 10);
  // Continue provider rotation from the next index after the last batch
  const startIdx = (o.batches ? o.batches.length : 0) % Math.max(1, extraProviders.length);
  return batches.map((b, i) => ({
    ...b,
    providerIndex: extraProviders.length > 0 ? (startIdx + i) % extraProviders.length : undefined,
  }));
}

export interface Progress {
  ticks: Tick[];
  done: Tick[];
  next?: Tick;
  delivered: number;
  likes: number;
  remains: number;
  status: Status;
  eta: number;
  pct: number;
}

export function progress(o: Order, now: number): Progress {
  const ticks = schedule(o);
  const done = ticks.filter((k) => k.t <= now);
  const cancelled = !!o.cancelled;
  const last = done.at(-1);
  // When cancelled, freeze delivered/likes at the moment of cancellation instead
  // of wiping to 0 (R2). Future drops never happen.
  const cut = cancelled && o.cancelledAt ? o.cancelledAt : now;
  const doneTicks = cancelled ? ticks.filter((k) => k.t <= cut) : done;
  const lastDelivered = doneTicks.at(-1);
  const delivered = cancelled
    ? Math.min(o.quantity, lastDelivered?.cumulative ?? 0)
    : Math.min(o.quantity, last?.cumulative ?? 0);
  const likes = cancelled ? (lastDelivered?.likes ?? 0) : last?.likes ?? 0;
  const status: Status = cancelled ? "cancelled" : delivered >= o.quantity ? "completed" : delivered === 0 ? "pending" : "in progress";
  return {
    ticks,
    done,
    next: cancelled ? undefined : done.length < ticks.length ? ticks[done.length] : undefined,
    delivered,
    likes,
    remains: o.quantity - delivered,
    status,
    eta: ticks.at(-1)?.t ?? o.createdAt,
    pct: Math.round((delivered / o.quantity) * 100),
  };
}

export function newOrderId() {
  // crypto.randomUUID gives a collision-free id (E8). Keep a short human display.
  const c = globalThis.crypto as Crypto | undefined;
  const uuid = c?.randomUUID ? c.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return "AT" + uuid.replace(/-/g, "").slice(0, 10).toUpperCase();
}

export function chargeFor(service: Service, quantity: number, likes: number): number {
  const base = (quantity / 1000) * service.rate;
  const likesCost = (likes / 1000) * 25;
  return Math.round((base + likesCost) * 100) / 100;
}
