// Limbs kept out of other bodies, out of tree trunks and out of the ground.
//
// The clips and their IK put hands where they belong on a partner, but an elbow, a knee or a hand that is only passing
// goes wherever the arm's bend takes it, and every pair of builds, ages and slopes sends it somewhere else. So this runs
// last, on the solved skeleton: the other body is a set of capsules, a hand or foot inside one is brought out to its
// surface, and an elbow or knee turns about the line from shoulder to wrist (hip to ankle) to the side that is clear.
// It moves limbs only. How far apart two bodies stand is the layout's (creatures.ts pairingFor).
import { B, FINGERS, LIMBS, MOVE, moveLimb, setFingers, type FKState, type Morph, type Pose } from './rig';

export interface ContactBody { fk: FKState; morph: Morph; bodyQ: Float32Array; bx: number; by: number; bz: number; lift: number }
/** One animal's own corrections, eased from frame to frame: how far each wrist and ankle is moved (m), each elbow and knee turned (rad), and each hand's fingers opened (0..1 and a little past straight). */
export interface LimbClearance { push: Float32Array; swing: Float32Array; open: Float32Array; active: boolean }
export const limbClearance = (): LimbClearance => ({ push: new Float32Array(12), swing: new Float32Array(4), open: new Float32Array(2), active: false });

// A body as tapered capsules between two points fixed to its bones, in bind metres (offsets from the joint, then the
// radius at each end). The trunk hangs forward of its joints and is fitted a little inside the drawn skin, so that a hand
// resting on a coat is left where its clip put it. The limbs are as thick as they are drawn: thinner ones let two arms
// that cross sink 3 cm into each other and still count as clear.
const TORSO: readonly (readonly number[])[] = [
  [B.hips, 0, -0.03, 0.02, B.chest, 0, 0, 0.02, 0.118, 0.118], [B.chest, 0, 0, 0.02, B.neck, 0, 0, 0.02, 0.111, 0.111],
  [B.uarmL, 0, 0, 0, B.uarmR, 0, 0, 0, 0.062, 0.062], [B.neck, 0, 0.02, 0, B.head, 0, 0.055, 0.008, 0.076, 0.076], [B.head, 0, 0.045, 0.05, B.head, 0, 0, 0.098, 0.040, 0.040],
];
const LIMB_CAPS: readonly (readonly number[])[] = [
  [B.uarmL, 0, 0, 0, B.farmL, 0, 0, 0, 0.066, 0.054], [B.uarmR, 0, 0, 0, B.farmR, 0, 0, 0, 0.066, 0.054], [B.farmL, 0, 0, 0, B.handL, 0, 0, 0, 0.055, 0.028], [B.farmR, 0, 0, 0, B.handR, 0, 0, 0, 0.055, 0.028],
  [B.thighL, 0, 0, 0, B.shinL, 0, 0, 0, 0.078, 0.060], [B.thighR, 0, 0, 0, B.shinR, 0, 0, 0, 0.078, 0.060], [B.shinL, 0, 0, 0, B.footL, 0, 0, 0, 0.058, 0.036], [B.shinR, 0, 0, 0, B.footR, 0, 0, 0, 0.058, 0.036],
];
const STRIDE = 8, MOST = 80, ROW = 10;
/** What the animal being solved must stay out of: capsules (two ends, and the radius at each) and the ground, in its own body space. */
export const OBSTACLES = { caps: new Float64Array(MOST * STRIDE), n: 0, /** Height of the ground, −Infinity off it. */ floor: -Infinity };
const flatten = (t: readonly (readonly number[])[]) => Float64Array.from(t.flat());
const TORSO_F = flatten(TORSO), LIMB_F = flatten(LIMB_CAPS);
const REL = new Float64Array(7), END = new Float64Array(6), HIT = new Float64Array(4);

