import { Box3, Vector3, type BufferGeometry } from 'three';
import type { Chimp } from '../../src/types';
import { GAITS, Regime, solveGait } from '../../src/render/creatures/gait';
import { CLIPS, Pw, type PoseCtx } from '../../src/render/creatures/poses';
import {
  B, BONES, PI, ROW_TEXELS, bonePoint, computeMorph, createFK, createMorph, createPose, lowestPoint, solveFK, writeSkin,
} from '../../src/render/creatures/rig';
import { skinPositions } from '../../tests/helpers/rig-fixture';
import { invariant } from './canonical';

export type Blueprint = typeof import('./inputs/chimp-adult.blueprint.json');
type ClipName = keyof Blueprint['poses'];
const digits = [B.fingL2, B.fingR2, B.toeL, B.toeR];
const chains = [[B.handL, B.fingL, B.fingL2], [B.handR, B.fingR, B.fingR2], [B.footL, B.toeL], [B.footR, B.toeR]];
const framesPerStride = 32;

function contactVertices(body: BufferGeometry) {
  const { aSkinWeight, aSkinIndex } = body.attributes;
  return chains.map((chain, limb) => {
    const vertices: number[] = [];
    for (let i = 0; i < aSkinWeight.count; i++) {
      let weight = 0;
      for (let k = 0; k < 4; k++) {
        if (chain.includes(aSkinIndex.getComponent(i, k))) weight += aSkinWeight.getComponent(i, k);
      }
      if (weight > 0.5) vertices.push(i);
    }
    invariant(vertices.length, `No vertices follow ${BONES[digits[limb]]} and its hand or foot`);
    return vertices;
  });
}

function blinkGeometry(body: BufferGeometry, closure: number) {
  const closed = body.clone();
  const { position, aRegC } = closed.attributes;
  for (let i = 0; i < position.count; i++) {
    if (aRegC.getW(i) !== -2) continue;
    for (let k = 0; k < 3; k++) position.setComponent(i, k, position.getComponent(i, k) + closure * aRegC.getComponent(i, k));
  }
  return closed;
}

