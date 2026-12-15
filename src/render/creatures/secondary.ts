import { B } from './rig';

// Secondary animation primitives (visual plan §A4, §A7, §A8). Pure; no three.js.
// - Inertialization (Bollo, GDC 2018): on a clip change the new pose plays at once and the difference from the
//   old output decays to zero with a quintic that starts at the old output's velocity. Nothing freezes
//   mid-stride, and it is cheaper than evaluating two clips through a crossfade.
// - Critically damped springs (Holden, "Spring-It-On"): exact solution, so the result is independent of dt.
// - Blinks: hash-seeded, irregular intervals per individual.
// - Idle life (stage W8): scratches, yawns, weight shifts, glances and nods, hash-scheduled per individual.

/** Scalar inertialization offset at time t for an initial offset x0, offset velocity v0 and duration t1 (tests; allocates). */
export function inertialize(x0: number, v0: number, t1: number, t: number): number {
  const c = new Float64Array(7);
  inertCoeffs(x0, v0, t1, c, 0);
  return inertEval(c, 0, t);
}

/**
 * Quintic coefficients [A, B, C, a0/2, v0, x0] plus the (possibly shortened) duration in slot 6 are written to
 * out[o..o+6]. The velocity is clamped so the offset never moves away from zero, and the duration shortened
 * so a fast approach cannot overshoot (Bollo's rules).
 */
export function inertCoeffs(x0: number, v0: number, t1: number, out: Float64Array | Float32Array, o: number): void {
  const sgn = x0 < 0 ? -1 : 1;
  const x = x0 * sgn;
  let v = v0 * sgn;
  if (v > 0) v = 0;
  let T = t1;
  if (v < 0) T = Math.min(T, -5 * x / v);
  if (!(T > 1e-4) || x < 1e-7) { for (let k = 0; k < 7; k++) out[o + k] = 0; return; }
  const T2 = T * T, T3 = T2 * T;
  const a = (-8 * v * T - 20 * x) / T2;
  out[o] = sgn * -(a * T2 + 6 * v * T + 12 * x) / (2 * T3 * T2);
  out[o + 1] = sgn * (3 * a * T2 + 16 * v * T + 30 * x) / (2 * T2 * T2);
  out[o + 2] = sgn * -(3 * a * T2 + 12 * v * T + 20 * x) / (2 * T3);
  out[o + 3] = sgn * a / 2;
  out[o + 4] = sgn * v;
  out[o + 5] = sgn * x;
  if (out.length > o + 6) out[o + 6] = T;
}
/** Evaluates coefficients written by inertCoeffs at time t (0 past the end). */
export function inertEval(c: Float64Array | Float32Array, o: number, t: number): number {
  const T = c.length > o + 6 ? c[o + 6] : Infinity;
  if (t >= T) return 0;
  return ((((c[o] * t + c[o + 1]) * t + c[o + 2]) * t + c[o + 3]) * t + c[o + 4]) * t + c[o + 5];
}

/** Inertialization state for a flat pose buffer of n channels. */
export interface Inertia { n: number; coef: Float32Array; t: number; end: number; }
export function createInertia(n: number): Inertia { return { n, coef: new Float32Array(n * 7), t: 0, end: 0 }; }

/**
 * Starts a transition: offset = src − dst per channel, offset velocity = srcVel (the new clip is taken as still
 * at its start). mask(i) = false leaves channel i out of the blend (e.g. IK targets of a limb that was not
 * under IK). Chains cleanly: src should be the current blended output.
 */
const SI_DUR = new Float64Array(1);
export function startInertia(s: Inertia, src: Float32Array, srcVel: Float32Array, dst: Float32Array, duration: number, skip?: Uint8Array): void {
  SI_DUR[0] = duration;
  startInertiaAt(s, src, srcVel, dst, SI_DUR, 0, skip);
}
export function startInertiaAt(s: Inertia, src: Float32Array, srcVel: Float32Array, dst: Float32Array, durArr: Float64Array, durIdx: number, skip?: Uint8Array): void {
  const duration = durArr[durIdx];
  let end = 0;
  const coef = s.coef, n = s.n;
  for (let i = 0; i < n; i++) {
    const o = i * 7;
    if (skip && skip[i]) { for (let k = 0; k < 7; k++) coef[o + k] = 0; continue; }
    const x0 = src[i] - dst[i], v0 = srcVel[i];
    const sgn = x0 < 0 ? -1 : 1, x = x0 * sgn;
    let v = v0 * sgn;
    if (v > 0) v = 0;
    let T = duration;
    if (v < 0) { const tCap = -5 * x / v; if (tCap < T) T = tCap; }
    if (!(T > 1e-4) || x < 1e-7) { for (let k = 0; k < 7; k++) coef[o + k] = 0; continue; }
    const T2 = T * T, T3 = T2 * T, a = (-8 * v * T - 20 * x) / T2;
    coef[o] = sgn * -(a * T2 + 6 * v * T + 12 * x) / (2 * T3 * T2);
    coef[o + 1] = sgn * (3 * a * T2 + 16 * v * T + 30 * x) / (2 * T2 * T2);
    coef[o + 2] = sgn * -(3 * a * T2 + 12 * v * T + 20 * x) / (2 * T3);
    coef[o + 3] = sgn * a / 2;
    coef[o + 4] = sgn * v;
    coef[o + 5] = sgn * x;
    coef[o + 6] = T;
    if (T > end) end = T;
  }
  s.t = 0; s.end = end;
}
/** Adds the decaying offsets onto dst (the freshly evaluated new clip) after advancing by dt. */
export function applyInertia(s: Inertia, dst: Float32Array, dt: number): boolean {
  if (s.t >= s.end) return false;
  s.t += dt;
  if (s.t >= s.end) return false;
  const t = s.t, c = s.coef, n = s.n;
  for (let i = 0; i < n; i++) {
    const o = i * 7, T = c[o + 6];
    if (T > 0 && t < T) dst[i] += ((((c[o] * t + c[o + 1]) * t + c[o + 2]) * t + c[o + 3]) * t + c[o + 4]) * t + c[o + 5];
  }
  return true;
}
/** Allocation-free applyInertia reading dt from dtArr[dtIdx] (GP-1). */
export function applyInertiaAt(s: Inertia, dst: Float32Array, dtArr: Float64Array, dtIdx: number): boolean {
  if (s.t >= s.end) return false;
  s.t += dtArr[dtIdx];
  if (s.t >= s.end) return false;
  const t = s.t, c = s.coef, n = s.n;
  for (let i = 0; i < n; i++) {
    const o = i * 7, T = c[o + 6];
    if (T > 0 && t < T) dst[i] += ((((c[o] * t + c[o + 1]) * t + c[o + 2]) * t + c[o + 3]) * t + c[o + 4]) * t + c[o + 5];
  }
  return true;
}

