// Idle life (stage W8): a layer over any stationary clip, written onto the pose after the clip as intention.ts and
// poses.ts vocalOverlay are. Breathing that moves the chest and shoulders (the ribcage and belly also swell in the
// shader, material.ts), a shift of weight, a yawn, a nod, and the body's part in a scratch. The events come from the
// per-animal schedule of secondary.ts; the scratching hand's place on the animal's own body needs the posed skeleton,
// so the creature layer sets that arm's target after the pose is solved (SCRATCH_POINT, scratchWrist).
// STYLIZATION throughout: shapes, amounts and timings are design choices made so that a resting animal reads as alive
// at 3 to 8 m. docs/research.md has no rate or description of yawning, shifting or scratching movements in wild
// chimpanzees; one finding (self-scratching stays raised after aggression received, fraser2008) enters through the
// scratch rate (bodystate.ts), not through anything here.
// It reads the posture from the pose buffer, not from the clip's name, so a new or changed clip is covered without an
// entry here. poses.ts is not touched by this file. Pure: no three.js, no allocation.
import { B, BIND, LIMB, PI, ROW, ROW_TEXELS, type FKState, type Morph } from './rig';
import type { Pw } from './poses';
import { Posture } from './intention';
import { IDLE } from './secondary';

const TAU = Math.PI * 2;
const smooth = (x: number) => { const t = x < 0 ? 0 : x > 1 ? 1 : x; return t * t * (3 - 2 * t); };

/** What the idle layer draws for one animal on this evaluation (filled by the creature layer; one shared object). */
export interface IdleCtx {
  /** Breathing: the sine of the animal's own breathing phase (−1 out .. 1 in) and its depth (1 at rest). */
  breath: number; breathAmp: number;
  /** The event under way (secondary.ts IDLE), real seconds since it began, its length, and for a scratch its site
   * (SCRATCH, or SCRATCH_BELLY) and side (0 left, 1 right). */
  kind: number; t: number; dur: number; site: number; side: 0 | 1;
  /** Weight shift held now, −1 .. 1 (secondary.ts idleLean). */
  lean: number;
  /** Stage W11: a scratch that was cut short and is letting go (scratchRelease): its reach now, 0 when none, and the
   * seconds since that scratch began (its raking goes on while the arm comes away). Its place and side stay in `site`
   * and `side`. Read only while `kind` is not a scratch. */
  letGo: number; letT: number;
}
export function createIdleCtx(): IdleCtx { return { breath: 0, breathAmp: 1, kind: 0, t: 0, dur: 0, site: 0, side: 0, lean: 0, letGo: 0, letT: 0 }; }

/** How a lying body lies, read from the pose (intention.ts postureOf says that it lies): on a side, on its back, on its belly. */
export const Lie = { side: 1, supine: 2, prone: 3 } as const;
export function lieOf(v: Float32Array): number {
  const pitch = v[B.hips * 3], roll = v[B.hips * 3 + 2];
  return Math.abs(roll) > 1 ? Lie.side : pitch < -1.1 ? Lie.supine : Lie.prone;
}

/**
 * Whether a body in this posture scratches (a drawing rule; stylization). Seated: yes. Lying on a side or on the back
 * on the ground: yes (`lie`: lieOf, 0 for a body that does not lie). Lying along a bough in a crown: no (merge of
 * stages W8 and W9: of the two lying postures of poses.ts perchRest one has a hand on the bough and the other arm
 * folded behind the head, the other has the chin on a forearm; neither has a hand to spare). On all fours and upright:
 * no (the arm's elbow pole stands the elbow over the back).
 */
export function mayScratch(posture: number, lie: number, inCrown: boolean): boolean {
  return posture === Posture.seated || (!inCrown && (lie === Lie.side || lie === Lie.supine));
}
/**
 * Acts in which a body drawn in the resting seat of a crown ('perch') has idle life (merge of stages W8 and W9; a
 * drawing rule). In a crown several acts have no clip of their own and are drawn in that seat (creatures.ts
 * chooseClip): the quiet ones below, and also a display, a charge, an attack, a submission, a pant-grunt, a hunt. On
 * the ground those have clips that permit no idle event (creatures.ts IDLE_ALLOW); in the seat they would scratch,
 * yawn and shift their weight in the middle of a display (seen in the harness: three scratches and six shifts in
 * 90 s on a displaying animal). So the seat permits idle events only in an act that is itself quiet: resting, keeping
 * a companion company, a pause on the way (drawn as travel), guarding, a partner out of reach, about to leave a nest.
 * Asked with the act the DRAWN body is in (stage W6), never the simulation's.
 */
const SEAT_QUIET: ReadonlySet<string> = new Set(['rest', 'follow', 'travel', 'consort', 'transfer', 'guard', 'groom', 'nurse', 'forage', 'shelter', 'nest', 'climb']);
export function seatIdles(drawnAct: string): boolean { return SEAT_QUIET.has(drawnAct); }
/** Finger curl (second joint, radians) from which a hand placed by IK counts as closed round a support: poses.ts grip
 * writes 1.3 at a full grip and 1.17 at the lightest hold of the crown postures; a relaxed hand is at 0.55. */
export const GRIP_HELD = 1.0;
/**
 * True when that arm (0 left, 1 right) holds on in the clip's pose `v`: its hand is placed by IK and is either
 * overhead (above 0.9 body lengths) or closed round a support. Merge of stages W8 and W9: the resting postures in a
 * crown keep one hand on the limb or the bough at hip height (poses.ts perchRest), which the height test alone did not
 * see, and a scratch would have taken that hand off its hold. Read from the pose, not from the clip's name, like the
 * rest of this file. Call it on the pose as the clip wrote it, before idleOverlay (a raking hand curls its fingers too).
 */
export function handHolds(v: Float32Array, side: number): boolean {
  const o = PI.ik + (side ? LIMB.armR : LIMB.armL) * 5;
  return v[o + 3] > 0.5 && (v[o + 1] > 0.9 || v[(side ? B.fingR2 : B.fingL2) * 3] > GRIP_HELD);
}

/** Reach of a scratch 0..1: in over SCRATCH_IN seconds, out over SCRATCH_OUT at the end. */
const SCRATCH_IN = 0.45, SCRATCH_OUT = 0.5;
export function scratchReach(t: number, dur: number): number { return smooth(t / SCRATCH_IN) * (1 - smooth((t - (dur - SCRATCH_OUT)) / SCRATCH_OUT)); }
/**
 * Stage W11: the reach of a scratch that was cut short (a call arrived, a new act was announced, the animal moved
 * off), `t` seconds after the cut, from the reach it had then (`from`). It lets go along the curve a finished scratch
 * ends on, over `over` seconds: no speed at the cut, never rising, 0 at the end. (Before, the reach was pulled to 0 at
 * a fixed rate of 14 a second: a fifth of it gone in the first frame, the wrist back 55 cm in a fifth of a second.
 * It read as a flinch.) A stylization.
 */