/** Adds `b`'s torso and head, and with `limbs` its arms and legs, as `a` finds them in its own body space. */
export function addBody(a: ContactBody, b: ContactBody, limbs: boolean): void {
  const p = a.bodyQ, q = b.bodyQ, ax = -p[0], ay = -p[1], az = -p[2], aw = p[3];
  REL[0] = aw * q[0] + ax * q[3] + ay * q[2] - az * q[1];
  REL[1] = aw * q[1] + ay * q[3] + az * q[0] - ax * q[2];
  REL[2] = aw * q[2] + az * q[3] + ax * q[1] - ay * q[0];
  REL[3] = aw * q[3] - ax * q[0] - ay * q[1] - az * q[2];
  const x = b.bx - a.bx, y = b.by - a.by, z = b.bz - a.bz, tx = 2 * (ay * z - az * y), ty = 2 * (az * x - ax * z), tz = 2 * (ax * y - ay * x);
  REL[4] = x + aw * tx + ay * tz - az * ty; REL[5] = y + aw * ty + az * tx - ax * tz - a.lift; REL[6] = z + aw * tz + ax * ty - ay * tx;
  addCapsules(b, TORSO_F);
  if (limbs) addCapsules(b, LIMB_F);
}
function addCapsules(b: ContactBody, table: Float64Array): void {
  const { q, p } = b.fk, m = b.morph, s = m.size, caps = OBSTACLES.caps;
  for (let c = 0; c < table.length && OBSTACLES.n < MOST; c += ROW) {
    const o = OBSTACLES.n * STRIDE;
    for (let end = 0; end < 2; end++) {
      const i = c + end * 4, bone = table[i], j = bone * 3, k = bone * 4;
      const vx = table[i + 1] * s * m.scale[j], vy = table[i + 2] * s * m.scale[j + 1], vz = table[i + 3] * s * m.scale[j + 2];
      let qx = q[k], qy = q[k + 1], qz = q[k + 2], qw = q[k + 3];
      let tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
      const x = p[j] + vx + qw * tx + qy * tz - qz * ty, y = p[j + 1] + vy + qw * ty + qz * tx - qx * tz + b.lift, z = p[j + 2] + vz + qw * tz + qx * ty - qy * tx;
      qx = REL[0]; qy = REL[1]; qz = REL[2]; qw = REL[3];
      tx = 2 * (qy * z - qz * y); ty = 2 * (qz * x - qx * z); tz = 2 * (qx * y - qy * x);
      caps[o + end * 3] = x + qw * tx + qy * tz - qz * ty + REL[4];
      caps[o + end * 3 + 1] = y + qw * ty + qz * tx - qx * tz + REL[5];
      caps[o + end * 3 + 2] = z + qw * tz + qx * ty - qy * tx + REL[6];
    }
    const thick = s * Math.min(1.1, m.scale[table[c] * 3]);
    caps[o + 6] = table[c + 8] * thick; caps[o + 7] = table[c + 9] * thick;
    OBSTACLES.n++;
  }
}
/** How deep the ball at END[o..o+2] of radius HIT[3] is in the deepest obstacle, into HIT[0..2] as the way out (zero when clear). */
function deepest(o: number): void {
  const x = END[o], y = END[o + 1], z = END[o + 2], r = HIT[3], caps = OBSTACLES.caps;
  let most = 0, nx = 0, ny = 0, nz = 0;
  for (let i = 0, e = OBSTACLES.n * STRIDE; i < e; i += STRIDE) {
    const dx = caps[i + 3] - caps[i], dy = caps[i + 4] - caps[i + 1], dz = caps[i + 5] - caps[i + 2];
    let mx = x - caps[i], my = y - caps[i + 1], mz = z - caps[i + 2];
    const u = Math.max(0, Math.min(1, (mx * dx + my * dy + mz * dz) / Math.max(1e-9, dx * dx + dy * dy + dz * dz)));
    mx -= dx * u; my -= dy * u; mz -= dz * u;
    const d = Math.sqrt(mx * mx + my * my + mz * mz), depth = caps[i + 6] + (caps[i + 7] - caps[i + 6]) * u + r - d;
    if (depth > most && d > 1e-5) { most = depth; nx = mx / d; ny = my / d; nz = mz / d; }
  }
  // (Soft flesh flattens on the ground, so a limb may lie nearer to it than it is thick.)
  if (OBSTACLES.floor + 0.8 * r - y > most) { most = OBSTACLES.floor + 0.8 * r - y; nx = 0; ny = 1; nz = 0; }
  HIT[0] = nx * most; HIT[1] = ny * most; HIT[2] = nz * most;
}

/** Thickness along a limb, in bind metres: at the places of ALONG, then the wrist or ankle, then the palm or ball of the foot. */
const ARM_R = Float64Array.of(0.062, 0.056, 0.053, 0.050, 0.038, 0.024, 0.010), LEG_R = Float64Array.of(0.070, 0.066, 0.060, 0.052, 0.042, 0.030, 0.012);
/** Where a bend is tried: along the upper segment (0..1), at the joint, and along the lower one (1..2). */
const ALONG = Float64Array.of(0.4, 0.7, 1, 1.35, 1.7), TRIED = ALONG.length;
const DIGIT = Int8Array.of(B.fingL, B.fingR, B.toeL, B.toeR), TIP = Int8Array.of(B.fingL2, B.fingR2, B.toeL, B.toeR);
/** Steps tried to each side. Fewer for a hand that is held where it is: in mutual grooming each one's hand lies on the arm the
 * other would swing away. */