// ---------------------------------------------------------------------------
// Springs
// ---------------------------------------------------------------------------
const LN2x4 = 4 * Math.LN2;
/** Critically damped spring toward goal with the given half-life (s). State {x, v}; exact for any dt. */
export function springStep(s: { x: number; v: number }, goal: number, halflife: number, dt: number): void {
  const y = LN2x4 / (halflife + 1e-5) / 2;
  const j0 = s.x - goal, j1 = s.v + j0 * y;
  const e = Math.exp(-y * dt);
  s.x = e * (j0 + j1 * dt) + goal;
  s.v = e * (s.v - j1 * y * dt);
}
/** Allocation-free springStep reading [goal, halflife, dt] from args[0..2] (GP-1). */
export function springStepAt(s: { x: number; v: number }, args: Float64Array): void {
  const goal = args[0], dt = args[2];
  const y = LN2x4 / (args[1] + 1e-5) / 2;
  const j0 = s.x - goal, j1 = s.v + j0 * y;
  const e = Math.exp(-y * dt);
  s.x = e * (j0 + j1 * dt) + goal;
  s.v = e * (s.v - j1 * y * dt);
}

// ---------------------------------------------------------------------------
// Blinks: irregular, per-individual, deterministic (hash of id and blink count). Intervals 2–10 s with 15%
// double blinks (design assumption; rates vary widely with arousal in primates).
// ---------------------------------------------------------------------------
function _hashUnit(id: number, salt: number): number {
  let h = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39) ^ Math.imul((salt | 0) + 0x632be5ab, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
export function hashUnit(id: number, salt: number): number { return _hashUnit(id, salt); }
export interface Blink { next: number; count: number; }
export function createBlink(id: number): Blink { return { next: _hashUnit(id, 1) * 6, count: 0 }; }
/** Eyelid closure 0..1 at time t (s); advances the schedule. A blink closes for ~0.13 s; `dur` lengthens it (stage W8:
 * a sleepy animal blinks slowly, up to BLINK_SLOW; a stylization). With the default `dur` the schedule is what it was. */
export function blinkAt(b: Blink, id: number, t: number, dur = 0.13): number {
  while (t > b.next + dur + 0.01) {
    b.count++;
    const r = _hashUnit(id, 7 + b.count);
    // (A double blink follows after 0.28 s; a slow blink is given the time to end first.)
    b.next += r < 0.15 ? Math.max(0.28, dur + 0.05) : 2 + 8 * _hashUnit(id, 1009 + b.count);
  }
  const u = (t - b.next) / dur;
  return u > 0 && u < 1 ? Math.sin(Math.PI * u) : 0;
}
/** Allocation-free blinkAt reading [t, dur] from args[0..1], writing closure 0..1 to args[2] (GP-1). */
export function blinkAtArr(b: Blink, id: number, args: Float64Array): void {
  const t = args[0], dur = args[1];
  const idMix = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39);
  while (t > b.next + dur + 0.01) {
    b.count++;
    let h = idMix ^ Math.imul(((7 + b.count) | 0) + 0x632be5ab, 0x85ebca6b);
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
    const r = (h >>> 0) / 4294967296;
    const dNext = dur + 0.05;
    if (r < 0.15) {
      b.next += 0.28 > dNext ? 0.28 : dNext;
    } else {
      h = idMix ^ Math.imul(((1009 + b.count) | 0) + 0x632be5ab, 0x85ebca6b);
      h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
      b.next += 2 + 8 * ((h >>> 0) / 4294967296);
    }
  }
  const u = (t - b.next) / dur;
  args[2] = u > 0 && u < 1 ? Math.sin(Math.PI * u) : 0;
}
/** Seconds a blink lasts at full sleepiness (design assumption). */
export const BLINK_SLOW = 0.42;

