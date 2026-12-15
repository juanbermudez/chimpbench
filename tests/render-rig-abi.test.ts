// Rig ABI v2 (33 bones, 160-texel rows). The skeleton and the row only ever grow at their ends, so everything built on
// the first 31 bones and the first eight parameter texels must come out bit for bit as it did before. The reference
// hashes below were taken with tests/helpers/rig-fixture.ts on the commit before the change (5a8ece89, Node 22.19.0).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { clearEnvRow } from '../src/render/creatures';
import { createChimpMaterials } from '../src/render/creatures/material';
import {
  B, BIND, BONES, BONE_COUNT, FACS_COUNT, FACS_NAMES, PARAM_TEXEL, PARENT, PI, POSE_SIZE, ROW, ROW_ABI, ROW_TEXELS, SCAP_MASK,
  createFK, createMorph, createPose, joint, solveFK, writeSkin,
} from '../src/render/creatures/rig';
import { createStage } from './helpers/creature-stage';
import { V1_BONES, V1_ROW_FLOATS, seededSkinRow, sha256, skinFixtureHashes, v1BoneTableHash } from './helpers/rig-fixture';

const V1 = {
  bones: 'b96c48e450d74c6278d2439e43f9600d75151b7b0c671f7f325cb76b93f0da6a',
  rows: '2548cf4c11fa8718c0ba83219c22e6ba2be0316af3bfbe68d266bb3eab7b76a6',
  positions: 'ffa5d5c70f9be19acf8ee206a5a7b69ca92fcfb37978769f86456d1ff6c26498',
} as const;

test('GR-1: 33 bones, the shoulder blades appended under the clavicles, bones 0..30 exactly as they were', () => {
  assert.equal(BONE_COUNT, 33);
  assert.equal(BONES.length, 33);
  assert.deepEqual([BONES[31], BONES[32]], ['scapL', 'scapR']);
  assert.deepEqual([B.scapL, B.scapR], [31, 32]);
  assert.equal(PARENT[31], 11); assert.equal(PARENT[32], 16);
  assert.deepEqual([B.clavL, B.clavR], [11, 16], 'their parents are the clavicles');
  assert.deepEqual(joint('scapL'), [0.150, 1.020, -0.045]);
  assert.deepEqual(joint('scapR'), [-0.150, 1.020, -0.045]);
  for (let i = 0; i < BONE_COUNT; i++) assert.ok(PARENT[i] < 31, `${BONES[i]} hangs off a shoulder blade: they are leaves`);
  assert.deepEqual([B.uarmL, PARENT[B.uarmL], B.uarmR, PARENT[B.uarmR]], [12, 11, 17, 16], 'the arm chain still runs from the clavicle');
  assert.deepEqual([B.fingL2, B.fingR2], [29, 30], 'the last v1 bones kept their indices');
  assert.equal(V1_BONES, 31);
  assert.equal(v1BoneTableHash(), V1.bones, 'names, parents and bind joints of bones 0..30');
  assert.equal(BIND.length, 99);
  assert.deepEqual([...SCAP_MASK.c, ...SCAP_MASK.r, SCAP_MASK.rotY, SCAP_MASK.rotZ, SCAP_MASK.peak], [0.100, 0.935, -0.072, 0.072, 0.112, 0.045, -0.42, 0.12, 0.70]);
});