export const SCRATCH_CUT_S = 0.5, SCRATCH_CUT_MOVING_S = 0.25;
export function scratchRelease(from: number, t: number, over: number = SCRATCH_CUT_S): number { return from * (1 - smooth(t / over)); }
const SCR_HZ = 3.3, SCR_STROKE = 0.03, SCR_BELLY_I = 3;
/** Strokes a second, and half their length in body lengths (about 3 cm either way on an adult): a look, not a measurement. */
export const SCRATCH_HZ = SCR_HZ, SCRATCH_STROKE = SCR_STROKE;
/** A fourth place, for an animal on its back: the front of the belly (the layer picks it; the schedule draws 0..2). */
export const SCRATCH_BELLY = SCR_BELLY_I;
/**
 * Where the fingers work, by site, as [bone of the left side, x outward, y, z, stroke along y, stroke along z] in the
 * bone's bind-aligned frame (unit adult metres; mirrored for the right side): the side of the belly, the outside of
 * the thigh, the front of the belly; for the crown the point is where the WRIST is held, a hand's width outside the
 * skull at the height of the crown, and the hand lies in over the head (HEAD_HAND).
 */
const SCR_PTS: readonly (readonly [number, number, number, number, number, number])[] = [
  [B.spine, 0.118, 0.01, 0.05, 1, 0],
  [B.thighL, 0.058, -0.13, 0.05, 1, 0],
  [B.head, 0.128, 0.1, -0.012, 0, 1],
  [B.spine, 0.03, 0.0, 0.118, 1, 0],
];
export const SCRATCH_POINT = SCR_PTS;
/** The hand over the crown, as a body-space orientation of the left hand (rig.ts end lock; the right is mirrored in y
 * and z): the fingers point in across the head and a little down. */
const H_HAND = [0.5, 0, -1.4] as const;
export const HEAD_HAND = H_HAND;
const SW_T = new Float64Array(1);
const B_THIGHL = B.thighL, B_THIGHR = B.thighR, B_UARML = B.uarmL, B_UARMR = B.uarmR;
const B_FINGL = B.fingL, B_FINGR = B.fingR, B_FINGL2 = B.fingL2, B_FINGR2 = B.fingR2, B_HANDL = B.handL, B_HANDR = B.handR;
const B_CHEST = B.chest, B_SPINE = B.spine, B_NECK = B.neck, B_HEAD = B.head, B_HIPS = B.hips, B_CLAVL = B.clavL, B_CLAVR = B.clavR;
const K_PI_ROOT = PI.root, K_PI_CONTACT = PI.contact, K_PI_MOUTH = PI.mouth, K_PI_GRIN = PI.grin, K_PI_FUNNEL = PI.funnel, K_PI_PRESS = PI.press, K_PI_EYES = PI.eyes, K_PI_BROW = PI.brow;
const K_ROW_TEXELS = ROW_TEXELS, K_ROW_P6 = ROW.P6;
/**
 * The scratching arm's wrist target from the solved skeleton, in unit body space (out[0..2]): a hand's length short of
 * the place on the line from the shoulder, a little outward, raking along the body with time. `t` is seconds into the
 * scratch. The creature layer eases the arm's IK target to it by the reach and solves the skeleton again.
 */
export function scratchWrist(fk: FKState, m: Morph, site: number, side: 0 | 1, t: number, out: Float32Array): void {
  SW_T[0] = t;
  scratchWristAt(fk, m, site, side, SW_T, 0, out);
}
const SCR_BONES = new Int8Array([B.spine, B.thighL, B.head, B.spine]);
const SCR_FLAT = new Float64Array([
  0.118, 0.01, 0.05, 1, 0,
  0.058, -0.13, 0.05, 1, 0,
  0.128, 0.1, -0.012, 0, 1,
  0.03, 0.0, 0.118, 1, 0,
]);
/** scratchWrist with `t` read from `tin[to]`: zero float arguments across the call boundary (GP-1). */
export function scratchWristAt(fk: FKState, m: Morph, site: number, side: 0 | 1, tin: Float64Array | Float32Array, to: number, out: Float32Array): void {
  const si = site >= 0 && site < 4 ? site : 0, sx = side ? -1 : 1, s = m.size;
  const b0 = SCR_BONES[si], bone = b0 === B_THIGHL && side ? B_THIGHR : b0;
  const fo = si * 5;
  const st = Math.sin(tin[to] * SCR_HZ * TAU) * SCR_STROKE;
  const b3 = bone * 3, b4 = bone * 4, sc = m.scale, fp = fk.p, fq = fk.q;
  const vx = sx * SCR_FLAT[fo] * s * sc[b3], vy = (SCR_FLAT[fo + 1] + st * SCR_FLAT[fo + 3]) * s * sc[b3 + 1], vz = (SCR_FLAT[fo + 2] + st * SCR_FLAT[fo + 4]) * s * sc[b3 + 2];
  const qx = fq[b4], qy = fq[b4 + 1], qz = fq[b4 + 2], qw = fq[b4 + 3];
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  const px = fp[b3] + vx + qw * tx + qy * tz - qz * ty;
  const py = fp[b3 + 1] + vy + qw * ty + qz * tx - qx * tz;
  const pz = fp[b3 + 2] + vz + qw * tz + qx * ty - qy * tx;
  const invS = 1 / s;
  if (site === 2) { out[0] = px * invS; out[1] = py * invS; out[2] = pz * invS; return; }
  const sh = (side ? B_UARMR : B_UARML) * 3;
  const dx = px - fp[sh], dy = py - fp[sh + 1], dz = pz - fp[sh + 2];
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  const back = 0.085 * s / dl, front = site === SCR_BELLY_I;
  out[0] = (px - dx * back + (front ? 0 : 0.03 * s * sx)) * invS;
  out[1] = (py - dy * back) * invS;
  out[2] = (pz - dz * back + (front ? 0.03 * s : 0)) * invS;
}

/** Yawn envelope 0..1: opens over 0.9 s, holds, closes over the last 0.8 s. */
export function yawnAt(t: number, dur: number): number { return smooth(t / 0.9) * (1 - smooth((t - (dur - 0.8)) / 0.8)); }
/** Dozing nod 0..1: the head sinks over NOD_DOWN seconds, then comes back up in under half a second. */
const NOD_DOWN = 2.6;
export function nodAt(t: number): number { return t < NOD_DOWN ? smooth(t / NOD_DOWN) : 1 - smooth((t - NOD_DOWN) / 0.45); }
/** The lids through a nod, 0..1: they sink to NOD_LIDS over its first 0.3 s, close with the head, and open again over
 * its last 0.3 s (as first written they stood at NOD_LIDS from the first frame to the last and jumped at both). */
const NOD_LIDS = 0.45, NOD_EDGE = 0.3;
export function nodLids(t: number, dur: number): number { return (NOD_LIDS + (1 - NOD_LIDS) * nodAt(t)) * smooth(t / NOD_EDGE) * (1 - smooth((t - (dur - NOD_EDGE)) / NOD_EDGE)); }

/**
 * How much of an event's face and head movement is in the pose now, 0..1: the yawn's and the nod's own envelopes; 0
 * for the kinds whose release is eased elsewhere (the scratching arm and the lean by the layer, the glance by the look
 * spring). An event that ends by itself ends at 0. One cut short while this is above 0 would drop an open jaw, closed
 * eyes and up to 0.3 rad of head in a single frame: the layer blends out of it instead (creatures.ts stepState).
 */
