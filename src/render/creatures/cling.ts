// Infant cling (C2-C, PLAN-FABLE-CHAR-MOTION §1.5, gate GK-12): an infant riding its mother's back or belly turns with
// her a moment late, as a body hanging on by its hands does, and its hands stay on her fur. Pure: typed-array state
// owned by the caller, no three.js, no allocation per step, no World access. Stylization: the spring's half-life,
// damping and clamp are the plan's design values, not measured on chimpanzees.
//
// The rider's orientation is the mother's plus a lag (yaw, pitch, roll) carried by a damped rotational spring. When
// the mother turns, the lag takes up the turn and the spring returns it to zero; the lag never exceeds CLING_CLAMP, so
// a sharp turn carries the infant with her. creatures.ts runs constrainRider after this, last, as before.

// (The functions read private copies of these: under tsx, which the tests run on, a read of an exported const inside
// a function is boxed on every call.)
const HALF_LIFE = 0.08, ZETA = 0.7, CLAMP = 0.14, FUR_K = 0.12;
/** Spring half-life (s): the time the lag's envelope takes to halve. */
export const CLING_HALF_LIFE = HALF_LIFE;
/** Damping ratio: a little under critical, so a turn settles with a barely visible overshoot. */
export const CLING_ZETA = ZETA;
/** Largest lag behind the mother on any axis (rad). */
export const CLING_CLAMP = CLAMP;
/** Radius of the fur cylinder round the mother's trunk the infant's hands hold, as a fraction of her size. */
export const FUR_RADIUS_K = FUR_K;

// Natural and damped frequencies from the half-life: the envelope e^(−ζωt) halves in CLING_HALF_LIFE.
const DECAY = Math.LN2 / HALF_LIFE;            // ζω
const OMEGA = DECAY / ZETA;                     // ω
const OMEGA_D = OMEGA * Math.sqrt(1 - ZETA * ZETA);

/** Per-rider state for n riders, three axes each (yaw, pitch, roll at 3·slot + 0, 1, 2). */
export interface ClingState {
  readonly n: number;
  /** Lag of the infant behind the mother (rad, wrapped) and its rate (rad/s). */
  readonly lag: Float64Array; readonly rate: Float64Array;
  /** The mother's orientation last step (rad). */
  readonly ref: Float64Array;
  /** The infant's orientation this step: the mother's plus the lag (rad). */
  readonly out: Float64Array;
  /** 0 until the slot's first step (that step starts with no lag). */
  readonly live: Uint8Array;
}
export function createCling(n: number): ClingState {
  return { n, lag: new Float64Array(n * 3), rate: new Float64Array(n * 3), ref: new Float64Array(n * 3), out: new Float64Array(n * 3), live: new Uint8Array(n) };
}
/** Forgets a slot (a new rider, a cut): its next step starts with no lag. */
export function resetCling(s: ClingState, slot: number): void {
  s.live[slot] = 0;
  for (let k = 0; k < 3; k++) { s.lag[slot * 3 + k] = 0; s.rate[slot * 3 + k] = 0; }
}

const TAU = 2 * Math.PI, INV_TAU = 1 / TAU;

/**
 * One frame for rider `slot` whose mother faces (yaw, pitch, roll) rad. The lag takes up her turn since the last step
 * (the short way round), then follows the exact solution of the damped spring over dt (any frame rate gives the same
 * curve), bounded at ±CLING_CLAMP. Writes the infant's orientation to out[3·slot ..].
 */