const SWING_STEP = 0.2, SWING_STEPS = 11, SWING_HELD = 5;
/** A limb is moved no further than this at its end, in body sizes: beyond it the layout or the clip is wrong, not the limb. */
const PUSH_MAX = 0.2;
/** Wrist and elbow rates of the easing (per second), and the elbow's fastest turn (rad/s). */
const PUSH_RATE = 16, SWING_RATE = 10, SWING_MAX = 6;
const BEND = new Float32Array(8), BEND_K = new Float64Array(1), OPEN_STEP = 0.2, OPEN_STEPS = 6;
/** Opens the fingers of a hand laid on a body, as far as they need to lie on it: a grip closes them into the coat. */
function clearFingers(a: ContactBody & { clear: LimbClearance }, side: 0 | 1, held: number, rate: number): void {
  const { fk, morph: m, clear } = a, lq = fk.localQ, last = clear.open[side];
  if (held & (1 << side) || !OBSTACLES.n && last === 0) return;
  for (let i = 0; i < 8; i++) BEND[i] = lq[(i < 4 ? DIGIT[side] : TIP[side]) * 4 + i % 4];
  let want = 0, least = Infinity;
  if (OBSTACLES.n) for (let n = 0; n <= OPEN_STEPS; n++) {
    BEND_K[0] = 1 - n * OPEN_STEP; setFingers(fk, m, side, BEND, BEND_K, 0);
    let deep = 0;
    for (let j = 0; j < 2; j++) {
      for (let i = 0; i < 3; i++) END[i] = FINGERS[j * 3 + i];
      HIT[3] = 0.014 * m.size;
      deepest(0);
      deep += Math.sqrt(HIT[0] * HIT[0] + HIT[1] * HIT[1] + HIT[2] * HIT[2]) / m.size;
    }
    if (deep < least - 1e-3) { least = deep; want = n * OPEN_STEP; }
    if (deep < 1e-3) break;
  }
  const open = last + (want - last) * rate;
  clear.open[side] = open < 1e-3 ? 0 : open;
  BEND_K[0] = 1 - clear.open[side]; setFingers(fk, m, side, BEND, BEND_K, 0);
}
/**
 * Lays a scratching hand on the animal's own body by `k` (the reach of the scratch): its place is given along the line
 * from the shoulder, which on a bent trunk runs through the belly.
 */
export function clearOwnHand(a: ContactBody & { clear: LimbClearance }, pose: Pose, side: 0 | 1, k: number): void {
  const p = a.fk.p, s = a.morph.size, e = LIMBS[side].end * 3;
  OBSTACLES.n = 0; OBSTACLES.floor = -Infinity;
  addBody(a, a, false);
  let x = 0, y = 0, z = 0;
  for (let it = 0; it < 9; it++) {
    const at = it % 3, j = at === 0 ? e : (at === 1 ? DIGIT[side] : TIP[side]) * 3;
    END[0] = p[j] + x; END[1] = p[j + 1] + y; END[2] = p[j + 2] + z; HIT[3] = (at === 0 ? 0.03 : 0.016) * s;
    deepest(0);
    x += HIT[0]; y += HIT[1]; z += HIT[2];
  }
  MOVE[0] = p[e] + x * k; MOVE[1] = p[e + 1] + y * k; MOVE[2] = p[e + 2] + z * k; MOVE[3] = 0;
  if (x * x + y * y + z * z > 1e-8) moveLimb(pose, a.morph, a.fk, side);
  clearFingers(a, side, 0, k);
}
/**
 * Clears the four limbs of a solved body from OBSTACLES. `held`: limbs (bit per rig.ts LIMB) whose hand or foot carries
 * weight or holds on; those keep it where it is and only turn the elbow or knee. `dt` of Infinity places them at once.
 */
