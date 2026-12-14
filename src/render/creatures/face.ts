// Wave C3-B: the 28-float ChimpFACS vector (rig.ts FACS_NAMES, row texels F0..F6) from what the clips already write.
// No clip is rewritten. The legacy channels (rig.ts PI mouth, grin, press, funnel, brow, eyes, upperTeethCover; the
// layer's blink, lid, play and sleep) map to the expression weights by the equations of PLAN-FABLE-CHAR-MOTION §2.3,
// and the correctives both shader back ends derive from them by the three lines of §1.2. Envelopes that are not clip
// channels (a saccade blink from gaze.ts, a lip-smack and a call face from call.ts, a decision beat from beat.ts) fold
// into the legacy channels first, by the largest of the two, so the mapping itself stays exactly the plan's.
// Pure: no three.js, no allocation. The drive and the weights are caller-owned typed arrays.
import { FACS_COUNT, FACS_NAMES, PI, ROW, ROW_TEXELS } from './rig';
import { LID_MAX } from './bodystate';

/** Index of every expression channel by name, read from rig.ts FACS_NAMES so the order exists in one place only. */
export const FACS = {
  browRaise: 0, cheekRaiseL: 1, cheekRaiseR: 2, noseWrinkle: 3, upperLipRaiseL: 4, upperLipRaiseR: 5,
  cornerPullL: 6, cornerPullR: 7, lowerLipDepressL: 8, lowerLipDepressR: 9, chinRaise: 10, lipFunnel: 11,
  lipPress: 12, lipsPart: 13, mouthStretch: 14, lipSuck: 15, lowerLipRelax: 16, blinkL: 17, blinkR: 18,
  sleepDroopL: 19, sleepDroopR: 20, tongueProtrude: 21, jawDrop: 22, jawLateral: 23, earFlickL: 24, earFlickR: 25,
  reserved0: 26, reserved1: 27,
} as const;
if (Object.keys(FACS).length !== FACS_COUNT || FACS_NAMES.length !== FACS_COUNT) throw new Error('face.ts: FACS and rig.ts FACS_NAMES disagree in length');

/**
 * What the solver reads, one float each, in a caller-owned Float32Array(FACE_DRIVE_SIZE). Legacy clip channels first
 * (0..1 unless stated), then the envelopes that fold into them, then the channels with drivers of their own.
 * - mouth, grin, press, funnel, brow (−1..1), eyes, cover: the pose channels of the same names (faceDriveFromPose).
 * - blink: the hash-scheduled blink (secondary.ts blinkAt). lid: the sleepy upper lid, 0..LID_MAX (bodystate.ts).
 * - playK: how much of a play face the act asks for (drawn.ts actFace). sleep: asleep, 0..1 (drawn.ts actFace).
 * - saccadeBlink: gaze.ts. lipSmack: call.ts lipSmackAt times its bout weight.
 * - call, callMouth, callFunnel, callGrin: a call face drawn outside a clip, scaled by its envelope (call.ts).
 * - lipSuck, tongue, jawLateral, earL, earR: written by their own drivers (ear flicks: secondary.ts earFlickAt).
 * - asym: −1..1, raises the animal's left half of each paired action unit and lowers the right (0: symmetric).
 */
export const FD = {
  mouth: 0, grin: 1, press: 2, funnel: 3, brow: 4, eyes: 5, blink: 6, lid: 7, cover: 8, playK: 9, sleep: 10,
  saccadeBlink: 11, lipSmack: 12, call: 13, callMouth: 14, callFunnel: 15, callGrin: 16,
  lipSuck: 17, tongue: 18, jawLateral: 19, earL: 20, earR: 21, asym: 22,
} as const;
export const FACE_DRIVE_SIZE = 23;
export function createFaceDrive(): Float32Array { return new Float32Array(FACE_DRIVE_SIZE); }
export function createFACS(): Float32Array { return new Float32Array(FACS_COUNT); }

