// Contact kinematics (plan C2 section 1.5, contract lock E/1.1 section 1, A2): where hands and feet plant, the support
// plane under the body and the same-frame two-girdle solve. Pure and allocation-free: no three.js, state in typed
// arrays, numbers passed through typed arrays rather than call arguments (V8 boxes doubles across calls it does not
// inline; see the note above SN in rig.ts).
//
// Per frame, for one animal, the caller (C2-E wiring in creatures.ts):
//   1. writes c.io (FRAME layout), c.tgt (unconstrained pose targets in world space), c.joint and c.len,
//   2. beginContactFrame(c, epoch, cut)       drops every cached lock, id and normal on an epoch change or a cut,
//   3. plantLimb / predictTouchdown / liftOff  per limb, at touchdown, during swing and at lift-off,
//   4. supportPlane(st, c, g, surf, stance, out)  ground height, pitch and roll under the body,
//   5. twoGirdle(st, c, stance, out)          root drop and chest pitch from this frame's contacts (GK-18),
//   6. applyGirdleSolve(v, out)               writes the pitch into spine, chest, neck and head; out[0] goes on by,
//   7. after the single FK: reachCheck per stance limb. Out of reach never drags a lock (standing: force, moving: end).
import { B } from './rig';
import { G, springAt, type GirdleState } from './girdle';

// ---------------------------------------------------------------------------
// Contract types (verbatim from src/render/env/env-contract.ts, E/1 section 3 and E/1.1 section 1). Structural, so
// Astra's real Terrain and Vegetation and the test fixtures both satisfy them without importing this file.
// ---------------------------------------------------------------------------
export type SurfaceKind = 0 | 1 | 2 | 3 | 4
export interface ContactSurface {
  y: number
  nx: number
  ny: number
  nz: number
  kind: SurfaceKind
  objectId: number
  waterY: number
  solidY: number
}
export interface GroundQueries {
  contactSurface(x: number, z: number, out: ContactSurface): boolean
  contactSurfaceAt?(pt: Float64Array, o: number, out: ContactSurface): boolean
  puddleDepth(x: number, z: number): number
}

/** A reusable ContactSurface (fields start as doubles so later writes stay in place). */
export function createContactSurface(): ContactSurface {
  return { y: 0.5, nx: 0.5, ny: 0.5, nz: 0.5, kind: 0, objectId: -1, waterY: -0.5, solidY: 0.5 };
}

/**
 * The E/1 documented fallback for terrain without contactSurface: height(x, z) with a central finite-difference
 * normal, kind 0, no object, no water. Allocates once here, nothing per query.
 */
export function fallbackGround(height: (x: number, z: number) => number, eps = 0.05): GroundQueries {
  const inv = 1 / (2 * eps);
  function sample(x: number, z: number, out: ContactSurface): boolean {
    const y = height(x, z);
    if (y - y !== 0) return false;
    const gx = (height(x + eps, z) - height(x - eps, z)) * inv, gz = (height(x, z + eps) - height(x, z - eps)) * inv;
    const n = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
    out.y = y; out.nx = -gx * n; out.ny = n; out.nz = -gz * n;
    out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y;
    return true;
  }
  return {
    contactSurface: sample,
    contactSurfaceAt(pt: Float64Array, o: number, out: ContactSurface): boolean { return sample(pt[o], pt[o + 2], out); },
    puddleDepth(): number { return 0; },
  };
}

// ---------------------------------------------------------------------------
// Constants (plan section 1.5 and A2)
// ---------------------------------------------------------------------------
/** A2 acceptance band for d = surface.y - unconstrainedTargetY, in units of morph.size (inclusive). */
export const PLANT_BELOW = -0.60, PLANT_ABOVE = 0.35;
/** A2: inside the band, |d| above this (units of size) asks the swing to re-plan. */
export const PLANT_REPLAN = 0.22;
/** Largest tilt of a cached touchdown normal away from +Y (rad). */
export const NORMAL_MAX = 0.35;
/** Fraction of limb length a stance limb may use before the girdle must drop or the stance must end. */
export const RHO = 0.97;
/** Bounds of the two-girdle root drop (units of size): drop* in [-0.18 s, 0]. */
export const DROP_MAX = 0.18;
/** Bind distance from the hip joints to the shoulder joints (units of size). */
export const GIRDLE_SPAN = 0.40;
/** Spring half-lives (s). */
export const HL_GIRDLE = 0.05, HL_PLANE_ANGLE = 0.10, HL_PLANE_H = 0.08;
/** Support plane clamps (rad). */
export const PLANE_PITCH_MAX = 0.45, PLANE_ROLL_MAX = 0.35;
/** Body-space footprints in units of size, LIMB order (armL, armR, legL, legR): x (+ left), z (+ forward). */
export const FOOTPRINT = Float64Array.of(0.17, 0.33, -0.17, 0.33, 0.10, -0.25, -0.10, -0.25);

