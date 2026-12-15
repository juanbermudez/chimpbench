// Gait timing and foot contact for rendered locomotion (visual plan §A2, §A3, §A5). Pure; no three.js.
//
// The gait phase advances by distance travelled ÷ stride, so a stance foot moves backward in body space exactly
// as fast as the body moves forward: no sliding by construction. Stride and cadence come from the rendered
// speed in three regimes: natural (the gait's own cadence curve), warped (stride at the limb-reach maximum and
// cadence raised toward a visual cap) and time-lapse (above the cap: capped cadence, lower swing, feet unlocked,
// because no real gait covers the ground a time-lapse animal covers). A per-contact lock pins planted hands and
// feet in world space through turns and speed changes and re-plants them with a short step when they drift.

export type GaitKind = 'walk' | 'gallop' | 'biped' | 'sneak' | 'climb';
export const Regime = { natural: 0, warped: 1, timelapse: 2 } as const;
export type Regime = typeof Regime[keyof typeof Regime];

export interface GaitSpec {
  duty: number;       // stance fraction of a cycle
  f0: number; fk: number; fMax: number; // natural cadence f = clamp(f0 + fk·u, f0, fMax), cycles per second
  strideMax: number;  // longest stride the limbs reach, body lengths (stance sweep = stride × duty)
  fCap: number;       // visual cadence cap; above it the gait is shown as time-lapse
}
// Cadence curves are the tuned values the renderer already used (stylization); strideMax is limb reach
// (stance sweep the IK reaches on uneven ground: 0.44 walk, 0.62 gallop, 0.36 biped). Caps: design assumption.
export const GAITS: Record<GaitKind, GaitSpec> = {
  walk: { duty: 0.62, f0: 0.85, fk: 0.85, fMax: 2.4, strideMax: 0.44 / 0.62, fCap: 3.2 },
  sneak: { duty: 0.66, f0: 0.6, fk: 0.9, fMax: 1.8, strideMax: 0.4 / 0.66, fCap: 2.4 },
  gallop: { duty: 0.38, f0: 2.0, fk: 0.3, fMax: 3.8, strideMax: 0.62 / 0.38, fCap: 4.4 },
  biped: { duty: 0.6, f0: 1.2, fk: 0.8, fMax: 2.8, strideMax: 0.36 / 0.6, fCap: 3.2 },
  climb: { duty: 0.63, f0: 0.62, fk: 1.2, fMax: 0.95, strideMax: 0.55, fCap: 1.6 },
};

export interface GaitSolve { f: number; stride: number; regime: Regime; }
const STRIDE_MIN = 0.3; // shortest natural stride as a fraction of strideMax (design assumption)

/**
 * Cadence (Hz) and stride (body lengths) for rendered speed u (body lengths per real second).
 * prev is the previous regime: leaving time-lapse needs the speed to fall 12% below the entry point.
 * reach scales the longest stride (relative limb length: juveniles have shorter legs for their size).
 */
export function solveGait(spec: GaitSpec, u: number, prev: Regime, out: GaitSolve, reach = 1): GaitSolve {
  const speed = Math.max(0, u);
  const strideMax = spec.strideMax * reach;
  const fNat = Math.min(spec.fMax, Math.max(spec.f0, spec.f0 + spec.fk * speed));
  const uWarp = fNat * strideMax;               // fastest speed at natural cadence
  const uCap = spec.fCap * strideMax;           // fastest speed the feet can truly cover
  const enterLapse = prev === 2 ? uCap * 0.88 : uCap;
  if (speed > enterLapse) { out.regime = 2; out.f = spec.fCap; out.stride = strideMax; return out; }
  if (speed > uWarp) { out.regime = 1; out.stride = strideMax; out.f = Math.min(spec.fCap, speed / strideMax); return out; }
  // Very slow walking shortens the stride only to a floor, then slows the cadence (f × stride = u always), so the
  // phase never races when a nearly stopped body creeps.
  out.regime = 0; out.stride = Math.max(speed / fNat, STRIDE_MIN * strideMax); out.f = speed / out.stride;
  return out;
}
/** Allocation-free solveGait reading u = args[0], reach = args[1] (GP-1). */
export function solveGaitAt(spec: GaitSpec, args: Float64Array, prev: Regime, out: GaitSolve): GaitSolve {
  const u = args[0], speed = u > 0 ? u : 0;
  const strideMax = spec.strideMax * args[1];
  const fRaw = spec.f0 + spec.fk * speed;
  const fNat = fRaw < spec.f0 ? spec.f0 : fRaw > spec.fMax ? spec.fMax : fRaw;
  const uWarp = fNat * strideMax;
  const uCap = spec.fCap * strideMax;
  const enterLapse = prev === 2 ? uCap * 0.88 : uCap;
  if (speed > enterLapse) { out.regime = 2; out.f = spec.fCap; out.stride = strideMax; return out; }
  if (speed > uWarp) { out.regime = 1; out.stride = strideMax; const fs = speed / strideMax; out.f = fs < spec.fCap ? fs : spec.fCap; return out; }
  out.regime = 0; const st = speed / fNat, stMin = STRIDE_MIN * strideMax;
  out.stride = st > stMin ? st : stMin; out.f = speed / out.stride;
  return out;
}