/** Copies the pose channels the clips write (rig.ts PI) into a drive. The layer's own channels are left as they are. */
export function faceDriveFromPose(v: Float32Array, d: Float32Array): Float32Array {
  d[FD.mouth] = v[PI.mouth]; d[FD.grin] = v[PI.grin]; d[FD.press] = v[PI.press]; d[FD.funnel] = v[PI.funnel];
  d[FD.brow] = v[PI.brow]; d[FD.eyes] = v[PI.eyes]; d[FD.cover] = v[PI.upperTeethCover];
  return d;
}

/**
 * The face rig of the creature layer (creatures.ts, "Face rig"): jaw X = mouth × 0.30 + grin × 0.05 − press × 0.04 on
 * clamped channels, added to whatever the clip wrote on the jaw bone (no clip writes it). Mirrored here so the jaw
 * normalization is computed from the same numbers; tests/render-face.test.ts pins the copy against creatures.ts.
 */
export const JAW_K = { mouth: 0.3, grin: 0.05, press: 0.04 } as const;
export function jawAngle(mouth: number, grin: number, press: number): number {
  return clamp01(mouth) * JAW_K.mouth + clamp01(grin) * JAW_K.grin - clamp01(press) * JAW_K.press;
}
/**
 * The jaw X angle (rad) that AU26_jawDrop = 1 stands for: the largest any existing clip, call or idle overlay writes,
 * scanned over every clip, role, mood and call in tests/render-face.test.ts. It is reached by a mouth of 0.95 under a
 * full grin (screams, a defender's fear face, yawns): 0.95 × 0.30 + 0.05. The plan's planning value was 0.70 rad;
 * the clips open the jaw half that, so the incisor gap at w22 = 1 is about 2 r sin(0.1675), 33 mm for r = 100 mm.
 */
export const JAW_OPEN_MAX = 0.335;

const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);
const smoothstep = (a: number, b: number, x: number) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const max = (a: number, b: number) => (a > b ? a : b);

/**
 * Fills w[0..27] from the drive, in rig.ts FACS_NAMES order, and returns w. Every weight lies in [0, 1]. The mapping is
 * PLAN-FABLE §2.3, on clamped channels:
 *   w22 = mouth                                   w13 = clamp(max(1.6 mouth, grin)) (1 − press)
 *   w14 = smoothstep(0.7, 1, mouth)               w11 = funnel
 *   w4 = w5 = grin (1 − cover)                    w6 = w7 = clamp(0.9 grin + 0.25 playK)
 *   w8 = w9 = 0.8 grin                            w3 = 0.5 grin (1 − cover)
 *   w12 = press                                   w10 = 0.6 press
 *   w0 = max(0, brow)                             w16 = 0.5 playK + 0.3 sleep
 *   w17 = w18 = max(eyes, blink)                  w19 = w20 = lid / LID_MAX
 *   w1 = w2 = 0.6 max(w6, w14)                    w15, w21, w23, w24, w25 from their drivers; w26 = w27 = 0
 * with blink = max(blink, saccadeBlink), press = max(press, lipSmack), and mouth, funnel, grin each the larger of the
 * clip's and call × the call's. A nonzero asym scales the left of each pair (w4, w6, w8) by 1 + asym and the right by
 * 1 − asym before clamping; w1 and w2 then follow their own side's w6.
 */