// ---------------------------------------------------------------------------
// Ear flicks (wave C2-D, gate GK-16): discrete events, never a sine. Flick n starts EAR_GAP[0] + (EAR_GAP[1] −
// EAR_GAP[0]) × hashUnit(id, EAR_SALT + n) seconds after flick n − 1, so gaps lie in [3, 15] s and successive gaps
// are independent draws. Each flick takes one ear or both (by hash), snaps back over the first EAR_SNAP of its
// length and settles over the rest, at a strength of its own. Gaps, lengths and shares are design assumptions.
// ---------------------------------------------------------------------------
const K_EAR_GAP0 = 3, K_EAR_GAP1 = 15, K_EAR_S = 0.24, K_EAR_SNAP = 0.3, K_EAR_RAD = 0.25;
export const EAR_GAP = [K_EAR_GAP0, K_EAR_GAP1] as const;
/** Seconds a flick lasts, the share of it spent snapping back, and the yaw (rad) of a full flick on the ear bone. */
export const EAR_FLICK_S = K_EAR_S, EAR_SNAP = K_EAR_SNAP, EAR_FLICK_RAD = K_EAR_RAD;
const EAR_SALT = 9101;
/** Seconds from the start of flick n − 1 to the start of flick n. */
export function earFlickGap(id: number, n: number): number { return K_EAR_GAP0 + (K_EAR_GAP1 - K_EAR_GAP0) * _hashUnit(id, EAR_SALT + n); }
/** Schedule slots: the start (s) and number of the current flick, the time (s) to evaluate at (earFlickStep), the start
 * of the next flick, and the current flick's strength and side draw (drawn once, when the flick is scheduled). */
export const EF = { start: 0, n: 1, t: 2, next: 3, k: 4, side: 5 } as const;
export function createEarFlick(id: number): Float64Array {
  const e = new Float64Array(6);
  e[0] = -Infinity; e[1] = -1; e[3] = earFlickGap(id, 0) * _hashUnit(id, EAR_SALT - 1);
  return e;
}
export function earFlickStep(e: Float64Array, id: number, out: Float32Array, o = 0): void {
  const t = e[2];
  if (t >= e[3]) {
    const idMix = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39);
    while (t >= e[3]) {
      const n = e[1] + 1, start = e[3];
      e[0] = start; e[1] = n;
      let h = idMix ^ Math.imul(((EAR_SALT + n + 1) | 0) + 0x632be5ab, 0x85ebca6b);
      h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
      e[3] = start + K_EAR_GAP0 + (K_EAR_GAP1 - K_EAR_GAP0) * ((h >>> 0) / 4294967296);
      h = idMix ^ Math.imul(((EAR_SALT + 50000 + n) | 0) + 0x632be5ab, 0x85ebca6b);
      h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
      e[4] = 0.6 + 0.4 * ((h >>> 0) / 4294967296);
      h = idMix ^ Math.imul(((EAR_SALT + 70000 + n) | 0) + 0x632be5ab, 0x85ebca6b);
      h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
      e[5] = (h >>> 0) / 4294967296;
    }
  }
  const u = (t - e[0]) / K_EAR_S;
  if (u >= 0 && u < 1) {
    const a = u < K_EAR_SNAP ? u / K_EAR_SNAP : 1 - (u - K_EAR_SNAP) / (1 - K_EAR_SNAP), f = e[4] * a * a * (3 - 2 * a), side = e[5];
    out[o] = side < 0.65 ? f : 0; out[o + 1] = side >= 0.35 ? f : 0;
    return;
  }
  out[o] = 0; out[o + 1] = 0;
}
/** earFlickStep at time t (s), for callers off the hot path. */
export function earFlickAt(e: Float64Array, id: number, t: number, out: Float32Array, o = 0): void { e[EF.t] = t; earFlickStep(e, id, out, o); }
/** Adds flick weights (earFlickAt) to the ear bones of a pose buffer: each ear swings back about its vertical axis. */
export function addEarFlick(v: Float32Array, left: number, right: number): void {
  v[B.earL * 3 + 1] += EAR_FLICK_RAD * left;
  v[B.earR * 3 + 1] -= EAR_FLICK_RAD * right;
}

// ---------------------------------------------------------------------------
// Idle life (stage W8): one-shot events over any stationary clip, hash-scheduled per animal as blinks are. A
// STYLIZATION throughout: kinds, shares, gaps and durations are design assumptions chosen so that a resting party
// reads as alive (no rate of yawning, shifting or glancing in wild chimpanzees is in docs/research.md, and the rates
// drawn here are not meant to be read off the screen). One finding is sourced and enters through the scratch drive:
// self-scratching stays raised for the ten minutes after aggression received [M captive, fraser2008]. The schedule
// is a pure function of the animal's id, the event number and the drives passed in; two animals never share a
// schedule, so neighbours are not in step.
// ---------------------------------------------------------------------------
export const IDLE = { none: 0, scratch: 1, yawn: 2, shift: 3, glance: 4, nod: 5 } as const;
/** Where a scratch goes (the layer turns it into a point on the animal's own posed body: idle.ts SCRATCH_POINT). */
export const SCRATCH = { flank: 0, thigh: 1, head: 2 } as const;
/** Bit of an event kind in the `allow` mask of idleStep. */
export const idleBit = (kind: number) => 1 << kind;
/** Seconds between the end of one event and the start of the next at the idle rate 1 (uniform by hash). */
export const IDLE_GAP = [6, 20] as const;
/** Share of events by kind at baseline drives (scratch, yawn, weight shift, glance); a nod only enters when asked (NOD_SHARE). */
export const IDLE_SHARE = [0, 0.22, 0.06, 0.34, 0.38, 0] as const;
export const NOD_SHARE = 0.3;
/** An animal that has just become still (it was walking, calling, in a decision beat) waits at least this long on the idle clock. */
export const IDLE_SETTLE = 3;
/**
 * Stage W12: and up to this much longer, by the animal and the number of its next event (idleSettle). The wait used to
 * be IDLE_SETTLE for everyone, so whatever held the idle life of several animals at once and let it go at once (a
 * time-lapse that stops, a call they all listen to, a walk they end together) had every one of them start an event
 * in the same frame three seconds later (measured: twelve of twelve). A design assumption, like the gaps.
 */