/**
 * Climbing (stage W1): cadence for a rendered climbing speed v (body lengths per real second, either sign). The stride
 * is the gait's reach, so below the cadence cap the phase follows the height climbed and holding hands and feet stay
 * on the bark; above the cap the climb is time-lapse at the cap, as a walk is. prev: leaving time-lapse needs the
 * cadence to fall 12% below the cap (as solveGait).
 */
export function solveClimb(spec: GaitSpec, v: number, prev: Regime, out: GaitSolve): GaitSolve {
  const f = Math.abs(v) / spec.strideMax;
  out.stride = spec.strideMax;
  if (f > (prev === Regime.timelapse ? spec.fCap * 0.88 : spec.fCap)) { out.regime = Regime.timelapse; out.f = spec.fCap; }
  else { out.regime = Regime.natural; out.f = f; }
  return out;
}
/** Allocation-free solveClimb: reads v from args[0] (GP-1). */
export function solveClimbAt(spec: GaitSpec, args: Float64Array, prev: Regime, out: GaitSolve): void {
  const v = args[0];
  const f = (v < 0 ? -v : v) / spec.strideMax;
  out.stride = spec.strideMax;
  if (f > (prev === 2 ? spec.fCap * 0.88 : spec.fCap)) { out.regime = 2; out.f = spec.fCap; }
  else { out.regime = 0; out.f = f; }
}

/** Advances a gait phase by distance d (body lengths) for a stride; in time-lapse by cadence × time instead. */
export function advancePhase(phase: number, d: number, g: GaitSolve, dt: number): number {
  const step = g.regime === 2 || g.stride < 1e-4 ? g.f * dt : d / g.stride;
  const p = phase + step;
  return p - Math.floor(p);
}
/** Allocation-free advancePhase: reads phase=args[0], d=args[1], dt=args[2], writes new phase to args[0] (GP-1). */
export function advancePhaseAt(args: Float64Array, g: GaitSolve): void {
  const step = g.regime === 2 || g.stride < 1e-4 ? g.f * args[2] : args[1] / g.stride;
  const p = args[0] + step;
  args[0] = p - Math.floor(p);
}

/**
 * Footfall offsets (armL, armR, legL, legR) for a symmetrical gait with limb phase lp: the fraction of a cycle by
 * which a forelimb touches down after the hind limb of the same side. Under 0.5 is a lateral sequence, over 0.5
 * a diagonal sequence. Chimpanzees use both and switch between them [M, Finestone et al. 2018].
 */
export function footfallOffsets(lp: number, out: Float32Array): Float32Array {
  const w = (x: number) => x - Math.floor(x);
  out[0] = w(lp); out[1] = w(lp + 0.5); out[2] = 0; out[3] = 0.5;
  return out;
}

/** Touchdown order (limb indices 0..3) within one cycle starting at phase 0, for tests and debug. */
export function footfallOrder(offsets: Float32Array): number[] {
  return [0, 1, 2, 3].sort((a, b) => offsets[a] - offsets[b]);
}