export function solveChimpFACS(d: Float32Array, w: Float32Array): Float32Array {
  const call = clamp01(d[FD.call]);
  const m = clamp01(max(d[FD.mouth], call * d[FD.callMouth]));
  const g = clamp01(max(d[FD.grin], call * d[FD.callGrin]));
  const f = clamp01(max(d[FD.funnel], call * d[FD.callFunnel]));
  const pr = clamp01(max(d[FD.press], d[FD.lipSmack]));
  const cv = clamp01(d[FD.cover]), pk = clamp01(d[FD.playK]), sl = clamp01(d[FD.sleep]);
  const blink = clamp01(max(max(d[FD.eyes], d[FD.blink]), d[FD.saccadeBlink]));
  const brow = d[FD.brow], lid = clamp01(d[FD.lid] / LID_MAX);
  const a = d[FD.asym] > 1 ? 1 : d[FD.asym] < -1 ? -1 : d[FD.asym] || 0, kl = 1 + a, kr = 1 - a;
  const stretch = smoothstep(0.7, 1, m);
  const upper = g * (1 - cv), corner = clamp01(0.9 * g + 0.25 * pk), depress = 0.8 * g;
  w[FACS.browRaise] = clamp01(brow);
  w[FACS.noseWrinkle] = 0.5 * upper;
  w[FACS.upperLipRaiseL] = clamp01(upper * kl); w[FACS.upperLipRaiseR] = clamp01(upper * kr);
  const cl = clamp01(corner * kl), cr = clamp01(corner * kr);
  w[FACS.cornerPullL] = cl; w[FACS.cornerPullR] = cr;
  w[FACS.cheekRaiseL] = 0.6 * max(cl, stretch); w[FACS.cheekRaiseR] = 0.6 * max(cr, stretch);
  w[FACS.lowerLipDepressL] = clamp01(depress * kl); w[FACS.lowerLipDepressR] = clamp01(depress * kr);
  w[FACS.chinRaise] = 0.6 * pr;
  w[FACS.lipFunnel] = f;
  w[FACS.lipPress] = pr;
  w[FACS.lipsPart] = clamp01(max(1.6 * m, g)) * (1 - pr);
  w[FACS.mouthStretch] = stretch;
  w[FACS.lipSuck] = clamp01(d[FD.lipSuck]);
  w[FACS.lowerLipRelax] = 0.5 * pk + 0.3 * sl;
  w[FACS.blinkL] = blink; w[FACS.blinkR] = blink;
  w[FACS.sleepDroopL] = lid; w[FACS.sleepDroopR] = lid;
  w[FACS.tongueProtrude] = clamp01(d[FD.tongue]);
  w[FACS.jawDrop] = m;
  w[FACS.jawLateral] = clamp01(d[FD.jawLateral]);
  w[FACS.earFlickL] = clamp01(d[FD.earL]); w[FACS.earFlickR] = clamp01(d[FD.earR]);
  w[FACS.reserved0] = 0; w[FACS.reserved1] = 0;
  return w;
}

// Correctives (PLAN-FABLE §1.2). Never stored: both back ends derive them from the primaries with these lines.
export function corrJawOpenLipSeal(w: Float32Array): number { return w[FACS.jawDrop] * (1 - clamp01(w[FACS.lipsPart] + w[FACS.mouthStretch])); }
export function corrFunnelJawOpen(w: Float32Array): number { return w[FACS.lipFunnel] * clamp01(w[FACS.jawDrop] + w[FACS.mouthStretch]); }
export function corrScreamCorners(w: Float32Array): number { return 0.5 * (w[FACS.cornerPullL] + w[FACS.cornerPullR]) * w[FACS.mouthStretch]; }
/** The sexual swelling's two shape weights from P2.y: `p2y` > 0 is the swelling (s = max(P2.y, 0)). */
export function swellMid(p2y: number): number { const s = p2y > 0 ? p2y : 0; return s <= 0.5 ? 2 * s : 2 - 2 * s; }
export function swellPeak(p2y: number): number { const s = p2y > 0 ? p2y : 0; return s <= 0.5 ? 0 : 2 * s - 1; }

/** Writes w[0..27] into an animal's F0..F6 texels of a row texture (rig.ts ROW), four weights to a texel. */
export function writeFACS(data: Float32Array, slot: number, w: Float32Array): void {
  const o = (slot * ROW_TEXELS + ROW.F0) * 4;
  for (let i = 0; i < FACS_COUNT; i++) data[o + i] = w[i];
}
