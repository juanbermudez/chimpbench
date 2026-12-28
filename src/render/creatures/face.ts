// A face of its own for every chimpanzee: how its proportions differ from the one head all of them share.
//
// Eleven proportions, each in standard deviations from the shared head, and the pattern of its skin. The first seven are
// the frontal ratios measured on 99 photographed faces, sampled with the correlations found there (a broad face is a
// short one, a tall muzzle has a tall upper lip); the rest are judged by eye. webgpu/tsl-chimp.ts bends the head by
// them. Zero is the shared head exactly, which is what a front end that never writes them draws.
import type { MemoryDigest } from '../../types';
import { hash01 } from './util';

/** The order is the row's (rig.ts ROW.P11..P13). */
export const FACE = {
  broad: 0, eyesApart: 1, nose: 2, muzzle: 3,
  upperLip: 4, mouth: 5, ears: 6, jut: 7,
  brow: 8, cheeks: 9, crooked: 10, marks: 11,
} as const;
export const FACE_SIZE = 12;

/** Skin patterns, `marks` = pattern + a seed below 1. Shares of 838 scorable photographs. */
export const MARKS = { mask: 0, plain: 1, blotched: 2, freckled: 3 } as const;
const MARK_SHARES = [0.433, 0.322, 0.166, 0.079];

/**
 * How far the upper lid hangs over the eye when wide awake, 0..0.3. Of 754 scorable eyes 47% were narrow and hooded, 31%
 * almond-shaped and 22% round; the young are all round-eyed.
 */
export function hoodOf(id: number, grown: number): number {
  const draw = hash01(id, 262), within = hash01(id, 263);
  return grown * (draw < 0.47 ? 0.17 + 0.12 * within : draw < 0.78 ? 0.07 + 0.08 * within : 0);
}

/** A standard normal for one animal and trait, held inside the range that still reads as a chimpanzee. */
function normal(id: number, trait: number): number {
  const u = Math.max(1e-6, hash01(id, 200 + trait)), v = hash01(id, 230 + trait);
  return Math.max(-2, Math.min(2, Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)));
}

/**
 * The face of animal `id`. A mother's share of each trait makes her offspring look like her; `grown` 0..1 fades the
 * differences out of an infant's round face; males carry the heavier brow.
 */
export function faceOf(id: number, motherId: number, male: boolean, grown: number, out: Float32Array): Float32Array {
  const draw = (trait: number) => motherId >= 0 ? 0.85 * normal(id, trait) + 0.527 * normal(motherId, trait) : normal(id, trait);
  const broad = draw(0), eyes = -0.33 * broad + 0.944 * draw(1), nose = -0.51 * broad - 0.46 * eyes + 0.826 * draw(2);
  const muzzle = 0.14 * broad + 0.99 * draw(3), lip = 0.556 * muzzle - 0.328 * broad + 0.796 * draw(4), mouth = 0.27 * lip + 0.963 * draw(5);
  const ears = 0.36 * eyes + 0.36 * mouth + 0.86 * draw(6);
  const k = 0.45 + 0.55 * grown;
  out[FACE.broad] = broad * k; out[FACE.eyesApart] = eyes * k; out[FACE.nose] = nose * k; out[FACE.muzzle] = muzzle * k;
  out[FACE.upperLip] = lip * k; out[FACE.mouth] = mouth * k; out[FACE.ears] = ears * k; out[FACE.jut] = draw(7) * k;
  out[FACE.brow] = (draw(8) + (male ? 0.45 : -0.35)) * k; out[FACE.cheeks] = draw(9) * k; out[FACE.crooked] = normal(id, 10) * k;
  let pattern = 0, left = hash01(id, 260);
  while (pattern < MARK_SHARES.length - 1 && left >= MARK_SHARES[pattern]) left -= MARK_SHARES[pattern++];
  out[FACE.marks] = pattern + 0.98 * hash01(id, 261) + 0.01;
  return out;
}

// Old wounds: a torn ear or a healed cut across the face. Of 47 chimpanzees known by name 6 carried one, 29 to 33 years
// old on average, as many ears as faces, and rank did not come into it (the photograph study, reports 02 and 04). So a
// mark is got with the years, at one rate for every grown animal, and from the bad wounds the simulation remembers.
/** Yearly chance of a mark on one ear and on the face, from WOUNDS_FROM years on: 13% carry one at 22, a third at 45. */
const EAR_RATE = 0.0029, SCAR_RATE = 0.0058, WOUNDS_FROM = 10;
/** The share of remembered bad wounds that leave a mark which shows: a design choice, no source. */
const WOUND_MARKS = 0.4;
/** What an ear can lack, and the places round its free rim; where a cut can run. An ear is 1 + place * 3 + kind. */
export const EAR_TEAR = { nick: 0, split: 1, piece: 2 } as const, EAR_PLACES = 5;
export const SCAR_PLACES = 5;

/**
 * The old wounds of animal `id` as one number for its row: the left ear's in the low four bits, the right ear's in the
 * next four, then the scar (1 + place * 2, + 1 on the right). 0 is unmarked. A mark, once got, stays as it is.
 */
export function woundsOf(id: number, age: number, digests?: readonly MemoryDigest[]): number {
  const got = (n: number, rate: number) => age > WOUNDS_FROM - Math.log(1 - hash01(id, 280 + n)) / rate;
  let left = got(0, EAR_RATE), right = got(1, EAR_RATE), scar = got(2, SCAR_RATE);
  if (digests) for (const d of digests) for (const e of d.events) {
    if (e.kind !== 'injury' || hash01(id, 290 + Math.round(e.time)) >= WOUND_MARKS) continue;
    const where = hash01(id, 291 + Math.round(e.time));
    if (where < 0.25) left = true; else if (where < 0.5) right = true; else scar = true;
  }
  const ear = (n: number) => 1 + Math.floor(hash01(id, 283 + n) * EAR_PLACES) * 3 + Math.floor(hash01(id, 285 + n) * 3);
  return (left ? ear(0) : 0) + 16 * (right ? ear(1) : 0) + 256 * (scar ? 1 + Math.floor(hash01(id, 287) * SCAR_PLACES) * 2 + (hash01(id, 288) < 0.5 ? 0 : 1) : 0);
}
