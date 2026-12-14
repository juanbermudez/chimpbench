// XPBD core for the visual dynamics (plan §2.4, gates GD-1, GD-3, GD-4).
//
// - Fixed 120 Hz substeps from an accumulator, at most 2 per frame. The excess is dropped, never caught up.
// - Physical time is real frame time. It is never multiplied by the simulation rate: at 20× the vines still swing
//   at 1×. Above 180× nothing steps and the accumulator empties, so returning to a lower rate cannot burst.
// - Distance and bend constraints only, compliance in SI units (m/N for a link, 1/(N·m) for a joint, α = L / EI).
// - Each node is a sphere (radius in the bank's w lane) on the ground plane given by `solidY` and the contact normal
//   (never the pose-filtered `y`, never rejected). Each link is a capsule against the static trunk capsules.
// - All state is preallocated typed arrays. Nothing in a step allocates.
import {
  type Banks, type ContactSurface, type GroundQueries, type TrunkCapsules,
  NODE_COUNT, NODE_STRIDE, SLOT_COUNT, TRUNK_ROW, createContactSurface, syncSlotPrevious,
} from './banks';

export const SUBSTEP_HZ = 120;
export const SUBSTEP = 1 / SUBSTEP_HZ;
export const MAX_SUBSTEPS = 2;
/** Above this simulation rate the dynamics are suppressed: no steps, events cleared, no catch-up. */
export const SUPPRESS_RATE = 180;
/** Impulses start to fade at this rate and are gone at SUPPRESS_RATE. */
export const FADE_RATE = 60;
/** Longest frame the clock accepts (s). Longer frames are a hitch, not physical time. */
export const MAX_FRAME_DT = 0.25;
export const GRAVITY = 9.81;
/** Gauss–Seidel passes over the constraints in each substep. */
export const ITERATIONS = 12;
/** Node speed cap (m/s), a safety net far above any real whip or fall at these scales. */
export const MAX_NODE_SPEED = 40;
/** Most outward speed (m/s) a collision push may add in one substep: depenetration is not a launch. */
export const MAX_DEPENETRATION_SPEED = 1;

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = x <= e0 ? 0 : x >= e1 ? 1 : (x - e0) / (e1 - e0);
  return t * t * (3 - 2 * t);
}
/** Gate GD-4: impulse gain at a simulation rate, 1 up to 60×, 0 from 180×. */
export function impulseScale(simRate: number): number { return 1 - smoothstep(FADE_RATE, SUPPRESS_RATE, simRate); }
export function suppressed(simRate: number): boolean { return simRate > SUPPRESS_RATE; }

// ---------------------------------------------------------------------------
// Substep clock
// ---------------------------------------------------------------------------
// Numbers cross function boundaries here only through typed arrays: V8 boxes a double passed to or returned from a
// call it does not inline, and stores into an object's double field allocate too. 10,000 frames of either is
// megabytes of garbage.
/** Slots of SubstepClock.time. */
export const CLOCK = { dt: 0, rate: 1, acc: 2, dropped: 3 } as const;
export interface SubstepClock {
  /**
   * dt and rate: inputs of the next tick (real frame time in s, simulation rate). acc: unstepped time carried to the
   * next frame, always < SUBSTEP after a tick. dropped: time discarded by the cap (s), for the overlay.
   */
  readonly time: Float64Array;
  /** True while the last tick was suppressed. */
  suppressed: boolean;
}
export function createClock(): SubstepClock {
  const time = new Float64Array(4);
  time[CLOCK.rate] = 1;
  return { time, suppressed: false };
}
export function resetClock(c: SubstepClock): void { c.time[CLOCK.acc] = 0; c.time[CLOCK.dropped] = 0; }

/**
 * Substeps to run this frame for a real frame time `dt` (s) at `simRate`. `simRate` only gates (suppression), it never
 * scales time. A cap hit keeps the sub-step remainder for phase and drops the rest.
 */