test('GR-2: the pose buffer and the row layout are the v2 numbers, and the layout is written in one place', () => {
  assert.equal(POSE_SIZE, 136);
  assert.equal(PI.root, 99);
  assert.equal(PI.ik, 109); assert.equal(PI.contact, 129); assert.equal(PI.upperTeethCover, 135);
  assert.equal(ROW_TEXELS, 160);
  assert.equal(PARAM_TEXEL, 132);
  assert.equal(ROW_ABI, 2);
  assert.deepEqual({ ...ROW }, { P0: 132, P1: 133, P2: 134, P3: 135, P4: 136, P5: 137, P6: 138, P7: 139, P8: 140, P9: 141, P10: 142, P11: 143, P12: 144, P13: 145, F0: 146, ENV0: 153 });
  assert.equal(ROW.F0, 146); assert.equal(ROW.ENV0, 153);
  assert.equal(FACS_COUNT, 28);
  assert.equal(ROW.ENV0 - ROW.F0, FACS_COUNT / 4, 'seven texels of expression weights');
  assert.equal(ROW_TEXELS - ROW.ENV0, 7, 'seven texels of environment block');
  assert.deepEqual([...FACS_NAMES], [
    'AU01_02_browRaise', 'AU06_cheekRaise_L', 'AU06_cheekRaise_R', 'AU09_noseWrinkle', 'AU10_upperLipRaise_L', 'AU10_upperLipRaise_R', 'AU12_cornerPull_L',
    'AU12_cornerPull_R', 'AU16_lowerLipDepress_L', 'AU16_lowerLipDepress_R', 'AU17_chinRaise', 'AU22_lipFunnel', 'AU24_lipPress', 'AU25_lipsPart',
    'AU27_mouthStretch', 'AU28_lipSuck', 'AU160_lowerLipRelax', 'LID_blink_L', 'LID_blink_R', 'LID_sleepDroop_L', 'LID_sleepDroop_R', 'AU19_tongueProtrude',
    'AU26_jawDrop', 'jawLateral', 'earFlick_L', 'earFlick_R', 'reserved', 'reserved',
  ]);
  const mats = createChimpMaterials(160);
  assert.equal(mats.texture.image.width, 160); assert.equal(mats.texture.image.height, 160);
  assert.equal(mats.data.byteLength, 409600, 'a 160 by 160 RGBA32F texture');
  assert.ok(mats.data.every(v => v === 0), 'a new texture is all zero');
  mats.material.dispose(); mats.shell.dispose(); mats.depth.dispose(); mats.texture.dispose();

  // No texel index outside rig.ts: no file does arithmetic on the layout's constants or fetches a numbered texel.
  const files: string[] = [];
  const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
  walk('src');
  const LITERAL: [RegExp, string][] = [
    [/\bPARAM_TEXEL\b/, 'reads the first parameter texel instead of a ROW entry'],
    [/\bROW\.(?:P\d+|F0|ENV0)\s*[+-]\s*\d/, 'offsets a ROW entry by a number of texels'],
    [/ROW_TEXELS\s*\+\s*\d/, 'adds a numbered texel to a row start'],
    [/ivec2\(\s*\d+\s*,\s*cSlot\s*\)/, 'fetches a numbered texel of an animal row in GLSL'],
    [/textureLoad\(\s*bones\s*,\s*(?:i?vec2)\(\s*\d+\s*,/, 'loads a numbered texel of an animal row in TSL'],
  ];
  let scanned = 0;
  for (const f of files) {
    if (f.endsWith(join('creatures', 'rig.ts'))) continue;
    const text = readFileSync(f, 'utf8');
    scanned++;
    for (const [re, what] of LITERAL) assert.doesNotMatch(text, re, `${f} ${what}`);
  }
  assert.ok(scanned > 100, `${scanned} source files scanned`);
  // (The scan would have caught the code it replaced.)
  assert.match('texelFetch(uBones, ivec2(130, cSlot), 0)', LITERAL[3][0]);
  assert.match('const o = (a.slot * ROW_TEXELS + PARAM_TEXEL) * 4 + 8', LITERAL[0][0]);
});

test('GR-2: the compiled body, shell and depth programs fetch exactly the ROW texels', () => {
  const mats = createChimpMaterials(4);
  const compile = (m: THREE.Material, lib: 'standard' | 'depth' | 'basic') => {
    const shader = { uniforms: {} as Record<string, unknown>, vertexShader: THREE.ShaderLib[lib].vertexShader, fragmentShader: THREE.ShaderLib[lib].fragmentShader, defines: {} };
    m.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, null as unknown as THREE.WebGLRenderer);
    return `${shader.vertexShader}\n${shader.fragmentShader}`;
  };
  const fetched = (glsl: string) => [...glsl.matchAll(/texelFetch\(\s*uBones\s*,\s*ivec2\(\s*(\d+)\s*,\s*cSlot\s*\)/g)].map(m => Number(m[1])).sort((a, b) => a - b);
  const body = fetched(compile(mats.material, 'standard'));
  assert.deepEqual([...new Set(body)], [ROW.P0, ROW.P1, ROW.P2, ROW.P3, ROW.P4, ROW.P5, ROW.P6, ROW.P7]);
  assert.deepEqual([...new Set(fetched(compile(mats.shell, 'standard')))], [ROW.P0, ROW.P1, ROW.P2, ROW.P3, ROW.P4, ROW.P5, ROW.P6, ROW.P7]);
  assert.deepEqual([...new Set(fetched(compile(mats.depth, 'depth')))], [ROW.P2, ROW.P3, ROW.P6]);
  mats.material.dispose(); mats.shell.dispose(); mats.depth.dispose(); mats.texture.dispose();
});

test('GR-8: with the shoulder blades at identity every skinning matrix and skinned position is the v1 result, bit for bit, on 64 poses', () => {
  const got = skinFixtureHashes(64);
  assert.equal(got.rows, V1.rows, 'skinning matrices of bones 0..30');
  assert.equal(got.positions, V1.positions, 'skinned positions');
  // The two new bones are written after the v1 block and never into it; at identity each turns with its clavicle.
  const row = new Float32Array(ROW_TEXELS * 4).fill(7);
  const s = seededSkinRow(5, row);
  assert.equal(V1_ROW_FLOATS, 496);
  for (let i = V1_ROW_FLOATS; i < BONE_COUNT * 16; i++) assert.ok(Number.isFinite(row[i]) && row[i] !== 7, `float ${i} of the shoulder blades' matrices`);
  for (let i = BONE_COUNT * 16; i < row.length; i++) assert.equal(row[i], 7, `float ${i}: writeSkin stops at the last bone`);
  for (const [scap, clav] of [[B.scapL, B.clavL], [B.scapR, B.clavR]]) {
    assert.deepEqual([...s.fk.q.subarray(scap * 4, scap * 4 + 4)], [...s.fk.q.subarray(clav * 4, clav * 4 + 4)]);
  }
  const before = sha256(row.subarray(0, V1_ROW_FLOATS));
  // Turning a blade moves nothing else: no v1 bone hangs off it.
  s.pose.v[B.scapL * 3] = 0.4; s.pose.v[B.scapR * 3 + 2] = -0.3;
  solveFK(s.pose, s.morph, s.fk, s.look, undefined, s.lag ?? undefined);
  writeSkin(s.fk, s.morph, s.bodyQ, s.origin[0], s.origin[1], s.origin[2], s.lift, row, 0, s.pose);
  assert.equal(sha256(row.subarray(0, V1_ROW_FLOATS)), before);
  assert.notDeepEqual([...s.fk.q.subarray(B.scapL * 4, B.scapL * 4 + 4)], [...s.fk.q.subarray(B.clavL * 4, B.clavL * 4 + 4)]);
});

test('the pose and skeleton buffers are sized by the bone count', () => {
  const pose = createPose(), fk = createFK(), m = createMorph();
  assert.equal(pose.v.length, 136);
  assert.deepEqual([fk.localQ.length, fk.q.length, fk.p.length, fk.solves.length], [132, 132, 99, 3]);
  assert.deepEqual([m.scale.length, m.len.length], [99, 33]);
});

test('A10: the environment block of a row is zero when a slot is handed out, new or reused, and this layer writes nothing there', async () => {
  // The helper clears texels ENV0..ENV0+6 of one slot and nothing else.
  const data = new Float32Array(ROW_TEXELS * 4 * 3).fill(5);
  clearEnvRow(data, 1);
  for (let i = 0; i < data.length; i++) {
    const slot = Math.floor(i / (ROW_TEXELS * 4)), texel = Math.floor(i / 4) % ROW_TEXELS;
    assert.equal(data[i], slot === 1 && texel >= ROW.ENV0 ? 0 : 5, `float ${i}`);
  }
  assert.equal(data.filter(v => v === 0).length, 28, '28 floats');

  const stage = createStage();
  await stage.ready();
  const rows = stage.rows(), ENV = ROW.ENV0 * 4, END = ROW_TEXELS * 4;
  const envOf = (slot: number) => rows.subarray(slot * END + ENV, (slot + 1) * END);
  for (let f = 0; f < 30; f++) stage.step(1 / 60);
  const used = new Set(stage.ids.map(id => stage.anim(id).slot));
  assert.equal(used.size, 49);
  for (const slot of used) assert.ok(envOf(slot).every(v => v === 0), `slot ${slot}: untouched by 30 frames of the layer`);
  // C2-D gaze writes P11 (per-eye gaze angles) and P12.xy (pupil radii in [0.25, 0.60]); P8..P10, P12.zw, P13, F0..F6 stay zero until their writers land.
  for (const slot of used) {
    assert.ok(rows.subarray(slot * END + ROW.P8 * 4, slot * END + ROW.P11 * 4).every(v => v === 0), `slot ${slot}: P8..P10 are zero until their writers land`);
    const p11 = rows.subarray(slot * END + ROW.P11 * 4, slot * END + ROW.P12 * 4);
    assert.ok(p11.every(v => Number.isFinite(v) && Math.abs(v) <= 1.2), `slot ${slot}: P11 holds finite per-eye gaze angles`);
    const p12 = rows.subarray(slot * END + ROW.P12 * 4, slot * END + ROW.P13 * 4);
    assert.ok(p12[0] >= 0.25 - 1e-5 && p12[0] <= 0.60 + 1e-5 && p12[1] >= 0.25 - 1e-5 && p12[1] <= 0.60 + 1e-5, `slot ${slot}: P12.xy pupils in [0.25, 0.60] (${p12[0]}, ${p12[1]})`);
    assert.equal(p12[2], 0, `slot ${slot}: P12.z is zero`); assert.equal(p12[3], 0, `slot ${slot}: P12.w is zero`);
    assert.ok(rows.subarray(slot * END + ROW.P13 * 4, slot * END + ENV).every(v => v === 0), `slot ${slot}: P13..F6 are zero until their writers land`);
  }
  // Stale values in every free slot (as an environment writer might leave behind).
  for (let slot = 0; slot < 160; slot++) if (!used.has(slot)) envOf(slot).fill(9);
  const template = stage.world.chimps[stage.world.chimps.length - 1];
  const newcomer = (id: number) => ({ ...template, id, name: `N${id}`, position: [3, 0, -9] as [number, number, number], bonds: {}, appearance: { ...template.appearance } });
  stage.world.chimps.push(newcomer(9001));
  stage.step(1 / 60);
  const first = stage.anim(9001).slot;
  assert.ok(!used.has(first));
  assert.ok(envOf(first).every(v => v === 0), 'a new animal starts with a zero block');
  let stale = 0;
  for (let slot = 0; slot < 160; slot++) if (!used.has(slot) && slot !== first && envOf(slot).every(v => v === 9)) stale++;
  assert.equal(stale, 160 - 50, 'only the slot handed out was cleared');
  // The animal leaves, something writes into its old slot, the slot is handed out again.
  envOf(first).fill(3);
  stage.world.chimps.pop();
  stage.step(1 / 60);
  assert.ok(rows.subarray(first * END, (first + 1) * END).every(v => v === 0), 'a freed row is zeroed whole');
  envOf(first).fill(4);
  stage.world.chimps.push(newcomer(9002));
  stage.step(1 / 60);
  assert.equal(stage.anim(9002).slot, first, 'the freed slot is reused');
  assert.ok(envOf(first).every(v => v === 0), 'and its block is zero again');
  for (let f = 0; f < 10; f++) stage.step(1 / 60);
  assert.ok(envOf(first).every(v => v === 0));
  stage.dispose();
});