export function idleFace(kind: number, t: number, dur: number): number {
  return kind === IDLE.yawn ? yawnAt(t, dur) : kind === IDLE.nod ? Math.max(nodAt(t), nodLids(t, dur)) : 0;
}

/**
 * Adds idle life to the pose a stationary clip has just written. `posture` is intention.ts postureOf of that pose.
 * Additive on joints and on the root; it never writes a limb target (the layer sets the scratching arm's afterwards)
 * and only lets go of the ground contact of a scratching hand.
 */
export function idleOverlay(w: Pw, posture: number, idle: IdleCtx): void {
  const v = w.v, lying = posture === 3;
  // Breathing: the ribcage lifts and the shoulders rise as it fills; the neck gives a little so the head stays level.
  const b = idle.breath * idle.breathAmp;
  if (b !== 0) {
    v[B_CHEST * 3] += -0.02 * b; v[B_SPINE * 3] += 0.007 * b; v[B_NECK * 3] += 0.011 * b;
    v[B_CLAVL * 3 + 2] += 0.028 * b; v[B_CLAVR * 3 + 2] -= 0.028 * b;
  }
  // Weight shift: the trunk settles over one side and the chest counters it (seated, on all fours, or upright).
  if (!lying && idle.lean !== 0) {
    const l = idle.lean, k = posture === 2 ? 1 : 0.6;
    v[K_PI_ROOT] += 0.038 * l * k;
    v[B_HIPS * 3 + 1] += 0.06 * l * k; v[B_HIPS * 3 + 2] += 0.12 * l * k;
    v[B_SPINE * 3 + 2] += -0.06 * l * k;
    v[B_CHEST * 3 + 1] += -0.08 * l * k; v[B_CHEST * 3 + 2] += -0.045 * l * k;
    v[B_NECK * 3 + 2] += -0.015 * l * k;
  }
  let reach = idle.letGo;
  if (idle.kind === 1) {
    let u0 = idle.t / SCRATCH_IN; if (u0 < 0) u0 = 0; else if (u0 > 1) u0 = 1;
    let u1 = (idle.t - (idle.dur - SCRATCH_OUT)) / SCRATCH_OUT; if (u1 < 0) u1 = 0; else if (u1 > 1) u1 = 1;
    reach = u0 * u0 * (3 - 2 * u0) * (1 - u1 * u1 * (3 - 2 * u1));
  }
  if (reach > 0.02) {
    const t = idle.kind === 1 ? idle.t : idle.letT, site = idle.site, side = idle.side;
    const sx = side ? -1 : 1, limb = side ? 1 : 0;
    v[K_PI_CONTACT + limb] = 0;
    const s0 = Math.sin(t * SCR_HZ * TAU);
    const rake = 0.55 + 0.3 * (s0 > 0 ? s0 : 0);
    const f1 = (side ? B_FINGR : B_FINGL) * 3, f2 = (side ? B_FINGR2 : B_FINGL2) * 3, h = (side ? B_HANDR : B_HANDL) * 3;
    v[f1] += (0.7 * rake - v[f1]) * reach; v[f2] += (1.3 * rake - v[f2]) * reach;
    if (site === 2) {
      v[h] += (H_HAND[0] - v[h]) * reach; v[h + 1] += (sx * H_HAND[1] - v[h + 1]) * reach; v[h + 2] += (sx * H_HAND[2] - v[h + 2]) * reach;
      v[B_HEAD * 3] += 0.08 * reach; v[B_HEAD * 3 + 2] -= sx * 0.2 * reach; v[B_NECK * 3 + 2] -= sx * 0.08 * reach;
    } else {
      v[h] += (0.45 - v[h]) * reach; v[h + 1] *= 1 - reach; v[h + 2] *= 1 - reach;
      if (!lying) { v[B_CHEST * 3 + 1] += sx * 0.07 * reach; v[B_CHEST * 3 + 2] += sx * 0.05 * reach; v[B_HEAD * 3] += 0.1 * reach; v[B_HEAD * 3 + 1] += sx * 0.25 * reach; }
    }
  }
  switch (idle.kind) {
    case 2: {
      let y0 = idle.t / 0.9; if (y0 < 0) y0 = 0; else if (y0 > 1) y0 = 1;
      let y1 = (idle.t - (idle.dur - 0.8)) / 0.8; if (y1 < 0) y1 = 0; else if (y1 > 1) y1 = 1;
      const e = y0 * y0 * (3 - 2 * y0) * (1 - y1 * y1 * (3 - 2 * y1));
      const m = 0.95 * e; if (m > v[K_PI_MOUTH]) v[K_PI_MOUTH] = m;
      const g = 0.3 * e; if (g > v[K_PI_GRIN]) v[K_PI_GRIN] = g;
      v[K_PI_FUNNEL] *= 1 - e; v[K_PI_PRESS] *= 1 - e;
      let ey0 = (e - 0.45) * 2.5; if (ey0 < 0) ey0 = 0; else if (ey0 > 1) ey0 = 1;
      const ey = 0.9 * ey0 * ey0 * (3 - 2 * ey0); if (ey > v[K_PI_EYES]) v[K_PI_EYES] = ey;
      const bv = v[K_PI_BROW]; if ((bv < 0 ? -bv : bv) < 0.4 * e) v[K_PI_BROW] = 0.4 * e;
      v[B_NECK * 3] -= 0.1 * e; v[B_HEAD * 3] -= 0.2 * e; v[B_CHEST * 3] -= 0.045 * e;
      break;
    }
    case 5: {
      let d: number;
      if (idle.t < NOD_DOWN) { let n0 = idle.t / NOD_DOWN; if (n0 < 0) n0 = 0; else if (n0 > 1) n0 = 1; d = n0 * n0 * (3 - 2 * n0); }
      else { let n1 = (idle.t - NOD_DOWN) / 0.45; if (n1 < 0) n1 = 0; else if (n1 > 1) n1 = 1; d = 1 - n1 * n1 * (3 - 2 * n1); }
      v[B_NECK * 3] += 0.16 * d; v[B_HEAD * 3] += 0.3 * d; v[B_CHEST * 3] += 0.04 * d;
      let e0 = idle.t / NOD_EDGE; if (e0 < 0) e0 = 0; else if (e0 > 1) e0 = 1;
      let e1 = (idle.t - (idle.dur - NOD_EDGE)) / NOD_EDGE; if (e1 < 0) e1 = 0; else if (e1 > 1) e1 = 1;
      const nl = (NOD_LIDS + (1 - NOD_LIDS) * d) * e0 * e0 * (3 - 2 * e0) * (1 - e1 * e1 * (3 - 2 * e1));
      if (nl > v[K_PI_EYES]) v[K_PI_EYES] = nl;
      break;
    }
    default: break;
  }
}