/** Individual limb phase: 0.45–0.70 by seed [M, Finestone 2018], drifting about ±0.05 over strides (stylization). Pass a continuous stride count (strides + phase) so footfalls never jump. */
export function limbPhase(seed: number, strideCount: number): number {
  return 0.45 + 0.25 * seed + 0.05 * Math.sin(strideCount * 0.37 + seed * 40);
}

// ---------------------------------------------------------------------------
// Contact lock (one per hand or foot). World-space metres; y is up.
// ---------------------------------------------------------------------------
export const LockState = { free: 0, locked: 1, replant: 2 } as const;
export type LockState = typeof LockState[keyof typeof LockState];
export interface ContactLock {
  state: LockState;
  lx: number; ly: number; lz: number;   // locked world point
  ox: number; oy: number; oz: number;   // offset added to the pose target while releasing or re-planting
  t: number;                            // re-plant progress 0..1
  plants: number; replants: number;     // counters for debug probes
  /** Set by the caller when a standing limb could not reach the locked point: the next locked frame re-plants. */
  force: boolean;
  /** Debug: why the last re-plant happened (1 drift, 2 unreachable) and the drift then (m). */
  cause: number; causeDrift: number;
  /** Offset decay after lift-off (s; createLock). */
  tau: number;
}
/** s: offset decay after lift-off (the pose's own swing carries the foot on). C2: 0.07 → 0.12 so a lock that ends a
 * stance early (out of reach) hands over to the swing without a visible snap. */
export const RELEASE_TAU = 0.12;
/** The decay before C2: what a lock created without a time constant uses, so a layer not yet wired for C2 draws as before. */
export const RELEASE_TAU_V1 = 0.07;
/** A free lock. releaseTau: pass RELEASE_TAU with the C2 contact pass; the default keeps the decay of before. */
export function createLock(releaseTau = RELEASE_TAU_V1): ContactLock {
  return { state: LockState.free, lx: 0, ly: 0, lz: 0, ox: 0, oy: 0, oz: 0, t: 0, plants: 0, replants: 0, force: false, cause: 0, causeDrift: 0, tau: releaseTau };
}
const REPLANT_S = 0.22;     // s: a re-plant step

/**
 * One frame of a contact. px/py/pz is where the pose puts the hand or foot this frame (world), contact whether the
 * pose has it in stance. Writes the final target into out[0..2]. replantDist: drift that forces a new step;
 * arc: lift height of that step.
 * end (optional), end[eo..eo+2] (world m): the part of the pose target that is a deliberate move of the wrist or ankle
 * about a contact that stays put (gait.ts stanceEnd: knuckle roll, heel-off). The lock pins the contact (target − end),
 * measures drift on it and adds end back to what it writes. Absent or zero, every result is what it was, bit for bit.
 * (An array, not three numbers: numbers handed to a call V8 does not inline are boxed.)
 */