export function advanceClock(c: SubstepClock, dt: number, simRate: number): number {
  c.time[CLOCK.dt] = dt; c.time[CLOCK.rate] = simRate;
  return tickClock(c);
}
/** advanceClock with its inputs already in `c.time` (dt, rate). */
export function tickClock(c: SubstepClock): number {
  const T = c.time, dt = T[CLOCK.dt];
  if (T[CLOCK.rate] > SUPPRESS_RATE) { T[CLOCK.acc] = 0; c.suppressed = true; return 0; }
  c.suppressed = false;
  if (T[CLOCK.acc] === 0) {
    if (dt === SUBSTEP) return 1;
    if (dt === 2 * SUBSTEP) return 2;
  }
  // Math.min, not a ternary: a select between a double and an exported module constant makes V8 box the double.
  let acc = T[CLOCK.acc] + (dt > 0 ? Math.min(dt, MAX_FRAME_DT) : 0);
  // The 1e-6 absorbs float error so a 1/60 s frame is exactly two 1/120 s substeps.
  // `| 0` keeps n a small integer, which V8 returns without boxing.
  let n = Math.floor(acc * SUBSTEP_HZ + 1e-6) | 0;
  if (n > MAX_SUBSTEPS) {
    T[CLOCK.dropped] += (n - MAX_SUBSTEPS) * SUBSTEP;
    acc -= n * SUBSTEP;
    n = MAX_SUBSTEPS;
  } else {
    acc -= n * SUBSTEP;
  }
  T[CLOCK.acc] = acc < 0 ? 0 : acc;
  return n;
}

// ---------------------------------------------------------------------------
// Solver state
// ---------------------------------------------------------------------------
/** Slots of XpbdCore.scratch. */
export const S = { invH2: 0, ax: 1, ay: 2, az: 3, gain: 4, out: 5, r: 6, arc: 7, qx: 8, qz: 9, h: 10 } as const;
/** Per-node cached contact: valid, query x, solidY, query z, nx, ny, nz, waterY. */
export const CONTACT_STRIDE = 8;

export interface XpbdCore {
  readonly banks: Banks;
  /** Node velocity (m/s), 3 per node. */
  readonly vel: Float32Array;
  /** Node position at the start of the substep, 3 per node. */
  readonly start: Float32Array;
  /** Inverse mass (1/kg); 0 pins a node. */
  readonly invMass: Float32Array;
  /** Per slot: link rest length (m). */
  readonly link: Float32Array;
  /** Per slot: link compliance (m/N); 0 is inextensible. */
  readonly distAlpha: Float32Array;
  /** Per slot: joint compliance L / EI (1/(N·m)). */
  readonly bendAlpha: Float32Array;
  /** Per slot: velocity damping rate (1/s). */
  readonly damping: Float32Array;
  /** Per slot: tangential velocity removed per contact substep, 0..1. */
  readonly friction: Float32Array;
  /** Per slot: 1 when node 0's bend is clamped to `baseDir` (a branch grown from wood). */
  readonly clamped: Uint8Array;
  /** Per slot: unit base direction for clamped slots, 3 per slot. */
  readonly baseDir: Float32Array;
  /** Per node ground cache, refreshed once per substep. */
  readonly contact: Float32Array;
  /** Per node: 1 if it touched ground or a trunk this substep. */
  readonly touched: Uint8Array;
  /** Per node: last contact normal, 3 per node. */
  readonly normal: Float32Array;
  /** Lagrange multipliers, per node: link to the next node, joint at the node. */
  readonly lambda: Float32Array;
  /** Per slot: 1 when the slot was placed or reset this frame; its previous is set to current at frame end. */
  readonly fresh: Uint8Array;
  readonly surface: ContactSurface;
  /** Scalars passed between functions (S slots). */
  readonly scratch: Float64Array;
  gravity: number;
  iterations: number;
}