// ---------------------------------------------------------------------------
// Breathing (wave C2-D): rate and depth from exertion, arousal, sleep and calling, written to row texel P6.z as the
// signed breath (−depth out .. depth in). At rest these are the creature layer's own numbers (creatures.ts stepIdle,
// stage W8): 0.26 to 0.36 breaths a second by animal, × (1 + 1.3 exertion + 0.5 arousal), × (1 − 0.25 sleepiness);
// depth (1 + 1.2 exertion), × 1.6 lying still. New here: an animal asleep breathes a quarter deeper, and a caller's
// breaths are its call's (a pant-hoot's pants: the caller passes their rate) at BREATH.callDepth. The phase integrates
// the rate, so a change of rate never makes the chest jump. Design assumptions; no respiratory rate is in docs/research.md.
// ---------------------------------------------------------------------------
export const BREATH = {
  restHz: 0.26, seedHz: 0.1, exertHz: 1.3, arousalHz: 0.5, sleepyHz: 0.25,
  exertDepth: 1.2, lyingDepth: 1.6, asleepDepth: 0.25, callDepth: 0.8, depthRate: 3,
} as const;
const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);
/**
 * Breathing state and inputs (Float64Array, BR). The caller writes the inputs (dt and what drives the breath); stepBreath
 * advances the state and leaves the signed breath in `out`, the rate in `rate` and the wanted depth in `goal`.
 * seed: the animal's own 0..1 (creatures.ts hash01(id, 51)); exert, arousal, sleepy, asleep, call: 0..1; lying: 1 when
 * lying still; callHz: the call's breaths a second, taken over in proportion to `call`.
 */
export const BR = { phase: 0, depth: 1, dt: 2, seed: 3, exert: 4, arousal: 5, sleepy: 6, lying: 7, asleep: 8, call: 9, callHz: 10, rate: 11, goal: 12, out: 13 } as const;
export const BREATH_SIZE = 14;
/** Breaths a second and wanted depth from the inputs of b, into b[BR.rate] and b[BR.goal]. */
function breathDrive(b: Float64Array): void {
  const call = clamp01(b[9]), exert = b[4];
  const rate = (0.26 + 0.1 * b[3]) * (1 + 1.3 * exert + 0.5 * b[5]) * (1 - 0.25 * clamp01(b[6]));
  b[11] = rate + (b[10] - rate) * call;
  const depth = (1 + 1.2 * exert) * (b[7] > 0.5 ? 1.6 : 1) * (1 + 0.25 * clamp01(b[8]));
  b[12] = depth + (0.8 - depth) * call;
}
const BR_SCRATCH = new Float64Array(BREATH_SIZE);
/** Breaths a second, as stepBreath computes it. */
export function breathRate(seed: number, exert: number, arousal: number, sleepy: number, call = 0, callHz = 0): number {
  const b = BR_SCRATCH; b[BR.seed] = seed; b[BR.exert] = exert; b[BR.arousal] = arousal; b[BR.sleepy] = sleepy; b[BR.call] = call; b[BR.callHz] = callHz;
  breathDrive(b); return b[BR.rate];
}
/** Depth of a breath (1 at rest), as stepBreath computes it. */
export function breathDepth(exert: number, lyingStill: boolean, asleep = 0, call = 0): number {
  const b = BR_SCRATCH; b[BR.exert] = exert; b[BR.lying] = lyingStill ? 1 : 0; b[BR.asleep] = asleep; b[BR.call] = call;
  breathDrive(b); return b[BR.goal];
}
/** Breathing state at the animal's own starting phase (creatures.ts hash01(id, 53)) and seed (hash01(id, 51)), depth 1. */
export function createBreath(phase0: number, seed = 0): Float64Array {
  const b = new Float64Array(BREATH_SIZE);
  b[BR.phase] = phase0 - Math.floor(phase0); b[BR.depth] = 1; b[BR.seed] = seed;
  return b;
}
/** Advances the phase by the rate over b[BR.dt], eases the depth toward its goal, and leaves the signed breath (for
 * P6.z) in b[BR.out]. A dt of 0 or less holds the phase and depth. */
export function stepBreath(b: Float64Array): void {
  breathDrive(b);
  const dt = b[2];
  if (dt > 0) {
    const ph = b[0] + dt * b[11];
    b[0] = ph - Math.floor(ph);
    b[1] += (b[12] - b[1]) * (1 - Math.exp(-3 * dt));
  }
  b[13] = Math.sin(b[0] * Math.PI * 2) * b[1];
}
/** Writes the signed breath into an animal's P6.z. */
export function writeBreath(data: Float32Array, slot: number, breath: number): void { data[(slot * K_ROW_TEXELS + K_ROW_P6) * 4 + 2] = breath; }
/** Allocation-free writeBreath reading breath from b[13] when on=1, else 0 (GP-1). */
export function writeBreathAt(data: Float32Array, slot: number, b: Float64Array, on: boolean): void { data[(slot * K_ROW_TEXELS + K_ROW_P6) * 4 + 2] = on ? b[13] : 0; }

// ---------------------------------------------------------------------------
// Grooming contact (wave C2-D): where a groomer's fingertip rests on its partner. The partner's skin and coat is the
// body mesh's own surface, the signed distance field the levels are polygonized from (body.ts chimpField and
// fieldDistance, bind space, unit adult metres). The caller passes that field as a function (this file stays free of
// three.js). A point near the partner's posed body is taken into the bind space of the bone it lies along, moved onto
// the zero level by Newton steps on the field's gradient, and brought back: the contact lies on the surface, with no
// floating offset and no penetration, and the fingertip's axis sits GROOM_PAD out along the surface normal.
// ---------------------------------------------------------------------------
/** Signed distance (m, bind space) from a point to the body's surface, negative inside (body.ts fieldDistance). */
export type SurfaceField = (x: number, y: number, z: number) => number;
/** Radius of the fingertip (body.ts, the fingL2 cones: 0.0094 at the middle joint, 0.0082 at the tip), unit metres. */
export const GROOM_PAD = 0.0088;
/** A contact further than this (unit metres) from the point asked for sends the search on to the next bones. */
export const GROOM_NEAR = 0.05;
/** Output slots of groomContact: the contact point, the outward unit normal, the fingertip axis point (all in the
 * partner's body space, as fk.p), the bone used, the field's value left at the contact (m, bind space), and the
 * contact and normal in that bone's bind space (what groomPlace re-poses every frame). */