export function stepLock(s: ContactLock, contact: boolean, px: number, py: number, pz: number, dt: number,
  replantDist: number, arc: number, out: Float64Array | Float32Array | number[], end?: Float64Array | Float32Array, eo = 0): void {
  const ex = end === undefined ? 0 : end[eo], ey = end === undefined ? 0 : end[eo + 1], ez = end === undefined ? 0 : end[eo + 2];
  const nx = end === undefined ? 0 : -ex, ny = end === undefined ? 0 : -ey, nz = end === undefined ? 0 : -ez;
  px = px - ex; py = py - ey; pz = pz - ez;
  if (s.state === 2) {
    s.t += dt / REPLANT_S;
    if (s.t >= 1 || !contact) { s.state = contact ? 1 : 0; s.lx = px; s.ly = py; s.lz = pz; s.ox = s.oy = s.oz = 0; if (contact) s.plants++; }
    else {
      const k = 1 - s.t * s.t * (3 - 2 * s.t);
      out[0] = px + s.ox * k - nx; out[1] = py + s.oy * k + arc * Math.sin(Math.PI * s.t) - ny; out[2] = pz + s.oz * k - nz;
      return;
    }
  }
  if (contact) {
    if (s.state === 0) {
      s.state = 1; s.lx = px + s.ox; s.ly = py + s.oy; s.lz = pz + s.oz; s.plants++;
    }
    const dx = s.lx - px, dz = s.lz - pz;
    if (s.force || dx * dx + dz * dz > replantDist * replantDist) {
      s.cause = s.force ? 2 : 1; s.causeDrift = Math.sqrt(dx * dx + dz * dz);
      s.force = false;
      s.state = 2; s.t = 0; s.replants++;
    }
    s.ox = dx; s.oy = s.ly - py; s.oz = dz;
    out[0] = s.lx - nx; out[1] = s.ly - ny; out[2] = s.lz - nz;
    return;
  }
  s.state = 0;
  const k = Math.exp(-dt / s.tau);
  s.ox *= k; s.oy *= k; s.oz *= k;
  out[0] = px + s.ox - nx; out[1] = py + s.oy - ny; out[2] = pz + s.oz - nz;
}
/** Allocation-free stepLock reading [px, py, pz, dt, replantDist, arc] from args[0..5] (GP-1). */
export function stepLockAt(s: ContactLock, contact: boolean, args: Float64Array, out: Float64Array | Float32Array | number[], end?: Float64Array | Float32Array, eo = 0): void {
  const ex = end === undefined ? 0 : end[eo], ey = end === undefined ? 0 : end[eo + 1], ez = end === undefined ? 0 : end[eo + 2];
  const nx = end === undefined ? 0 : -ex, ny = end === undefined ? 0 : -ey, nz = end === undefined ? 0 : -ez;
  const px = args[0] - ex, py = args[1] - ey, pz = args[2] - ez, dt = args[3], replantDist = args[4], arc = args[5];
  if (s.state === 2) {
    s.t += dt / REPLANT_S;
    if (s.t >= 1 || !contact) { s.state = contact ? 1 : 0; s.lx = px; s.ly = py; s.lz = pz; s.ox = s.oy = s.oz = 0; if (contact) s.plants++; }
    else {
      const k = 1 - s.t * s.t * (3 - 2 * s.t);
      out[0] = px + s.ox * k - nx; out[1] = py + s.oy * k + arc * Math.sin(Math.PI * s.t) - ny; out[2] = pz + s.oz * k - nz;
      return;
    }
  }
  if (contact) {
    if (s.state === 0) {
      s.state = 1; s.lx = px + s.ox; s.ly = py + s.oy; s.lz = pz + s.oz; s.plants++;
    }
    const dx = s.lx - px, dz = s.lz - pz;
    if (s.force || dx * dx + dz * dz > replantDist * replantDist) {
      s.cause = s.force ? 2 : 1; s.causeDrift = Math.sqrt(dx * dx + dz * dz);
      s.force = false;
      s.state = 2; s.t = 0; s.replants++;
    }
    s.ox = dx; s.oy = s.ly - py; s.oz = dz;
    out[0] = s.lx - nx; out[1] = s.ly - ny; out[2] = s.lz - nz;
    return;
  }
  s.state = 0;
  const k = Math.exp(-dt / s.tau);
  s.ox *= k; s.oy *= k; s.oz *= k;
  out[0] = px + s.ox - nx; out[1] = py + s.oy - ny; out[2] = pz + s.oz - nz;
}

/** Drops a lock (animal cut, time-lapse, lost contact detail): the pose target is used as is. */
export function resetLock(s: ContactLock): void { s.state = LockState.free; s.ox = s.oy = s.oz = 0; s.t = 0; s.force = false; }

// ---------------------------------------------------------------------------
// C2-B gait refinements (PLAN-FABLE-CHAR-MOTION §1.5). Pure scalar helpers: no allocation, no state outside the
// caller's own objects. poses.ts draws the swing, knuckle roll, heel-off and speed scale with them; the body-level
// terms (load roll, turn bank, acceleration pitch) and the swing re-plan are for the creature layer's contact pass.
// ---------------------------------------------------------------------------
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
/** Hermite smoothstep of x between edges a and b. */
export function smoothstep(a: number, b: number, x: number): number { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }

/** Swing offsets of one hand or foot: dy (lift) and dz (fore-aft, in units of the stance sweep's ends). */
export interface SwingOffsets { dy: number; dz: number; }
/**
 * Early-peak swing at progress s (0 lift-off, 1 touchdown). The lift peaks at s ≈ 0.35 rather than 0.5, so a toe or a
 * knuckle clears the ground early in the swing (where a real limb catches), and the reach forward follows the quintic
 * smootherstep, so the limb leaves and arrives with zero velocity and zero acceleration.
 */