export function stepCling(s: ClingState, slot: number, yaw: number, pitch: number, roll: number, dt: number): void {
  const o = slot * 3, lag = s.lag, rate = s.rate, ref = s.ref;
  if (!s.live[slot]) { s.live[slot] = 1; lag[o] = lag[o + 1] = lag[o + 2] = 0; rate[o] = rate[o + 1] = rate[o + 2] = 0; }
  else {
    const dy = yaw - ref[o], dp = pitch - ref[o + 1], dr = roll - ref[o + 2];
    lag[o] -= dy - TAU * Math.floor((dy + Math.PI) * INV_TAU);
    lag[o + 1] -= dp - TAU * Math.floor((dp + Math.PI) * INV_TAU);
    lag[o + 2] -= dr - TAU * Math.floor((dr + Math.PI) * INV_TAU);
  }
  ref[o] = yaw; ref[o + 1] = pitch; ref[o + 2] = roll;
  if (dt > 0) {
    const e = Math.exp(-DECAY * dt), c = Math.cos(OMEGA_D * dt), sn = Math.sin(OMEGA_D * dt);
    for (let k = o; k < o + 3; k++) {
      const x0 = lag[k], v0 = rate[k], b = (v0 + DECAY * x0) / OMEGA_D;
      lag[k] = e * (x0 * c + b * sn);
      rate[k] = e * ((v0 + DECAY * x0) * c - x0 * OMEGA_D * sn) - DECAY * lag[k];
    }
  }
  for (let k = o; k < o + 3; k++) {
    if (lag[k] > CLAMP) { lag[k] = CLAMP; if (rate[k] > 0) rate[k] = 0; }
    else if (lag[k] < -CLAMP) { lag[k] = -CLAMP; if (rate[k] < 0) rate[k] = 0; }
  }
  s.out[o] = yaw + lag[o]; s.out[o + 1] = pitch + lag[o + 1]; s.out[o + 2] = roll + lag[o + 2];
}
/** Allocation-free stepCling reading [yaw, pitch, roll, dt] from args[0..3] (GP-1). */
export function stepClingAt(s: ClingState, slot: number, args: Float64Array): void {
  const yaw = args[0], pitch = args[1], roll = args[2], dt = args[3];
  const o = slot * 3, lag = s.lag, rate = s.rate, ref = s.ref;
  if (!s.live[slot]) { s.live[slot] = 1; lag[o] = lag[o + 1] = lag[o + 2] = 0; rate[o] = rate[o + 1] = rate[o + 2] = 0; }
  else {
    const dy = yaw - ref[o], dp = pitch - ref[o + 1], dr = roll - ref[o + 2];
    lag[o] -= dy - TAU * Math.floor((dy + Math.PI) * INV_TAU);
    lag[o + 1] -= dp - TAU * Math.floor((dp + Math.PI) * INV_TAU);
    lag[o + 2] -= dr - TAU * Math.floor((dr + Math.PI) * INV_TAU);
  }
  ref[o] = yaw; ref[o + 1] = pitch; ref[o + 2] = roll;
  if (dt > 0) {
    const e = Math.exp(-DECAY * dt), c = Math.cos(OMEGA_D * dt), sn = Math.sin(OMEGA_D * dt);
    for (let k = o; k < o + 3; k++) {
      const x0 = lag[k], v0 = rate[k], b = (v0 + DECAY * x0) / OMEGA_D;
      lag[k] = e * (x0 * c + b * sn);
      rate[k] = e * ((v0 + DECAY * x0) * c - x0 * OMEGA_D * sn) - DECAY * lag[k];
    }
  }
  for (let k = o; k < o + 3; k++) {
    if (lag[k] > CLAMP) { lag[k] = CLAMP; if (rate[k] > 0) rate[k] = 0; }
    else if (lag[k] < -CLAMP) { lag[k] = -CLAMP; if (rate[k] < 0) rate[k] = 0; }
  }
  s.out[o] = yaw + lag[o]; s.out[o + 1] = pitch + lag[o + 1]; s.out[o + 2] = roll + lag[o + 2];
}

/**
 * The infant's root with its yaw lag: the root swings about the grip (gx, gy, gz) through the lag, from where it rests
 * at the seat anchor (ax, ay, az). World metres; written to out[o..o+2]. The root stays within |anchor − grip| · lag of
 * the anchor.
 */
