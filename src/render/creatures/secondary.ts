import { hyp3, hyp4 } from '../fastmath';
import { B, quat } from './rig';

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
export function startInertia(s: Inertia, src: Float32Array, srcVel: Float32Array, dst: Float32Array, duration: number, skip?: Uint8Array): void {
  let end = 0;
  for (let i = 0; i < s.n; i++) {
    const o = i * 7;
    if (skip && skip[i]) { for (let k = 0; k < 7; k++) s.coef[o + k] = 0; continue; }
    inertCoeffs(src[i] - dst[i], srcVel[i], duration, s.coef, o);
    if (s.coef[o + 6] > end) end = s.coef[o + 6];
  }
  s.t = 0; s.end = end;
}
/** Adds the decaying offsets onto dst (the freshly evaluated new clip) after advancing by dt. */
export function applyInertia(s: Inertia, dst: Float32Array, dt: number): boolean {
  if (s.t >= s.end) return false;
  s.t += dt;
  if (s.t >= s.end) return false;
  for (let i = 0; i < s.n; i++) { const o = i * 7; if (s.coef[o + 6] > 0) dst[i] += inertEval(s.coef, o, s.t); }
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

// ---------------------------------------------------------------------------
// Blinks: irregular, per-individual, deterministic (hash of id and blink count). Intervals 2–10 s with 15%
// double blinks (design assumption; rates vary widely with arousal in primates).
// ---------------------------------------------------------------------------
export function hashUnit(id: number, salt: number): number {
  let h = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39) ^ Math.imul((salt | 0) + 0x632be5ab, 0x85ebca6b);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
export interface Blink { next: number; count: number; }
export function createBlink(id: number): Blink { return { next: hashUnit(id, 1) * 6, count: 0 }; }
/** Eyelid closure 0..1 at time t (s); advances the schedule. A blink closes for ~0.13 s; `dur` lengthens it (stage W8:
 * a sleepy animal blinks slowly, up to BLINK_SLOW; a stylization). With the default `dur` the schedule is what it was. */
export function blinkAt(b: Blink, id: number, t: number, dur = 0.13): number {
  while (t > b.next + dur + 0.01) {
    b.count++;
    const r = hashUnit(id, 7 + b.count);
    // (A double blink follows after 0.28 s; a slow blink is given the time to end first.)
    b.next += r < 0.15 ? Math.max(0.28, dur + 0.05) : 2 + 8 * hashUnit(id, 1009 + b.count);
  }
  const u = (t - b.next) / dur;
  return u > 0 && u < 1 ? Math.sin(Math.PI * u) : 0;
}
/** Seconds a blink lasts at full sleepiness (design assumption). */
export const BLINK_SLOW = 0.42;

// ---------------------------------------------------------------------------
// Ear flicks (wave C2-D, gate GK-16): discrete events, never a sine. Flick n starts EAR_GAP[0] + (EAR_GAP[1] −
// EAR_GAP[0]) × hashUnit(id, EAR_SALT + n) seconds after flick n − 1, so gaps lie in [3, 15] s and successive gaps
// are independent draws. Each flick takes one ear or both (by hash), snaps back over the first EAR_SNAP of its
// length and settles over the rest, at a strength of its own. Gaps, lengths and shares are design assumptions.
// ---------------------------------------------------------------------------
export const EAR_GAP = [3, 15] as const;
/** Seconds a flick lasts, the share of it spent snapping back, and the yaw (rad) of a full flick on the ear bone. */
export const EAR_FLICK_S = 0.24, EAR_SNAP = 0.3, EAR_FLICK_RAD = 0.25;
const EAR_SALT = 9101;
/** Seconds from the start of flick n − 1 to the start of flick n. */
export function earFlickGap(id: number, n: number): number { return EAR_GAP[0] + (EAR_GAP[1] - EAR_GAP[0]) * hashUnit(id, EAR_SALT + n); }
/** Schedule slots: the start (s) and number of the current flick, the time (s) to evaluate at (earFlickStep), the start
 * of the next flick, and the current flick's strength and side draw (drawn once, when the flick is scheduled). */
export const EF = { start: 0, n: 1, t: 2, next: 3, k: 4, side: 5 } as const;
/**
 * hashUnit(id, salt) into out[slot]. The scheduling branch below runs once a flick, and an optimizing compiler does not
 * inline calls on so cold a path; a call that returns a number would then box it. This one returns nothing and takes
 * an integer salt, so it boxes nothing, and hashUnit inside it is on its hot path.
 */
function hashTo(out: Float64Array, slot: number, id: number, salt: number): void { out[slot] = hashUnit(id, salt); }
/** Schedule state (EF). Flick 0 comes within the first gap; until then there is no current flick. */
export function createEarFlick(id: number): Float64Array {
  const e = new Float64Array(6);
  e[EF.start] = -Infinity; e[EF.n] = -1; e[EF.next] = earFlickGap(id, 0) * hashUnit(id, EAR_SALT - 1);
  return e;
}
/**
 * Writes the left and right ear's flick weight (0..1) at time e[EF.t] (s) into out[o], out[o + 1] and advances the
 * schedule. Time must not run backward (as blinkAt); a long jump skips the flicks in between. Allocation-free once
 * optimized: the time comes through the state array, and the scheduling is written out in this function (salts as
 * integers, draws through hashTo) so it is compiled with the step that runs every frame.
 */
export function earFlickStep(e: Float64Array, id: number, out: Float32Array, o = 0): void {
  const t = e[EF.t];
  // The current flick is the latest one that has started by t; each is drawn once, when it becomes current.
  while (t >= e[EF.next]) {
    const n = e[EF.n] + 1, start = e[EF.next];
    e[EF.start] = start; e[EF.n] = n;
    hashTo(e, EF.next, id, (EAR_SALT + n + 1) | 0);
    e[EF.next] = start + EAR_GAP[0] + (EAR_GAP[1] - EAR_GAP[0]) * e[EF.next];   // earFlickGap(id, n + 1)
    hashTo(e, EF.k, id, (EAR_SALT + 50000 + n) | 0);
    e[EF.k] = 0.6 + 0.4 * e[EF.k];
    hashTo(e, EF.side, id, (EAR_SALT + 70000 + n) | 0);
  }
  const u = (t - e[EF.start]) / EAR_FLICK_S;
  if (u >= 0 && u < 1) {
    const a = u < EAR_SNAP ? u / EAR_SNAP : 1 - (u - EAR_SNAP) / (1 - EAR_SNAP), f = e[EF.k] * a * a * (3 - 2 * a), side = e[EF.side];
    // One ear (left or right, 35% each) or both (30%).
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
}
export function createIdle(id: number): Idle {
  return { clock: 0, next: 1.5 + hashUnit(id, 2003) * IDLE_GAP[1], n: 0, kind: 0, site: 0, side: 0, t: 0, dur: 0, lean: 0, leanFrom: 0 };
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
export function idleStep(s: Idle, id: number, dt: number, rate: number, allow: number, scratchK = 1, yawnK = 1, nodK = 0): boolean {
  s.clock += dt * rate;
  if (!(nodK > 0)) allow &= ~idleBit(IDLE.nod);
  if (s.kind !== IDLE.none) {
    if (!(allow & idleBit(s.kind))) { idleCancel(s); return false; }
    s.t += dt;
    if (s.t < s.dur) return false;
    s.kind = IDLE.none; s.t = 0; s.dur = 0; s.leanFrom = s.lean;
    s.next = s.clock + idleGap(id, s.n, scratchK, yawnK, nodK);
    return false;
  }
  // Not idle (walking, calling, asleep, in a decision beat): nothing starts, and nothing starts the moment it is idle again.
  if (allow === 0) { const wait = idleSettle(id, s.n); if (s.next < s.clock + wait) s.next = s.clock + wait; return false; }
  if (s.clock < s.next) return false;
  const n = s.n++;
  const w1 = IDLE_SHARE[1] * scratchK, w2 = IDLE_SHARE[2] * yawnK, w3 = IDLE_SHARE[3], w4 = IDLE_SHARE[4], w5 = NOD_SHARE * Math.max(0, nodK);
  let r = hashUnit(id, 4001 + n) * (w1 + w2 + w3 + w4 + w5);
  let kind: number = (r -= w1) < 0 ? IDLE.scratch : (r -= w2) < 0 ? IDLE.yawn : (r -= w3) < 0 ? IDLE.shift : (r -= w4) < 0 || w5 <= 0 ? IDLE.glance : IDLE.nod;
  // A kind the pose does not permit gives way to a glance or, failing that, to a weight shift (the two that ask
  // least of the body); where neither is permitted the turn is skipped. A scratch, a yawn or a nod only ever comes by
  // its own draw, so a clip that permits nothing but a yawn does not yawn at every turn.
  if (!(allow & idleBit(kind))) kind = allow & idleBit(IDLE.glance) ? IDLE.glance : allow & idleBit(IDLE.shift) ? IDLE.shift : IDLE.none;
  if (kind === IDLE.none) { s.next = s.clock + idleGap(id, n, scratchK, yawnK, nodK); return false; }
  const h = hashUnit(id, 5001 + n);
  s.kind = kind; s.t = 0;
  s.site = Math.min(2, Math.floor(hashUnit(id, 6001 + n) * 3)); s.side = hashUnit(id, 7001 + n) > 0.5 ? 1 : 0;
  s.dur = kind === IDLE.scratch ? 2.2 + 1.4 * h : kind === IDLE.yawn ? 2.7 + 0.6 * h : kind === IDLE.shift ? 1.4 : kind === IDLE.glance ? 1.2 + 1.4 * h : 3.6;
  if (kind === IDLE.shift) {
    // Five positions; never the one it is in.
    let to = (Math.floor(h * 5) - 2) * 0.5;
    if (to === s.lean) to = to >= 1 ? -0.5 : to + 0.5;
    s.leanFrom = s.lean; s.lean = to;
  }
  return true;
}
/** Idle seconds from the end of event n to the next: the hash gap, shortened as the drives raise the total rate. */
export function idleGap(id: number, n: number, scratchK = 1, yawnK = 1, nodK = 0): number {
  const m = IDLE_SHARE[1] * scratchK + IDLE_SHARE[2] * yawnK + IDLE_SHARE[3] + IDLE_SHARE[4] + NOD_SHARE * Math.max(0, nodK);
  return (IDLE_GAP[0] + (IDLE_GAP[1] - IDLE_GAP[0]) * hashUnit(id, 3001 + n)) / Math.max(1, m);
}
/** The lean drawn now: eased from the old position to the new one while a weight shift runs. */
export function idleLean(s: Idle): number {
  if (s.kind !== IDLE.shift || s.dur <= 0) return s.lean;
  const u = Math.min(1, s.t / s.dur), e = u * u * (3 - 2 * u);
  return s.leanFrom + (s.lean - s.leanFrom) * e;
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
  // Inside the hold only an event (priority ≥ 2: a call, a threat, a partner) preempts the current target.
  if (t < s.until && present && (bestPri <= s.pri || bestPri < 2)) return false;
  if (t < s.until && present && bestKey === s.key) return false;
  s.n++;
  // Past the hold, the idle scan can win over a lower-priority social glance half the time: animals look away.
  const idle = bestPri <= 1 && t >= s.until && hashUnit(id, 311 + s.n) < 0.45;
  s.key = idle ? -1 : bestKey; s.pri = idle ? 0 : bestPri;
  s.until = t + 1.5 + 4.5 * hashUnit(id, 97 + s.n);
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
  out.yaw = (hashUnit(id, 503 + n) - 0.5) * 2.2;
  out.pitch = (hashUnit(id, 601 + n) - 0.6) * 0.5;
}

export function createHeadLag() {
  return { valid: false, previous: new Float32Array(4), lag: new Float32Array(3),
    axes: Array.from({ length: 3 }, () => ({ x: 0, v: 0 })) };
}
export type HeadLag = ReturnType<typeof createHeadLag>;
const deltaQ = new Float32Array(4), rotated = new Float32Array(6);

export function chestDriver(out: Float32Array, body: Float32Array, v: Float32Array) {
  out.set(body);
  for (let i = B.hips * 3; i <= B.chest * 3; i += 3) {
    quat.fromEuler(deltaQ, 0, v[i], v[i + 1], v[i + 2]);
    quat.mul(out, 0, out, 0, deltaQ, 0);
  }
  const norm = hyp4(out[0], out[1], out[2], out[3]);
  for (let i = 0; i < 4; i++) out[i] /= norm;
}

export function stepHeadLag(state: HeadLag, driver: Float32Array, dt: number, gain: number, cut: boolean) {
  const { axes, previous, lag } = state;
  if (cut || !state.valid || dt > 0.25 || gain <= 0) {
    for (let i = 0; i < 3; i++) axes[i].x = axes[i].v = lag[i] = 0;
    previous.set(driver); state.valid = true;
    return;
  }
  if (dt <= 0) return;
  quat.conjMul(deltaQ, 0, driver, 0, previous, 0);
  previous.set(driver);
  if (deltaQ[3] < 0) for (let i = 0; i < 4; i++) deltaQ[i] *= -1;
  const r = hyp3(deltaQ[0], deltaQ[1], deltaQ[2]);
  const k = Math.min(0.10 / Math.max(r, 1e-12), 0.045 * (r < 1e-6 ? 2 : 2 * Math.atan2(r, deltaQ[3]) / r) / dt);
  quat.rot(rotated, 0, deltaQ, 0, axes[0].x, axes[1].x, axes[2].x);
  quat.rot(rotated, 3, deltaQ, 0, axes[0].v, axes[1].v, axes[2].v);
  for (let i = 0; i < 3; i++) {
    axes[i].x = rotated[i]; axes[i].v = rotated[i + 3];
    springStep(axes[i], deltaQ[i] * k, 0.055, dt);
  }
  const weight = gain * Math.min(1, 0.1 / Math.max(1e-9, hyp3(axes[0].x, axes[1].x, axes[2].x)));
  for (let i = 0; i < 3; i++) lag[i] = axes[i].x * weight;
}

export function riderEnvelope() {
  return { axis: new Float64Array(9), radii: new Float64Array(2), side: new Float64Array(3),
    lateral: new Float64Array(3), normal: new Float64Array(3), reference: new Float64Array(3),
    point: new Float64Array(3), fallbacks: 0 };
}
type Envelope = ReturnType<typeof riderEnvelope>;

function riderGap(e: Envelope, p: Float64Array, i: number, correct: boolean) {
  const a = e.axis, j = 3 * i;
  const ux = a[j + 3] - a[j], uy = a[j + 4] - a[j + 1], uz = a[j + 5] - a[j + 2];
  const l2 = Math.max(1e-12, ux * ux + uy * uy + uz * uz);
  const t = Math.min(1, Math.max(0, ((p[0] - a[j]) * ux + (p[1] - a[j + 1]) * uy + (p[2] - a[j + 2]) * uz) / l2));
  const dx = p[0] - a[j] - ux * t, dy = p[1] - a[j + 1] - uy * t, dz = p[2] - a[j + 2] - uz * t;
  const d = hyp3(dx, dy, dz), gap = d - e.radii[i];
  if (!correct || gap >= 0) return gap;
  let v = e.side, u = (ux * v[0] + uy * v[1] + uz * v[2]) / l2;
  let x = v[0] - u * ux, y = v[1] - u * uy, z = v[2] - u * uz;
  if (hyp3(x, y, z) < 1e-6) {
    v = e.lateral; u = (ux * v[0] + uy * v[1] + uz * v[2]) / l2;
    x = v[0] - u * ux; y = v[1] - u * uy; z = v[2] - u * uz;
    if (x * e.normal[0] + y * e.normal[1] + z * e.normal[2] < 0) { x *= -1; y *= -1; z *= -1; }
  }
  if (d > 1e-8 && x * dx + y * dy + z * dz > 0) { x = dx; y = dy; z = dz; }
  const n = Math.max(1e-12, hyp3(x, y, z));
  e.normal[0] = x / n; e.normal[1] = y / n; e.normal[2] = z / n;
  const b = (x * dx + y * dy + z * dz) / n;
  const shift = Math.sqrt(Math.max(0, b * b + (e.radii[i] + 0.0005) ** 2 - d * d)) - b;
  for (let k = 0; k < 3; k++) p[k] += shift * e.normal[k];
  return gap;
}

function clearPelvis(e: Envelope, p: Float64Array) {
  for (let i = 0; i < 3; i++) {
    const a = riderGap(e, p, 0, false), b = riderGap(e, p, 1, false);
    if (Math.min(a, b) >= 0) return false;
    riderGap(e, p, a < b ? 0 : 1, true);
  }
  if (Math.min(riderGap(e, p, 0, false), riderGap(e, p, 1, false)) < 0) {
    let far = -Infinity;
    for (let i = 0; i < 9; i += 3) {
      let dot = 0;
      for (let k = 0; k < 3; k++) dot += (e.axis[i + k] - p[k]) * e.side[k];
      far = Math.max(far, dot);
    }
    e.normal.set(e.side);
    for (let k = 0; k < 3; k++) p[k] += e.side[k] * (far + Math.max(e.radii[0], e.radii[1]) + 0.0005);
    e.fallbacks++;
  }
  return true;
}

export function constrainRider(e: Envelope, springs: { v: number }[]) {
  const p = e.point, q = e.reference;
  clearPelvis(e, q);
  const hit = riderGap(e, p, 0, false) < 0 || riderGap(e, p, 1, false) < 0;
  if (hit) {
    clearPelvis(e, p);
    let vn = 0;
    for (let k = 0; k < 3; k++) vn += e.normal[k] * springs[k].v;
    if (vn < 0) for (let k = 0; k < 3; k++) springs[k].v -= vn * e.normal[k];
  }
  const d = hyp3(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  if (d <= 0.059) return;
  for (let k = 0; k < 3; k++) p[k] = q[k] + (p[k] - q[k]) * 0.059 / d;
  for (let i = 0; i <= 4; i++) {
    if (Math.min(riderGap(e, p, 0, false), riderGap(e, p, 1, false)) >= 0) return;
    for (let k = 0; k < 3; k++) p[k] = (p[k] + q[k]) * 0.5;
  }
  p.set(q);
}
