// Crown leaps and the landing dip (C2-C, PLAN-FABLE-CHAR-MOTION §1.5, gate GK-14). Pure: no three.js, no allocation
// per step, no World access. A clamber across a gap wider than LEAP_GAP_M is drawn as a leap along a parabola from
// where it starts to where it lands, arriving exactly when the clamber ends; on landing the root dips and recovers.
// Stylization: the apex height and the dip are the plan's design values, not measured.

// (The functions read private copies of these: under tsx, which the tests run on, a read of an exported const inside
// a function is boxed on every call.)
const GAP = 1.2, APEX_MIN = 0.25, APEX_K = 0.2, DIP_MAX = 0.06, OMEGA = 20;
/** A clamber across more than this (m, the horizontal gap) is drawn as a leap. */
export const LEAP_GAP_M = GAP;
/** Least apex above the chord (m), and the apex as a share of the gap. */
export const LEAP_APEX_MIN = APEX_MIN, LEAP_APEX_K = APEX_K;
export function leapNeeded(gap: number): boolean { return gap > GAP; }
/** Apex height above the chord (m) for a leap over horizontal distance d: max(0.25, 0.2 · d). */
export function leapApex(d: number): number { const h = APEX_K * d; return h > APEX_MIN ? h : APEX_MIN; }

/**
 * Height on the leap at time t of a leap lasting T (s) from height y0 to y1 over horizontal distance d:
 * y = y0 + (y1 − y0)·u + 4h·u·(1 − u), u = t / T clamped to 0..1, h = leapApex(d). At t ≥ T it is exactly y1.
 */
export function leapY(t: number, T: number, y0: number, y1: number, d: number): number {
  if (!(T > 0) || t >= T) return y1;
  const u = t > 0 ? t / T : 0, h = APEX_K * d;
  return y0 + (y1 - y0) * u + 4 * (h > APEX_MIN ? h : APEX_MIN) * u * (1 - u);
}
/** The point on the leap at time t (world m, written to out[o..o+2]): the plane position moves at an even speed. */
export function leapPoint(t: number, T: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: Float64Array | Float32Array, o = 0): void {
  if (!(T > 0) || t >= T) { out[o] = x1; out[o + 1] = y1; out[o + 2] = z1; return; }
  const u = t > 0 ? t / T : 0, dx = x1 - x0, dz = z1 - z0;
  out[o] = x0 + dx * u; out[o + 2] = z0 + dz * u;
  out[o + 1] = leapY(t, T, y0, y1, Math.sqrt(dx * dx + dz * dz));
}

/** Deepest landing dip (m) and the dip's natural frequency (rad/s): critically damped, deepest 1/ω after touchdown. */
export const LAND_DIP_MAX = DIP_MAX, LAND_OMEGA = OMEGA;
/** How deep a landing at vertical speed vImpact (m/s, either sign) dips a body of `size` m: 1.2 cm per m/s per m of
 * body, at most LAND_DIP_MAX. */
export function landDepth(vImpact: number, size: number): number { const d = 0.012 * Math.abs(vImpact) * size; return d < DIP_MAX ? d : DIP_MAX; }
/**
 * Root offset (m, ≤ 0) at time t after touchdown for a dip of the given depth: −depth · e · ωt · e^(−ωt), the impulse
 * response of a critically damped spring, scaled so its lowest point is exactly −depth (at t = 1/ω = 50 ms). Under
 * 2 % of the depth (1.2 mm for the deepest dip) by 0.35 s.
 */
export function landDip(t: number, depth: number): number {
  if (!(t > 0) || !(depth > 0)) return 0;
  const wt = OMEGA * t;
  return -depth * Math.E * wt * Math.exp(-wt);
}

/** Landing dips for n bodies: seconds since touchdown and the depth (0 none). */
export interface LandState { readonly t: Float64Array; readonly depth: Float64Array }
export function createLand(n: number): LandState { return { t: new Float64Array(n), depth: new Float64Array(n) }; }
/** A touchdown for body `slot` at vertical speed vImpact (m/s). */
export function startLanding(s: LandState, slot: number, vImpact: number, size: number): void { s.t[slot] = 0; s.depth[slot] = landDepth(vImpact, size); }
/** Advances body `slot` by dt and writes its root offset (m) to out[o]; a dip is dropped once it has settled (1 s). */
export function stepLanding(s: LandState, slot: number, dt: number, out: Float64Array | Float32Array, o = 0): void {
  const d = s.depth[slot];
  if (!(d > 0)) { out[o] = 0; return; }
  const t = s.t[slot] + (dt > 0 ? dt : 0);
  s.t[slot] = t;
  if (t > 1) { s.depth[slot] = 0; out[o] = 0; return; }
  const wt = OMEGA * t;
  out[o] = -d * Math.E * wt * Math.exp(-wt);
}
/** Allocation-free stepLanding reading dt from dtArr[dtIdx] (GP-1). */
export function stepLandingAt(s: LandState, slot: number, dtArr: Float64Array, dtIdx: number, out: Float64Array | Float32Array, o = 0): void {
  const d = s.depth[slot];
  if (!(d > 0)) { out[o] = 0; return; }
  const dt = dtArr[dtIdx];
  const t = s.t[slot] + (dt > 0 ? dt : 0);
  s.t[slot] = t;
  if (t > 1) { s.depth[slot] = 0; out[o] = 0; return; }
  const wt = OMEGA * t;
  out[o] = -d * Math.E * wt * Math.exp(-wt);
}