/** Result of plantLimb and predictTouchdown. */
export const PLANT = {
  held: 0,     // an established lock was kept (no query)
  locked: 1,   // planted on the surface
  replan: 2,   // planted (plantLimb) or plantable (predictTouchdown), but |d| > 0.22 s: re-plan the swing
  reject: 3,   // outside [-0.60 s, +0.35 s] or no valid surface: keep the pose target, no lock
} as const;
/** Result of reachCheck. */
export const REACH = { ok: 0, force: 1, ended: 2, free: 3 } as const;

/** Per-frame scalar inputs in ContactCache.io. */
export const FRAME = { size: 0, dt: 1, bx: 2, bz: 3, fx: 4, fz: 5, floor: 6, align: 7 } as const;
/** Per-limb fields in ContactCache.s, stride CS_STRIDE. */
export const CS = {
  locked: 0, x: 1, y: 2, z: 3, nx: 4, ny: 5, nz: 6, objectId: 7, kind: 8,
  replan: 9, d: 10, status: 11, waterY: 12, solidY: 13,
} as const;
export const CS_STRIDE = 16;
/** Outputs of supportPlane. */
export const PLANE_OUT = { g: 0, pitch: 1, roll: 2, gGoal: 3, pitchGoal: 4, rollGoal: 5 } as const;
/** Outputs of twoGirdle. */
export const GIRDLE_OUT = { drop: 0, pitch: 1, dropGoal: 2, pitchGoal: 3, shGoal: 4 } as const;

export interface ContactCache {
  /** Epoch of the cached ids and normals; a different epoch in beginContactFrame clears them. */
  epoch: number;
  /** 1 during a frame begun with a cut: springs snap instead of easing. */
  cut: number;
  /** Per-limb lock and touchdown cache, CS layout. */
  readonly s: Float64Array;
  /** Frame scalars, FRAME layout: size (morph.size), dt, body origin and unit forward in world XZ, floor, align. */
  readonly io: Float64Array;
  /** Unconstrained pose targets in world space, xyz per limb (LIMB order). */
  readonly tgt: Float64Array;
  /** Girdle joints in world space (shoulder for arms, hip for legs) at zero root drop, xyz per limb. */
  readonly joint: Float64Array;
  /** Limb lengths in world metres (upper + lower), per limb. */
  readonly len: Float64Array;
}

export function createContactCache(): ContactCache {
  const c: ContactCache = { epoch: -1, cut: 0, s: new Float64Array(4 * CS_STRIDE), io: new Float64Array(8), tgt: new Float64Array(12), joint: new Float64Array(12), len: new Float64Array(4) };
  c.io[FRAME.size] = 1; c.io[FRAME.dt] = 1 / 60; c.io[FRAME.fz] = 1; c.io[FRAME.floor] = -Infinity; c.io[FRAME.align] = 1;
  clearContacts(c);
  return c;
}

function clearLimb(s: Float64Array, l: number) {
  const o = l * CS_STRIDE;
  for (let k = 0; k < CS_STRIDE; k++) s[o + k] = 0;
  s[o + CS.ny] = 1; s[o + CS.objectId] = -1; s[o + CS.status] = PLANT.reject; s[o + CS.waterY] = -Infinity;
}
/** Drops every lock, cached object id and normal. */
export function clearContacts(c: ContactCache): void { for (let l = 0; l < 4; l++) clearLimb(c.s, l); }