export const IDLE_SETTLE_SPREAD = 9;
export function idleSettle(id: number, n: number): number { return IDLE_SETTLE + IDLE_SETTLE_SPREAD * hashUnit(id, 8001 + n); }
export interface Idle {
  /** Idle seconds accrued (real seconds × the idle rate): gaps are measured on this clock. */
  clock: number;
  /** Idle-clock time at which the next event starts. */
  next: number;
  /** Events scheduled so far (the hash index). */
  n: number;
  /** The event under way (IDLE), with its site and side for a scratch, real seconds since it began and its length. */
  kind: number; site: number; side: 0 | 1; t: number; dur: number;
  /** Weight shift: the lean held now (−1 .. 1) and the one it came from. */
  lean: number; leanFrom: number;
  /** Cached settle wait for event n (avoids re-hashing every frame while allow === 0; GP-1). */
  waitN: number; wait: number;
}
export function createIdle(id: number): Idle {
  return { clock: 0, next: 1.5 + _hashUnit(id, 2003) * IDLE_GAP[1], n: 0, kind: 0, site: 0, side: 0, t: 0, dur: 0, lean: 0, leanFrom: 0, waitN: -1, wait: 0 };
}
/**
 * How much faster idle events come at a playback rate (ecological seconds per real second): 1 at Real time and at
 * Watch 4×, 3 from 36 s/s on (so at 1 min/s). Events keep their own length in real seconds, so at 1 min/s a resting
 * bout of ten simulated minutes (ten seconds on screen) still shows one or two of them. Design assumption.
 */
export function idleRate(simRate: number): number { const r = Math.sqrt(Math.max(0, simRate) / 4); return r < 1 ? 1 : r > 3 ? 3 : r; }
/** Ends the event under way (the animal moved off, or the clip no longer allows it) and waits a short gap. */
export function idleCancel(s: Idle): void { if (s.kind !== IDLE.none) { s.kind = IDLE.none; s.t = 0; s.dur = 0; s.leanFrom = s.lean; s.next = s.clock + 2; } }
/**
 * An event that started and could not be drawn uses up its turn (stage W11): a glance with nobody near to glance at.
 * The schedule waits as long as the event would have lasted (`rate` turns its real seconds into idle seconds) and then
 * the ordinary gap, exactly as if it had run. Before this the turn was cancelled and drawn again after 2 idle seconds,
 * so an animal with no neighbour within reach went through its turns three to five times as fast as one in company,
 * and every turn that was not a glance came that much sooner (measured on the field map at Real time: 2.9 weight
 * shifts a minute for an animal feeding alone in a crown against 1.5 for one with a neighbour). Pass the drives the
 * step was given.
 */
export function idleSpend(s: Idle, id: number, rate: number, scratchK = 1, yawnK = 1, nodK = 0): void {
  if (s.kind === IDLE.none) return;
  const dur = s.dur;
  s.kind = IDLE.none; s.t = 0; s.dur = 0; s.leanFrom = s.lean;
  s.next = s.clock + dur * rate + idleGap(id, s.n, scratchK, yawnK, nodK);
}
/**
 * Advances one animal's schedule by `dt` real seconds at idle rate `rate`. `allow` is a mask of the kinds the pose
 * permits now (idleBit; 0 = the animal is not idle); `scratchK`, `yawnK` ≥ 0 multiply the baseline rate of those
 * kinds (bodystate.ts) and `nodK` > 0 lets a sleepy seated animal nod. Returns true on the call in which an event starts.
 */
