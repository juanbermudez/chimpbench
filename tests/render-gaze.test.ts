import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import { GAZE, GB, GE, GI, createGaze, gazeInput, pupilGoal, resetGaze, stepGazeBody, stepGazeEyes, writeGaze, type Gaze } from '../src/render/creatures/gaze';
import { ROW, ROW_TEXELS } from '../src/render/creatures/rig';
import { hashUnit } from '../src/render/creatures/secondary';

// Wave C2-D, gate GK-15 (PLAN-FABLE-CHAR-MOTION §1.5, §4.2): the eyes lead, the head follows, the trunk joins past
// 1 rad; the vestibulo-ocular reflex keeps the iris on target within 0.03 rad RMS with the head turning at up to
// 3 rad/s; saccades over 0.35 rad blink at 0.6 ± 0.05 over 2,000 hashed trials; per-eye outputs for row texel P11.

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const newSpace = () => { for (const s of v8.getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size; return -1; };
function allocated(fn: (i: number) => void, n = 200000): number {
  for (let i = 0; i < n; i++) fn(i);
  gc();
  const prof = new v8.GCProfiler(); prof.start();
  const a = newSpace();
  for (let i = 0; i < n; i++) fn(i);
  const b = newSpace(), gcs = prof.stop()?.statistics.length ?? 0;
  return gcs > 0 ? Infinity : b - a;
}
const headInBody = (g: Gaze) => g.body[GB.spineY] + g.body[GB.chestY] + g.body[GB.neckY] + g.body[GB.headY];
/** One eye step with loose numbers (the layer writes Gaze.in directly). */
const eyes = (g: Gaze, id: number, dt: number, tY: number, tX: number, hY: number, hX: number, dist: number, size: number, light: number, arousal: number) =>
  stepGazeEyes(gazeInput(g, dt, tY, tX, hY, hX, dist, size, light, arousal), id);
/** One head-and-trunk step toward yaw, pitch from the body's heading. */
const body = (g: Gaze, dt: number, yaw: number, pitch: number) => { g.in[GI.dt] = dt; g.in[GI.yaw] = yaw; g.in[GI.pitch] = pitch; return stepGazeBody(g); };

test('GK-15: with the head swinging at 3 rad/s the reflex keeps the iris within 0.03 rad RMS of a still target, at 30, 60 and 144 Hz', () => {
  for (const hz of [30, 60, 144]) {
    const g = createGaze(), dt = 1 / hz, tY = 0.2, tX = 0.05;
    // Yaw 0.35 sin(8.57 t): peak 3.0 rad/s; pitch 0.2 sin(5 t): peak 1 rad/s.
    const A = 0.35, w = 3 / A;
    let sum = 0, n = 0, still = 0, peakV = 0, prev = 0;
    for (let f = 0; f <= 6 * hz; f++) {
      const t = f * dt, hY = A * Math.sin(w * t), hX = 0.2 * Math.sin(5 * t);
      const e = eyes(g, 7, dt, tY, tX, hY, hX, 4, 1, 0.6, 0.2);
      if (f > 0) peakV = Math.max(peakV, Math.abs(hY - prev) / dt);
      prev = hY;
      if (t < 0.5) continue;
      const ey = hY + e[GE.meanY] - tY, ex = hX + e[GE.meanX] - tX;
      sum += ey * ey + ex * ex; n++;
      // An eye that did not counter-rotate (held on the target as seen from a still head) is off by the head's turn.
      still += hY * hY;
    }
    const rms = Math.sqrt(sum / n);
    assert.ok(peakV > 2.95, `${hz} Hz: the head turns at ${peakV.toFixed(2)} rad/s`);
    assert.ok(rms <= 0.03, `${hz} Hz: iris error ${rms.toFixed(4)} rad RMS`);
    assert.ok(Math.sqrt(still / n) > 0.2, 'the fixture is demanding: an eye held still would be off by over 0.2 rad');
    assert.equal(g.eyes[GE.count], 0, `${hz} Hz: no saccade is needed to hold a still target (no saccade storm)`);
  }
});

test('GK-15, closed loop: a body swinging at 3 rad/s with head-follow and trunk join keeps fixation error under 0.03 rad RMS', () => {
  // Fixation frames are those between saccades with the target inside the eye's range from where the head is. A
  // target further round than that cannot be fixated by any reflex until the head has turned; those frames are
  // counted apart and must be few and must end within 0.4 s of the target's change.
  const g = createGaze(), hz = 60, dt = 1 / hz;
  let sum = 0, n = 0, peakHead = 0, prevHead = 0, saccades = 0, beyond = 0, lateBeyond = 0;
  for (let f = 0; f <= 30 * hz; f++) {
    const t = f * dt, heading = 0.5 * Math.sin(6 * t);
    // A new place to look every 1.2 s, anywhere within ±1.4 rad of north and a little up or down.
    const k = Math.floor(t / 1.2), tY = (hashUnit(31, k) - 0.5) * 2.8, tX = (hashUnit(37, k) - 0.5) * 0.4;
    body(g, dt, tY - heading, tX);
    const head = heading + headInBody(g), pitch = g.body[GB.neckX] + g.body[GB.headX];
    const e = eyes(g, 3, dt, tY, tX, head, pitch, 6, 1, 0.5, 0.3);
    if (f > 0) peakHead = Math.max(peakHead, Math.abs(head - prevHead) / dt);
    prevHead = head;
    saccades = e[GE.count];
    if (e[GE.saccade] !== 0 || t < 1) continue;
    if (Math.abs(tY - head) > GAZE.eyeYawMax || Math.abs(tX - pitch) > GAZE.eyePitchMax) { beyond++; if (t - k * 1.2 > 0.4) lateBeyond++; continue; }
    const ey = head + e[GE.meanY] - tY, ex = pitch + e[GE.meanX] - tX;
    sum += ey * ey + ex * ex; n++;
  }
  assert.ok(beyond < 0.03 * (n + beyond), `${beyond} frames with the target beyond the eye's range`);
  assert.equal(lateBeyond, 0, 'the head brings every target into the eye\'s range within 0.4 s');
  const rms = Math.sqrt(sum / n);
  assert.ok(peakHead >= 3, `the head turns in the world at up to ${peakHead.toFixed(2)} rad/s`);
  assert.ok(n > 1400, `${n} fixation frames`);
  assert.ok(rms <= 0.03, `fixation error ${rms.toFixed(4)} rad RMS over ${n} frames, ${saccades} saccades`);
});

test('the eyes lead, the head follows, and the trunk joins past 1 rad by 0.35 and 0.15 of the excess on a 0.25 s spring', () => {
  const dt = 1 / 120;
  for (const sign of [1, -1]) {
    const g = createGaze();
    for (let f = 0; f < 60; f++) { body(g, dt, 0, 0); eyes(g, 1, dt, 0, 0, headInBody(g), 0, 5, 1, 0.5, 0); }
    const yaw = 1.6 * sign;
    let eyeDone = -1, headAtEye = 0, chestAtHalf = 0;
    for (let f = 1; f <= 600; f++) {
      const t = f * dt;
      body(g, dt, yaw, 0);
      const e = eyes(g, 1, dt, yaw, 0, headInBody(g), 0, 5, 1, 0.5, 0);
      if (eyeDone < 0 && e[GE.count] === 1 && e[GE.saccade] === 0) { eyeDone = t; headAtEye = headInBody(g); }
      if (Math.abs(t - 0.25) < dt / 2) chestAtHalf = g.body[GB.chestY];
    }
    // The saccade (main sequence: 21 ms + 2.2 ms a degree, capped by the eye's 0.6 rad range) lands first.
    assert.ok(eyeDone > 0 && eyeDone < 0.15, `saccade over by ${eyeDone.toFixed(3)} s`);
    assert.ok(Math.abs(headAtEye) < 0.5 * 1.3, `the head has turned ${headAtEye.toFixed(2)} rad when the eye lands`);
    const ex = 0.6 * sign;
    assert.ok(Math.abs(g.body[GB.chestY] - 0.35 * ex) < 1e-3, `chest ${g.body[GB.chestY]}`);
    assert.ok(Math.abs(g.body[GB.spineY] - 0.15 * ex) < 1e-3, `spine ${g.body[GB.spineY]}`);
    assert.ok(chestAtHalf / (0.35 * ex) > 0.3 && chestAtHalf / (0.35 * ex) < 0.8, `chest at 0.25 s is ${(chestAtHalf / (0.35 * ex)).toFixed(2)} of its goal`);
    assert.ok(Math.abs(g.body[GB.neckY] + g.body[GB.headY] - 1.3 * sign) < 2e-3, 'the head takes the rest up to its range');
    assert.ok(Math.abs(headInBody(g) + g.eyes[GE.meanY] - yaw) < 2e-3, 'eyes, head and trunk together point at the target');
  }
  // Within 1 rad the trunk stays out of it.
  const g = createGaze();
  for (let f = 0; f < 600; f++) body(g, dt, 0.95, 0.3);
  assert.ok(Math.abs(g.body[GB.chestY]) < 1e-9 && Math.abs(g.body[GB.spineY]) < 1e-9);
  assert.ok(Math.abs(g.body[GB.neckY] - 0.4 * 0.95) < 1e-3 && Math.abs(g.body[GB.headX] - 0.6 * 0.3) < 1e-3);
  // A pause holds the pose.
  const held = g.body.slice(); body(g, 0, -1, 0); assert.deepEqual(g.body, held);
});

test('GK-15: saccades over 0.35 rad blink at 0.6 ± 0.05 over 2,000 hashed trials; smaller ones never blink', () => {
  const dt = 1 / 60;
  const trial = (amp: number) => {
    let saccades = 0, blinks = 0;
    for (let id = 1; id <= 20; id++) {
      const g = createGaze();
      let was = 0;
      for (let j = 0; j <= 100; j++) {
        const tY = (j % 2 ? 0.5 : -0.5) * amp;
        for (let f = 0; f < 24; f++) {
          const e = eyes(g, id, dt, tY, 0, 0, 0, 3, 1, 0.5, 0);
          if (e[GE.blink] > 0 && was === 0) blinks++;
          was = e[GE.blink];
        }
      }
      saccades += g.eyes[GE.count];
    }
    return { saccades, blinks };
  };
  const big = trial(0.5);
  assert.equal(big.saccades, 2000, 'one saccade per jump after the first fixation');
  const rate = big.blinks / big.saccades;
  assert.ok(Math.abs(rate - GAZE.blinkP) <= 0.05, `blink rate ${rate.toFixed(3)} over ${big.saccades} saccades`);
  const small = trial(0.3);
  assert.equal(small.saccades, 2000);
  assert.equal(small.blinks, 0, 'a 0.3 rad saccade does not blink');
});

test('per-eye outputs: a near target converges the eyes, pupils stay in [0.25, 0.60], and writeGaze fills P11 and P12.xy', () => {
  const g = createGaze();
  for (let f = 0; f < 120; f++) eyes(g, 2, 1 / 60, 0.1, -0.05, 0, 0, 0.3, 1, 0.5, 0.2);
  const e = g.eyes, v = Math.atan2(GAZE.eyeHalf, 0.3);
  assert.ok(Math.abs(e[GE.eyeLY] - (0.1 - v)) < 1e-4 && Math.abs(e[GE.eyeRY] - (0.1 + v)) < 1e-4, `left ${e[GE.eyeLY]}, right ${e[GE.eyeRY]}`);
  assert.ok(e[GE.eyeLY] < e[GE.eyeRY], 'the left eye (at +X) turns toward −X to converge');
  assert.ok(Math.abs(e[GE.eyeLX] + 0.05) < 1e-4 && e[GE.eyeLX] === e[GE.eyeRX]);
  // Far away the eyes are nearly parallel.
  for (let f = 0; f < 120; f++) eyes(g, 2, 1 / 60, 0.1, -0.05, 0, 0, 40, 1, 0.5, 0.2);
  assert.ok(Math.abs(e[GE.eyeRY] - e[GE.eyeLY]) < 0.002);
  // Pupils: within range everywhere, smaller in bright light, larger when aroused, smaller on a near target.
  let lo = 1, hi = 0;
  for (let light = 0; light <= 1; light += 0.1) for (let ar = 0; ar <= 1; ar += 0.1) for (const d of [0.2, 0.5, 1, 3, 30]) { const p = pupilGoal(d, 1, light, ar); lo = Math.min(lo, p); hi = Math.max(hi, p); }
  assert.ok(lo >= GAZE.pupilMin && hi <= GAZE.pupilMax && hi - lo > 0.3, `pupil range [${lo}, ${hi}]`);
  assert.ok(pupilGoal(5, 1, 1, 0) < pupilGoal(5, 1, 0, 0) && pupilGoal(5, 1, 0.5, 1) > pupilGoal(5, 1, 0.5, 0) && pupilGoal(0.3, 1, 0.5, 0) < pupilGoal(5, 1, 0.5, 0));
  // The pupil eases (no step) when the light changes.
  let last = e[GE.pupilL], jump = 0;
  for (let f = 0; f < 120; f++) { eyes(g, 2, 1 / 60, 0.1, -0.05, 0, 0, 40, 1, f < 60 ? 0 : 1, 0.2); jump = Math.max(jump, Math.abs(e[GE.pupilL] - last)); last = e[GE.pupilL]; }
  assert.ok(jump < 0.02, `largest pupil step ${jump}`);
  const data = new Float32Array(2 * ROW_TEXELS * 4).fill(-1);
  writeGaze(data, 1, e);
  const p11 = (ROW_TEXELS + ROW.P11) * 4, p12 = (ROW_TEXELS + ROW.P12) * 4;
  assert.deepEqual(Array.from(data.subarray(p11, p11 + 4)), [e[GE.eyeLY], e[GE.eyeLX], e[GE.eyeRY], e[GE.eyeRX]]);
  assert.deepEqual(Array.from(data.subarray(p12, p12 + 4)), [e[GE.pupilL], e[GE.pupilR], -1, -1], 'tear film and the reserved float are left alone');
  assert.equal(data.filter(x => x !== -1).length, 6);
  // The eyes never leave their range, even for a target behind the animal.
  for (let f = 0; f < 120; f++) eyes(g, 2, 1 / 60, 2.8, 1.2, 0, 0, 2, 1, 0.5, 0.2);
  const yawMax = Math.fround(GAZE.eyeYawMax), pitchMax = Math.fround(GAZE.eyePitchMax);
  assert.ok(Math.abs(e[GE.eyeLY]) <= yawMax && Math.abs(e[GE.eyeRY]) <= yawMax && Math.abs(e[GE.eyeLX]) <= pitchMax, `eyes ${e[GE.eyeLY]} ${e[GE.eyeRY]} ${e[GE.eyeLX]}`);
  const before = e[GE.count];
  for (let f = 0; f < 240; f++) eyes(g, 2, 1 / 60, 2.8, 1.2, 0, 0, 2, 1, 0.5, 0.2);
  assert.equal(e[GE.count], before, 'a target past the range is held at the edge, not chased by saccade after saccade');
});

test('gaze is deterministic, resets cleanly, has no Math.random and allocates nothing once warm', () => {
  const run = () => {
    const g = createGaze(), out: number[] = [];
    for (let f = 0; f < 900; f++) {
      const t = f / 60, tY = (hashUnit(5, Math.floor(t / 0.7)) - 0.5) * 2;
      body(g, 1 / 60, tY, 0.1); const e = eyes(g, 11, 1 / 60, tY, 0.1, headInBody(g), 0, 3, 1, 0.5, 0.4);
      out.push(...g.body, ...e);
    }
    return out;
  };
  assert.deepEqual(run(), run());
  const g = createGaze(); body(g, 0.1, 1.5, 0); eyes(g, 1, 0.1, 1.5, 0, 0.5, 0, 3, 1, 0.5, 0);
  resetGaze(g);
  assert.ok(g.s.every(x => x === 0) && g.body.every(x => x === 0) && g.eyes.every(x => x === 0));
  assert.ok(!/Math\.random/.test(readFileSync(new URL('../src/render/creatures/gaze.ts', import.meta.url), 'utf8')));
  const h = createGaze();
  gazeInput(h, 1 / 60, 0, 0.05, 0, 0, 2, 1, 0.5, 0.3); h.in[GI.pitch] = 0.05;
  const bytes = allocated(i => {
    const tY = ((i >> 6) & 7) * 0.2 - 0.7;
    h.in[GI.yaw] = tY; stepGazeBody(h);
    h.in[GI.tYaw] = tY; h.in[GI.hYaw] = h.body[GB.neckY] + h.body[GB.headY]; stepGazeEyes(h, 9);
  });
  assert.ok(bytes < 16 * 1024, `gaze allocated ${bytes} B over 200,000 steps`);
});
