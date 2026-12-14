// Wave C2-D, gate GK-15: where the eyes, the head and the trunk point. The eyes lead with a saccade, the head follows
// on a spring, and past 1 rad the trunk joins (PLAN-FABLE §1.5: chest.y += 0.35 (yaw − 1), spine.y += 0.15 (yaw − 1),
// half-life 0.25 s). While the head moves the eyes counter-rotate (vestibulo-ocular reflex) and a pursuit term takes
// up what the reflex leaves, so the iris stays on the target. A saccade over 0.35 rad blinks with probability 0.6,
// drawn by hashUnit from the animal's id and the saccade's number. Each eye gets its own yaw (vergence on a near
// target) and pitch for row texel P11, and a pupil for P12.
// The amounts below are design assumptions unless a source is named; none is in docs/research.md.
// Pure: no three.js, every random choice a hashUnit draw, no allocation after create. State and outputs are typed arrays.
import { ROW, ROW_TEXELS } from './rig';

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

/** State slots of a Gaze (Float64Array): 0=init, 1..2=spineY, 3..4=chestY, 5..6=headY, 7..8=headX,
 * 9=eyeY, 10=eyeX, 11=prevHY, 12=prevHX, 13=sacT, 14=sacDur, 15=sacOffY, 16=sacOffX, 17=sacN,
 * 18=blinkT, 19=pupil, 20=goal, 21=pupilGoal. */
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
const K_TORSO_FROM = 1.0, K_CHEST_K = 0.35, K_SPINE_K = 0.15, K_TORSO_HALF = 0.25;
const K_HEAD_HALF = 0.12, K_NECK_SHARE = 0.4, K_HEAD_YM = 1.3, K_HEAD_PM = 0.6;
const K_EYE_YM = 0.6, K_EYE_PM = 0.4, K_VOR = 0.95, K_PURSUIT_HALF = 0.04;
const K_SAC_MIN = 0.08, K_SAC_BASE = 0.021, K_SAC_RAD = 0.126;
const K_BLINK_FROM = 0.35, K_BLINK_P = 0.6, K_BLINK_S = 0.15, K_EYE_HALF = 0.0265;
const K_PUPIL_MIN = 0.25, K_PUPIL_MAX = 0.6, K_PUPIL_CON = 0.25, K_PUPIL_DIL = 0.9;
const K_ROW_TEXELS = ROW_TEXELS, K_ROW_P11 = ROW.P11, K_ROW_P12 = ROW.P12;
const SP_ARGS = new Float64Array(2);
/** Critically damped spring on s[i] (x) and s[i + 1] (v) toward s[20], reading [half, dt] from SP_ARGS (GP-1). */
function spring(s: Float64Array, i: number): void {
  const y = 2 * LN2 / (SP_ARGS[0] + 1e-5), dt = SP_ARGS[1], goal = s[20];
  const j0 = s[i] - goal, j1 = s[i + 1] + j0 * y, e = Math.exp(-y * dt);
  s[i] = e * (j0 + j1 * dt) + goal;
  s[i + 1] = e * (s[i + 1] - j1 * y * dt);
}

export function stepGazeBody(g: Gaze): Float32Array {
  const s = g.s, b = g.body, dt = g.in[0], yaw = g.in[1], pitch = g.in[2];
  if (dt > 0) {
    const ay = yaw < 0 ? -yaw : yaw, ex = ay > K_TORSO_FROM ? (yaw < 0 ? -(ay - K_TORSO_FROM) : ay - K_TORSO_FROM) : 0;
    SP_ARGS[1] = dt;
    SP_ARGS[0] = K_TORSO_HALF;
    s[20] = K_CHEST_K * ex; spring(s, 3);
    s[20] = K_SPINE_K * ex; spring(s, 1);
    SP_ARGS[0] = K_HEAD_HALF;
    const hy = yaw - s[3] - s[1];
    s[20] = hy < -K_HEAD_YM ? -K_HEAD_YM : hy > K_HEAD_YM ? K_HEAD_YM : hy; spring(s, 5);
    s[20] = pitch < -K_HEAD_PM ? -K_HEAD_PM : pitch > K_HEAD_PM ? K_HEAD_PM : pitch; spring(s, 7);
  }
  b[0] = s[1]; b[1] = s[3];
  b[2] = K_NECK_SHARE * s[5]; b[4] = (1 - K_NECK_SHARE) * s[5];
  b[3] = K_NECK_SHARE * s[7]; b[5] = (1 - K_NECK_SHARE) * s[7];
  return b;
}

