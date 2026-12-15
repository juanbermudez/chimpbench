import assert from 'node:assert/strict';
import test from 'node:test';
import { LIMBS, OFFSET, PI, beginBendHint, createBendHint, createFK, createMorph, createPose, solveFK } from '../src/render/creatures/rig';

const distance = (a: Float32Array, b: Float32Array, o: number) => Math.hypot(a[o] - b[o], a[o + 1] - b[o + 1], a[o + 2] - b[o + 2]);

test('call bend continuity crosses each limb pole without flipping or moving its full-weight endpoint', () => {
  for (let index = 0; index < LIMBS.length; index++) {
    const limb = LIMBS[index], m = createMorph(), pose = createPose(), fk = createFK(), raw = createFK(), hint = createBendHint();
    solveFK(pose, m, fk);
    const root = Array.from(fk.p.slice(limb.upper * 3, limb.upper * 3 + 3));
    const length = (bone: number) => Math.hypot(...OFFSET.slice(bone * 3, bone * 3 + 3));
    const reach = 0.6 * (length(limb.lower) + length(limb.end));
    const o = PI.ik + index * 5;
    pose.v[o + 3] = pose.v[o + 4] = 1;
    const target = (offset: number) => {
      const dir = [...limb.pole]; dir[1] += offset;
      const norm = Math.hypot(...dir);
      for (let k = 0; k < 3; k++) pose.v[o + k] = root[k] + dir[k] / norm * reach;
    };
    target(-0.2); solveFK(pose, m, fk);
    let peak = 0, rawPeak = 0, lastRaw = fk.p.slice(), limited = 0;
    for (let frame = 1; frame <= 120; frame++) {
      const previous = fk.p.slice();
      beginBendHint(hint, fk, 1 / 60);
      target(-0.2 + frame / 300);
      solveFK(pose, m, raw);
      solveFK(pose, m, fk, null, hint);
      peak = Math.max(peak, distance(previous, fk.p, limb.lower * 3));
      rawPeak = Math.max(rawPeak, distance(lastRaw, raw.p, limb.lower * 3)); lastRaw = raw.p.slice();
      if (hint.limited) {
        limited++;
        const pausedMidTurn = fk.p.slice(); beginBendHint(hint, fk, 0); solveFK(pose, m, fk, null, hint);
        assert.ok(distance(fk.p, pausedMidTurn, limb.lower * 3) < 1e-6, 'pause holds an unfinished plane rotation');
      }
      const e = limb.end * 3;
      const error = Math.hypot(fk.p[e] - pose.v[o], fk.p[e + 1] - pose.v[o + 1], fk.p[e + 2] - pose.v[o + 2]);
      assert.ok(error < 1e-5, `limb ${index} frame ${frame}: endpoint error ${error}`);
      const end = limb.end * 4;
      const dot = fk.q.slice(end, end + 4).reduce((sum, v, k) => sum + v * raw.q[end + k], 0);
      assert.ok(Math.abs(dot) > 0.99999, 'locked hand/foot orientation preserved');
      const once = fk.p.slice(); solveFK(pose, m, fk, null, hint);
      assert.deepEqual(fk.p, once, 'a repeated contact solve uses the same prior, without another time step');
      for (let q = 0; q < fk.q.length; q += 4) assert.ok(Math.abs(Math.hypot(...fk.q.slice(q, q + 4)) - 1) < 1e-5);
    }
    assert.ok(limited > 0 && rawPeak > 0.1, `limb ${index}: fixture crosses the original flip (${rawPeak})`);
    assert.ok(peak < 0.035, `limb ${index}: largest elbow/knee step ${peak}`);
    // A stationary target converges exactly to the ordinary preferred bend, permitting the caller to disengage.
    for (let frame = 0; frame < 120; frame++) { beginBendHint(hint, fk, 1 / 60); solveFK(pose, m, fk, null, hint); }
    assert.equal(hint.limited, false);
    assert.ok(distance(fk.p, raw.p, limb.lower * 3) < 1e-5);
    const paused = fk.p.slice(); beginBendHint(hint, fk, 0); solveFK(pose, m, fk, null, hint);
    assert.ok(distance(fk.p, paused, limb.lower * 3) < 1e-6, 'pause does not advance the plane');
  }
});