export const GC = { x: 0, y: 1, z: 2, nx: 3, ny: 4, nz: 5, px: 6, py: 7, pz: 8, bone: 9, residual: 10, bx: 11, by: 12, bz: 13, bnx: 14, bny: 15, bnz: 16 } as const;
export const GROOM_CONTACT = 17;
/** Bones a hand can rest on, and the bind point each one's segment runs to (the head's: its crown). */
const ON = Int8Array.from([B.hips, B.spine, B.chest, B.neck, B.head, B.uarmL, B.uarmR, B.farmL, B.farmR, B.thighL, B.thighR, B.shinL, B.shinR]);
const TO = [B.spine, B.chest, B.neck, B.head, -1, B.farmL, B.farmR, B.handL, B.handR, B.shinL, B.shinR, B.footL, B.footR];
const SEG = new Float64Array(ON.length * 6);
for (let i = 0; i < ON.length; i++) {
  const a = ON[i] * 3, o = i * 6;
  SEG[o] = BIND[a]; SEG[o + 1] = BIND[a + 1]; SEG[o + 2] = BIND[a + 2];
  if (TO[i] >= 0) { const b = TO[i] * 3; SEG[o + 3] = BIND[b]; SEG[o + 4] = BIND[b + 1]; SEG[o + 5] = BIND[b + 2]; }
  else { SEG[o + 3] = BIND[a]; SEG[o + 4] = BIND[a + 1] + 0.09; SEG[o + 5] = BIND[a + 2] + 0.03; }
}
const QV = new Float64Array(6), BP = new Float64Array(3);
/** Rotates QV[3..5] by the unit quaternion q[o..o+3] (x, y, z, w), or by its conjugate when sign is −1, into QV[0..2]. */
function qrotN(q: Float32Array, o: number, sign: number): void {
  const x = QV[3], y = QV[4], z = QV[5];
  const qx = sign * q[o], qy = sign * q[o + 1], qz = sign * q[o + 2], qw = q[o + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  QV[0] = x + qw * tx + qy * tz - qz * ty; QV[1] = y + qw * ty + qz * tx - qx * tz; QV[2] = z + qw * tz + qx * ty - qy * tx;
}
/** Rotates (x, y, z) by the unit quaternion q[o..o+3] (x, y, z, w), or by its conjugate when sign is −1, into QV[0..2]. */
function qrot(q: Float32Array, o: number, sign: number, x: number, y: number, z: number): void {
  QV[3] = x; QV[4] = y; QV[5] = z;
  qrotN(q, o, sign);
}
/** The bind-space point of posed point (x, y, z) carried by `bone`, into BP. */
function toBind(fk: FKState, m: Morph, bone: number, x: number, y: number, z: number): void {
  const b3 = bone * 3;
  QV[3] = x - fk.p[b3]; QV[4] = y - fk.p[b3 + 1]; QV[5] = z - fk.p[b3 + 2];
  qrotN(fk.q, bone * 4, -1);
  const s = m.size;
  BP[0] = BIND[b3] + QV[0] / (s * m.scale[b3]); BP[1] = BIND[b3 + 1] + QV[1] / (s * m.scale[b3 + 1]); BP[2] = BIND[b3 + 2] + QV[2] / (s * m.scale[b3 + 2]);
}
/** Structural subset of body.ts Prim, so groomContactPrims evaluates ChimpField.prims with zero allocations. */
export interface FieldPrim {
  kind: 0 | 1 | 2 | 3; sub: boolean;
  a: readonly [number, number, number]; b: readonly [number, number, number]; r: readonly [number, number, number];
  ra: number; rb: number; rot: Float32Array | null; k: number;
  min: readonly [number, number, number]; max: readonly [number, number, number];
  pts?: Float32Array;
}
interface PackedPrims { n: number; meta: Int32Array; f: Float64Array; pts: Float64Array; }
const PACKED_PRIMS = new WeakMap<readonly FieldPrim[], PackedPrims>();
const PM_STRIDE = 5, PF_STRIDE = 27;
function packPrims(prims: readonly FieldPrim[]): PackedPrims {
  const cached = PACKED_PRIMS.get(prims);
  if (cached) return cached;
  const n = prims.length;
  let ptsTotal = 0;
  for (let i = 0; i < n; i++) if (prims[i].pts) ptsTotal += prims[i].pts!.length;
  const meta = new Int32Array(n * PM_STRIDE), f = new Float64Array(n * PF_STRIDE), pts = new Float64Array(ptsTotal);
  let ptsOff = 0;
  for (let i = 0; i < n; i++) {
    const p = prims[i], mo = i * PM_STRIDE, fo = i * PF_STRIDE;
    meta[mo] = p.kind;
    meta[mo + 1] = p.sub ? 1 : 0;
    meta[mo + 2] = p.rot ? 1 : 0;
    meta[mo + 3] = ptsOff;
    if (p.pts) {
      meta[mo + 4] = p.pts.length;
      for (let j = 0; j < p.pts.length; j++) pts[ptsOff++] = p.pts[j];
    } else meta[mo + 4] = 0;
    f[fo] = p.min[0]; f[fo + 1] = p.min[1]; f[fo + 2] = p.min[2];
    f[fo + 3] = p.max[0]; f[fo + 4] = p.max[1]; f[fo + 5] = p.max[2];
    f[fo + 6] = p.a[0]; f[fo + 7] = p.a[1]; f[fo + 8] = p.a[2];
    f[fo + 9] = p.b[0]; f[fo + 10] = p.b[1]; f[fo + 11] = p.b[2];
    f[fo + 12] = p.r[0]; f[fo + 13] = p.r[1]; f[fo + 14] = p.r[2];
    f[fo + 15] = p.ra; f[fo + 16] = p.rb; f[fo + 17] = p.k;
    if (p.rot) for (let j = 0; j < 9; j++) f[fo + 18 + j] = p.rot[j];
  }
  const packed: PackedPrims = { n, meta, f, pts };
  PACKED_PRIMS.set(prims, packed);
  return packed;
}
/**
 * Zero-allocation groomContact directly against ChimpField.prims, with the posed query point in pt[po..po+2]
 * (body space) and pad = GROOM_PAD. Writes GC into out.
 * Evaluates a cached flat typed-array table of primitives with zero JS object reads inside the inner loop (GP-1).
 */
export function groomContactPrims(fk: FKState, m: Morph, prims: readonly FieldPrim[], pt: Float32Array | Float64Array, po: number, out: Float32Array | Float64Array): void {
  const packed = packPrims(prims);
  const nPrims = packed.n, pMeta = packed.meta, pF = packed.f, pPts = packed.pts;
  const px = pt[po], py = pt[po + 1], pz = pt[po + 2], s = m.size;
  for (let k = 0; k < CAND; k++) { CB[k] = -1; CD[k] = Infinity; }
  for (let i = 0; i < ON.length; i++) {
    const bone = ON[i], b3 = bone * 3, q4 = bone * 4;
    const vx = px - fk.p[b3], vy = py - fk.p[b3 + 1], vz = pz - fk.p[b3 + 2];
    const qx = -fk.q[q4], qy = -fk.q[q4 + 1], qz = -fk.q[q4 + 2], qw = fk.q[q4 + 3];
    const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
    const rx = vx + qw * tx + qy * tz - qz * ty, ry = vy + qw * ty + qz * tx - qx * tz, rz = vz + qw * tz + qx * ty - qy * tx;
    const bx = BIND[b3] + rx / (s * m.scale[b3]), by = BIND[b3 + 1] + ry / (s * m.scale[b3 + 1]), bz = BIND[b3 + 2] + rz / (s * m.scale[b3 + 2]);
    const o = i * 6, ax = SEG[o], ay = SEG[o + 1], az = SEG[o + 2], dx = SEG[o + 3] - ax, dy = SEG[o + 4] - ay, dz = SEG[o + 5] - az;
    const u0 = ((bx - ax) * dx + (by - ay) * dy + (bz - az) * dz) / (dx * dx + dy * dy + dz * dz);
    const u = u0 < 0 ? 0 : u0 > 1 ? 1 : u0;
    const ex = bx - ax - u * dx, ey = by - ay - u * dy, ez = bz - az - u * dz, d2 = ex * ex + ey * ey + ez * ez;
    for (let k = 0; k < CAND; k++) if (d2 < CD[k]) { for (let j = CAND - 1; j > k; j--) { CD[j] = CD[j - 1]; CB[j] = CB[j - 1]; } CD[k] = d2; CB[k] = i; break; }
  }
  const e = 1e-4;
  let best = Infinity, startGap = 0;
  for (let k = 0; k < CAND; k++) {
    const seg = CB[k];
    if (seg < 0) continue;
    if (k === 1) {
      const lim = 1.25 * (startGap < 0 ? -startGap : startGap) * s + 0.002, near = GROOM_NEAR * s, thr = lim < near ? lim : near;
      if (best < thr * thr) break;
    }
    const bone = ON[seg], b3 = bone * 3, q4 = bone * 4;
    const qx0 = fk.q[q4], qy0 = fk.q[q4 + 1], qz0 = fk.q[q4 + 2], qw0 = fk.q[q4 + 3];
    const ivx = px - fk.p[b3], ivy = py - fk.p[b3 + 1], ivz = pz - fk.p[b3 + 2];
    const itx = 2 * (-qy0 * ivz + qz0 * ivy), ity = 2 * (-qz0 * ivx + qx0 * ivz), itz = 2 * (-qx0 * ivy + qy0 * ivx);
    const irx = ivx + qw0 * itx - qy0 * itz + qz0 * ity, iry = ivy + qw0 * ity - qz0 * itx + qx0 * itz, irz = ivz + qw0 * itz - qx0 * ity + qy0 * itx;
    const kx = s * m.scale[b3], ky = s * m.scale[b3 + 1], kz = s * m.scale[b3 + 2];
    let x = BIND[b3] + irx / kx, y = BIND[b3 + 1] + iry / ky, z = BIND[b3 + 2] + irz / kz;
    let gx = 0, gy = 0, gz = 0, d0 = 0, dRes = 0, dInit = 0;
    for (let it = 0; it <= 16; it++) {
      const nProbe = it === 16 ? 1 : 7;
      let gx1 = 0, gy1 = 0, gz1 = 0;
      for (let pr = 0; pr < nProbe; pr++) {
        const qpx = pr === 1 ? x + e : pr === 2 ? x - e : x;
        const qpy = pr === 3 ? y + e : pr === 4 ? y - e : y;
        const qpz = pr === 5 ? z + e : pr === 6 ? z - e : z;
        let d = 0.2;
        for (let pi = 0; pi < nPrims; pi++) {
          const fo = pi * PF_STRIDE;
          if (qpx < pF[fo] || qpx > pF[fo + 3] || qpy < pF[fo + 1] || qpy > pF[fo + 4] || qpz < pF[fo + 2] || qpz > pF[fo + 5]) continue;
          const mo = pi * PM_STRIDE, kind = pMeta[mo];
          let di: number;
          if (kind === 0) {
            let lx = qpx - pF[fo + 6], ly = qpy - pF[fo + 7], lz = qpz - pF[fo + 8];
            if (pMeta[mo + 2] !== 0) {
              const rx0 = pF[fo + 18] * lx + pF[fo + 19] * ly + pF[fo + 20] * lz;
              const ry0 = pF[fo + 21] * lx + pF[fo + 22] * ly + pF[fo + 23] * lz;
              const rz0 = pF[fo + 24] * lx + pF[fo + 25] * ly + pF[fo + 26] * lz;
              lx = rx0; ly = ry0; lz = rz0;
            }
            const rx = pF[fo + 12], ry = pF[fo + 13], rz = pF[fo + 14];
            const ox = lx / rx, oy = ly / ry, oz = lz / rz;
            const k0 = Math.sqrt(ox * ox + oy * oy + oz * oz);
            const wx = ox / rx, wy = oy / ry, wz = oz / rz;
            const k1 = Math.sqrt(wx * wx + wy * wy + wz * wz);
            di = k1 < 1e-9 ? -(rx < ry ? (rx < rz ? rx : rz) : (ry < rz ? ry : rz)) : k0 * (k0 - 1) / k1;
          } else if (kind === 2) {
            const ax = qpx < 0 ? -qpx : qpx, u = ax / 0.018 < 1 ? ax / 0.018 : 1;
            const notch = 1 - u * u * (3 - 2 * u);
            const rx = pF[fo + 12], sw = (ax - 0.026) / (rx - 0.026);
            const sweep = sw < 0 ? 0 : sw > 1 ? 1 : sw;
            const taper = 1 - 0.27 * sweep;
            const round = (pF[fo + 15] || 0.007) * taper;
            const dx = ax > rx ? ax - rx : 0;
            const dy0 = qpy - pF[fo + 7] + 0.003 * notch + 0.006 * sweep;
            const dy = (dy0 < 0 ? -dy0 : dy0) - pF[fo + 13] * taper + 0.002 * notch + round;
            const dz0 = qpz - pF[fo + 8] + 0.008 * notch + 0.018 * sweep * sweep;
            const dz = (dz0 < 0 ? -dz0 : dz0) - pF[fo + 14] * taper + round;
            const py0 = dy > 0 ? dy : 0, pz0 = dz > 0 ? dz : 0;
            const m0 = ax - rx > dy ? (ax - rx > dz ? ax - rx : dz) : (dy > dz ? dy : dz);
            di = Math.sqrt(dx * dx + py0 * py0 + pz0 * pz0) + (m0 < 0 ? m0 : 0) - round;
          } else if (kind === 3) {
            const p0 = pMeta[mo + 3], pEnd = p0 + pMeta[mo + 4];
            di = Infinity;
            for (let j = p0; j + 4 < pEnd; j += 4) {
              const bax = pPts[j + 4] - pPts[j], bay = pPts[j + 5] - pPts[j + 1], baz = pPts[j + 6] - pPts[j + 2];
              const l2 = bax * bax + bay * bay + baz * baz, ra = pPts[j + 3], rb = pPts[j + 7];
              const rr = ra - rb, a2 = l2 - rr * rr, il2 = 1 / l2;
              const pax = qpx - pPts[j], pay = qpy - pPts[j + 1], paz = qpz - pPts[j + 2];
              const yy = pax * bax + pay * bay + paz * baz, zz = yy - l2;
              const xvx = pax * l2 - bax * yy, xvy = pay * l2 - bay * yy, xvz = paz * l2 - baz * yy;
              const x2 = xvx * xvx + xvy * xvy + xvz * xvz, y2 = yy * yy * l2, z2 = zz * zz * l2;
              const ck = (rr > 0 ? 1 : rr < 0 ? -1 : 0) * rr * rr * x2;
              const dc = (zz > 0 ? 1 : zz < 0 ? -1 : 0) * a2 * z2 > ck ? Math.sqrt(x2 + z2) * il2 - rb
                : (yy > 0 ? 1 : yy < 0 ? -1 : 0) * a2 * y2 < ck ? Math.sqrt(x2 + y2) * il2 - ra
                : (Math.sqrt(x2 * a2 * il2) + yy * rr) * il2 - ra;
              if (dc < di) di = dc;
            }
          } else {
            const bax = pF[fo + 9] - pF[fo + 6], bay = pF[fo + 10] - pF[fo + 7], baz = pF[fo + 11] - pF[fo + 8];
            const l2 = bax * bax + bay * bay + baz * baz, ra = pF[fo + 15], rb = pF[fo + 16];
            const rr = ra - rb, a2 = l2 - rr * rr, il2 = 1 / l2;
            const pax = qpx - pF[fo + 6], pay = qpy - pF[fo + 7], paz = qpz - pF[fo + 8];
            const yy = pax * bax + pay * bay + paz * baz, zz = yy - l2;
            const xvx = pax * l2 - bax * yy, xvy = pay * l2 - bay * yy, xvz = paz * l2 - baz * yy;
            const x2 = xvx * xvx + xvy * xvy + xvz * xvz, y2 = yy * yy * l2, z2 = zz * zz * l2;
            const ck = (rr > 0 ? 1 : rr < 0 ? -1 : 0) * rr * rr * x2;
            di = (zz > 0 ? 1 : zz < 0 ? -1 : 0) * a2 * z2 > ck ? Math.sqrt(x2 + z2) * il2 - rb
              : (yy > 0 ? 1 : yy < 0 ? -1 : 0) * a2 * y2 < ck ? Math.sqrt(x2 + y2) * il2 - ra
              : (Math.sqrt(x2 * a2 * il2) + yy * rr) * il2 - ra;
          }
          const kk = pF[fo + 17];
          if (pMeta[mo + 1] !== 0) {
            const a = -d, b = di, df = a - b, h0 = kk - (df < 0 ? -df : df), h = h0 > 0 ? h0 / kk : 0;
            d = -((a < b ? a : b) - h * h * kk * 0.25);
          } else {
            const df = d - di, h0 = kk - (df < 0 ? -df : df), h = h0 > 0 ? h0 / kk : 0;
            d = (d < di ? d : di) - h * h * kk * 0.25;
          }
        }
        if (pr === 0) d0 = d;
        else if (pr === 1) gx1 = d;
        else if (pr === 2) gx = gx1 - d;
        else if (pr === 3) gy1 = d;
        else if (pr === 4) gy = gy1 - d;
        else if (pr === 5) gz1 = d;
        else gz = gz1 - d;
      }
      if (it === 16) { dRes = d0; break; }
      if (it === 0) dInit = d0;
      let gl = Math.sqrt(gx * gx + gy * gy + gz * gz);
      if (!(gl > 1e-12)) {
        const o = seg * 6, ax = SEG[o], ay = SEG[o + 1], az = SEG[o + 2], sx = SEG[o + 3] - ax, sy = SEG[o + 4] - ay, sz = SEG[o + 5] - az;
        const u0 = ((x - ax) * sx + (y - ay) * sy + (z - az) * sz) / (sx * sx + sy * sy + sz * sz);
        const u = u0 < 0 ? 0 : u0 > 1 ? 1 : u0;
        gx = x - ax - u * sx; gy = y - ay - u * sy; gz = z - az - u * sz; gl = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
      }
      gx /= gl; gy /= gl; gz /= gl;
      if (d0 < 1e-7 && d0 > -1e-7) { dRes = d0; break; }
      const step = d0 > 0.05 ? 0.05 : d0 < -0.05 ? -0.05 : d0;
      x -= gx * step; y -= gy * step; z -= gz * step;
    }
    const px0 = (x - BIND[b3]) * kx, py0 = (y - BIND[b3 + 1]) * ky, pz0 = (z - BIND[b3 + 2]) * kz;
    const ptx = 2 * (qy0 * pz0 - qz0 * py0), pty = 2 * (qz0 * px0 - qx0 * pz0), ptz = 2 * (qx0 * py0 - qy0 * px0);
    const rx0 = fk.p[b3] + px0 + qw0 * ptx + qy0 * ptz - qz0 * pty;
    const ry0 = fk.p[b3 + 1] + py0 + qw0 * pty + qz0 * ptx - qx0 * ptz;
    const rz0 = fk.p[b3 + 2] + pz0 + qw0 * ptz + qx0 * pty - qy0 * ptx;
    const mx = rx0 - px, my = ry0 - py, mz = rz0 - pz;
    const score = mx * mx + my * my + mz * mz + (dRes > 1e-4 || dRes < -1e-4 ? 1e6 : 0);
    if (!(score < best)) continue;
    best = score;
    if (k === 0) startGap = dInit;
    const ngx = gx / kx, ngy = gy / ky, ngz = gz / kz;
    const ntx = 2 * (qy0 * ngz - qz0 * ngy), nty = 2 * (qz0 * ngx - qx0 * ngz), ntz = 2 * (qx0 * ngy - qy0 * ngx);
    const rnx = ngx + qw0 * ntx + qy0 * ntz - qz0 * nty;
    const rny = ngy + qw0 * nty + qz0 * ntx - qx0 * ntz;
    const rnz = ngz + qw0 * ntz + qx0 * nty - qy0 * ntx;
    const nl = Math.sqrt(rnx * rnx + rny * rny + rnz * rnz) || 1;
    out[GC.x] = rx0; out[GC.y] = ry0; out[GC.z] = rz0;
    out[GC.nx] = rnx / nl; out[GC.ny] = rny / nl; out[GC.nz] = rnz / nl;
    out[GC.bone] = bone; out[GC.residual] = dRes;
    out[GC.bx] = x; out[GC.by] = y; out[GC.bz] = z; out[GC.bnx] = gx; out[GC.bny] = gy; out[GC.bnz] = gz;
  }
  out[GC.px] = out[GC.x] + out[GC.nx] * GROOM_PAD * s; out[GC.py] = out[GC.y] + out[GC.ny] * GROOM_PAD * s; out[GC.pz] = out[GC.z] + out[GC.nz] * GROOM_PAD * s;
}
const CAND = 3, CB = new Int32Array(CAND), CD = new Float64Array(CAND), PR = new Float64Array(14);
/**
 * Projects posed point (px, py, pz) onto the surface through `bone` (ON index `seg`): into that bone's bind space,
 * Newton steps on the field to its zero level, and back. Writes PR: contact xyz, normal xyz (posed), field left, the
 * field at the start (bind space), and the contact and unit normal in bind space.
 */
function projectThrough(fk: FKState, m: Morph, field: SurfaceField, seg: number, px: number, py: number, pz: number): void {
  const bone = ON[seg];
  toBind(fk, m, bone, px, py, pz);
  let x = BP[0], y = BP[1], z = BP[2], gx = 0, gy = 0, gz = 0, d = 0;
  const e = 1e-4;
  for (let it = 0; it < 16; it++) {
    d = field(x, y, z);
    if (it === 0) PR[7] = d;
    gx = field(x + e, y, z) - field(x - e, y, z); gy = field(x, y + e, z) - field(x, y - e, z); gz = field(x, y, z + e) - field(x, y, z - e);
    let gl = Math.sqrt(gx * gx + gy * gy + gz * gz);
    if (!(gl > 1e-12)) {
      // Flat field (far outside every primitive): step toward the bone's axis instead.
      const o = seg * 6, ax = SEG[o], ay = SEG[o + 1], az = SEG[o + 2], sx = SEG[o + 3] - ax, sy = SEG[o + 4] - ay, sz = SEG[o + 5] - az;
      const u = clamp01(((x - ax) * sx + (y - ay) * sy + (z - az) * sz) / (sx * sx + sy * sy + sz * sz));
      gx = x - ax - u * sx; gy = y - ay - u * sy; gz = z - az - u * sz; gl = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
    }
    gx /= gl; gy /= gl; gz /= gl;
    if (Math.abs(d) < 1e-7) break;
    const step = d > 0.05 ? 0.05 : d < -0.05 ? -0.05 : d;
    x -= gx * step; y -= gy * step; z -= gz * step;
  }
  // Back to the posed body: the point through the bone's scale and rotation; the normal through the inverse scale.
  const b3 = bone * 3, s = m.size, kx = s * m.scale[b3], ky = s * m.scale[b3 + 1], kz = s * m.scale[b3 + 2];
  qrot(fk.q, bone * 4, 1, (x - BIND[b3]) * kx, (y - BIND[b3 + 1]) * ky, (z - BIND[b3 + 2]) * kz);
  PR[0] = fk.p[b3] + QV[0]; PR[1] = fk.p[b3 + 1] + QV[1]; PR[2] = fk.p[b3 + 2] + QV[2];
  qrot(fk.q, bone * 4, 1, gx / kx, gy / ky, gz / kz);
  const nl = Math.sqrt(QV[0] * QV[0] + QV[1] * QV[1] + QV[2] * QV[2]) || 1;
  PR[3] = QV[0] / nl; PR[4] = QV[1] / nl; PR[5] = QV[2] / nl;
  PR[6] = field(x, y, z);
  PR[8] = x; PR[9] = y; PR[10] = z; PR[11] = gx; PR[12] = gy; PR[13] = gz;
}
/**
 * The resting place of a fingertip near posed point (px, py, pz) on the partner whose skeleton is `fk`, `m`, in that
 * skeleton's body space. `field` is the partner's surface in bind space. The point is projected through the bone whose
 * segment it lies nearest to (in that bone's own bind space); if that contact lands much further away than the point
 * was from the surface, or further than GROOM_NEAR (near a joint, or where a limb lies over the trunk, the nearest
 * segment can be the wrong side of the body), it is projected through the next CAND − 1 bones too and the contact
 * nearest the point is kept.
 * Writes `out` (GC) and returns the field's value left at the contact (0 when converged).
 * Cost: up to 16 Newton steps of 7 field calls per projection, about 0.1 ms with body.ts fieldDistance, which itself
 * allocates. Run it when a hand moves to a new site; between, groomPlace re-poses the stored contact every frame.
 */
export function groomContact(fk: FKState, m: Morph, field: SurfaceField, px: number, py: number, pz: number, out: Float32Array | Float64Array, pad = GROOM_PAD): number {
  for (let k = 0; k < CAND; k++) { CB[k] = -1; CD[k] = Infinity; }
  let startGap = 0;
  for (let i = 0; i < ON.length; i++) {
    toBind(fk, m, ON[i], px, py, pz);
    const o = i * 6, ax = SEG[o], ay = SEG[o + 1], az = SEG[o + 2], dx = SEG[o + 3] - ax, dy = SEG[o + 4] - ay, dz = SEG[o + 5] - az;
    const u = clamp01(((BP[0] - ax) * dx + (BP[1] - ay) * dy + (BP[2] - az) * dz) / (dx * dx + dy * dy + dz * dz));
    const ex = BP[0] - ax - u * dx, ey = BP[1] - ay - u * dy, ez = BP[2] - az - u * dz, d2 = ex * ex + ey * ey + ez * ez;
    // Insertion into the short sorted list of nearest segments.
    for (let k = 0; k < CAND; k++) if (d2 < CD[k]) { for (let j = CAND - 1; j > k; j--) { CD[j] = CD[j - 1]; CB[j] = CB[j - 1]; } CD[k] = d2; CB[k] = i; break; }
  }
  let best = Infinity;
  for (let k = 0; k < CAND; k++) {
    if (CB[k] < 0) continue;
    // The nearest bone's contact is kept at once when it moved the point about as far as the point was from the surface
    // and no more than GROOM_NEAR: a hand is asked to go to a point within a few centimetres of the coat.
    if (k === 1 && best < Math.min(1.25 * Math.abs(startGap) * m.size + 0.002, GROOM_NEAR * m.size) ** 2) break;
    projectThrough(fk, m, field, CB[k], px, py, pz);
    // The nearest contact wins; one whose projection did not converge counts only if none did.
    const mx = PR[0] - px, my = PR[1] - py, mz = PR[2] - pz, score = mx * mx + my * my + mz * mz + (Math.abs(PR[6]) > 1e-4 ? 1e6 : 0);
    if (!(score < best)) continue;
    best = score;
    if (k === 0) startGap = PR[7];
    out[GC.x] = PR[0]; out[GC.y] = PR[1]; out[GC.z] = PR[2]; out[GC.nx] = PR[3]; out[GC.ny] = PR[4]; out[GC.nz] = PR[5];
    out[GC.bone] = ON[CB[k]]; out[GC.residual] = PR[6];
    out[GC.bx] = PR[8]; out[GC.by] = PR[9]; out[GC.bz] = PR[10]; out[GC.bnx] = PR[11]; out[GC.bny] = PR[12]; out[GC.bnz] = PR[13];
  }
  const s = m.size;
  out[GC.px] = out[GC.x] + out[GC.nx] * pad * s; out[GC.py] = out[GC.y] + out[GC.ny] * pad * s; out[GC.pz] = out[GC.z] + out[GC.nz] * pad * s;
  return out[GC.residual];
}
/**
 * Re-poses a contact found by groomContact on the partner's skeleton as it is now: the stored bind-space contact and
 * normal through the stored bone. The point stays on the same spot of the coat as the partner moves, with no search.
 * Rewrites the posed slots of `c` (contact, normal, fingertip axis point). Allocation-free.
 */
export function groomPlace(fk: FKState, m: Morph, c: Float32Array | Float64Array, pad = GROOM_PAD): void {
  const bone = c[GC.bone], b3 = bone * 3, s = m.size, kx = s * m.scale[b3], ky = s * m.scale[b3 + 1], kz = s * m.scale[b3 + 2];
  QV[3] = (c[GC.bx] - BIND[b3]) * kx; QV[4] = (c[GC.by] - BIND[b3 + 1]) * ky; QV[5] = (c[GC.bz] - BIND[b3 + 2]) * kz;
  qrotN(fk.q, bone * 4, 1);
  c[GC.x] = fk.p[b3] + QV[0]; c[GC.y] = fk.p[b3 + 1] + QV[1]; c[GC.z] = fk.p[b3 + 2] + QV[2];
  QV[3] = c[GC.bnx] / kx; QV[4] = c[GC.bny] / ky; QV[5] = c[GC.bnz] / kz;
  qrotN(fk.q, bone * 4, 1);
  const nl = Math.sqrt(QV[0] * QV[0] + QV[1] * QV[1] + QV[2] * QV[2]) || 1;
  c[GC.nx] = QV[0] / nl; c[GC.ny] = QV[1] / nl; c[GC.nz] = QV[2] / nl;
  c[GC.px] = c[GC.x] + c[GC.nx] * pad * s; c[GC.py] = c[GC.y] + c[GC.ny] * pad * s; c[GC.pz] = c[GC.z] + c[GC.nz] * pad * s;
}