function _idleGap(id: number, n: number, scratchK: number, yawnK: number, nodK: number): number {
  const m = 0.22 * scratchK + 0.06 * yawnK + 0.34 + 0.38 + 0.3 * (nodK > 0 ? nodK : 0);
  return (6 + 14 * _hashUnit(id, 3001 + n)) / (m > 1 ? m : 1);
}
export function idleStep(s: Idle, id: number, dt: number, rate: number, allow: number, scratchK = 1, yawnK = 1, nodK = 0): boolean {
  s.clock += dt * rate;
  if (!(nodK > 0)) allow &= ~(1 << 5);
  if (s.kind !== 0) {
    if (!(allow & (1 << s.kind))) { s.kind = 0; s.t = 0; s.dur = 0; s.leanFrom = s.lean; s.next = s.clock + 2; return false; }
    s.t += dt;
    if (s.t < s.dur) return false;
    s.kind = 0; s.t = 0; s.dur = 0; s.leanFrom = s.lean;
    s.next = s.clock + _idleGap(id, s.n, scratchK, yawnK, nodK);
    return false;
  }
  if (allow === 0) { const wait = 3 + 9 * _hashUnit(id, 8001 + s.n); if (s.next < s.clock + wait) s.next = s.clock + wait; return false; }
  if (s.clock < s.next) return false;
  const n = s.n++;
  const w1 = 0.22 * scratchK, w2 = 0.06 * yawnK, w3 = 0.34, w4 = 0.38, w5 = 0.3 * (nodK > 0 ? nodK : 0);
  let r = _hashUnit(id, 4001 + n) * (w1 + w2 + w3 + w4 + w5);
  let kind: number = (r -= w1) < 0 ? 1 : (r -= w2) < 0 ? 2 : (r -= w3) < 0 ? 3 : (r -= w4) < 0 || w5 <= 0 ? 4 : 5;
  if (!(allow & (1 << kind))) kind = allow & (1 << 4) ? 4 : allow & (1 << 3) ? 3 : 0;
  if (kind === 0) { s.next = s.clock + _idleGap(id, n, scratchK, yawnK, nodK); return false; }
  const h = _hashUnit(id, 5001 + n);
  s.kind = kind; s.t = 0;
  const siteR = Math.floor(_hashUnit(id, 6001 + n) * 3);
  s.site = siteR < 2 ? siteR : 2; s.side = _hashUnit(id, 7001 + n) > 0.5 ? 1 : 0;
  s.dur = kind === 1 ? 2.2 + 1.4 * h : kind === 2 ? 2.7 + 0.6 * h : kind === 3 ? 1.4 : kind === 4 ? 1.2 + 1.4 * h : 3.6;
  if (kind === 3) {
    let to = (Math.floor(h * 5) - 2) * 0.5;
    if (to === s.lean) to = to >= 1 ? -0.5 : to + 0.5;
    s.leanFrom = s.lean; s.lean = to;
  }
  return true;
}
/** Allocation-free idleStep reading [dt, rate, scratchK, yawnK, nodK] from args[0..4] (GP-1). Single self-contained function so TurboFan compiles all paths with 0 calls/boxing. */
export function idleStepAt(s: Idle, id: number, allow: number, args: Float64Array): boolean {
  const dt = args[0];
  s.clock += dt * args[1];
  if (!(args[4] > 0)) allow &= ~(1 << 5);
  const k = s.kind;
  const idMix = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39);
  if (k !== 0) {
    if ((allow & (1 << k)) === 0) { s.kind = 0; s.t = 0; s.dur = 0; s.leanFrom = s.lean; s.next = s.clock + 2; return false; }
    s.t += dt;
    if (s.t < s.dur) return false;
    s.kind = 0; s.t = 0; s.dur = 0; s.leanFrom = s.lean;
    const sc = args[2], yw = args[3], nd = args[4];
    let h = idMix ^ Math.imul(((3001 + s.n) | 0) + 0x632be5ab, 0x85ebca6b);
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
    const total = 0.22 * sc + 0.06 * yw + 0.72 + 0.3 * (nd > 0 ? nd : 0);
    s.next = s.clock + (6 + 14 * ((h >>> 0) / 4294967296)) / (total > 0.4 ? total : 0.4);
    return false;
  }
  if (allow === 0) {
    if (s.waitN !== s.n) {
      s.waitN = s.n;
      let h = idMix ^ Math.imul(((8001 + s.n) | 0) + 0x632be5ab, 0x85ebca6b);
      h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
      s.wait = 3 + 9 * ((h >>> 0) / 4294967296);
    }
    const tgt = s.clock + s.wait;
    if (s.next < tgt) s.next = tgt;
    return false;
  }
  if (s.clock < s.next) return false;
  const scratchK = args[2], yawnK = args[3], nodK = args[4];
  const n = s.n++;
  const w1 = 0.22 * scratchK, w2 = 0.06 * yawnK, w3 = 0.34, w4 = 0.38, w5 = 0.3 * (nodK > 0 ? nodK : 0);
  let h = idMix ^ Math.imul(((4001 + n) | 0) + 0x632be5ab, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  let r = ((h >>> 0) / 4294967296) * (w1 + w2 + w3 + w4 + w5);
  let kind: number = (r -= w1) < 0 ? 1 : (r -= w2) < 0 ? 2 : (r -= w3) < 0 ? 3 : (r -= w4) < 0 || w5 <= 0 ? 4 : 5;
  if (!(allow & (1 << kind))) kind = allow & (1 << 4) ? 4 : allow & (1 << 3) ? 3 : 0;
  if (kind === 0) {
    h = idMix ^ Math.imul(((3001 + n) | 0) + 0x632be5ab, 0x85ebca6b);
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
    const total = w1 + w2 + 0.72 + w5;
    s.next = s.clock + (6 + 14 * ((h >>> 0) / 4294967296)) / (total > 0.4 ? total : 0.4);
    return false;
  }
  h = idMix ^ Math.imul(((5001 + n) | 0) + 0x632be5ab, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  const hv = (h >>> 0) / 4294967296;
  h = idMix ^ Math.imul(((6001 + n) | 0) + 0x632be5ab, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  const siteR = Math.floor(((h >>> 0) / 4294967296) * 3);
  h = idMix ^ Math.imul(((7001 + n) | 0) + 0x632be5ab, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  s.kind = kind; s.t = 0;
  s.site = siteR < 2 ? siteR : 2; s.side = ((h >>> 0) / 4294967296) > 0.5 ? 1 : 0;
  s.dur = kind === 1 ? 2.2 + 1.4 * hv : kind === 2 ? 2.7 + 0.6 * hv : kind === 3 ? 1.4 : kind === 4 ? 1.2 + 1.4 * hv : 3.6;
  if (kind === 3) {
    let to = (Math.floor(hv * 5) - 2) * 0.5;
    if (to === s.lean) to = to >= 1 ? -0.5 : to + 0.5;
    s.leanFrom = s.lean; s.lean = to;
  }
  return true;
}
/** Idle seconds from the end of event n to the next: the hash gap, shortened as the drives raise the total rate. */
export function idleGap(id: number, n: number, scratchK = 1, yawnK = 1, nodK = 0): number {
  return _idleGap(id, n, scratchK, yawnK, nodK);
}
/** The lean drawn now: eased from the old position to the new one while a weight shift runs. */
export function idleLean(s: Idle): number {
  if (s.kind !== 3 || s.dur <= 0) return s.lean;
  const u = Math.min(1, s.t / s.dur), e = u * u * (3 - 2 * u);
  return s.leanFrom + (s.lean - s.leanFrom) * e;
}
/** Allocation-free idleLean writing into out[o] (GP-1). */
export function idleLeanAt(s: Idle, out: Float64Array, o = 0): void {
  if (s.kind !== 3 || s.dur <= 0) { out[o] = s.lean; return; }
  const r = s.t / s.dur, u = r < 1 ? r : 1, e = u * u * (3 - 2 * u);
  out[o] = s.leanFrom + (s.lean - s.leanFrom) * e;
}

// ---------------------------------------------------------------------------
// Attention (visual plan §A8): what an animal looks at. Candidates carry a priority (higher wins); the current
// target is held for 1.5–6 s (hash-seeded per animal and choice) unless a higher-priority one appears. Priority 0
// with key −1 is the idle scan, whose direction the caller derives from (id, choice count).
// ---------------------------------------------------------------------------
export interface AttnCand { pri: number; key: number; }
export interface Attention { key: number; pri: number; until: number; n: number; }
export function createAttention(): Attention { return { key: -1, pri: -1, until: -1, n: 0 }; }
/** Updates s from this frame's candidates at time t (s). Returns true when the target changed. */
export function selectAttention(s: Attention, cands: AttnCand[], count: number, t: number, id: number): boolean {
  let best: AttnCand | null = null;
  for (let i = 0; i < count; i++) { const c = cands[i]; if (!best || c.pri > best.pri || (c.pri === best.pri && c.key < best.key)) best = c; }
  const bestPri = best ? best.pri : 0, bestKey = best ? best.key : -1;
  let present = s.key < 0;
  for (let i = 0; i < count && !present; i++) if (cands[i].key === s.key) present = true;
  if (t < s.until && present && (bestPri <= s.pri || bestPri < 2)) return false;
  if (t < s.until && present && bestKey === s.key) return false;
  s.n++;
  const idMix = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39);
  let h0 = idMix ^ Math.imul(((311 + s.n) | 0) + 0x632be5ab, 0x85ebca6b);
  h0 ^= h0 >>> 15; h0 = Math.imul(h0, 0x2c1b3c6d); h0 ^= h0 >>> 12; h0 = Math.imul(h0, 0x297a2d39); h0 ^= h0 >>> 15;
  let h1 = idMix ^ Math.imul(((97 + s.n) | 0) + 0x632be5ab, 0x85ebca6b);
  h1 ^= h1 >>> 15; h1 = Math.imul(h1, 0x2c1b3c6d); h1 ^= h1 >>> 12; h1 = Math.imul(h1, 0x297a2d39); h1 ^= h1 >>> 15;
  const idle = bestPri <= 1 && t >= s.until && ((h0 >>> 0) / 4294967296) < 0.45;
  s.key = idle ? -1 : bestKey; s.pri = idle ? 0 : bestPri;
  s.until = t + 1.5 + 4.5 * ((h1 >>> 0) / 4294967296);
  return true;
}
/** Allocation-free selectAttention reading t from tArr[tIdx] (GP-1). */
export function selectAttentionAt(s: Attention, cands: AttnCand[], count: number, tArr: Float64Array, tIdx: number, id: number): boolean {
  const t = tArr[tIdx];
  let best: AttnCand | null = null;
  for (let i = 0; i < count; i++) { const c = cands[i]; if (!best || c.pri > best.pri || (c.pri === best.pri && c.key < best.key)) best = c; }
  const bestPri = best ? best.pri : 0, bestKey = best ? best.key : -1;
  let present = s.key < 0;
  for (let i = 0; i < count && !present; i++) if (cands[i].key === s.key) present = true;
  if (t < s.until && present && (bestPri <= s.pri || bestPri < 2)) return false;
  if (t < s.until && present && bestKey === s.key) return false;
  s.n++;
  const idMix = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39);
  let h0 = idMix ^ Math.imul(((311 + s.n) | 0) + 0x632be5ab, 0x85ebca6b);
  h0 ^= h0 >>> 15; h0 = Math.imul(h0, 0x2c1b3c6d); h0 ^= h0 >>> 12; h0 = Math.imul(h0, 0x297a2d39); h0 ^= h0 >>> 15;
  let h1 = idMix ^ Math.imul(((97 + s.n) | 0) + 0x632be5ab, 0x85ebca6b);
  h1 ^= h1 >>> 15; h1 = Math.imul(h1, 0x2c1b3c6d); h1 ^= h1 >>> 12; h1 = Math.imul(h1, 0x297a2d39); h1 ^= h1 >>> 15;
  const idle = bestPri <= 1 && t >= s.until && ((h0 >>> 0) / 4294967296) < 0.45;
  s.key = idle ? -1 : bestKey; s.pri = idle ? 0 : bestPri;
  s.until = t + 1.5 + 4.5 * ((h1 >>> 0) / 4294967296);
  return true;
}
/**
 * The weight with which the head is turned to the look point (stage W11). `clip`: the look weight the clip wrote
 * (rig.ts PI.look), 0..1 for a clip that looks at its partner by itself, and negative for a clip that needs the head
 * where it put it (−1: wholly; poses.ts crownFeed while a hand is at the mouth: the arm's angles there were solved for
 * the head as the clip tips it, and a head turned away by a gaze met the hand with its cheek). `attention`: the look
 * system's weight (creatures.ts updateAttention). The larger of the two, as before, unless the clip holds the head:
 * then the look system's weight is scaled down by the hold.
 */
export function headLook(clip: number, attention: number): number {
  return clip < 0 ? attention * (1 + (clip < -1 ? -1 : clip)) : clip > attention ? clip : attention;
}
/** Idle-scan direction for choice n: yaw offset from the heading (rad) and pitch (rad). */
export function scanAngles(id: number, n: number, out: { yaw: number; pitch: number }): void {
  const idMix = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39);
  let h0 = idMix ^ Math.imul(((503 + n) | 0) + 0x632be5ab, 0x85ebca6b);
  h0 ^= h0 >>> 15; h0 = Math.imul(h0, 0x2c1b3c6d); h0 ^= h0 >>> 12; h0 = Math.imul(h0, 0x297a2d39); h0 ^= h0 >>> 15;
  let h1 = idMix ^ Math.imul(((601 + n) | 0) + 0x632be5ab, 0x85ebca6b);
  h1 ^= h1 >>> 15; h1 = Math.imul(h1, 0x2c1b3c6d); h1 ^= h1 >>> 12; h1 = Math.imul(h1, 0x297a2d39); h1 ^= h1 >>> 15;
  out.yaw = ((h0 >>> 0) / 4294967296 - 0.5) * 2.2;
  out.pitch = ((h1 >>> 0) / 4294967296 - 0.6) * 0.5;
}