/**
 * Starts an animal's contact frame. An epoch change or a cut drops every cached lock, object id and normal (A2) and
 * makes this frame's spring passes snap. Returns true when the cache was cleared.
 */
export function beginContactFrame(c: ContactCache, epoch: number, cut: boolean): boolean {
  const reset = cut || epoch !== c.epoch;
  c.cut = cut ? 1 : 0;
  if (reset) { clearContacts(c); c.epoch = epoch; }
  return reset;
}

const P_HELD = 0, P_LOCKED = 1, P_REPLAN = 2, P_REJECT = 3;
/**
 * A2 classification of d = surfaceY - unconstrainedTargetY for a body of the given size: PLANT.reject outside the
 * inclusive band [-0.60 s, +0.35 s], PLANT.replan inside it with |d| > 0.22 s, else PLANT.locked.
 */
export function classifyPlant(d: number, size: number): number { DK[0] = d; DK[1] = size; return classifyK(); }
/** classifyPlant on DK[0] (d) and DK[1] (size), so no double crosses the call. */
function classifyK(): number {
  const d = DK[0], size = DK[1];
  if (!(d >= PLANT_BELOW * size && d <= PLANT_ABOVE * size)) return P_REJECT;
  return (d < 0 ? -d : d) > PLANT_REPLAN * size ? P_REPLAN : P_LOCKED;
}
const DK = new Float64Array(2);

/** Query the surface under limb l's target and classify it; writes d and status. Returns the PLANT code. */
function probe(c: ContactCache, l: number, g: GroundQueries, surf: ContactSurface): number {
  const s = c.s, o = l * CS_STRIDE, t = l * 3;
  const hit = g.contactSurfaceAt ? g.contactSurfaceAt(c.tgt, t, surf) : g.contactSurface(c.tgt[t], c.tgt[t + 2], surf);
  if (!hit) { s[o + 10] = NaN; s[o + 11] = P_REJECT; return P_REJECT; }
  const d = surf.y - c.tgt[t + 1], size = c.io[0];
  const code = !(d >= PLANT_BELOW * size && d <= PLANT_ABOVE * size) ? P_REJECT
    : (d < 0 ? -d : d) > PLANT_REPLAN * size ? P_REPLAN : P_LOCKED;
  s[o + 10] = d; s[o + 11] = code; s[o + 9] = code === P_REPLAN ? 1 : 0;
  return code;
}

/**
 * During a swing: what a touchdown at the current target would do, without locking. Sets the limb's replan flag
 * when |d| > 0.22 s (the swing should re-plan its height). An established lock is left alone (PLANT.held).
 */
export function predictTouchdown(c: ContactCache, l: number, g: GroundQueries, surf: ContactSurface): number {
  if (c.s[l * CS_STRIDE]) return P_HELD;
  return probe(c, l, g, surf);
}

/**
 * Touchdown of limb l at its unconstrained target (c.tgt). An established lock is kept until lift-off or reach
 * failure (PLANT.held, no query). Otherwise the surface is tested with A2: rejected surfaces leave the pose target
 * unlocked; accepted ones lock at (target x, surface y, target z) and cache the object, kind and the touchdown normal
 * limited to 0.35 rad from +Y for the whole stance.
 */
export function plantLimb(c: ContactCache, l: number, g: GroundQueries, surf: ContactSurface): number {
  const s = c.s, o = l * CS_STRIDE, t = l * 3;
  if (s[o]) { s[o + 11] = P_HELD; return P_HELD; }
  const code = probe(c, l, g, surf);
  if (code === P_REJECT) return code;
  s[o] = 1;
  s[o + 1] = c.tgt[t]; s[o + 2] = surf.y; s[o + 3] = c.tgt[t + 2];
  s[o + 7] = surf.objectId; s[o + 8] = surf.kind;
  s[o + 12] = surf.waterY; s[o + 13] = surf.solidY;
  limitNormal(s, o, surf);
  return code;
}

