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
import { B, BIND, LIMB, PI, ROW, ROW_TEXELS, bonePoint, type FKState, type Morph } from './rig';
import type { Pw } from './poses';
import { Posture } from './intention';
import { IDLE, SCRATCH } from './secondary';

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
/** Strokes a second, and half their length in body lengths (about 3 cm either way on an adult): a look, not a measurement. */
export const SCRATCH_HZ = 3.3, SCRATCH_STROKE = 0.03;
/** A fourth place, for an animal on its back: the front of the belly (the layer picks it; the schedule draws 0..2). */
export const SCRATCH_BELLY = 3;
/**
 * Where the fingers work, by site, as [bone of the left side, x outward, y, z, stroke along y, stroke along z] in the
 * bone's bind-aligned frame (unit adult metres; mirrored for the right side): the side of the belly, the outside of
 * the thigh, the front of the belly; for the crown the point is where the WRIST is held, a hand's width outside the
 * skull at the height of the crown, and the hand lies in over the head (HEAD_HAND).
 */
export const SCRATCH_POINT: readonly (readonly [number, number, number, number, number, number])[] = [
  [B.spine, 0.118, 0.01, 0.05, 1, 0],
  [B.thighL, 0.058, -0.13, 0.05, 1, 0],
  [B.head, 0.128, 0.1, -0.012, 0, 1],
  [B.spine, 0.03, 0.0, 0.118, 1, 0],
];
/** The hand over the crown, as a body-space orientation of the left hand (rig.ts end lock; the right is mirrored in y
 * and z): the fingers point in across the head and a little down. */
export const HEAD_HAND = [0.5, 0, -1.4] as const;
const SP = new Float32Array(3);
/**
 * The scratching arm's wrist target from the solved skeleton, in unit body space (out[0..2]): a hand's length short of
 * the place on the line from the shoulder, a little outward, raking along the body with time. `t` is seconds into the
 * scratch. The creature layer eases the arm's IK target to it by the reach and solves the skeleton again.
 */