export function swingCurve(s: number, lift: number, sweep: number, out: SwingOffsets): SwingOffsets {
  const u = clamp(s, 0, 1), sk = u * (1.6 - 0.6 * u);
  out.dy = lift * Math.sin(Math.PI * sk);
  out.dz = sweep * (-0.5 + u * u * u * (10 - 15 * u + 6 * u * u));
  return out;
}

// (Hot functions below read private copies of their constants: under tsx, which the tests run on, a read of an
// exported const inside a function is boxed on every call.)
const K_REST = 0.3868, K_LEN = 0.098, B_Y = -0.057, B_Z = 0.152;
/** The knuckle-walking hand's resting MCP extension (rad): poses.ts KNUCKLE_EXTEND. */
export const KNUCKLE_REST = K_REST;
/** Wrist-to-knuckle length of the unit adult (metacarpal, rig.ts handL → fingL), body lengths. */
export const KNUCKLE_LEN = K_LEN;
/** MCP extension through a stance: the hand rolls forward over its knuckles from 30% to 95% of the stance. */
export function knuckleMcp(p: number): number { const t = p <= 0.3 ? 0 : p >= 0.95 ? 1 : (p - 0.3) / (0.95 - 0.3); return K_REST + 0.25 * (t * t * (3 - 2 * t)); }
/** Knuckle roll at one moment of a stance: the hand's extra pitch, its MCP angle and where the wrist goes. */
export interface KnuckleRoll { pitch: number; mcp: number; dy: number; dz: number; }
/**
 * Knuckle roll at stance progress p (0 touchdown, 1 lift-off). The hand pitches forward by `pitch` = mcp − KNUCKLE_REST
 * about its knuckles while the fingers stay flat (the MCP joint extends by the same amount), so the wrist moves on a
 * circle of radius `len` about the knuckle contact. `rest` is the lean of the wrist→knuckle axis from vertical at
 * touchdown (rad, + with the wrist ahead): with rest = KNUCKLE_REST, dy is −len·(cos(KNUCKLE_REST) − cos(mcp)), the
 * plan's formula. dz is the matching fore-aft move of the wrist; with both the contact point does not move.
 */
export function knuckleRoll(p: number, len: number, out: KnuckleRoll, rest = 0): KnuckleRoll {
  const mcp = knuckleMcp(p), pitch = mcp - K_REST, th = rest + pitch;
  out.mcp = mcp; out.pitch = pitch;
  out.dy = len * (Math.cos(th) - Math.cos(rest));
  out.dz = len * (Math.sin(th) - Math.sin(rest));
  return out;
}

/** Foot pitch at stance progress p: the heel rises over the last 40% of a stance (rad, + plantar flexion). */
export function heelOff(p: number): number { const t = p <= 0.6 ? 0 : p >= 1 ? 1 : (p - 0.6) / (1 - 0.6); return 0.35 * (t * t * (3 - 2 * t)); }
/** Ankle-to-ball vector of the unit adult foot in body space (rig.ts footL → toeL), body lengths. */
export const BALL_Y = B_Y, BALL_Z = B_Z;
/**
 * Where the ankle goes when the foot pitches by phi about the ball of the foot (the toes stay flat on the ground):
 * out.dy, out.dz in body lengths for the unit adult (scale with the foot's length).
 */
export function heelOffAnkle(phi: number, out: SwingOffsets): SwingOffsets {
  const c = Math.cos(phi), s = Math.sin(phi);
  out.dy = B_Y - (B_Y * c - B_Z * s);
  out.dz = B_Z - (B_Y * s + B_Z * c);
  return out;
}

/**
 * The end of a stance for one limb: a knuckle-walking hand rolls forward over its knuckles (knuckleRoll), a foot lifts
 * its heel about the ball (heelOff). Both pivot about the contact, so the wrist or ankle target moves with them and the
 * contact point stays put. What they reach at lift-off fades out over the first 35% of the swing, so nothing snaps.
 * inStance, sp (stance progress) and s (swing progress) as poses.ts limbCycle; k scales the whole (0 none). Writes the
 * end bone's extra pitch to out[0] and the target offset (body lengths, body space: y up, z forward) to out[1], out[2].
 */