export function createCore(banks: Banks): XpbdCore {
  const scratch = new Float64Array(16);
  scratch[S.h] = SUBSTEP;
  return {
    banks,
    vel: new Float32Array(NODE_COUNT * 3),
    start: new Float32Array(NODE_COUNT * 3),
    invMass: new Float32Array(NODE_COUNT),
    link: new Float32Array(SLOT_COUNT),
    distAlpha: new Float32Array(SLOT_COUNT),
    bendAlpha: new Float32Array(SLOT_COUNT),
    damping: new Float32Array(SLOT_COUNT),
    friction: new Float32Array(SLOT_COUNT),
    clamped: new Uint8Array(SLOT_COUNT),
    baseDir: new Float32Array(SLOT_COUNT * 3),
    contact: new Float32Array(NODE_COUNT * CONTACT_STRIDE),
    touched: new Uint8Array(NODE_COUNT),
    normal: new Float32Array(NODE_COUNT * 3),
    lambda: new Float32Array(NODE_COUNT * 2),
    fresh: new Uint8Array(SLOT_COUNT),
    surface: createContactSurface(),
    scratch,
    gravity: GRAVITY,
    iterations: ITERATIONS,
  };
}

/** Zero velocity and substep history for a node range (slot reuse, cut). Positions stay as they are. */
export function restNodes(core: XpbdCore, node0: number, n: number): void {
  const p = core.banks.current;
  for (let i = node0; i < node0 + n; i++) {
    const o = i * 3, q = i * NODE_STRIDE;
    core.vel[o] = 0; core.vel[o + 1] = 0; core.vel[o + 2] = 0;
    core.start[o] = p[q]; core.start[o + 1] = p[q + 1]; core.start[o + 2] = p[q + 2];
    core.contact[i * CONTACT_STRIDE] = 0;
    core.touched[i] = 0;
  }
}

/** Marks a slot placed or reset this frame (zero motion vector at frame end). */
export function markFresh(core: XpbdCore, slot: number): void { core.fresh[slot] = 1; }
/** Frame end: previous = current for every fresh slot (GD-3), then clears the marks. */
export function settleFresh(core: XpbdCore): void {
  for (let s = 0; s < SLOT_COUNT; s++) if (core.fresh[s]) { syncSlotPrevious(core.banks, s); core.fresh[s] = 0; }
}

/** Adds an impulse (N·s) to a free node. */
export function applyImpulse(core: XpbdCore, node: number, jx: number, jy: number, jz: number): void {
  const w = core.invMass[node];
  if (w <= 0) return;
  const o = node * 3;
  core.vel[o] += jx * w; core.vel[o + 1] += jy * w; core.vel[o + 2] += jz * w;
}

/** Bending stiffness EI (N·m²) of a solid round section of radius r (m) and Young's modulus E (Pa). */
export function roundEI(E: number, r: number): number { return E * Math.PI * r * r * r * r * 0.25; }

/** Queries `ground` at `(core.scratch[S.qx], core.scratch[S.qz])` using `contactSurfaceAt` when available to avoid float boxing. */
export function queryContactSurface(core: XpbdCore, ground: GroundQueries): boolean {
  const sc = core.scratch;
  if (ground.contactSurfaceAt) return ground.contactSurfaceAt(sc, S.qx, core.surface);
  return ground.contactSurface(sc[S.qx], sc[S.qz], core.surface);
}

