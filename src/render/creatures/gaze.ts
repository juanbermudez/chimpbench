// Wave C2-D, gate GK-15: where the eyes, the head and the trunk point. The eyes lead with a saccade, the head follows
// on a spring, and past 1 rad the trunk joins (PLAN-FABLE §1.5: chest.y += 0.35 (yaw − 1), spine.y += 0.15 (yaw − 1),
// half-life 0.25 s). While the head moves the eyes counter-rotate (vestibulo-ocular reflex) and a pursuit term takes
// up what the reflex leaves, so the iris stays on the target. A saccade over 0.35 rad blinks with probability 0.6,
// drawn by hashUnit from the animal's id and the saccade's number. Each eye gets its own yaw (vergence on a near
// target) and pitch for row texel P11, and a pupil for P12.
// The amounts below are design assumptions unless a source is named; none is in docs/research.md.
// Pure: no three.js, every random choice a hashUnit draw, no allocation after create. State and outputs are typed arrays.
import { ROW, ROW_TEXELS } from './rig';
import { hashUnit } from './secondary';

export const GAZE = {
  /** Head yaw (rad, from the body's heading) beyond which the trunk turns too, and the shares of the excess. */
  torsoFrom: 1.0, chestK: 0.35, spineK: 0.15, torsoHalf: 0.25,
  /** The head's spring (s) and how its turn and nod split between neck and head. */
  headHalf: 0.12, neckShare: 0.4,
  /** Largest turn of the head on the trunk (rad), yaw and pitch. */
  headYawMax: 1.3, headPitchMax: 0.6,
  /** Oculomotor range (rad) in the head frame; GF-5 checks the lids over ±0.6 yaw and ±0.4 pitch. */
  eyeYawMax: 0.6, eyePitchMax: 0.4,
  /** Reflex gain (about 0.95 in primates in the dark, 1 in the light) and the pursuit half-life (s) that corrects the rest. */
  vorGain: 0.95, pursuitHalf: 0.04,
  /** A gaze error larger than this (rad) is closed by a saccade, not by pursuit. */
  saccadeMin: 0.08,
  /** Saccade length: the main sequence, about 21 ms plus 2.2 ms a degree (0.126 s a radian). */
  saccadeBase: 0.021, saccadePerRad: 0.126,
  /** A saccade larger than blinkFrom (rad) blinks with probability blinkP; the blink lasts blinkS seconds. */
  blinkFrom: 0.35, blinkP: 0.6, blinkS: 0.15,
  /** Half the distance between the eyes in unit adult metres (body.ts EYE.c[0]). */
  eyeHalf: 0.0265,
  /** Pupil, as a ratio of the iris radius (GV-6 keeps it in [0.25, 0.60]); constriction is faster than dilation. */
  pupilMin: 0.25, pupilMax: 0.6, pupilConstrict: 0.25, pupilDilate: 0.9,
} as const;

/** State slots of a Gaze (Float64Array). Springs keep (x, v) in consecutive slots; `goal` is a spring's scratch goal. */
const S = {
  init: 0, spineY: 1, chestY: 3, headY: 5, headX: 7,
  eyeY: 9, eyeX: 10, prevHY: 11, prevHX: 12,
  sacT: 13, sacDur: 14, sacOffY: 15, sacOffX: 16, sacN: 17, blinkT: 18, pupil: 19, goal: 20, pupilGoal: 21,
} as const;
export const GAZE_STATE = 22;
/**
 * The inputs of a step, written by the caller into Gaze.in (numbers pass through a typed array so a step boxes none).
 * dt: seconds. yaw, pitch: the target's direction from the body's heading (stepGazeBody). tYaw, tPitch: the target's
 * direction and hYaw, hPitch: the head's actual direction after the pose is solved, both in one frame the target is
 * still in (the world for a turning body; small-angle yaw and pitch) (stepGazeEyes). dist: metres to the target;
 * size: the animal's scale (rig.ts Morph.size); light: 0 dark .. 1 bright; arousal: 0..1.
 */