test('first-frame and ordinary IK have identical output without a prior bend plane', () => {
  const m = createMorph(), pose = createPose(), ordinary = createFK(), first = createFK();
  for (let i = 0; i < 4; i++) {
    const o = PI.ik + i * 5;
    pose.v[o] = i % 2 ? -0.2 : 0.2; pose.v[o + 1] = 0.1; pose.v[o + 2] = 0.3; pose.v[o + 3] = 1;
  }
  solveFK(pose, m, ordinary); solveFK(pose, m, first, null, createBendHint());
  assert.deepEqual(first, ordinary);
});

// ---------------------------------------------------------------------------
// Wave C3-B: the expression vector is continuous through every call and through a decision beat. Each call's face (the
// clip channels poses.ts vocalOverlay writes) enters the solver through the call envelope, and the beat face through
// beatFace, so no weight steps at a call's start or end or at a phase edge.
// ---------------------------------------------------------------------------
import { Pw, vocalOverlay } from '../src/render/creatures/poses';
import { CALL_ATTACK_S, callEnvelope, callFace } from '../src/render/creatures/call';
import { BEAT_BROW, BEAT_FACE_EASE, BEAT_PRESS, INTENT_S, LOOK_S, beatDrive, beatFace } from '../src/render/creatures/beat';
import { FACE_DRIVE_SIZE, FD, createFACS, createFaceDrive, faceDriveFromPose, solveChimpFACS } from '../src/render/creatures/face';
import { FACS_COUNT } from '../src/render/creatures/rig';

/** The most any weight can move per unit move of one drive channel: w14 = smoothstep(0.7, 1, mouth) has slope 1.5 / 0.3. */
const FACS_LIPSCHITZ = 5;

test('the solver moves no weight by more than 5 times the move of the drive (so a continuous drive gives continuous weights)', () => {
  const d = createFaceDrive(), e = createFaceDrive(), a = createFACS(), b = createFACS();
  let seed = 9;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) | 0; return (seed >>> 0) / 4294967296; };
  let worst = 0;
  for (let n = 0; n < 50000; n++) {
    for (let i = 0; i < FACE_DRIVE_SIZE; i++) d[i] = rnd();
    d[FD.brow] = 2 * rnd() - 1; d[FD.asym] = 2 * rnd() - 1; d[FD.lid] = 0.55 * rnd();
    e.set(d);
    const ch = n % FACE_DRIVE_SIZE, step = 1e-3 * (rnd() - 0.5);
    e[ch] += step;
    solveChimpFACS(d, a); solveChimpFACS(e, b);
    for (let i = 0; i < FACS_COUNT; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]) / Math.abs(step));
  }
  assert.ok(worst <= FACS_LIPSCHITZ * 1.001, `largest ratio of weight move to drive move ${worst.toFixed(3)}`);
});