export function scratchWrist(fk: FKState, m: Morph, site: number, side: 0 | 1, t: number, out: Float32Array): void {
  const P = SCRATCH_POINT[site] ?? SCRATCH_POINT[0], sx = side ? -1 : 1, s = m.size;
  const bone = P[0] === B.thighL && side ? B.thighR : P[0];
  const st = Math.sin(t * SCRATCH_HZ * TAU) * SCRATCH_STROKE;
  bonePoint(fk, m, bone, sx * P[1], P[2] + st * P[4], P[3] + st * P[5], SP);
  if (site === SCRATCH.head) { out[0] = SP[0] / s; out[1] = SP[1] / s; out[2] = SP[2] / s; return; }
  const sh = (side ? B.uarmR : B.uarmL) * 3;
  const dx = SP[0] - fk.p[sh], dy = SP[1] - fk.p[sh + 1], dz = SP[2] - fk.p[sh + 2], dl = Math.hypot(dx, dy, dz) || 1;
  const back = 0.085 * s, front = site === SCRATCH_BELLY;
  out[0] = (SP[0] - dx / dl * back + (front ? 0 : 0.03 * s * sx)) / s;
  out[1] = (SP[1] - dy / dl * back) / s;
  out[2] = (SP[2] - dz / dl * back + (front ? 0.03 * s : 0)) / s;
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
  const v = w.v, lying = posture === Posture.lying;
  // Breathing: the ribcage lifts and the shoulders rise as it fills; the neck gives a little so the head stays level.
  const b = idle.breath * idle.breathAmp;
  if (b !== 0) {
    w.a(B.chest, -0.02 * b).a(B.spine, 0.007 * b).a(B.neck, 0.011 * b);
    w.a(B.clavL, 0, 0, 0.028 * b).a(B.clavR, 0, 0, -0.028 * b);
  }
  // Weight shift: the trunk settles over one side and the chest counters it (seated, on all fours, or upright).
  if (!lying && idle.lean !== 0) {
    const l = idle.lean, k = posture === Posture.seated ? 1 : 0.6;
    v[PI.root] += 0.038 * l * k;
    w.a(B.hips, 0, 0.06 * l * k, 0.12 * l * k).a(B.spine, 0, 0, -0.06 * l * k).a(B.chest, 0, -0.08 * l * k, -0.045 * l * k).a(B.neck, 0, 0, -0.015 * l * k);
  }
  // The body's part in a scratch: while one runs, and while one that was cut short lets go (stage W11: it stopped in
  // the frame of the cut, the head and the fingers back in one step).
  const reach = idle.kind === IDLE.scratch ? scratchReach(idle.t, idle.dur) : idle.letGo;
  if (reach > 0.02) scratchBody(w, lying, reach, idle.kind === IDLE.scratch ? idle.t : idle.letT, idle.site, idle.side);
  switch (idle.kind) {
    case IDLE.yawn: {
      // Jaw wide, lips drawn back off the teeth, head tipped back, eyes closing at the peak.
      const e = yawnAt(idle.t, idle.dur);
      v[PI.mouth] = Math.max(v[PI.mouth], 0.95 * e); v[PI.grin] = Math.max(v[PI.grin], 0.3 * e); v[PI.funnel] *= 1 - e; v[PI.press] *= 1 - e;
      v[PI.eyes] = Math.max(v[PI.eyes], 0.9 * smooth((e - 0.45) * 2.5));
      if (Math.abs(v[PI.brow]) < 0.4 * e) v[PI.brow] = 0.4 * e;
      w.a(B.neck, -0.1 * e).a(B.head, -0.2 * e).a(B.chest, -0.045 * e);
      break;
    }
    case IDLE.nod: {
      // Dozing off: the head sinks with the eyes closing, then comes back up.
      const d = nodAt(idle.t);
      w.a(B.neck, 0.16 * d).a(B.head, 0.3 * d).a(B.chest, 0.04 * d);
      v[PI.eyes] = Math.max(v[PI.eyes], nodLids(idle.t, idle.dur));
      break;
    }
    default: break;
  }
}
/** The body's part in a scratch at reach k (0..1), `t` seconds into it: the hand off the ground, the fingers raking,
 * the head and trunk giving to the hand. */