/** Caches the surface normal at s[o + CS.nx..nz], tilted at most NORMAL_MAX from +Y. */
function limitNormal(s: Float64Array, o: number, surf: ContactSurface) {
  let nx = surf.nx, ny = surf.ny, nz = surf.nz;
  const n = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(n > 1e-9)) { s[o + CS.nx] = 0; s[o + CS.ny] = 1; s[o + CS.nz] = 0; return; }
  nx /= n; ny /= n; nz /= n;
  if (ny >= COS_MAX) { s[o + CS.nx] = nx; s[o + CS.ny] = ny; s[o + CS.nz] = nz; return; }
  const h = Math.sqrt(nx * nx + nz * nz);
  if (h < 1e-9) { s[o + CS.nx] = 0; s[o + CS.ny] = 1; s[o + CS.nz] = 0; return; }
  s[o + CS.nx] = nx / h * SIN_MAX; s[o + CS.ny] = COS_MAX; s[o + CS.nz] = nz / h * SIN_MAX;
}
const COS_MAX = Math.cos(NORMAL_MAX), SIN_MAX = Math.sin(NORMAL_MAX);

/** Lift-off of limb l: the lock, its object id and its normal are dropped. */
export function liftOff(c: ContactCache, l: number): void { clearLimb(c.s, l); }

/** Lock of limb l, if any, into out[o..o+2]; returns whether the limb is locked. */
export function lockOf(c: ContactCache, l: number, out: Float64Array, o: number): boolean {
  const s = c.s, i = l * CS_STRIDE;
  out[o] = s[i + CS.x]; out[o + 1] = s[i + CS.y]; out[o + 2] = s[i + CS.z];
  return s[i + CS.locked] !== 0;
}

/**
 * Out-of-reach termination for a locked stance limb (after the frame's FK; c.joint holds the solved girdle joint).
 * If the horizontal distance h from the girdle joint to the lock is at least RHO * L the limb cannot keep it:
 * a standing animal sets lock.force (a re-plant step) and keeps the lock where it is; a moving animal ends the
 * stance now and the lock is dropped. The lock is never dragged.
 */
export function reachCheck(c: ContactCache, l: number, moving: boolean, lock: { force: boolean } | null): number {
  const s = c.s, o = l * CS_STRIDE, j = l * 3;
  if (!s[o + CS.locked]) return REACH.free;
  const dx = s[o + CS.x] - c.joint[j], dz = s[o + CS.z] - c.joint[j + 2];
  if (Math.sqrt(dx * dx + dz * dz) < RHO * c.len[l]) return REACH.ok;
  if (moving) { clearLimb(s, l); return REACH.ended; }
  if (lock) lock.force = true;
  return REACH.force;
}

// ---------------------------------------------------------------------------
// Support plane (replaces the four-point terrain cross in bodyFrame)
// ---------------------------------------------------------------------------
const H4 = new Float64Array(4);
const SPK = new Float64Array(3);
const FP_PT = new Float64Array(3);

/**
 * Ground height, pitch and roll under the body from its four footprints (FOOTPRINT, in units of size, placed by the
 * body origin and forward in c.io). A stance limb that holds a lock uses the lock's y, any other footprint queries
 * contactSurface; footprints with no valid surface take the mean of the valid ones (all invalid: hold).
 *   pitch = clamp(atan2(mean(hB) - mean(hF), 0.58 s), +-0.45) * align      (+ leans forward, the rig's +X)
 *   roll  = clamp(atan2(hL - hR, 0.27 s), +-0.35) * align                  (+ raises the left side, the rig's +Z)
 *   g     = max(0.5 (mean(hF) + mean(hB)), floor - 0.05)
 * Each eases through a critically damped spring (0.10 s angles, 0.08 s height), snapping on cuts and on the first
 * sample. stance has a bit per limb (LIMB order). out gets PLANE_OUT.
 */