test('ChimpFACS weights move continuously into, through and out of every call, at 60 Hz', () => {
  const pose = createPose(), w = new Pw(), voice = createPose(), d = createFaceDrive(), prevD = createFaceDrive(), now = createFACS(), last = createFACS();
  const dt = 1 / 60, voiceS = 2.4, edge = 1.5 / CALL_ATTACK_S * dt;
  for (const kind of ['scream', 'pant-grunt', 'laugh', 'bark', 'alarm-hoo', 'whimper', 'food-grunt'] as const) {
    let jawEdge = 0, ratio = 0, peak = 0, bare = 0;
    for (let f = 0; f < Math.round((voiceS + 1.2) / dt); f++) {
      const t = f * dt - 0.3;
      // The resting face, and the call's own face from vocalOverlay over a neutral pose.
      w.bind(pose).reset(); w.face(0.05, 0.1);
      w.bind(voice).reset(); vocalOverlay(w, kind, Math.max(t, 0), 'calm');
      faceDriveFromPose(pose.v, d);
      const env = callEnvelope(t, voiceS);
      callFace(d, env, voice.v[PI.mouth], voice.v[PI.funnel], voice.v[PI.grin]);
      solveChimpFACS(d, now);
      if (f > 0) {
        // Drive move this frame, as the solver sees it (call × each call channel).
        let move = 0;
        for (const c of [FD.callMouth, FD.callFunnel, FD.callGrin]) move = Math.max(move, Math.abs(d[FD.call] * d[c] - prevD[FD.call] * prevD[c]));
        for (let i = 0; i < FACS_COUNT; i++) ratio = Math.max(ratio, Math.abs(now[i] - last[i]) - FACS_LIPSCHITZ * move);
        // At the call's two edges the jaw moves no faster than the envelope lets it.
        if (t < CALL_ATTACK_S + dt || t > voiceS - dt) jawEdge = Math.max(jawEdge, Math.abs(now[22] - last[22]));
      }
      // Without the envelope the jaw would step by the call's whole opening in the first frame.
      if (env > 0 && bare === 0) bare = voice.v[PI.mouth];
      peak = Math.max(peak, now[22], now[11]);
      last.set(now); prevD.set(d);
    }
    assert.ok(ratio <= 1e-6, `${kind}: a weight moved more than ${FACS_LIPSCHITZ} times its drive (${ratio})`);
    assert.ok(jawEdge <= edge + 1e-6, `${kind}: jaw step ${jawEdge.toFixed(3)} at a call edge (envelope allows ${edge.toFixed(3)})`);
    assert.ok(peak > 0.1, `${kind}: the call shows on the face`);
  }
});

test('the call envelope removes the edge a call face would have without it', () => {
  // A scream laid on at full weight opens the jaw by 0.85 in one frame; through the envelope no frame moves it by more
  // than the attack's steepest slope allows.
  const d = createFaceDrive(), w = createFACS();
  let worst = 0, prev = 0;
  for (let f = 0; f < 60; f++) {
    const t = f / 60 - 0.1;
    d.fill(0); callFace(d, callEnvelope(t, 1), 0.85, 0, 1);
    solveChimpFACS(d, w);
    worst = Math.max(worst, Math.abs(w[22] - prev)); prev = w[22];
  }
  assert.ok(worst <= 0.85 * 1.5 / CALL_ATTACK_S / 60 + 1e-6, `jaw step ${worst.toFixed(3)} against 0.85 without the envelope`);
});

test('ChimpFACS weights move continuously through a decision beat laid over a resting face', () => {
  const d = createFaceDrive(), now = createFACS(), last = createFACS(), face = new Float32Array(2);
  for (const glance of [true, false]) {
    let worst = 0;
    for (let f = 0; f < 400; f++) {
      const tau = (INTENT_S + LOOK_S + 1.5) - f / 120;
      d.fill(0); d[FD.mouth] = 0.04; d[FD.brow] = 0.1;
      beatFace(tau, glance, face); beatDrive(d, face);
      solveChimpFACS(d, now);
      if (f > 0) for (let i = 0; i < FACS_COUNT; i++) worst = Math.max(worst, Math.abs(now[i] - last[i]));
      last.set(now);
    }
    // The beat's eases are smoothsteps over BEAT_FACE_EASE: their steepest slope is 1.5 over that span.
    assert.ok(worst <= 1.5 * Math.max(BEAT_BROW, BEAT_PRESS) / BEAT_FACE_EASE / 120 + 1e-6, `glance ${glance}: largest step ${worst.toFixed(4)} at 120 Hz`);
  }
});