const ROLL: KnuckleRoll = { pitch: 0, mcp: 0, dy: 0, dz: 0 }, ANKLE: SwingOffsets = { dy: 0, dz: 0 };
export function stanceEnd(arm: boolean, inStance: boolean, sp: number, s: number, k: number, out: Float64Array | Float32Array): void {
  // (The smoothsteps are written out: a number returned from a call V8 does not inline is boxed, and this runs per
  // limb per frame.)
  let f = 1;
  if (!inStance) { const u = s <= 0 ? 0 : s >= 0.35 ? 1 : s / 0.35; f = 1 - u * u * (3 - 2 * u); }
  const fade = f * k;
  if (!(fade > 0)) { out[0] = out[1] = out[2] = 0; return; }
  const q = inStance ? sp : 1;
  if (arm) { knuckleRoll(q, K_LEN, ROLL); out[0] = ROLL.pitch * fade; out[1] = ROLL.dy * fade; out[2] = ROLL.dz * fade; return; }
  const h = q <= 0.6 ? 0 : q >= 1 ? 1 : (q - 0.6) / (1 - 0.6), phi = 0.35 * (h * h * (3 - 2 * h));
  heelOffAnkle(phi, ANKLE);
  out[0] = phi * fade; out[1] = ANKLE.dy * fade; out[2] = ANKLE.dz * fade;
}
/** Allocation-free stanceEnd reading [sp, s, k] from args[0..2] (GP-1). */
export function stanceEndAt(arm: boolean, inStance: boolean, args: Float64Array, out: Float64Array | Float32Array): void {
  const sp = args[0], s = args[1], k = args[2];
  let f = 1;
  if (!inStance) { const u = s <= 0 ? 0 : s >= 0.35 ? 1 : s / 0.35; f = 1 - u * u * (3 - 2 * u); }
  const fade = f * k;
  if (!(fade > 0)) { out[0] = out[1] = out[2] = 0; return; }
  const q = inStance ? sp : 1;
  if (arm) {
    const t = q <= 0.3 ? 0 : q >= 0.95 ? 1 : (q - 0.3) / (0.95 - 0.3);
    const pitch = 0.25 * (t * t * (3 - 2 * t));
    out[0] = pitch * fade; out[1] = K_LEN * (Math.cos(pitch) - 1) * fade; out[2] = K_LEN * Math.sin(pitch) * fade;
    return;
  }
  const h = q <= 0.6 ? 0 : q >= 1 ? 1 : (q - 0.6) / (1 - 0.6), phi = 0.35 * (h * h * (3 - 2 * h));
  const c = Math.cos(phi), sn = Math.sin(phi);
  out[0] = phi * fade; out[1] = (B_Y - (B_Y * c - B_Z * sn)) * fade; out[2] = (B_Z - (B_Y * sn + B_Z * c)) * fade;
}

/** Speed scale on sway, bob and counter-rotation: k = clamp(speedU / 1.2, 0.3, 1.4). */
export function speedScale(speedU: number): number { return clamp(speedU / 1.2, 0.3, 1.4); }
/** Chest roll toward the side carrying more weight (rad): 0.04 · (loadL − loadR), loads 0..1. */
export function loadRoll(loadL: number, loadR: number): number { return 0.04 * (loadL - loadR); }
/** Bank into a turn (rad): v the ecological speed (m/s), turnRate (rad/s). The lean that balances the turn's
 * centripetal acceleration, halved and bounded at ±0.18 rad. */
export function turnBank(v: number, turnRate: number): number { const x = 0.5 * Math.atan(v * turnRate / 9.81); return x < -0.18 ? -0.18 : x > 0.18 ? 0.18 : x; }
/** Pitch target for a forward acceleration (m/s²; + nose down when speeding up), bounded at ±0.15 rad. */
export function accelPitchTarget(accel: number): number { const x = 0.6 * Math.atan(accel / 9.81); return x < -0.15 ? -0.15 : x > 0.15 ? 0.15 : x; }
export const ACCEL_PITCH_HALF_LIFE = 0.12;
const ACCEL_DECAY = Math.LN2 / ACCEL_PITCH_HALF_LIFE;
/** One spring step of the acceleration pitch held in state[o] (rad), toward accelPitchTarget(accel), half-life
 * ACCEL_PITCH_HALF_LIFE s, exact at any frame rate. In place: nothing returned, nothing boxed. */