export function createHeadLag() {
  return { valid: false, previous: new Float32Array(4), lag: new Float32Array(3),
    axes: Array.from({ length: 3 }, () => ({ x: 0, v: 0 })) };
}
export type HeadLag = ReturnType<typeof createHeadLag>;
const deltaQ = new Float32Array(4), rotated = new Float32Array(6);

export function chestDriver(out: Float32Array, body: Float32Array, v: Float32Array) {
  out[0] = body[0]; out[1] = body[1]; out[2] = body[2]; out[3] = body[3];
  for (let i = B.hips * 3; i <= B.chest * 3; i += 3) {
    const x = v[i] * 0.5, y = v[i + 1] * 0.5, z = v[i + 2] * 0.5;
    const c1 = Math.cos(x), c2 = Math.cos(y), c3 = Math.cos(z);
    const s1 = Math.sin(x), s2 = Math.sin(y), s3 = Math.sin(z);
    const bx = s1 * c2 * c3 + c1 * s2 * s3, by = c1 * s2 * c3 - s1 * c2 * s3;
    const bz = c1 * c2 * s3 + s1 * s2 * c3, bw = c1 * c2 * c3 - s1 * s2 * s3;
    const ax = out[0], ay = out[1], az = out[2], aw = out[3];
    out[0] = ax * bw + aw * bx + ay * bz - az * by;
    out[1] = ay * bw + aw * by + az * bx - ax * bz;
    out[2] = az * bw + aw * bz + ax * by - ay * bx;
    out[3] = aw * bw - ax * bx - ay * by - az * bz;
  }
  const norm = Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]);
  out[0] /= norm; out[1] /= norm; out[2] /= norm; out[3] /= norm;
}