export function clingRoot(ax: number, ay: number, az: number, gx: number, _gy: number, gz: number, lagYaw: number, out: Float64Array | Float32Array, o = 0): void {
  const c = Math.cos(lagYaw), sn = Math.sin(lagYaw), dx = ax - gx, dz = az - gz;
  // Rotation about +Y (yaw): x' = x cos + z sin, z' = −x sin + z cos.
  out[o] = gx + dx * c + dz * sn; out[o + 1] = ay; out[o + 2] = gz - dx * sn + dz * c;
}
/** Allocation-free clingRoot reading [ax, ay, az, gx, gy, gz, lagYaw] from args[0..6] (GP-1). */
export function clingRootAt(args: Float64Array, out: Float64Array | Float32Array, o = 0): void {
  const lagYaw = args[6], c = Math.cos(lagYaw), sn = Math.sin(lagYaw), dx = args[0] - args[3], dz = args[2] - args[5];
  out[o] = args[3] + dx * c + dz * sn; out[o + 1] = args[1]; out[o + 2] = args[5] - dx * sn + dz * c;
}

/**
 * A hand target on the mother's fur: the point (hx, hy, hz) projected onto the cylinder of radius FUR_RADIUS_K ·
 * motherSize round the segment from her hips (ax, ay, az) to her chest (bx, by, bz), clamped to the segment's length.
 * A point on the axis goes out along `sideX, sideZ` (the infant's side). World metres; written to out[o..o+2].
 */
export function furTarget(hx: number, hy: number, hz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number,
  motherSize: number, sideX: number, sideZ: number, out: Float64Array | Float32Array, o = 0): void {
  const ux = bx - ax, uy = by - ay, uz = bz - az, L2 = ux * ux + uy * uy + uz * uz;
  let t = L2 > 1e-12 ? ((hx - ax) * ux + (hy - ay) * uy + (hz - az) * uz) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const px = ax + ux * t, py = ay + uy * t, pz = az + uz * t;
  let rx = hx - px, ry = hy - py, rz = hz - pz, rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
  if (rl < 1e-9) {
    rx = sideX; ry = 0; rz = sideZ;
    if (L2 > 1e-12) { const d = (rx * ux + rz * uz) / L2; rx -= ux * d; ry -= uy * d; rz -= uz * d; }
    rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rl < 1e-9) { rx = 1; ry = 0; rz = 0; rl = 1; }
  }
  const R = FUR_K * motherSize / rl;
  out[o] = px + rx * R; out[o + 1] = py + ry * R; out[o + 2] = pz + rz * R;
}
/** Allocation-free furTarget reading [hx,hy,hz, ax,ay,az, bx,by,bz, motherSize, sideX, sideZ] from args[0..11] (GP-1). */
export function furTargetAt(args: Float64Array, out: Float64Array | Float32Array, o = 0): void {
  const hx = args[0], hy = args[1], hz = args[2], ax = args[3], ay = args[4], az = args[5];
  const ux = args[6] - ax, uy = args[7] - ay, uz = args[8] - az, L2 = ux * ux + uy * uy + uz * uz;
  let t = L2 > 1e-12 ? ((hx - ax) * ux + (hy - ay) * uy + (hz - az) * uz) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const px = ax + ux * t, py = ay + uy * t, pz = az + uz * t;
  let rx = hx - px, ry = hy - py, rz = hz - pz, rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
  if (rl < 1e-9) {
    rx = args[10]; ry = 0; rz = args[11];
    if (L2 > 1e-12) { const d = (rx * ux + rz * uz) / L2; rx -= ux * d; ry -= uy * d; rz -= uz * d; }
    rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rl < 1e-9) { rx = 1; ry = 0; rz = 0; rl = 1; }
  }
  const R = FUR_K * args[9] / rl;
  out[o] = px + rx * R; out[o + 1] = py + ry * R; out[o + 2] = pz + rz * R;
}