function scratchBody(w: Pw, lying: boolean, k: number, t: number, site: number, side: 0 | 1): void {
  const v = w.v, sx = side ? -1 : 1, limb = side ? LIMB.armR : LIMB.armL;
  // The hand leaves the ground (the layer's contact lock lets go) and the fingers rake.
  v[PI.contact + limb] = 0;
  const rake = 0.55 + 0.3 * Math.max(0, Math.sin(t * SCRATCH_HZ * TAU));
  const f1 = (side ? B.fingR : B.fingL) * 3, f2 = (side ? B.fingR2 : B.fingL2) * 3, h = (side ? B.handR : B.handL) * 3;
  v[f1] += (0.7 * rake - v[f1]) * k; v[f2] += (1.3 * rake - v[f2]) * k;
  // The body gives to the hand: the head tilts into a scratch of the crown (the hand is laid over it: HEAD_HAND,
  // which the layer's end lock reads as a body-space orientation); the trunk bends toward a scratch of the flank or
  // thigh and the head turns down to look.
  if (site === SCRATCH.head) {
    v[h] += (HEAD_HAND[0] - v[h]) * k; v[h + 1] += (sx * HEAD_HAND[1] - v[h + 1]) * k; v[h + 2] += (sx * HEAD_HAND[2] - v[h + 2]) * k;
    w.a(B.head, 0.08 * k, 0, -sx * 0.2 * k).a(B.neck, 0, 0, -sx * 0.08 * k);
  } else {
    v[h] += (0.45 - v[h]) * k; v[h + 1] *= 1 - k; v[h + 2] *= 1 - k;
    if (!lying) w.a(B.chest, 0, sx * 0.07 * k, sx * 0.05 * k).a(B.head, 0.1 * k, sx * 0.25 * k, 0);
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
  const call = clamp01(b[BR.call]), exert = b[BR.exert];
  const rate = (BREATH.restHz + BREATH.seedHz * b[BR.seed]) * (1 + BREATH.exertHz * exert + BREATH.arousalHz * b[BR.arousal]) * (1 - BREATH.sleepyHz * clamp01(b[BR.sleepy]));
  b[BR.rate] = rate + (b[BR.callHz] - rate) * call;
  const depth = (1 + BREATH.exertDepth * exert) * (b[BR.lying] > 0.5 ? BREATH.lyingDepth : 1) * (1 + BREATH.asleepDepth * clamp01(b[BR.asleep]));
  b[BR.goal] = depth + (BREATH.callDepth - depth) * call;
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
  const dt = b[BR.dt];
  if (dt > 0) {
    const ph = b[BR.phase] + dt * b[BR.rate];
    b[BR.phase] = ph - Math.floor(ph);
    b[BR.depth] += (b[BR.goal] - b[BR.depth]) * (1 - Math.exp(-BREATH.depthRate * dt));
  }
  b[BR.out] = Math.sin(b[BR.phase] * Math.PI * 2) * b[BR.depth];
}
/** Writes the signed breath into an animal's P6.z. */
export function writeBreath(data: Float32Array, slot: number, breath: number): void { data[(slot * ROW_TEXELS + ROW.P6) * 4 + 2] = breath; }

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
const QV = new Float64Array(3), BP = new Float64Array(3);
/** Rotates (x, y, z) by the unit quaternion q[o..o+3] (x, y, z, w), or by its conjugate when sign is −1, into QV. */
function qrot(q: Float32Array, o: number, sign: number, x: number, y: number, z: number): void {
  const qx = sign * q[o], qy = sign * q[o + 1], qz = sign * q[o + 2], qw = q[o + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  QV[0] = x + qw * tx + qy * tz - qz * ty; QV[1] = y + qw * ty + qz * tx - qx * tz; QV[2] = z + qw * tz + qx * ty - qy * tx;
}
/** The bind-space point of posed point (x, y, z) carried by `bone`, into BP. */
function toBind(fk: FKState, m: Morph, bone: number, x: number, y: number, z: number): void {
  const b3 = bone * 3;
  qrot(fk.q, bone * 4, -1, x - fk.p[b3], y - fk.p[b3 + 1], z - fk.p[b3 + 2]);
  const s = m.size;
  BP[0] = BIND[b3] + QV[0] / (s * m.scale[b3]); BP[1] = BIND[b3 + 1] + QV[1] / (s * m.scale[b3 + 1]); BP[2] = BIND[b3 + 2] + QV[2] / (s * m.scale[b3 + 2]);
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
  qrot(fk.q, bone * 4, 1, (c[GC.bx] - BIND[b3]) * kx, (c[GC.by] - BIND[b3 + 1]) * ky, (c[GC.bz] - BIND[b3 + 2]) * kz);
  c[GC.x] = fk.p[b3] + QV[0]; c[GC.y] = fk.p[b3 + 1] + QV[1]; c[GC.z] = fk.p[b3 + 2] + QV[2];
  qrot(fk.q, bone * 4, 1, c[GC.bnx] / kx, c[GC.bny] / ky, c[GC.bnz] / kz);
  const nl = Math.sqrt(QV[0] * QV[0] + QV[1] * QV[1] + QV[2] * QV[2]) || 1;
  c[GC.nx] = QV[0] / nl; c[GC.ny] = QV[1] / nl; c[GC.nz] = QV[2] / nl;
  c[GC.px] = c[GC.x] + c[GC.nx] * pad * s; c[GC.py] = c[GC.y] + c[GC.ny] * pad * s; c[GC.pz] = c[GC.z] + c[GC.nz] * pad * s;
}