// ---------------------------------------------------------------------------
// Substep phases for a chain slot (vines and rods)
// ---------------------------------------------------------------------------
/** Explicit prediction: gravity, damping, remember the start, advance. */
export function predictChain(core: XpbdCore, slot: number, node0: number, n: number, h: number): void {
  const p = core.banks.current, v = core.vel, s = core.start;
  const damp = Math.exp(-core.damping[slot] * h), gh = core.gravity * h;
  for (let i = node0; i < node0 + n; i++) {
    const o = i * 3, q = i * NODE_STRIDE;
    s[o] = p[q]; s[o + 1] = p[q + 1]; s[o + 2] = p[q + 2];
    core.touched[i] = 0;
    if (core.invMass[i] <= 0) { v[o] = 0; v[o + 1] = 0; v[o + 2] = 0; continue; }
    v[o] *= damp; v[o + 1] = (v[o + 1] - gh) * damp; v[o + 2] *= damp;
    p[q] += v[o] * h; p[q + 1] += v[o + 1] * h; p[q + 2] += v[o + 2] * h;
  }
  for (let k = node0 * 2; k < (node0 + n) * 2; k++) core.lambda[k] = 0;
}

const F32_MAX = 3.4028234663852886e38;

/**
 * True iff `out` carries a finite float32 `solidY`, a finite upward non-degenerate normal, and either a finite
 * float32 `waterY` or the explicit dry sentinel `waterY === -Infinity`. Rejects `NaN`, `+Infinity`, and float32
 * overflow in any field before the surface can be cached or consumed.
 */
export function isValidSurface(out: ContactSurface): boolean {
  const sy = out.solidY, wy = out.waterY;
  const nx = out.nx, ny = out.ny, nz = out.nz;
  const n2 = nx * nx + ny * ny + nz * nz;
  return sy >= -F32_MAX && sy <= F32_MAX
    && ((wy >= -F32_MAX && wy <= F32_MAX) || wy === -Infinity)
    && n2 > 1e-12 && n2 <= 1e38 && ny > 0;
}

/** Validates and writes a `ContactSurface` into the per-node contact cache, accepting only finite `waterY` or dry `-Infinity`. */
export function cacheContact(c: Float32Array, o: number, x: number, z: number, out: ContactSurface): boolean {
  const sy = out.solidY, wy = out.waterY;
  let nx = out.nx, ny = out.ny, nz = out.nz;
  const n2 = nx * nx + ny * ny + nz * nz;
  if (!(sy >= -F32_MAX && sy <= F32_MAX && ((wy >= -F32_MAX && wy <= F32_MAX) || wy === -Infinity) && n2 > 1e-12 && n2 <= 1e38 && ny > 0)) {
    c[o] = 0;
    return false;
  }
  if (n2 < 0.999999 || n2 > 1.000001) {
    const invN = 1 / Math.sqrt(n2);
    nx *= invN; ny *= invN; nz *= invN;
  }
  c[o] = 1; c[o + 1] = x; c[o + 2] = sy; c[o + 3] = z;
  c[o + 4] = nx; c[o + 5] = ny; c[o + 6] = nz; c[o + 7] = wy;
  return true;
}

/** Refreshes the ground cache of free nodes from `contactSurface` at their predicted XZ. */
export function queryGround(core: XpbdCore, ground: GroundQueries, node0: number, n: number): void {
  const p = core.banks.current, c = core.contact, out = core.surface, sc = core.scratch;
  const useAt = ground.contactSurfaceAt !== undefined;
  for (let i = node0; i < node0 + n; i++) {
    const o = i * CONTACT_STRIDE, q = i * NODE_STRIDE;
    if (core.invMass[i] <= 0) { c[o] = 0; continue; }
    const x = p[q], z = p[q + 2];
    let hit: boolean;
    if (useAt) { sc[S.qx] = x; sc[S.qz] = z; hit = ground.contactSurfaceAt!(sc, S.qx, out); }
    else hit = ground.contactSurface(x, z, out);
    if (!hit) { c[o] = 0; continue; }
    cacheContact(c, o, x, z, out);
  }
}