export const GI = { dt: 0, yaw: 1, pitch: 2, tYaw: 3, tPitch: 4, hYaw: 5, hPitch: 6, dist: 7, size: 8, light: 9, arousal: 10 } as const;
export const GAZE_IN = 11;
/** The body outputs (stepGazeBody), radians to add to the pose's Y (yaw) and X (pitch) Euler channels. */
export const GB = { spineY: 0, chestY: 1, neckY: 2, neckX: 3, headY: 4, headX: 5 } as const;
export const GAZE_BODY = 6;
/** The eye outputs (stepGazeEyes). Yaw is about +Y (toward the animal's left, +X), pitch about +X (down), head frame. */
export const GE = { eyeLY: 0, eyeLX: 1, eyeRY: 2, eyeRX: 3, pupilL: 4, pupilR: 5, blink: 6, meanY: 7, meanX: 8, saccade: 9, count: 10 } as const;
export const GAZE_EYES = 11;

export interface Gaze { in: Float64Array; s: Float64Array; body: Float32Array; eyes: Float32Array }
export function createGaze(): Gaze {
  const g = { in: new Float64Array(GAZE_IN), s: new Float64Array(GAZE_STATE), body: new Float32Array(GAZE_BODY), eyes: new Float32Array(GAZE_EYES) };
  g.in[GI.dist] = 3; g.in[GI.size] = 1; g.in[GI.light] = 0.5;
  return g;
}
/** Forget the past (a camera cut, a new animal in the slot): the next step starts on target with no saccade. The inputs stay. */
export function resetGaze(g: Gaze): void { g.s.fill(0); g.body.fill(0); g.eyes.fill(0); }
/** Sets the inputs stepGazeEyes reads (a convenience for callers that are not on a hot path). */
export function gazeInput(g: Gaze, dt: number, tYaw: number, tPitch: number, hYaw: number, hPitch: number, dist: number, size: number, light: number, arousal: number): Gaze {
  const i = g.in;
  i[GI.dt] = dt; i[GI.tYaw] = tYaw; i[GI.tPitch] = tPitch; i[GI.hYaw] = hYaw; i[GI.hPitch] = hPitch; i[GI.dist] = dist; i[GI.size] = size; i[GI.light] = light; i[GI.arousal] = arousal;
  return g;
}

const LN2 = Math.LN2;
/** Critically damped spring on s[i] (x) and s[i + 1] (v) toward s[S.goal], as secondary.ts springStep: exact for any dt. */
function spring(s: Float64Array, i: number, half: number, dt: number): void {
  const y = 2 * LN2 / (half + 1e-5), goal = s[S.goal];
  const j0 = s[i] - goal, j1 = s[i + 1] + j0 * y, e = Math.exp(-y * dt);
  s[i] = e * (j0 + j1 * dt) + goal;
  s[i + 1] = e * (s[i + 1] - j1 * y * dt);
}

/**
 * Head and trunk toward a target at Gaze.in yaw, pitch (rad) from the body's heading, over Gaze.in dt. Writes g.body
 * (GB): what to add to the spine, chest, neck and head. The trunk turns by 0.35 and 0.15 of the yaw beyond
 * GAZE.torsoFrom on springs of half-life 0.25 s; the head turns on the trunk by what the trunk has not yet taken,
 * within its range, on a faster spring. A dt of 0 or less (a pause) holds everything.
 */