export function stepHeadLag(state: HeadLag, driver: Float32Array, dt: number, gain: number, cut: boolean) {
  HL_ARGS[0] = dt; HL_ARGS[1] = gain;
  stepHeadLagAt(state, driver, HL_ARGS, cut);
}
const HL_ARGS = new Float64Array(2);
/** Allocation-free stepHeadLag reading [dt, gain] from args[0..1] (GP-1). */
export function stepHeadLagAt(state: HeadLag, driver: Float32Array, args: Float64Array, cut: boolean) {
  const dt = args[0], gain = args[1];
  const axes = state.axes, previous = state.previous, lag = state.lag;
  if (cut || !state.valid || dt > 0.25 || gain <= 0) {
    for (let i = 0; i < 3; i++) axes[i].x = axes[i].v = lag[i] = 0;
    previous[0] = driver[0]; previous[1] = driver[1]; previous[2] = driver[2]; previous[3] = driver[3];
    state.valid = true;
    return;
  }
  if (dt <= 0) return;
  const ax = -driver[0], ay = -driver[1], az = -driver[2], aw = driver[3];
  const bx = previous[0], by = previous[1], bz = previous[2], bw = previous[3];
  let qx = ax * bw + aw * bx + ay * bz - az * by;
  let qy = ay * bw + aw * by + az * bx - ax * bz;
  let qz = az * bw + aw * bz + ax * by - ay * bx;
  let qw = aw * bw - ax * bx - ay * by - az * bz;
  previous[0] = driver[0]; previous[1] = driver[1]; previous[2] = driver[2]; previous[3] = driver[3];
  if (qw < 0) { qx = -qx; qy = -qy; qz = -qz; qw = -qw; }
  const r = Math.sqrt(qx * qx + qy * qy + qz * qz);
  const k0 = 0.10 / (r > 1e-12 ? r : 1e-12);
  const k1 = 0.045 * (r < 1e-6 ? 2 : 2 * Math.atan2(r, qw) / r) / dt;
  const k = k0 < k1 ? k0 : k1;
  // Rotate axes.x and axes.v by deltaQ
  {
    const vx = axes[0].x, vy = axes[1].x, vz = axes[2].x;
    const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
    rotated[0] = vx + qw * tx + qy * tz - qz * ty;
    rotated[1] = vy + qw * ty + qz * tx - qx * tz;
    rotated[2] = vz + qw * tz + qx * ty - qy * tx;
  }
  {
    const vx = axes[0].v, vy = axes[1].v, vz = axes[2].v;
    const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
    rotated[3] = vx + qw * tx + qy * tz - qz * ty;
    rotated[4] = vy + qw * ty + qz * tx - qx * tz;
    rotated[5] = vz + qw * tz + qx * ty - qy * tx;
  }
  deltaQ[0] = qx; deltaQ[1] = qy; deltaQ[2] = qz;
  const y = LN2x4 / (0.055 + 1e-5) / 2, e = Math.exp(-y * dt);
  for (let i = 0; i < 3; i++) {
    const goal = deltaQ[i] * k, x0 = rotated[i], v0 = rotated[i + 3];
    const j0 = x0 - goal, j1 = v0 + j0 * y;
    axes[i].x = e * (j0 + j1 * dt) + goal;
    axes[i].v = e * (v0 - j1 * y * dt);
  }
  const al = Math.sqrt(axes[0].x * axes[0].x + axes[1].x * axes[1].x + axes[2].x * axes[2].x);
  const w0 = 0.1 / (al > 1e-9 ? al : 1e-9);
  const weight = gain * (w0 < 1 ? w0 : 1);
  for (let i = 0; i < 3; i++) lag[i] = axes[i].x * weight;
}