export function supportPlane(st: GirdleState, c: ContactCache, g: GroundQueries, surf: ContactSurface, stance: number, out: Float64Array): void {
  const io = c.io, s = c.s, size = io[FRAME.size];
  const bx = io[FRAME.bx], bz = io[FRAME.bz], fx = io[FRAME.fx], fz = io[FRAME.fz];
  let sum = 0, valid = 0;
  for (let l = 0; l < 4; l++) {
    const o = l * CS_STRIDE;
    if ((stance & (1 << l)) && s[o + CS.locked]) { H4[l] = s[o + CS.y]; sum += H4[l]; valid++; continue; }
    const lx = FOOTPRINT[l * 2] * size, lz = FOOTPRINT[l * 2 + 1] * size;
    // Body +X (left) is (fz, -fx) in world XZ when forward is (fx, fz).
    // y - y is 0 for a finite y and NaN for NaN or an infinity (a builtin call here would box y).
    const px = bx + fz * lx + fx * lz, pz = bz - fx * lx + fz * lz;
    const hit = g.contactSurfaceAt ? (FP_PT[0] = px, FP_PT[2] = pz, g.contactSurfaceAt(FP_PT, 0, surf)) : g.contactSurface(px, pz, surf);
    if (hit && surf.y - surf.y === 0) { H4[l] = surf.y; sum += H4[l]; valid++; }
    else H4[l] = NaN;
  }
  const ss = st.s;
  // Every value is computed on both paths and selected at the end, so no number changes representation on the way.
  const ok = valid > 0;
  const mean = ok ? sum / valid : 0;
  for (let l = 0; l < 4; l++) if (H4[l] !== H4[l]) H4[l] = mean;
  const hF = 0.5 * (H4[0] + H4[1]), hB = 0.5 * (H4[2] + H4[3]);
  const hL = 0.5 * (H4[0] + H4[2]), hR = 0.5 * (H4[1] + H4[3]);
  const align = io[FRAME.align], gFloor = io[FRAME.floor] - 0.05;
  const pRaw = Math.atan2(hB - hF, (FOOTPRINT[1] - FOOTPRINT[5]) * size);
  const rRaw = Math.atan2(hL - hR, (FOOTPRINT[0] + FOOTPRINT[4]) * size);
  // Math.min and max, not a ternary: a ternary choosing between this double and an exported constant (which V8 reads
  // as a boxed value) would make the result boxed.
  const pClamp = Math.min(PLANE_PITCH_MAX, Math.max(-PLANE_PITCH_MAX, pRaw));
  const rClamp = Math.min(PLANE_ROLL_MAX, Math.max(-PLANE_ROLL_MAX, rRaw));
  const gMid = 0.5 * (hF + hB);
  // No valid footprint: hold the current values.
  const gGoal = ok ? (gFloor > gMid ? gFloor : gMid) : ss[G.planeH];
  const pGoal = ok ? pClamp * align : ss[G.planePitch];
  const rGoal = ok ? rClamp * align : ss[G.planeRoll];
  // Cuts and the first sample snap. Branch-free on purpose: a block that runs only on cuts would have no type feedback
  // when V8 optimizes this function, deoptimize when a cut comes, and run interpreted (boxing every number) until it
  // is optimized again. The springs always run; `keep` (0 or 1) then decides whether their result stands.
  const keep = c.cut || !ss[G.planeInit] ? 0 : 1;
  SPK[2] = io[FRAME.dt];
  SPK[0] = gGoal; SPK[1] = HL_PLANE_H; springAt(ss, G.planeH, SPK);
  SPK[0] = pGoal; SPK[1] = HL_PLANE_ANGLE; springAt(ss, G.planePitch, SPK);
  SPK[0] = rGoal; springAt(ss, G.planeRoll, SPK);
  ss[G.planeH] = keep ? ss[G.planeH] : gGoal; ss[G.planeH + 1] = keep ? ss[G.planeH + 1] : 0;
  ss[G.planePitch] = keep ? ss[G.planePitch] : pGoal; ss[G.planePitch + 1] = keep ? ss[G.planePitch + 1] : 0;
  ss[G.planeRoll] = keep ? ss[G.planeRoll] : rGoal; ss[G.planeRoll + 1] = keep ? ss[G.planeRoll + 1] : 0;
  ss[G.planeInit] = 1;
  out[0] = ss[G.planeH]; out[1] = ss[G.planePitch]; out[2] = ss[G.planeRoll];
  out[3] = gGoal; out[4] = pGoal; out[5] = rGoal;
}