export function stepAccelPitch(state: Float64Array | Float32Array, o: number, accel: number, dt: number): void {
  if (!(dt > 0)) return;
  const a = 0.6 * Math.atan(accel / 9.81), target = a < -0.15 ? -0.15 : a > 0.15 ? 0.15 : a;
  state[o] = target + (state[o] - target) * Math.exp(-ACCEL_DECAY * dt);
}
/** Allocation-free stepAccelPitch reading [accel, dt] from args[0..1] (GP-1). */
export function stepAccelPitchAt(state: Float64Array | Float32Array, o: number, args: Float64Array): void {
  const dt = args[1];
  if (!(dt > 0)) return;
  const a = 0.6 * Math.atan(args[0] / 9.81), target = a < -0.15 ? -0.15 : a > 0.15 ? 0.15 : a;
  state[o] = target + (state[o] - target) * Math.exp(-ACCEL_DECAY * dt);
}

/**
 * Swing landing plan (CONTRACT-LOCK E/1.1 A2). d = contact y − unconstrained target y (m), size the body size (m).
 * none: outside [−0.60·size, +0.35·size], keep the pose target and do not lock; plant: land on the surface; replan: the
 * surface is more than 0.22·size off, the swing is re-planned to reach it (replanSwing).
 */
export const SwingPlan = { none: 0, plant: 1, replan: 2 } as const;
export type SwingPlan = typeof SwingPlan[keyof typeof SwingPlan];
export const REPLAN_STEP = 0.22;
export function planSwing(d: number, size: number): SwingPlan {
  if (!(d >= -0.6 * size && d <= 0.35 * size)) return 0;
  return Math.abs(d) > 0.22 * size ? 2 : 1;   // SwingPlan.replan, SwingPlan.plant (literals: see the note at K_REST)
}
/**
 * Height of a re-planned swing at progress s from lift-off height y0 to landing height y1 (m): the base moves with the
 * quintic smootherstep and the arc clears the higher end by `clear` (m) at its peak, with the early peak of swingCurve.
 */
export function replanSwing(s: number, y0: number, y1: number, clear: number): number {
  const u = clamp(s, 0, 1), sk = u * (1.6 - 0.6 * u), e = u * u * u * (10 - 15 * u + 6 * u * u);
  const base = y0 + (y1 - y0) * e, top = Math.max(y0, y1) + clear;
  // The arc is scaled so that base + arc equals `top` exactly where the arc peaks (sk = 0.5, u = PEAK_U).
  const peakBase = y0 + (y1 - y0) * PEAK_E;
  return base + (top - peakBase) * Math.sin(Math.PI * sk);
}
/** Allocation-free replanSwing reading [s, y0, y1, clear] from args[0..3], writing height to args[4] (GP-1). */
export function replanSwingAt(args: Float64Array): void {
  const s = args[0], y0 = args[1], y1 = args[2], clear = args[3];
  const u = s < 0 ? 0 : s > 1 ? 1 : s, sk = u * (1.6 - 0.6 * u), e = u * u * u * (10 - 15 * u + 6 * u * u);
  const base = y0 + (y1 - y0) * e, top = (y0 > y1 ? y0 : y1) + clear;
  const peakBase = y0 + (y1 - y0) * PEAK_E;
  args[4] = base + (top - peakBase) * Math.sin(Math.PI * sk);
}
// smootherstep at the u where sk = 0.5: u = (1.6 − sqrt(1.6² − 2.4·0.5)) / 1.2.
const PEAK_U = (1.6 - Math.sqrt(1.6 * 1.6 - 1.2)) / 1.2;
const PEAK_E = PEAK_U * PEAK_U * PEAK_U * (10 - 15 * PEAK_U + 6 * PEAK_U * PEAK_U);