function solveLink(core: XpbdCore, a: number, b: number, slot: number): void {
  const p = core.banks.current, wa = core.invMass[a], wb = core.invMass[b], w = wa + wb;
  const rest = core.link[slot], alphaT = core.distAlpha[slot] * core.scratch[S.invH2];
  if (w <= 0) return;
  const qa = a * NODE_STRIDE, qb = b * NODE_STRIDE;
  const dx = p[qa] - p[qb], dy = p[qa + 1] - p[qb + 1], dz = p[qa + 2] - p[qb + 2];
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len < 1e-9) return;
  const C = len - rest, li = a * 2;
  const dl = (-C - alphaT * core.lambda[li]) / (w + alphaT);
  core.lambda[li] += dl;
  const s = dl / len;
  p[qa] += wa * s * dx; p[qa + 1] += wa * s * dy; p[qa + 2] += wa * s * dz;
  p[qb] -= wb * s * dx; p[qb + 1] -= wb * s * dy; p[qb + 2] -= wb * s * dz;
}

// Joint angle constraint with a straight rest shape, C = θ = atan2(|e1 × e2|, e1 · e2) between e1 = b − a and
// e2 = c − b. With n̂ = unit(e1 × e2): ∇a = (n̂ × e1)/|e1|², ∇c = (n̂ × e2)/|e2|², ∇b = −∇a − ∇c. A virtual `a`
// (index −1) is fixed at scratch (ax, ay, az) with zero inverse mass: the clamp of a branch base.
function solveJoint(core: XpbdCore, a: number, b: number, c: number, li: number, slot: number): void {
  const p = core.banks.current, sc = core.scratch, alphaT = core.bendAlpha[slot] * sc[S.invH2];
  const wa = a >= 0 ? core.invMass[a] : 0, wb = core.invMass[b], wc = core.invMass[c];
  if (wa + wb + wc <= 0) return;
  const qa = a * NODE_STRIDE, ax = a >= 0 ? p[qa] : sc[S.ax], ay = a >= 0 ? p[qa + 1] : sc[S.ay], az = a >= 0 ? p[qa + 2] : sc[S.az];
  const qb = b * NODE_STRIDE, qc = c * NODE_STRIDE;
  const e1x = p[qb] - ax, e1y = p[qb + 1] - ay, e1z = p[qb + 2] - az;
  const e2x = p[qc] - p[qb], e2y = p[qc + 1] - p[qb + 1], e2z = p[qc + 2] - p[qb + 2];
  let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  const cr = Math.sqrt(nx * nx + ny * ny + nz * nz);
  const l1 = e1x * e1x + e1y * e1y + e1z * e1z, l2 = e2x * e2x + e2y * e2y + e2z * e2z;
  if (cr < 1e-12 || l1 < 1e-12 || l2 < 1e-12) return;
  const theta = Math.atan2(cr, e1x * e2x + e1y * e2y + e1z * e2z);
  nx /= cr; ny /= cr; nz /= cr;
  const gax = (ny * e1z - nz * e1y) / l1, gay = (nz * e1x - nx * e1z) / l1, gaz = (nx * e1y - ny * e1x) / l1;
  const gcx = (ny * e2z - nz * e2y) / l2, gcy = (nz * e2x - nx * e2z) / l2, gcz = (nx * e2y - ny * e2x) / l2;
  const gbx = -gax - gcx, gby = -gay - gcy, gbz = -gaz - gcz;
  const den = wa * (gax * gax + gay * gay + gaz * gaz) + wb * (gbx * gbx + gby * gby + gbz * gbz) + wc * (gcx * gcx + gcy * gcy + gcz * gcz) + alphaT;
  if (den < 1e-12) return;
  const dl = (-theta - alphaT * core.lambda[li]) / den;
  core.lambda[li] += dl;
  if (a >= 0 && wa > 0) { p[qa] += wa * dl * gax; p[qa + 1] += wa * dl * gay; p[qa + 2] += wa * dl * gaz; }
  p[qb] += wb * dl * gbx; p[qb + 1] += wb * dl * gby; p[qb + 2] += wb * dl * gbz;
  p[qc] += wc * dl * gcx; p[qc + 1] += wc * dl * gcy; p[qc + 2] += wc * dl * gcz;
}