export function riderEnvelope() {
  return { axis: new Float64Array(9), radii: new Float64Array(2), side: new Float64Array(3),
    lateral: new Float64Array(3), normal: new Float64Array(3), reference: new Float64Array(3),
    point: new Float64Array(3), fallbacks: 0 };
}
type Envelope = ReturnType<typeof riderEnvelope>;

const RG_GAP = new Float64Array(2);
function riderGapTo(e: Envelope, p: Float64Array, i: number, correct: boolean, outSlot: number): void {
  const a = e.axis, j = 3 * i;
  const ux = a[j + 3] - a[j], uy = a[j + 4] - a[j + 1], uz = a[j + 5] - a[j + 2];
  const l2r = ux * ux + uy * uy + uz * uz, l2 = l2r > 1e-12 ? l2r : 1e-12;
  let t = ((p[0] - a[j]) * ux + (p[1] - a[j + 1]) * uy + (p[2] - a[j + 2]) * uz) / l2;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const dx = p[0] - a[j] - ux * t, dy = p[1] - a[j + 1] - uy * t, dz = p[2] - a[j + 2] - uz * t;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz), gap = d - e.radii[i];
  RG_GAP[outSlot] = gap;
  if (!correct || gap >= 0) return;
  let v = e.side, u = (ux * v[0] + uy * v[1] + uz * v[2]) / l2;
  let x = v[0] - u * ux, y = v[1] - u * uy, z = v[2] - u * uz;
  if (Math.sqrt(x * x + y * y + z * z) < 1e-6) {
    v = e.lateral; u = (ux * v[0] + uy * v[1] + uz * v[2]) / l2;
    x = v[0] - u * ux; y = v[1] - u * uy; z = v[2] - u * uz;
    if (x * e.normal[0] + y * e.normal[1] + z * e.normal[2] < 0) { x *= -1; y *= -1; z *= -1; }
  }
  if (d > 1e-8 && x * dx + y * dy + z * dz > 0) { x = dx; y = dy; z = dz; }
  const lxyz = Math.sqrt(x * x + y * y + z * z), n = lxyz > 1e-12 ? lxyz : 1e-12;
  e.normal[0] = x / n; e.normal[1] = y / n; e.normal[2] = z / n;
  const b = (x * dx + y * dy + z * dz) / n, rad = e.radii[i] + 0.0005;
  const rad2 = b * b + rad * rad - d * d;
  const shift = Math.sqrt(rad2 > 0 ? rad2 : 0) - b;
  p[0] += shift * e.normal[0]; p[1] += shift * e.normal[1]; p[2] += shift * e.normal[2];
}

function clearPelvis(e: Envelope, p: Float64Array) {
  for (let i = 0; i < 3; i++) {
    riderGapTo(e, p, 0, false, 0); riderGapTo(e, p, 1, false, 1);
    const a = RG_GAP[0], b = RG_GAP[1];
    if ((a < b ? a : b) >= 0) return false;
    riderGapTo(e, p, a < b ? 0 : 1, true, 0);
  }
  riderGapTo(e, p, 0, false, 0); riderGapTo(e, p, 1, false, 1);
  if ((RG_GAP[0] < RG_GAP[1] ? RG_GAP[0] : RG_GAP[1]) < 0) {
    let far = -Infinity;
    for (let i = 0; i < 9; i += 3) {
      const dot = (e.axis[i] - p[0]) * e.side[0] + (e.axis[i + 1] - p[1]) * e.side[1] + (e.axis[i + 2] - p[2]) * e.side[2];
      if (dot > far) far = dot;
    }
    e.normal[0] = e.side[0]; e.normal[1] = e.side[1]; e.normal[2] = e.side[2];
    const rMax = e.radii[0] > e.radii[1] ? e.radii[0] : e.radii[1];
    const push = far + rMax + 0.0005;
    p[0] += e.side[0] * push; p[1] += e.side[1] * push; p[2] += e.side[2] * push;
    e.fallbacks++;
  }
  return true;
}

export function constrainRider(e: Envelope, springs: { v: number }[]) {
  const p = e.point, q = e.reference;
  clearPelvis(e, q);
  riderGapTo(e, p, 0, false, 0); riderGapTo(e, p, 1, false, 1);
  if (RG_GAP[0] < 0 || RG_GAP[1] < 0) {
    clearPelvis(e, p);
    const vn = e.normal[0] * springs[0].v + e.normal[1] * springs[1].v + e.normal[2] * springs[2].v;
    if (vn < 0) { springs[0].v -= vn * e.normal[0]; springs[1].v -= vn * e.normal[1]; springs[2].v -= vn * e.normal[2]; }
  }
  const dx0 = p[0] - q[0], dy0 = p[1] - q[1], dz0 = p[2] - q[2];
  const d = Math.sqrt(dx0 * dx0 + dy0 * dy0 + dz0 * dz0);
  if (d <= 0.059) return;
  const k = 0.059 / d;
  p[0] = q[0] + dx0 * k; p[1] = q[1] + dy0 * k; p[2] = q[2] + dz0 * k;
  for (let i = 0; i <= 4; i++) {
    riderGapTo(e, p, 0, false, 0); riderGapTo(e, p, 1, false, 1);
    if ((RG_GAP[0] < RG_GAP[1] ? RG_GAP[0] : RG_GAP[1]) >= 0) return;
    p[0] = (p[0] + q[0]) * 0.5; p[1] = (p[1] + q[1]) * 0.5; p[2] = (p[2] + q[2]) * 0.5;
  }
  p[0] = q[0]; p[1] = q[1]; p[2] = q[2];
}