export function clearLimbs(a: ContactBody & { clear: LimbClearance }, pose: Pose, held: number, dt: number): void {
  const { fk, morph: m, clear } = a, p = fk.p, s = m.size;
  if (!OBSTACLES.n && !clear.active) return;
  const kp = 1 - Math.exp(-PUSH_RATE * dt), ks = 1 - Math.exp(-SWING_RATE * dt), turn = SWING_MAX * dt;
  let active = false;
  for (let limb = 0; limb < 4; limb++) {
    const def = LIMBS[limb], u = def.upper * 3, l = def.lower * 3, e = def.end * 3, digit = DIGIT[limb] * 3, R = limb < 2 ? ARM_R : LEG_R, o = limb * 3;
    let x = 0, y = 0, z = 0;
    if (!(held & (1 << limb)) && OBSTACLES.n) {
      // In turn the wrist, the knuckles, the fingertips (the ankle, the ball of the foot, the toes) and the middle of the
      // forearm or shin, which moves half as far as the end does.
      const tip = TIP[limb] * 3, out = limb < 2 ? 1 : 1.4;
      for (let it = 0; it < 12; it++) {
        const at = it & 3, j = at === 0 ? e : at === 1 ? digit : at === 2 ? tip : l, f = at === 2 ? out : at === 3 ? 0.5 : 1, g = at === 3 ? 0.5 : 1;
        END[0] = p[e] + (p[j] - p[e]) * f + x * g; END[1] = p[e + 1] + (p[j + 1] - p[e + 1]) * f + y * g; END[2] = p[e + 2] + (p[j + 2] - p[e + 2]) * f + z * g;
        HIT[3] = (at === 0 ? R[5] : at === 3 ? R[3] : R[6]) * s;
        deepest(0);
        x += HIT[0] / g; y += HIT[1] / g; z += HIT[2] / g;
      }
      const far = Math.sqrt(x * x + y * y + z * z), k = far > PUSH_MAX * s ? PUSH_MAX * s / far : 1;
      x *= k; y *= k; z *= k;
    }
    const push = clear.push;
    push[o] += (x - push[o]) * kp; push[o + 1] += (y - push[o + 1]) * kp; push[o + 2] += (z - push[o + 2]) * kp;
    const moved = push[o] * push[o] + push[o + 1] * push[o + 1] + push[o + 2] * push[o + 2] > 1e-7;
    MOVE[0] = p[e] + push[o]; MOVE[1] = p[e + 1] + push[o + 1]; MOVE[2] = p[e + 2] + push[o + 2]; MOVE[3] = 0;
    if (moved) moveLimb(pose, m, fk, limb);
    // The bend: the turn that leaves least of the limb inside anything, the smallest and the nearest to the last one.
    const rx = p[u], ry = p[u + 1], rz = p[u + 2], ex = p[e], ey = p[e + 1], ez = p[e + 2];
    let cx = ex - rx, cy = ey - ry, cz = ez - rz;
    const c = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1e-6;
    cx /= c; cy /= c; cz /= c;
    const jx = p[l] - rx, jy = p[l + 1] - ry, jz = p[l + 2] - rz, along = jx * cx + jy * cy + jz * cz;
    const tx = jx - cx * along, ty = jy - cy * along, tz = jz - cz * along, bx = cy * tz - cz * ty, by = cz * tx - cx * tz, bz = cx * ty - cy * tx;
    const last = clear.swing[limb];
    const tries = 2 * (limb < 2 && held & (1 << limb) ? SWING_HELD : SWING_STEPS);
    let best = Infinity, want = 0;
    if (OBSTACLES.n) for (let n = 0; n <= tries; n++) {
      const angle = (n & 1 ? 1 : -1) * ((n + 1) >> 1) * SWING_STEP, ca = Math.cos(angle), sa = Math.sin(angle);
      const kx = rx + cx * along + tx * ca + bx * sa, ky = ry + cy * along + ty * ca + by * sa, kz = rz + cz * along + tz * ca + bz * sa;
      let cost = 0;
      for (let i = 0; i < TRIED; i++) {
        const f = ALONG[i];
        if (f <= 1) { END[0] = rx + (kx - rx) * f; END[1] = ry + (ky - ry) * f; END[2] = rz + (kz - rz) * f; }
        else { END[0] = kx + (ex - kx) * (f - 1); END[1] = ky + (ey - ky) * (f - 1); END[2] = kz + (ez - kz) * (f - 1); }
        HIT[3] = R[i] * s;
        deepest(0);
        cost += Math.sqrt(HIT[0] * HIT[0] + HIT[1] * HIT[1] + HIT[2] * HIT[2]) / s;
      }
      if (n === 0 && cost < 1e-6) break;   // (clear as the clip has it)
      cost += 0.012 * Math.abs(angle) + 0.008 * Math.abs(angle - last);
      if (cost < best) { best = cost; want = angle; }
    }
    const step = (want - last) * ks, swing = last + Math.max(-turn, Math.min(turn, step));
    clear.swing[limb] = Math.abs(swing) < 1e-4 ? 0 : swing;
    if (Math.abs(swing) > 1e-3) { MOVE[0] = ex; MOVE[1] = ey; MOVE[2] = ez; MOVE[3] = swing; moveLimb(pose, m, fk, limb); }
    if (limb < 2) clearFingers(a, limb as 0 | 1, held, kp);
    if (moved || clear.swing[limb] !== 0 || limb < 2 && clear.open[limb] !== 0) active = true;
  }
  clear.active = active;
}