export function stepGazeBody(g: Gaze): Float32Array {
  const s = g.s, b = g.body, dt = g.in[GI.dt], yaw = g.in[GI.yaw], pitch = g.in[GI.pitch];
  if (dt > 0) {
    const ay = Math.abs(yaw), ex = ay > GAZE.torsoFrom ? Math.sign(yaw) * (ay - GAZE.torsoFrom) : 0;
    s[S.goal] = GAZE.chestK * ex; spring(s, S.chestY, GAZE.torsoHalf, dt);
    s[S.goal] = GAZE.spineK * ex; spring(s, S.spineY, GAZE.torsoHalf, dt);
    s[S.goal] = Math.max(-GAZE.headYawMax, Math.min(GAZE.headYawMax, yaw - s[S.chestY] - s[S.spineY])); spring(s, S.headY, GAZE.headHalf, dt);
    s[S.goal] = Math.max(-GAZE.headPitchMax, Math.min(GAZE.headPitchMax, pitch)); spring(s, S.headX, GAZE.headHalf, dt);
  }
  const n = GAZE.neckShare;
  b[GB.spineY] = s[S.spineY]; b[GB.chestY] = s[S.chestY];
  b[GB.neckY] = n * s[S.headY]; b[GB.headY] = (1 - n) * s[S.headY];
  b[GB.neckX] = n * s[S.headX]; b[GB.headX] = (1 - n) * s[S.headX];
  return b;
}

/**
 * The eyes for one frame, from Gaze.in (GI). Writes g.eyes (GE) and returns it.
 *
 * Fixation: the eye-in-head angle is the target minus the head. The reflex turns the eye against the head's motion of
 * this frame with gain GAZE.vorGain; pursuit closes what is left on a 0.04 s half-life. A larger error (a new target,
 * the head swinging past the eye's range) starts a saccade along a minimum-jerk path whose end keeps following the
 * head, so the reflex runs through it. Saccade n of animal `id` over GAZE.blinkFrom blinks if hashUnit(id, 0x5ac + n)
 * is under GAZE.blinkP.
 */
export function stepGazeEyes(g: Gaze, id: number): Float32Array {
  const s = g.s, e = g.eyes, inp = g.in, dt = inp[GI.dt], hYaw = inp[GI.hYaw], hPitch = inp[GI.hPitch];
  const YM = GAZE.eyeYawMax, PM = GAZE.eyePitchMax;
  // (The goal is held inside the eye's range: a target beyond it is fixated at the edge, not chased by saccade after saccade.)
  const wantY = Math.max(-YM, Math.min(YM, inp[GI.tYaw] - hYaw)), wantX = Math.max(-PM, Math.min(PM, inp[GI.tPitch] - hPitch));
  pupilTo(inp, s);
  if (s[S.init] === 0) {
    s[S.init] = 1; s[S.eyeY] = wantY; s[S.eyeX] = wantX; s[S.prevHY] = hYaw; s[S.prevHX] = hPitch;
    s[S.sacDur] = 0; s[S.blinkT] = -1; s[S.pupil] = s[S.pupilGoal];
  }
  else if (dt > 0) {
    let ey = s[S.eyeY] - GAZE.vorGain * (hYaw - s[S.prevHY]), ex = s[S.eyeX] - GAZE.vorGain * (hPitch - s[S.prevHX]);
    if (s[S.sacDur] > 0) {
      s[S.sacT] += dt;
      // Minimum-jerk progress u³(10 − 15u + 6u²) toward a goal that moves with the head.
      const u = Math.min(1, s[S.sacT] / s[S.sacDur]), k = 1 - u * u * u * (10 + u * (6 * u - 15));
      ey = wantY + s[S.sacOffY] * k; ex = wantX + s[S.sacOffX] * k;
      if (u >= 1) s[S.sacDur] = 0;
    } else {
      const dy = wantY - ey, dx = wantX - ex, err = Math.sqrt(dy * dy + dx * dx);
      if (err > GAZE.saccadeMin) {
        const n = s[S.sacN] = s[S.sacN] + 1;
        s[S.sacT] = 0; s[S.sacDur] = GAZE.saccadeBase + GAZE.saccadePerRad * err;
        s[S.sacOffY] = ey - wantY; s[S.sacOffX] = ex - wantX;
        if (err > GAZE.blinkFrom && hashUnit(id, 0x5ac + n) < GAZE.blinkP) s[S.blinkT] = 0;
      } else {
        const k = 1 - Math.exp(-LN2 * dt / GAZE.pursuitHalf);
        ey += dy * k; ex += dx * k;
      }
    }
    s[S.eyeY] = Math.max(-YM, Math.min(YM, ey)); s[S.eyeX] = Math.max(-PM, Math.min(PM, ex));
    s[S.prevHY] = hYaw; s[S.prevHX] = hPitch;
    if (s[S.blinkT] >= 0) { s[S.blinkT] += dt; if (s[S.blinkT] >= GAZE.blinkS) s[S.blinkT] = -1; }
    const goal = s[S.pupilGoal], p = s[S.pupil];
    s[S.pupil] = goal + (p - goal) * Math.exp(-LN2 * dt / (goal < p ? GAZE.pupilConstrict : GAZE.pupilDilate));
  }
  // Vergence: each eye turns in by the angle under which half the eye spacing is seen from the target.
  const size = inp[GI.size], dist = inp[GI.dist];
  const v = Math.atan2(GAZE.eyeHalf * (size > 0 ? size : 1), dist > 0.05 ? dist : 0.05);
  const y = s[S.eyeY], x = s[S.eyeX];
  e[GE.eyeLY] = Math.max(-YM, y - v); e[GE.eyeRY] = Math.min(YM, y + v);
  e[GE.eyeLX] = x; e[GE.eyeRX] = x;
  e[GE.meanY] = 0.5 * (e[GE.eyeLY] + e[GE.eyeRY]); e[GE.meanX] = x;
  e[GE.pupilL] = s[S.pupil]; e[GE.pupilR] = s[S.pupil];
  const bt = s[S.blinkT];
  e[GE.blink] = bt > 0 ? Math.sin(Math.PI * bt / GAZE.blinkS) : 0;
  e[GE.saccade] = s[S.sacDur] > 0 ? 1 : 0;
  e[GE.count] = s[S.sacN];
  return e;
}