export function stepGazeEyes(g: Gaze, id: number): Float32Array {
  const s = g.s, e = g.eyes, inp = g.in, dt = inp[0], hYaw = inp[5], hPitch = inp[6];
  const dyW = inp[3] - hYaw, dxW = inp[4] - hPitch;
  const wantY = dyW < -K_EYE_YM ? -K_EYE_YM : dyW > K_EYE_YM ? K_EYE_YM : dyW;
  const wantX = dxW < -K_EYE_PM ? -K_EYE_PM : dxW > K_EYE_PM ? K_EYE_PM : dxW;
  pupilTo(inp, s);
  if (s[0] === 0) {
    s[0] = 1; s[9] = wantY; s[10] = wantX; s[11] = hYaw; s[12] = hPitch;
    s[14] = 0; s[18] = -1; s[19] = s[21];
  } else if (dt > 0) {
    let ey = s[9] - K_VOR * (hYaw - s[11]), ex = s[10] - K_VOR * (hPitch - s[12]);
    if (s[14] > 0) {
      s[13] += dt;
      const r = s[13] / s[14], u = r < 1 ? r : 1, k = 1 - u * u * u * (10 + u * (6 * u - 15));
      ey = wantY + s[15] * k; ex = wantX + s[16] * k;
      if (u >= 1) s[14] = 0;
    } else {
      const dy = wantY - ey, dx = wantX - ex, err = Math.sqrt(dy * dy + dx * dx);
      if (err > K_SAC_MIN) {
        const n = s[17] = s[17] + 1;
        s[13] = 0; s[14] = K_SAC_BASE + K_SAC_RAD * err;
        s[15] = ey - wantY; s[16] = ex - wantX;
        let hb = Math.imul((id | 0) ^ 0x2c1b3c6d, 0x297a2d39) ^ Math.imul(((0x5ac + n) | 0) + 0x632be5ab, 0x85ebca6b);
        hb ^= hb >>> 15; hb = Math.imul(hb, 0x2c1b3c6d); hb ^= hb >>> 12; hb = Math.imul(hb, 0x297a2d39); hb ^= hb >>> 15;
        if (err > K_BLINK_FROM && ((hb >>> 0) / 4294967296) < K_BLINK_P) s[18] = 0;
      } else {
        const k = 1 - Math.exp(-LN2 * dt / K_PURSUIT_HALF);
        ey += dy * k; ex += dx * k;
      }
    }
    s[9] = ey < -K_EYE_YM ? -K_EYE_YM : ey > K_EYE_YM ? K_EYE_YM : ey;
    s[10] = ex < -K_EYE_PM ? -K_EYE_PM : ex > K_EYE_PM ? K_EYE_PM : ex;
    s[11] = hYaw; s[12] = hPitch;
    if (s[18] >= 0) { s[18] += dt; if (s[18] >= K_BLINK_S) s[18] = -1; }
    const goal = s[21], p = s[19];
    s[19] = goal + (p - goal) * Math.exp(-LN2 * dt / (goal < p ? K_PUPIL_CON : K_PUPIL_DIL));
  }
  const size = inp[8], dist = inp[7];
  const v = Math.atan2(K_EYE_HALF * (size > 0 ? size : 1), dist > 0.05 ? dist : 0.05);
  const y = s[9], x = s[10];
  const ly = y - v, ry = y + v;
  e[0] = ly > -K_EYE_YM ? ly : -K_EYE_YM; e[2] = ry < K_EYE_YM ? ry : K_EYE_YM;
  e[1] = x; e[3] = x;
  e[7] = 0.5 * (e[0] + e[2]); e[8] = x;
  e[4] = s[19]; e[5] = s[19];
  const bt = s[18];
  e[6] = bt > 0 ? Math.sin(Math.PI * bt / K_BLINK_S) : 0;
  e[9] = s[14] > 0 ? 1 : 0;
  e[10] = s[17];
  return e;
}

function pupilTo(inp: Float64Array, s: Float64Array): void {
  const size = inp[8], d = inp[7] / (size > 0 ? size : 1), near = d >= 2 ? 0 : d <= 0.3 ? 1 : (2 - d) / 1.7;
  const l0 = inp[9], light = l0 < 0 ? 0 : l0 > 1 ? 1 : l0;
  const a0 = inp[10], arousal = a0 < 0 ? 0 : a0 > 1 ? 1 : a0;
  const k0 = 0.65 * (1 - light) + 0.35 * arousal - 0.25 * near + 0.15;
  const k = k0 < 0 ? 0 : k0 > 1 ? 1 : k0;
  s[21] = K_PUPIL_MIN + (K_PUPIL_MAX - K_PUPIL_MIN) * k;
}
const PG_IN = new Float64Array(GAZE_IN), PG_S = new Float64Array(GAZE_STATE);
/** The pupil (ratio of the iris radius) for a target `dist` metres away, an animal of scale `size`, `light` and `arousal` 0..1. */
export function pupilGoal(dist: number, size: number, light: number, arousal: number): number {
  PG_IN[7] = dist; PG_IN[8] = size; PG_IN[9] = light; PG_IN[10] = arousal;
  pupilTo(PG_IN, PG_S);
  return PG_S[21];
}

/** Writes the eyes into an animal's row: P11 left yaw, left pitch, right yaw, right pitch; P12.x and .y the pupils. */
export function writeGaze(data: Float32Array, slot: number, eyes: Float32Array): void {
  const p11 = (slot * K_ROW_TEXELS + K_ROW_P11) * 4, p12 = (slot * K_ROW_TEXELS + K_ROW_P12) * 4;
  data[p11] = eyes[0]; data[p11 + 1] = eyes[1]; data[p11 + 2] = eyes[2]; data[p11 + 3] = eyes[3];
  data[p12] = eyes[4]; data[p12 + 1] = eyes[5];
}