/** Pushes one free node out of the ground plane cached for this substep (solidY and its normal). */
export function collideGround(core: XpbdCore, i: number): void {
  if (core.invMass[i] <= 0) return;
  const p = core.banks.current, q = i * NODE_STRIDE, r = p[q + 3];
  const c = core.contact, o = i * CONTACT_STRIDE;
  if (!(c[o] > 0)) return;
  const sy = c[o + 2], nx = c[o + 4], ny = c[o + 5], nz = c[o + 6], wy = c[o + 7];
  const n2 = nx * nx + ny * ny + nz * nz;
  if (!(sy >= -F32_MAX && sy <= F32_MAX && ((wy >= -F32_MAX && wy <= F32_MAX) || wy === -Infinity) && n2 > 1e-12 && n2 <= 1e38 && ny > 0)) return;
  const d = (p[q] - c[o + 1]) * nx + (p[q + 1] - sy) * ny + (p[q + 2] - c[o + 3]) * nz;
  if (d >= r) return;
  const k = r - d;
  p[q] += nx * k; p[q + 1] += ny * k; p[q + 2] += nz * k;
  core.touched[i] = 1; core.normal[i * 3] = nx; core.normal[i * 3 + 1] = ny; core.normal[i * 3 + 2] = nz;
}

/** Pushes one free node (a sphere) out of the ground and the trunk capsules. Used for fruit. */
export function collideNode(core: XpbdCore, trunks: TrunkCapsules, i: number): void {
  if (core.invMass[i] <= 0) return;
  collideGround(core, i);
  const p = core.banks.current, q = i * NODE_STRIDE, r = p[q + 3];
  const t = trunks.data;
  for (let k = 0; k < trunks.count; k++) {
    const b = k * TRUNK_ROW;
    const ax = t[b], ay = t[b + 1], az = t[b + 2], ux = t[b + 3] - ax, uy = t[b + 4] - ay, uz = t[b + 5] - az, R = t[b + 6] + r;
    const px = p[q] - ax, py = p[q + 1] - ay, pz = p[q + 2] - az;
    const uu = ux * ux + uy * uy + uz * uz;
    let s = uu > 0 ? (px * ux + py * uy + pz * uz) / uu : 0;
    s = s < 0 ? 0 : s > 1 ? 1 : s;
    let dx = px - s * ux, dy = py - s * uy, dz = pz - s * uz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= R * R) continue;
    let d = Math.sqrt(d2);
    if (d < 1e-9) { dx = 1; dy = 0; dz = 0; d = 1; }
    const nx = dx / d, ny = dy / d, nz = dz / d;
    p[q] = ax + s * ux + nx * R; p[q + 1] = ay + s * uy + ny * R; p[q + 2] = az + s * uz + nz * R;
    const no = i * 3;
    if (core.touched[i]) {
      // Combine simultaneous ground + trunk normals so a fruit at a trunk base arrests both downward and inward speed.
      const sx = core.normal[no] + nx, sy = core.normal[no + 1] + ny, sz = core.normal[no + 2] + nz;
      const sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
      if (sl > 1e-9) { core.normal[no] = sx / sl; core.normal[no + 1] = sy / sl; core.normal[no + 2] = sz / sl; }
    } else {
      core.touched[i] = 1; core.normal[no] = nx; core.normal[no + 1] = ny; core.normal[no + 2] = nz;
    }
  }
}

/**
 * The link a–b as a capsule (mean node radius) against every trunk capsule: closest points between the two segments
 * (Ericson, Real-Time Collision Detection §5.1.9), then a position constraint C = d − (R + r) on the link point at s,
 * split between the nodes by (1 − s, s) and their inverse masses. A link cannot slide through a bough between nodes.
 */