export function reviewPoses(body: BufferGeometry, groom: BufferGeometry, blueprint: Blueprint) {
  const { seed, poses, reviewLimitsM: limits } = blueprint;
  const morph = createMorph(), fk = createFK(), pose = createPose(), writer = new Pw().bind(pose);
  computeMorph({ age: 22, sex: 'male' } as Chimp, morph);
  morph.size = 1;
  const gait = solveGait(GAITS.walk, poses.walk.speedU, Regime.natural, { f: 0, stride: 0, regime: Regime.natural });
  invariant(gait.regime !== Regime.timelapse, 'walk.speedU exceeds the contact-preserving cadence');
  const row = new Float32Array(ROW_TEXELS * 4), identity = Float32Array.of(0, 0, 0, 1);
  const skin = new Float32Array(body.attributes.position.count * 3);
  const hair = new Float32Array(groom.attributes.position.count * 3);
  const contact = contactVertices(body);
  const point = new Float32Array(3);
  const anchors = new Map<number, { probe: Vector3; vertex: number; mesh: Vector3 }>();
  const feet = digits.map(bone => ({
    bone: BONES[bone], plants: 0, maxProbeGapM: 0, maxProbeDriftM: 0, maxMeshDriftM: 0,
    minMeshYM: Infinity, maxMeshYM: -Infinity, peakSwingM: 0, peakMeshSwingM: 0, worstDriftFrame: 0,
  }));

  function checkSupport(clip: 'stand' | 'walk', frame: number, lift: number) {
    const support: string[] = [];
    const travel = frame / framesPerStride * gait.stride;
    const world = (i: number) => new Vector3(skin[3 * i], skin[3 * i + 1], skin[3 * i + 2] + travel);
    const where = `${clip} frame ${frame}`;
    for (const [l, bone] of digits.entries()) {
      bonePoint(fk, morph, bone, 0, l < 2 ? 0 : -0.01, l < 2 ? 0 : 0.06, point);
      const p = new Vector3(point[0], point[1] + lift - (l < 2 ? 0.016 : 0.012), point[2] + travel);
      const lowest = contact[l].reduce((a, b) => skin[3 * a + 1] < skin[3 * b + 1] ? a : b);
      const y = skin[3 * lowest + 1];
      const foot = feet[l];
      if (!pose.v[PI.contact + l]) {
        anchors.delete(bone);
        foot.peakSwingM = Math.max(foot.peakSwingM, p.y);
        foot.peakMeshSwingM = Math.max(foot.peakMeshSwingM, y);
        continue;
      }
      support.push(foot.bone);
      const label = `${where} ${foot.bone}`;
      invariant(Math.abs(p.y) <= limits.maxProbeGap, `${label} probe gap ${p.y} m exceeds ±${limits.maxProbeGap} m`);
      invariant(Math.abs(y) <= limits.maxMeshGap, `${label} skinned mesh gap ${y} m exceeds ±${limits.maxMeshGap} m`);
      if (clip === 'stand') continue;
      let anchor = anchors.get(bone);
      if (!anchor) {
        anchor = { probe: p, vertex: lowest, mesh: world(lowest) };
        anchors.set(bone, anchor);
        foot.plants++;
      }
      const drift = p.distanceTo(anchor.probe);
      const meshDrift = world(anchor.vertex).distanceTo(anchor.mesh);
      invariant(drift <= limits.maxProbeDrift, `${label} probe drift ${drift} m exceeds ${limits.maxProbeDrift} m`);
      invariant(meshDrift <= limits.maxMeshDrift, `${label} mesh drift ${meshDrift} m exceeds ${limits.maxMeshDrift} m`);
      foot.maxProbeGapM = Math.max(foot.maxProbeGapM, Math.abs(p.y));
      foot.maxProbeDriftM = Math.max(foot.maxProbeDriftM, drift);
      if (meshDrift > foot.maxMeshDriftM) { foot.maxMeshDriftM = meshDrift; foot.worstDriftFrame = frame; }
      foot.minMeshYM = Math.min(foot.minMeshYM, y);
      foot.maxMeshYM = Math.max(foot.maxMeshYM, y);
    }
    invariant(support.length >= (clip === 'stand' ? 4 : 2), `${where} lost ground support`);
    return support;
  }

  function sample(clip: ClipName, frame = 0, blink = 0) {
    const cycles = frame / framesPerStride;
    const t = clip === 'walk' ? cycles / gait.f : poses[clip].seconds;
    const ctx: PoseCtx = {
      t, time: t, pairT: t, phase: cycles % 1, lp: poses.walk.limbPhase, groundedGait: true,
      speedU: clip === 'walk' ? poses.walk.speedU : 0, freq: clip === 'walk' ? gait.f : 0,
      stride: clip === 'walk' ? gait.stride : 0, lapse: 0, settle: 0,
      seed, stage: 'adult', male: true, age: 22, injury: 0, mood: 'calm', energy: 1, vocal: null,
      hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0,
      pb: new Float32Array(21), hasBones: false, side: 1,
    };
    CLIPS[clip](writer.reset(), ctx);
    const v = pose.v;
    v[B.jaw * 3] += v[PI.mouth] * 0.3 + v[PI.grin] * 0.05 - v[PI.press] * 0.04;
    v[PI.eyes] = Math.max(v[PI.eyes], blink);
    solveFK(pose, morph, fk);
    const lift = -lowestPoint(fk, morph) * v[PI.ground];
    writeSkin(fk, morph, identity, 0, 0, 0, lift, row, 0, pose);
    skinPositions(v[PI.eyes] ? blinkGeometry(body, v[PI.eyes]) : body, row, skin);
    skinPositions(groom, row, hair);
    const where = `${clip} frame ${frame}`;
    invariant([v, row, skin, hair].every(values => values.every(Number.isFinite)), `${where} has nonfinite pose or skin`);
    const bounds = new Box3().setFromArray(skin).union(new Box3().setFromArray(hair));
    const support = clip === 'stand' || clip === 'walk' ? checkSupport(clip, frame, lift) : [];
    return { clip, seconds: t, phase: ctx.phase, blink: v[PI.eyes], jawRad: v[B.jaw * 3], support,
      boundsM: [bounds.min.toArray(), bounds.max.toArray()] };
  }

  const samples = [sample('portrait')];
  const open = skin.slice();
  const lidDropM = [0.5, 1].map(blink => {
    samples.push(sample('portrait', 0, blink));
    const drop = [0, 0];
    for (let i = 0; i < body.attributes.position.count; i++) {
      const side = body.attributes.position.getX(i) > 0 ? 0 : 1;
      drop[side] = Math.max(drop[side], open[3 * i + 1] - skin[3 * i + 1]);
    }
    for (const [side, d] of drop.entries()) invariant(d >= blink * limits.minLidDrop,
      `LID_blink_${side ? 'R' : 'L'} at ${blink} drops ${d} m, expected at least ${blink * limits.minLidDrop} m`);
    return { blink, left: drop[0], right: drop[1] };
  });
  samples.push(sample('groom'), sample('pantHoot'), sample('stand'));
  const frames = 2 * framesPerStride + 1;
  for (let i = 0; i < frames; i++) {
    const result = sample('walk', i);
    if (i % (framesPerStride / 4) === 0 && i < framesPerStride) samples.push(result);
  }
  for (const foot of feet) {
    invariant(foot.plants >= 2, `${foot.bone} did not plant on both strides`);
    const clearance = Math.min(foot.peakSwingM, foot.peakMeshSwingM);
    invariant(clearance >= limits.minSwingClearance, `${foot.bone} swing clearance ${clearance} m below ${limits.minSwingClearance} m`);
  }
  return { samples, lidDropM, walk: { frames, framesPerStride, strideM: gait.stride, hz: gait.f, feet } };
}