// ---------------------------------------------------------------------------
// Two-girdle solve (same frame, before the single FK)
// ---------------------------------------------------------------------------
/**
 * Root drop and chest pitch that keep every locked stance limb within RHO of its length, from this frame's locks.
 * For stance limb i with lock T, girdle joint J (c.joint, at zero drop), length L (c.len) and horizontal distance h:
 *   dmax_i = (T.y - J.y) + sqrt(max(0, (RHO L)^2 - h^2))
 *   drop*  = clamp(min(0, min over stance legs of dmax_i), -0.18 s, 0)
 *   sh*    = min(0, min over stance arms of dmax_i)
 *   pitch* = atan2(sh* - drop*, 0.40 s)         (< 0: the shoulders must come down further than the hips)
 *   drop   = min(spring(drop, drop*, 0.05 s), drop*)     the spring may lag upward, never past the hard bound
 *   pitch  = min(spring(pitch, pitch*, 0.05 s), pitch*)
 * so a lower contact lands on the same frame and a higher one eases up. Cuts and the first call snap. out gets
 * GIRDLE_OUT: out[0] is added to the body origin's y (a.by) before FK, out[1] goes to applyGirdleSolve.
 */
export function twoGirdle(st: GirdleState, c: ContactCache, stance: number, out: Float64Array): void {
  const s = c.s, size = c.io[FRAME.size];
  let legMin = Infinity, armMin = Infinity;
  for (let l = 0; l < 4; l++) {
    const o = l * CS_STRIDE, j = l * 3;
    if (!(stance & (1 << l)) || !s[o + CS.locked]) continue;
    const dx = s[o + CS.x] - c.joint[j], dz = s[o + CS.z] - c.joint[j + 2];
    const rl = RHO * c.len[l], hh = dx * dx + dz * dz;
    const dmax = (s[o + CS.y] - c.joint[j + 1]) + Math.sqrt(Math.max(0, rl * rl - hh));
    if (l >= 2) { if (dmax < legMin) legMin = dmax; }
    else if (dmax < armMin) armMin = dmax;
  }
  const dropGoal = legMin >= 0 ? 0 : legMin > -DROP_MAX * size ? legMin : -DROP_MAX * size;
  const shGoal = armMin < 0 ? armMin : 0;
  const pitchGoal = Math.atan2(shGoal - dropGoal, GIRDLE_SPAN * size);
  const ss = st.s;
  // Branch-free like supportPlane. At the bound (or on a snap) the spring restarts from rest at the bound: a velocity
  // carried into the clamp would otherwise push the root on past the bound's own motion (down a further frame after a
  // step back up).
  const keep = c.cut || !ss[G.girdleInit] ? 0 : 1;
  SPK[1] = HL_GIRDLE; SPK[2] = c.io[FRAME.dt];
  SPK[0] = dropGoal; springAt(ss, G.drop, SPK);
  const dropFree = ss[G.drop] > dropGoal ? 0 : keep;
  ss[G.drop] = dropFree ? ss[G.drop] : dropGoal; ss[G.drop + 1] = dropFree ? ss[G.drop + 1] : 0;
  SPK[0] = pitchGoal; springAt(ss, G.pitch, SPK);
  const pitchFree = ss[G.pitch] > pitchGoal ? 0 : keep;
  ss[G.pitch] = pitchFree ? ss[G.pitch] : pitchGoal; ss[G.pitch + 1] = pitchFree ? ss[G.pitch + 1] : 0;
  ss[G.girdleInit] = 1;
  out[0] = ss[G.drop]; out[1] = ss[G.pitch]; out[2] = dropGoal; out[3] = pitchGoal; out[4] = shGoal;
}

/**
 * Writes the two-girdle pitch (out[1] of twoGirdle) into the trunk: the spine and chest lean forward by 0.4 and 0.6
 * of it and the neck and head turn back by the same amounts, so the gaze stays level. Sign: the plan's pitch is
 * negative when the shoulders must come down, and the rig's +X leans forward, so the lean is -pitch (pinned by
 * tests/render-contact.test.ts: a negative pitch lowers the shoulder joints).
 */
export function applyGirdleSolve(v: Float32Array, solve: Float64Array): void {
  const lean = -solve[1];
  v[B.spine * 3] += 0.4 * lean; v[B.chest * 3] += 0.6 * lean;
  v[B.neck * 3] -= 0.4 * lean; v[B.head * 3] -= 0.6 * lean;
}