export function collideLink(core: XpbdCore, trunks: TrunkCapsules, a: number, b: number): void {
  const wa = core.invMass[a], wb = core.invMass[b];
  if (wa + wb <= 0 || trunks.count === 0) return;
  const p = core.banks.current, t = trunks.data, qa = a * NODE_STRIDE, qb = b * NODE_STRIDE, r = 0.5 * (p[qa + 3] + p[qb + 3]);
  for (let k = 0; k < trunks.count; k++) {
    const o = k * TRUNK_ROW, R = t[o + 6] + r;
    const ax = t[o], ay = t[o + 1], az = t[o + 2], bx = t[o + 3], by = t[o + 4], bz = t[o + 5];
    const px = p[qa], py = p[qa + 1], pz = p[qa + 2], qx = p[qb], qy = p[qb + 1], qz = p[qb + 2];
    // Compare endpoints before computing the closest points.
    if (Math.min(px, qx) > Math.max(ax, bx) + R || Math.max(px, qx) < Math.min(ax, bx) - R) continue;
    if (Math.min(py, qy) > Math.max(ay, by) + R || Math.max(py, qy) < Math.min(ay, by) - R) continue;
    if (Math.min(pz, qz) > Math.max(az, bz) + R || Math.max(pz, qz) < Math.min(az, bz) - R) continue;
    const vx = bx - ax, vy = by - ay, vz = bz - az;
    const ex = qx - px, ey = qy - py, ez = qz - pz;
    const rx = px - ax, ry = py - ay, rz = pz - az;
    const aa = ex * ex + ey * ey + ez * ez, ee = vx * vx + vy * vy + vz * vz, f = vx * rx + vy * ry + vz * rz;
    let s = 0, u = 0;
    if (aa <= 1e-12) { u = ee > 1e-12 ? f / ee : 0; u = u < 0 ? 0 : u > 1 ? 1 : u; }
    else {
      const c = ex * rx + ey * ry + ez * rz;
      if (ee <= 1e-12) { s = -c / aa; s = s < 0 ? 0 : s > 1 ? 1 : s; }
      else {
        const bb = ex * vx + ey * vy + ez * vz, den = aa * ee - bb * bb;
        s = den > 1e-12 ? (bb * f - c * ee) / den : 0;
        s = s < 0 ? 0 : s > 1 ? 1 : s;
        u = (bb * s + f) / ee;
        if (u < 0) { u = 0; s = -c / aa; s = s < 0 ? 0 : s > 1 ? 1 : s; }
        else if (u > 1) { u = 1; s = (bb - c) / aa; s = s < 0 ? 0 : s > 1 ? 1 : s; }
      }
    }
    let dx = px + ex * s - (ax + vx * u), dy = py + ey * s - (ay + vy * u), dz = pz + ez * s - (az + vz * u);
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= R * R) continue;
    let d = Math.sqrt(d2);
    if (d < 1e-9) { dx = 1; dy = 0; dz = 0; d = 1; }
    const nx = dx / d, ny = dy / d, nz = dz / d;
    const ga = 1 - s, gb = s, den = wa * ga * ga + wb * gb * gb;
    if (den <= 1e-12) continue;
    const lam = (R - d) / den;
    if (wa > 0 && ga > 0) {
      const k1 = wa * ga * lam;
      p[qa] += nx * k1; p[qa + 1] += ny * k1; p[qa + 2] += nz * k1;
      core.touched[a] = 1; core.normal[a * 3] = nx; core.normal[a * 3 + 1] = ny; core.normal[a * 3 + 2] = nz;
    }
    if (wb > 0 && gb > 0) {
      const k2 = wb * gb * lam;
      p[qb] += nx * k2; p[qb + 1] += ny * k2; p[qb + 2] += nz * k2;
      core.touched[b] = 1; core.normal[b * 3] = nx; core.normal[b * 3 + 1] = ny; core.normal[b * 3 + 2] = nz;
    }
  }
}