/** The pupil the light, arousal and near response of `inp` (GI) ask for, within [pupilMin, pupilMax], into s[S.pupilGoal]. */
function pupilTo(inp: Float64Array, s: Float64Array): void {
  const size = inp[GI.size], d = inp[GI.dist] / (size > 0 ? size : 1), near = d >= 2 ? 0 : d <= 0.3 ? 1 : (2 - d) / 1.7;
  const light = Math.max(0, Math.min(1, inp[GI.light])), arousal = Math.max(0, Math.min(1, inp[GI.arousal]));
  const k = Math.max(0, Math.min(1, 0.65 * (1 - light) + 0.35 * arousal - 0.25 * near + 0.15));
  s[S.pupilGoal] = GAZE.pupilMin + (GAZE.pupilMax - GAZE.pupilMin) * k;
}
const PG_IN = new Float64Array(GAZE_IN), PG_S = new Float64Array(GAZE_STATE);
/** The pupil (ratio of the iris radius) for a target `dist` metres away, an animal of scale `size`, `light` and `arousal` 0..1. */
export function pupilGoal(dist: number, size: number, light: number, arousal: number): number {
  PG_IN[GI.dist] = dist; PG_IN[GI.size] = size; PG_IN[GI.light] = light; PG_IN[GI.arousal] = arousal;
  pupilTo(PG_IN, PG_S);
  return PG_S[S.pupilGoal];
}

/** Writes the eyes into an animal's row: P11 left yaw, left pitch, right yaw, right pitch; P12.x and .y the pupils. */
export function writeGaze(data: Float32Array, slot: number, eyes: Float32Array): void {
  const p11 = (slot * ROW_TEXELS + ROW.P11) * 4, p12 = (slot * ROW_TEXELS + ROW.P12) * 4;
  data[p11] = eyes[GE.eyeLY]; data[p11 + 1] = eyes[GE.eyeLX]; data[p11 + 2] = eyes[GE.eyeRY]; data[p11 + 3] = eyes[GE.eyeRX];
  data[p12] = eyes[GE.pupilL]; data[p12 + 1] = eyes[GE.pupilR];
}
