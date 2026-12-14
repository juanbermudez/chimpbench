import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import { CLIPS, Pw, vocalOverlay, type PoseCtx } from '../src/render/creatures/poses';
import { B, FACS_COUNT, FACS_NAMES, PI, ROW, ROW_TEXELS, createPose } from '../src/render/creatures/rig';
import { LID_MAX } from '../src/render/creatures/bodystate';
import { createIdleCtx, idleOverlay } from '../src/render/creatures/idle';
import { IDLE } from '../src/render/creatures/secondary';
import { Posture } from '../src/render/creatures/intention';
import {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, FACS, FACE_MORPH_COUNT, FACE_MORPH_NAMES, FD, FACE_DRIVE_SIZE, JAW_K, JAW_OPEN_MAX,
  applyFacsMorphBinding, applyFacsMorphBindingAt, bindAU26Weight, corrFunnelJawOpen, corrJawOpenLipSeal,
  corrScreamCorners, createFACS, createFaceDrive, createFacsMorphBinding, evalMorphTargets, faceDriveFromPose,
  jawAngle, resolveFaceMorphWeights, solveChimpFACS, swellMid, swellPeak, writeFACS,
} from '../src/render/creatures/face';
import { mulberry32 } from './helpers/rig-fixture';

// Wave C3-B (PLAN-FABLE-CHAR-MOTION §1.2, §2.3, §4.5): the 28-float ChimpFACS vector derived from the channels the clips
// already write. These tests hold the channel order (GF-1), the [0, 1] bounds over every clip and call (GF-2), the
// plan's equations and correctives to the float, the left/right asymmetry, the jaw normalization pinned to the clips,
// and that the solver allocates nothing.

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const newSpace = () => { for (const s of v8.getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size; return -1; };
/** Bytes the new space grew by over n warm calls, or Infinity if a collection ran meanwhile. */
function allocated(fn: (i: number) => void, n = 200000): number {
  for (let i = 0; i < n; i++) fn(i);
  gc();
  const prof = new v8.GCProfiler(); prof.start();
  const a = newSpace();
  for (let i = 0; i < n; i++) fn(i);
  const b = newSpace(), gcs = prof.stop()?.statistics.length ?? 0;
  return gcs > 0 ? Infinity : b - a;
}

const ctx = (t: number, over: Partial<PoseCtx>): PoseCtx => ({
  t, freq: 0, time: 1000 + t, phase: 0.3, speedU: 0, seed: 0.37, stage: 'adult', male: true, age: 24, injury: 0, mood: 'calm', energy: 1,
  vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: 0.6, lapse: 0, settle: 0,
  pb: new Float32Array(21), hasBones: false, pairT: t, side: 1, ...over,
});
const VOCALS = [null, 'pant-hoot', 'scream', 'pant-grunt', 'laugh', 'bark', 'alarm-hoo', 'whimper', 'food-grunt'] as const;
const MOODS = ['calm', 'fearful', 'aggressive', 'playful', 'excited'] as const;
/** Every clip, role 0..4, mood and call, sampled every 0.1 s for 12 s, with the call overlay as the layer lays it on;
 * then the idle yawn and nod over a seated clip. Calls `each` with the pose buffer. */
function everyFrame(each: (v: Float32Array, tag: string) => void) {
  const pose = createPose(), w = new Pw();
  for (const clip of Object.keys(CLIPS)) for (const vocal of VOCALS) for (const mood of MOODS) for (let role = 0; role < 5; role++)
    for (let t = 0; t < 12; t += 0.1) {
      const c = ctx(t, { vocal, mood, role });
      w.bind(pose).reset(); CLIPS[clip](w, c); vocalOverlay(w, vocal, t, mood, c, t, 1);
      each(pose.v, `${clip}/${vocal}/${mood}/${role}@${t.toFixed(1)}`);
    }
  const idle = createIdleCtx();
  for (const kind of [IDLE.yawn, IDLE.nod]) for (let t = 0; t < 3.6; t += 0.05) {
    w.bind(pose).reset(); CLIPS.sitIdle(w, ctx(t, {}));
    idle.kind = kind; idle.t = t; idle.dur = 3.6; idleOverlay(w, Posture.seated, idle);
    each(pose.v, `idle ${kind}@${t.toFixed(2)}`);
  }
}

test('GF-1: the solver\'s channel indices are rig.ts FACS_NAMES, in order, 26 channels and 2 reserved', () => {
  assert.equal(FACS_COUNT, 28); assert.equal(FACS_NAMES.length, 28);
  const strip = (s: string) => s.replace(/^(AU\d+(_\d+)?_|LID_)/, '').toLowerCase();
  const keys = Object.keys(FACS);
  for (let i = 0; i < FACS_COUNT; i++) {
    assert.equal((FACS as Record<string, number>)[keys[i]], i, `${keys[i]} is index ${i}`);
    if (FACS_NAMES[i] === 'reserved') { assert.match(keys[i], /^reserved/); continue; }
    assert.equal(strip(FACS_NAMES[i]).replace(/_/g, ''), keys[i].toLowerCase(), `index ${i}: ${FACS_NAMES[i]} against ${keys[i]}`);
  }
  assert.equal(ROW.F0 + 7, ROW.ENV0, 'F0..F6 hold the 28 weights');
});

test('JAW_OPEN_MAX is the largest jaw X any clip, call or idle overlay writes through the layer\'s face rig', () => {
  // The face rig in creatures.ts is the only writer of the jaw angle; the copy in face.ts must carry its numbers.
  const src = readFileSync(new URL('../src/render/creatures.ts', import.meta.url), 'utf8');
  const rig = /v\[B\.jaw \* 3\] \+= m \* ([\d.]+) \+ g \* ([\d.]+) - pr \* ([\d.]+);/.exec(src);
  if (!rig) assert.fail('creatures.ts face rig line found');
  assert.deepEqual([+rig[1], +rig[2], +rig[3]], [JAW_K.mouth, JAW_K.grin, JAW_K.press]);
  let best = -Infinity, where = '', clipJaw = 0;
  everyFrame((v, tag) => {
    clipJaw = Math.max(clipJaw, Math.abs(v[B.jaw * 3]));
    const j = v[B.jaw * 3] + jawAngle(v[PI.mouth], v[PI.grin], v[PI.press]);
    if (j > best) { best = j; where = tag; }
  });
  assert.equal(clipJaw, 0, 'no clip writes the jaw bone itself');
  assert.ok(Math.abs(best - JAW_OPEN_MAX) < 1e-6, `largest jaw X ${best} (at ${where}) against JAW_OPEN_MAX ${JAW_OPEN_MAX}`);
  // The rig's own supremum over its clamped channels is above what any clip reaches (mouth tops out at 0.95).
  assert.ok(JAW_OPEN_MAX <= JAW_K.mouth + JAW_K.grin + 1e-9);
});

test('GF-2: over every frame of every clip and call, every weight and corrective lies in [0, 1] and w22 <= 1', () => {
  const d = createFaceDrive(), w = createFACS();
  let frames = 0, peakJaw = 0, sawStretch = 0, sawFunnel = 0, sawBlink = 0, bad = '';
  everyFrame((v, tag) => {
    faceDriveFromPose(v, d);
    // The layer's own channels at their extremes, cycling with the frame.
    d[FD.blink] = frames % 3 === 0 ? 1 : 0; d[FD.lid] = LID_MAX * ((frames % 5) / 4); d[FD.playK] = frames % 7 === 0 ? 1 : 0; d[FD.sleep] = frames % 11 === 0 ? 1 : 0;
    d[FD.asym] = ((frames % 9) - 4) / 4;
    solveChimpFACS(d, w);
    frames++;
    let ok = w[26] === 0 && w[27] === 0;
    for (let i = 0; i < FACS_COUNT; i++) if (!(w[i] >= 0 && w[i] <= 1)) ok = false;
    const c1 = corrJawOpenLipSeal(w), c2 = corrFunnelJawOpen(w), c3 = corrScreamCorners(w);
    if (!(c1 >= 0 && c1 <= 1 && c2 >= 0 && c2 <= 1 && c3 >= 0 && c3 <= 1)) ok = false;
    if (!ok && bad === '') bad = `${tag}: w = ${Array.from(w).map(x => x.toFixed(3)).join(' ')}; correctives ${c1} ${c2} ${c3}`;
    peakJaw = Math.max(peakJaw, w[FACS.jawDrop]); sawStretch = Math.max(sawStretch, w[FACS.mouthStretch]); sawFunnel = Math.max(sawFunnel, w[FACS.lipFunnel]); sawBlink = Math.max(sawBlink, w[FACS.blinkL]);
  });
  assert.equal(bad, '', 'every weight and corrective in [0, 1]');
  assert.ok(frames > 500000, `${frames} frames scanned`);
  // The scan reaches the channels it is meant to bound.
  assert.ok(peakJaw > 0.9 && sawStretch > 0.7 && sawFunnel > 0.85 && sawBlink === 1, `${peakJaw} ${sawStretch} ${sawFunnel} ${sawBlink}`);
});

/** The plan's equations written out independently, on clamped inputs, for comparison. */
function reference(d: Float32Array): number[] {
  const c = (x: number) => Math.min(1, Math.max(0, x)), ss = (a: number, b: number, x: number) => { const t = c((x - a) / (b - a)); return t * t * (3 - 2 * t); };
  const call = c(d[FD.call]);
  const mouth = c(Math.max(d[FD.mouth], call * d[FD.callMouth])), grin = c(Math.max(d[FD.grin], call * d[FD.callGrin])), funnel = c(Math.max(d[FD.funnel], call * d[FD.callFunnel]));
  const press = c(Math.max(d[FD.press], d[FD.lipSmack])), cover = c(d[FD.cover]), playK = c(d[FD.playK]), sleep = c(d[FD.sleep]);
  const eyes = c(d[FD.eyes]), blink = c(Math.max(d[FD.blink], d[FD.saccadeBlink])), lid = d[FD.lid], brow = d[FD.brow], a = Math.min(1, Math.max(-1, d[FD.asym]));
  const w = new Array(28).fill(0);
  w[22] = mouth;
  w[13] = c(Math.max(1.6 * mouth, grin)) * (1 - press);
  w[14] = ss(0.7, 1.0, mouth);
  w[11] = funnel;
  w[4] = c(grin * (1 - cover) * (1 + a)); w[5] = c(grin * (1 - cover) * (1 - a));
  w[6] = c(c(0.9 * grin + 0.25 * playK) * (1 + a)); w[7] = c(c(0.9 * grin + 0.25 * playK) * (1 - a));
  w[8] = c(0.8 * grin * (1 + a)); w[9] = c(0.8 * grin * (1 - a));
  w[3] = 0.5 * grin * (1 - cover);
  w[12] = press; w[10] = 0.6 * press;
  w[0] = Math.min(1, Math.max(0, brow));
  w[16] = 0.5 * playK + 0.3 * sleep;
  w[17] = w[18] = Math.max(eyes, blink);
  w[19] = w[20] = c(lid / LID_MAX);
  w[1] = 0.6 * Math.max(w[6], w[14]); w[2] = 0.6 * Math.max(w[7], w[14]);
  w[15] = c(d[FD.lipSuck]); w[21] = c(d[FD.tongue]); w[23] = c(d[FD.jawLateral]); w[24] = c(d[FD.earL]); w[25] = c(d[FD.earR]);
  return w;
}

test('the solver is PLAN-FABLE §2.3 to the float on 20,000 seeded drives, with and without asymmetry', () => {
  const rnd = mulberry32(2303), d = createFaceDrive(), w = createFACS();
  for (let n = 0; n < 20000; n++) {
    for (let i = 0; i < FACE_DRIVE_SIZE; i++) d[i] = -0.2 + 1.4 * rnd();
    d[FD.brow] = -1.2 + 2.4 * rnd(); d[FD.lid] = 0.7 * rnd();
    d[FD.asym] = n % 2 ? 0 : -1.2 + 2.4 * rnd();
    solveChimpFACS(d, w);
    const r = reference(d);
    for (let i = 0; i < FACS_COUNT; i++) assert.ok(Math.abs(w[i] - r[i]) < 1e-6, `drive ${n}, w[${i}]: ${w[i]} against ${r[i]}`);
  }
});

test('the plan\'s worked rows: neutral is all zero, a scream drive gives CORR_screamCorners 0.9, pressed lips seal', () => {
  const d = createFaceDrive(), w = createFACS();
  solveChimpFACS(d, w);
  assert.ok(w.every(x => x === 0), 'neutral');
  assert.equal(corrJawOpenLipSeal(w) + corrFunnelJawOpen(w) + corrScreamCorners(w), 0);
  // Scream: mouth fully open under a full grin, upper teeth bared (matrix row: w6/7 0.9, w14 1, w13 1).
  d[FD.mouth] = 1; d[FD.grin] = 1;
  solveChimpFACS(d, w);
  assert.ok(Math.abs(w[FACS.cornerPullL] - 0.9) < 1e-6 && w[FACS.mouthStretch] === 1 && w[FACS.lipsPart] === 1 && Math.abs(w[FACS.upperLipRaiseL] - 1) < 1e-6);
  assert.ok(Math.abs(corrScreamCorners(w) - 0.9) < 1e-6);
  assert.equal(corrJawOpenLipSeal(w), 0, 'lips apart: no seal corrective');
  // Display with pressed lips (matrix row: w12 0.9, w10 0.54 here from 0.6 press): the lips stay sealed on a closed jaw.
  d.fill(0); d[FD.press] = 0.9;
  solveChimpFACS(d, w);
  assert.ok(Math.abs(w[FACS.lipPress] - 0.9) < 1e-6 && Math.abs(w[FACS.chinRaise] - 0.54) < 1e-6 && w[FACS.lipsPart] === 0);
  // A jaw dropped with the lips held shut drives the seal corrective by the jaw's amount.
  d.fill(0); d[FD.mouth] = 0.3; d[FD.press] = 1;
  solveChimpFACS(d, w);
  assert.ok(Math.abs(corrJawOpenLipSeal(w) - w[FACS.jawDrop] * (1 - Math.min(1, w[FACS.lipsPart] + w[FACS.mouthStretch]))) < 1e-7 && corrJawOpenLipSeal(w) > 0.29);
  // A pout on an opening jaw (pant-hoot build-up) drives the funnel corrective.
  d.fill(0); d[FD.funnel] = 0.8; d[FD.mouth] = 0.25;
  solveChimpFACS(d, w);
  assert.ok(Math.abs(corrFunnelJawOpen(w) - 0.8 * 0.25) < 1e-6);
  // Sleep and blink envelopes reach the lids; a saccade blink counts as a blink.
  d.fill(0); d[FD.saccadeBlink] = 0.7; d[FD.lid] = LID_MAX;
  solveChimpFACS(d, w);
  assert.ok(Math.abs(w[FACS.blinkL] - 0.7) < 1e-6 && w[FACS.blinkL] === w[FACS.blinkR] && w[FACS.sleepDroopL] === 1);
});

test('correctives and the swelling weights are the plan\'s exact lines', () => {
  const rnd = mulberry32(77), w = createFACS();
  const c = (x: number) => Math.min(1, Math.max(0, x));
  for (let n = 0; n < 5000; n++) {
    for (let i = 0; i < 26; i++) w[i] = rnd();
    assert.ok(Math.abs(corrJawOpenLipSeal(w) - w[22] * (1 - c(w[13] + w[14]))) < 1e-7);
    assert.ok(Math.abs(corrFunnelJawOpen(w) - w[11] * c(w[22] + w[14])) < 1e-7);
    assert.ok(Math.abs(corrScreamCorners(w) - 0.5 * (w[6] + w[7]) * w[14]) < 1e-7);
  }
  const rows: [number, number, number][] = [[-0.4, 0, 0], [0, 0, 0], [0.25, 0.5, 0], [0.5, 1, 0], [0.75, 0.5, 0.5], [1, 0, 1]];
  for (const [p2y, mid, peak] of rows) { assert.ok(Math.abs(swellMid(p2y) - mid) < 1e-12, `mid ${p2y}`); assert.ok(Math.abs(swellPeak(p2y) - peak) < 1e-12, `peak ${p2y}`); }
});

test('left and right action units can differ: asym raises one side and mirrors exactly', () => {
  const d = createFaceDrive(), w = createFACS(), m = createFACS();
  d[FD.grin] = 0.6; d[FD.playK] = 0.4; d[FD.asym] = 0.5;
  solveChimpFACS(d, w);
  assert.ok(Math.abs(w[FACS.upperLipRaiseL] - 0.9) < 1e-6 && Math.abs(w[FACS.upperLipRaiseR] - 0.3) < 1e-6);
  assert.ok(w[FACS.cornerPullL] > w[FACS.cornerPullR] && w[FACS.cheekRaiseL] > w[FACS.cheekRaiseR] && w[FACS.lowerLipDepressL] > w[FACS.lowerLipDepressR]);
  d[FD.asym] = -0.5;
  solveChimpFACS(d, m);
  for (const [l, r] of [[1, 2], [4, 5], [6, 7], [8, 9]]) { assert.equal(m[l], w[r], `pair ${l}/${r} mirrors`); assert.equal(m[r], w[l]); }
  // Symmetric faces are untouched by the asymmetry term.
  d[FD.asym] = 0;
  solveChimpFACS(d, w);
  for (const [l, r] of [[1, 2], [4, 5], [6, 7], [8, 9], [17, 18], [19, 20]]) assert.equal(w[l], w[r]);
  // Ears flick on their own sides.
  d.fill(0); d[FD.earL] = 0.8;
  solveChimpFACS(d, w);
  assert.ok(Math.abs(w[FACS.earFlickL] - 0.8) < 1e-6 && w[FACS.earFlickR] === 0);
});

test('the pose channels reach the drive, and writeFACS fills only F0..F6 of its slot', () => {
  const pose = createPose(), d = createFaceDrive();
  pose.v[PI.mouth] = 0.4; pose.v[PI.grin] = 0.2; pose.v[PI.press] = 0.1; pose.v[PI.funnel] = 0.3; pose.v[PI.brow] = -0.5; pose.v[PI.eyes] = 0.7; pose.v[PI.upperTeethCover] = 1;
  d[FD.blink] = 0.25;
  faceDriveFromPose(pose.v, d);
  assert.deepEqual([d[FD.mouth], d[FD.grin], d[FD.press], d[FD.funnel], d[FD.brow], d[FD.eyes], d[FD.cover], d[FD.blink]].map(x => Math.round(x * 100) / 100), [0.4, 0.2, 0.1, 0.3, -0.5, 0.7, 1, 0.25]);
  const w = createFACS();
  for (let i = 0; i < 28; i++) w[i] = (i + 1) / 64;
  const data = new Float32Array(3 * ROW_TEXELS * 4).fill(-1);
  writeFACS(data, 1, w);
  const o = (ROW_TEXELS + ROW.F0) * 4;
  for (let i = 0; i < data.length; i++) assert.equal(data[i], i >= o && i < o + 28 ? w[i - o] : -1, `float ${i}`);
});

test('the solver is deterministic and allocates nothing once warm', () => {
  const d = createFaceDrive(), w = createFACS(), table = new Float32Array(64 * FACE_DRIVE_SIZE), rnd = mulberry32(5);
  for (let i = 0; i < table.length; i++) table[i] = rnd() * 1.2 - 0.1;
  const once = (i: number) => { d.set(table.subarray((i & 63) * FACE_DRIVE_SIZE, ((i & 63) + 1) * FACE_DRIVE_SIZE)); solveChimpFACS(d, w); };
  const a: number[] = [], b: number[] = [];
  for (let i = 0; i < 64; i++) { once(i); a.push(...w); }
  for (let i = 0; i < 64; i++) { once(i); b.push(...w); }
  assert.deepEqual(a, b);
  const bytes = allocated(i => { const k = (i & 63) * FACE_DRIVE_SIZE; for (let j = 0; j < FACE_DRIVE_SIZE; j++) d[j] = table[k + j]; solveChimpFACS(d, w); corrScreamCorners(w); });
  assert.ok(bytes < 16 * 1024, `the solver allocated ${bytes} B over 200,000 calls`);
});

test('AU26 rig-binding calibration (0.335 / 0.70) and zero-allocation morph target evaluation', () => {
  assert.equal(JAW_OPEN_MAX, 0.335, 'GF-7: JAW_OPEN_MAX stays 0.335 rad');
  assert.equal(AU26_SCULPT_MAX, 0.70);
  assert.ok(Math.abs(AU26_RIG_SCALE - 0.335 / 0.70) < 1e-12);
  assert.ok(Math.abs(AU26_RIG_SCALE - 0.4785714285714286) < 1e-12);
  assert.equal(bindAU26Weight(0), 0);
  assert.ok(Math.abs(bindAU26Weight(1) - AU26_RIG_SCALE) < 1e-12);
  assert.ok(Math.abs(bindAU26Weight(0.5) - 0.5 * AU26_RIG_SCALE) < 1e-12);
  assert.equal(FACE_MORPH_COUNT, 24);

  const targets = [...FACE_MORPH_NAMES, 'AU26_jawDrop', 'AU19_tongueProtrude', 'SWELL_MID', 'SWELL_PEAK'];
  const binding = createFacsMorphBinding(targets, AU26_SCULPT_MAX);
  assert.equal(binding.au26Index, 24);
  assert.ok(Math.abs(binding.au26Scale - AU26_RIG_SCALE) < 1e-12);

  const d = createFaceDrive(), w = createFACS(), out24 = new Float32Array(24), outAll = new Float32Array(targets.length);
  d[FD.mouth] = 1.0; d[FD.grin] = 1.0; d[FD.tongue] = 0.8;
  solveChimpFACS(d, w);
  resolveFaceMorphWeights(w, out24);
  applyFacsMorphBinding(binding, w, 0.75, outAll);
  for (let i = 0; i < 24; i++) assert.equal(outAll[i], out24[i], `face target ${i} matches`);
  assert.ok(Math.abs(outAll[24] - AU26_RIG_SCALE) < 1e-6, 'AU26_jawDrop scaled by 0.335 / 0.70 at rig binding');
  assert.ok(Math.abs(outAll[25] - 0.8) < 1e-6, 'AU19_tongueProtrude bound');
  assert.ok(Math.abs(outAll[26] - 0.5) < 1e-6 && Math.abs(outAll[27] - 0.5) < 1e-6, 'SWELL_MID/PEAK bound');

  // Vertex & normal evaluation from solveChimpFACS weights.
  const basePos = new Float32Array([0, 1.09, 0.13, 0.03, 1.09, 0.13]);
  const baseNrm = new Float32Array([0, 0, 1, 0, 0, 1]);
  const deltaPos = targets.map(name => new Float32Array(name === 'AU26_jawDrop' ? [0, -0.070, 0, 0, -0.070, 0] : [0, 0, 0, 0, 0, 0]));
  const deltaNrm = targets.map(name => new Float32Array(name === 'AU26_jawDrop' ? [0, -0.4, 0, 0, -0.4, 0] : [0, 0, 0, 0, 0, 0]));
  const outPos = new Float32Array(6), outNrm = new Float32Array(6);
  evalMorphTargets(basePos, baseNrm, deltaPos, deltaNrm, outAll, outPos, outNrm);
  assert.ok(Math.abs((basePos[1] - outPos[1]) - 0.070 * AU26_RIG_SCALE) < 1e-6);
  const nLen = Math.hypot(outNrm[0], outNrm[1], outNrm[2]);
  assert.ok(Math.abs(nLen - 1) < 1e-6 && outNrm[1] < 0, 'morphed normal is renormalized and pitched down');

  // Adversarial out-of-range inputs (e.g. w22 = 2, p2y = 2) clamp cleanly and identically across all helpers.
  const advW = createFACS();
  advW[FACS.jawDrop] = 2; advW[FACS.lipFunnel] = 2; advW[FACS.cornerPullL] = 2; advW[FACS.cornerPullR] = 2; advW[FACS.mouthStretch] = 0;
  assert.ok(Math.abs(bindAU26Weight(2) - AU26_RIG_SCALE) < 1e-12, 'bindAU26Weight clamps w22=2 before scaling');
  assert.equal(corrJawOpenLipSeal(advW), 1, 'corrJawOpenLipSeal clamps w22=2 to 1');
  assert.equal(corrFunnelJawOpen(advW), 1, 'corrFunnelJawOpen clamps w11=2 and w22=2 to 1');
  assert.equal(swellMid(2), 0, 'swellMid clamps p2y=2 to 1');
  assert.equal(swellPeak(2), 1, 'swellPeak clamps p2y=2 to 1');
  assert.equal(swellMid(-1), 0); assert.equal(swellPeak(-1), 0);
  applyFacsMorphBinding(binding, advW, 2, outAll);
  assert.ok(Math.abs(outAll[24] - AU26_RIG_SCALE) < 1e-6, 'applyFacsMorphBinding clamps w22=2 before AU26 scaling');
  assert.equal(outAll[21], 1, 'applyFacsMorphBinding clamps CORR_jawOpenLipSeal to [0, 1]');
  assert.equal(outAll[22], 1, 'applyFacsMorphBinding clamps CORR_funnelJawOpen to [0, 1]');
  assert.equal(outAll[26], 0, 'applyFacsMorphBinding clamps SWELL_MID for p2y=2');
  assert.equal(outAll[27], 1, 'applyFacsMorphBinding clamps SWELL_PEAK for p2y=2');

  // Integrated varying-input solve -> write -> resolve -> applyAt (varying Float32 p2y) -> eval: zero GC & <= 64 B warm delta.
  const rowBuf = new Float32Array(2 * ROW_TEXELS * 4);
  const p2yTable = new Float32Array(64);
  for (let i = 0; i < 64; i++) p2yTable[i] = i / 63;
  const noopDelta = allocated(() => {});
  const integratedDelta = allocated(i => {
    const idx = i & 63;
    d[FD.mouth] = idx / 63;
    d[FD.grin] = ((idx * 7) & 63) / 63;
    d[FD.funnel] = ((idx * 11) & 63) / 63;
    d[FD.tongue] = ((idx * 13) & 63) / 63;
    solveChimpFACS(d, w);
    writeFACS(rowBuf, 0, w);
    resolveFaceMorphWeights(w, out24);
    applyFacsMorphBindingAt(binding, w, p2yTable, idx, outAll);
    evalMorphTargets(basePos, baseNrm, deltaPos, deltaNrm, outAll, outPos, outNrm);
  });
  const netIntegrated = integratedDelta - noopDelta;
  assert.ok(Number.isFinite(integratedDelta) && netIntegrated <= 64,
    `integrated varying-p2y FACS+morph path allocated net ${netIntegrated} B (raw ${integratedDelta} B, baseline ${noopDelta} B) over 200,000 calls`);
});