/** Constraint passes for a chain slot of n nodes: joints, links, then collisions. */
export function solveChain(core: XpbdCore, trunks: TrunkCapsules, slot: number, node0: number, n: number, h: number): void {
  const clamped = core.clamped[slot] === 1, p = core.banks.current, sc = core.scratch, rest = core.link[slot];
  const bd = slot * 3, end = node0 + n;
  sc[S.invH2] = 1 / (h * h);
  // Joints first, links last in each pass: inextensibility wins whatever the joints leave unresolved.
  for (let it = 0; it < core.iterations; it++) {
    if (clamped && n >= 2) {
      const q0 = node0 * NODE_STRIDE;
      sc[S.ax] = p[q0] - core.baseDir[bd] * rest; sc[S.ay] = p[q0 + 1] - core.baseDir[bd + 1] * rest; sc[S.az] = p[q0 + 2] - core.baseDir[bd + 2] * rest;
      solveJoint(core, -1, node0, node0 + 1, node0 * 2 + 1, slot);
    }
    for (let i = node0 + 1; i < end - 1; i++) solveJoint(core, i - 1, i, i + 1, i * 2 + 1, slot);
    for (let i = node0; i < end - 1; i++) solveLink(core, i, i + 1, slot);
    for (let i = node0; i < end; i++) collideGround(core, i);
    for (let i = node0; i < end - 1; i++) collideLink(core, trunks, i, i + 1);
  }
}

/** Velocity from the substep's displacement, then contact friction and no velocity into a surface. */
export function finishChain(core: XpbdCore, slot: number, node0: number, n: number, h: number): void {
  const p = core.banks.current, v = core.vel, s = core.start, inv = 1 / h, mu = core.friction[slot];
  for (let i = node0; i < node0 + n; i++) {
    const o = i * 3, q = i * NODE_STRIDE;
    if (core.invMass[i] <= 0) { v[o] = 0; v[o + 1] = 0; v[o + 2] = 0; continue; }
    let vx = (p[q] - s[o]) * inv, vy = (p[q + 1] - s[o + 1]) * inv, vz = (p[q + 2] - s[o + 2]) * inv;
    if (core.touched[i]) {
      const nx = core.normal[o], ny = core.normal[o + 1], nz = core.normal[o + 2];
      let vn = vx * nx + vy * ny + vz * nz;
      const tx = vx - vn * nx, ty = vy - vn * ny, tz = vz - vn * nz;
      // v still holds the predicted velocity here: the push may raise the normal speed only by a bounded amount.
      const vp = v[o] * nx + v[o + 1] * ny + v[o + 2] * nz, cap = (vp > 0 ? vp : 0) + MAX_DEPENETRATION_SPEED;
      if (vn > cap) vn = cap;
      if (vn < 0) vn = 0;
      const keep = 1 - mu;
      vx = tx * keep + vn * nx; vy = ty * keep + vn * ny; vz = tz * keep + vn * nz;
    }
    const sp2 = vx * vx + vy * vy + vz * vz;
    if (sp2 > MAX_NODE_SPEED * MAX_NODE_SPEED) { const k = MAX_NODE_SPEED / Math.sqrt(sp2); vx *= k; vy *= k; vz *= k; }
    v[o] = vx; v[o + 1] = vy; v[o + 2] = vz;
  }
}

/** Kinetic energy (J) of a node range, for the bounded-energy gate. */
export function kineticEnergy(core: XpbdCore, node0: number, n: number): number {
  let e = 0;
  for (let i = node0; i < node0 + n; i++) {
    const w = core.invMass[i];
    if (w <= 0) continue;
    const o = i * 3;
    e += 0.5 * (core.vel[o] * core.vel[o] + core.vel[o + 1] * core.vel[o + 1] + core.vel[o + 2] * core.vel[o + 2]) / w;
  }
  return e;
}
