// C4-B compute skinning (PLAN-FABLE-CHAR-MOTION 1.6.5, gate GD-5): layouts, packing, the CPU reference kernel against
// rig.ts forward kinematics, ChimpFACS morphs and correctives, FRESH, pool allocation, the ledger row, and the WGSL the
// r186 node builder emits (compute and vertex stage), all in Node with no GPU.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { DataUtils } from 'three';
import { context, positionLocal, uint } from 'three/tsl';
import { B, BIND, BONE_COUNT, PI, ROW, ROW_TEXELS, createFK, createMorph, createPose, solveFK, writeSkin } from '../src/render/creatures/rig';
import { LEDGER_CAP, createGpuLedger } from '../src/render/webgpu/ledger';
import {
  BIND_STRIDE_BYTES, BIND_WORDS, JOB_STRIDE_BYTES, MAX_SKIN_JOBS, MORPH_TARGETS, MORPH_TARGET_COUNT, MORPH_WIDTH, NONE, POOL, POOL_BYTES,
  POOL_LEDGER_ROW, POOL_STRIDE_BYTES, POOL_WORDS, SKIN_CAPACITY, SKIN_PRIORITY, bitsFloat, createBindBuffer, createComputeSkinning,
  createMorphTextures, createUnpackedBindVertex, packBindVertex, packOct16, packOctTangent, setMorphDelta, targetWeight, unpackBindVertex,
  unpackOct16, unpackOctTangent,
} from '../src/render/webgpu/compute-skinning';

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

/** Deterministic generator (no Math.random). */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
function unit(x: number, y: number, z: number): [number, number, number] { const l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; }
/** Fibonacci sphere plus the axes and the octahedral fold diagonals. */
function sphere(n: number): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n, r = Math.sqrt(1 - y * y), a = i * Math.PI * (3 - Math.sqrt(5));
    out.push([Math.cos(a) * r, y, Math.sin(a) * r]);
  }
  for (const s of [-1, 1]) out.push([s, 0, 0], [0, s, 0], [0, 0, s]);
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    out.push(unit(sx, sy, sz), unit(sx, sy, sz * 1e-4), unit(sx, sy * 1e-4, sz), unit(sx * 1e-4, sy, sz));
  }
  return out;
}
function bonesTexture(slots: number) {
  return new T.DataTexture(new Float32Array(ROW_TEXELS * 4 * slots), ROW_TEXELS, slots, T.RGBAFormat, T.FloatType);
}
function identityRow(bones: T.DataTexture, slot: number) {
  const d = bones.image.data as Float32Array, o = slot * ROW_TEXELS * 4;
  for (let b = 0; b < BONE_COUNT; b++) { const k = o + b * 16; d[k] = 1; d[k + 5] = 1; d[k + 10] = 1; d[k + 15] = 1; }
}
function setFacs(bones: T.DataTexture, slot: number, i: number, w: number) {
  (bones.image.data as Float32Array)[slot * ROW_TEXELS * 4 + (ROW.F0 + (i >> 2)) * 4 + (i & 3)] = w;
}
function poolVec(pool: Uint32Array, vertex: number, word: number) {
  const o = vertex * POOL_WORDS + word;
  return [bitsFloat(pool[o]), bitsFloat(pool[o + 1]), bitsFloat(pool[o + 2])];
}
function angleDeg(a: ArrayLike<number>, b: ArrayLike<number>) {
  const d = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(a[0], a[1], a[2]) * Math.hypot(b[0], b[1], b[2]));
  return (Math.acos(Math.min(1, Math.max(-1, d))) * 180) / Math.PI;
}
const Z3 = [0, 0, 0], NZ: [number, number, number] = [0, 0, 1], TX: [number, number, number, number] = [1, 0, 0, 1];

// The r186 WGSL node builder without a device: enough of a renderer for NodeBuilder.build().
function fakeRenderer() {
  return {
    contextNode: context(), library: new (T as unknown as { StandardNodeLibrary: new () => unknown }).StandardNodeLibrary(),
    lighting: { enabled: false }, nodes: {}, coordinateSystem: T.WebGPUCoordinateSystem,
    backend: { isWebGPUBackend: true, device: null, compatibilityMode: false, utils: { getTextureSampleData: () => ({ samples: 1, primarySamples: 1, isMSAA: false }) } },
    getRenderTarget: () => null, getOutputRenderTarget: () => null, hasCompatibility: () => false, hasFeature: () => false,
    debug: { diagnostics: { keywords: false }, onNodeBuilderCreated: null },
  } as unknown as T.Renderer;
}
/** The parts of r186's WGSLNodeBuilder the tests drive (its typings do not declare them). */
interface Builder {
  build(): void; computeShader: string; vertexShader: string; getBindings(): Array<{ bindings: object[] }>;
  compute: unknown; material: unknown; scene: unknown; camera: unknown; context: { material?: unknown };
}
const builder = (object: T.Object3D | null) => new T.WGSLNodeBuilder(object as never, fakeRenderer()) as unknown as Builder;
const bindingNames = (b: Builder) => b.getBindings().flatMap(g => g.bindings.map(x => x.constructor.name));
function buildCompute(node: T.ComputeNode) {
  const b = builder(null);
  b.compute = node;
  b.build();
  return { code: b.computeShader, bindings: bindingNames(b) };
}
function buildVertex(material: T.NodeMaterial) {
  const b = builder(new T.Mesh(new T.BoxGeometry(), material));
  b.material = material; b.scene = new T.Scene(); b.camera = new T.PerspectiveCamera(); b.context.material = material;
  b.build();
  return { code: b.vertexShader, bindings: bindingNames(b) };
}
const samplers = (code: string) => (code.match(/:\s*sampler(_comparison)?\s*;/g) ?? []).length;
const sampled = (code: string) => (code.match(/:\s*texture_(depth_)?(2d|2d_array|3d|cube)(<f32>)?\s*;/g) ?? []).length;
const storageBuffers = (code: string) => (code.match(/var<storage,/g) ?? []).length;

// ---------------------------------------------------------------------------------------------------------------------

test('layouts: 32 B bind vertex and job, 40 B pool vertex, 131,072 vertices = 5,242,880 B', () => {
  assert.equal(BIND_STRIDE_BYTES, 32); assert.equal(BIND_WORDS, 8);
  assert.equal(JOB_STRIDE_BYTES, 32);
  assert.equal(POOL_STRIDE_BYTES, 40); assert.equal(POOL_WORDS, 10);
  assert.deepEqual(POOL, { bankA: 0, bankB: 4, normal: 8, tangent: 9 }, 'posA vec4f, posB vec4f, frame vec2u');
  assert.equal(SKIN_CAPACITY, 131_072);
  assert.equal(POOL_BYTES, 5_242_880);
  assert.equal(MORPH_WIDTH, 128);
  assert.equal(MORPH_TARGET_COUNT, 27, '21 face primaries + 3 correctives (24 face), 1 oral, 2 body');
  assert.deepEqual(MORPH_TARGETS.slice(22), ['CORR_jawOpenLipSeal', 'CORR_funnelJawOpen', 'CORR_screamCorners', 'SWELL_MID', 'SWELL_PEAK']);
  const prioritized = SKIN_PRIORITY.reduce((s, p) => s + p.vertices * p.count, 0);
  assert.equal(prioritized, 98_000, 'hero, portrait and 8 LOD0 fit with room for LOD1');
  assert.ok(prioritized < SKIN_CAPACITY, 'expected true');
});

test('octahedral normal (16+16) and tangent (15+15+sign) round trips are within 1e-4', () => {
  const out = new Float32Array(4);
  let worstN = 0, worstT = 0;
  for (const [x, y, z] of sphere(20_000)) {
    unpackOct16(packOct16(x, y, z), out);
    worstN = Math.max(worstN, Math.hypot(out[0] - x, out[1] - y, out[2] - z));
    for (const w of [1, -1]) {
      unpackOctTangent(packOctTangent(x, y, z, w), out);
      worstT = Math.max(worstT, Math.hypot(out[0] - x, out[1] - y, out[2] - z));
      assert.equal(out[3], w, 'handedness survives');
    }
  }
  assert.ok(worstN < 1e-4, `normal error ${worstN}`, 'expected true');
  assert.ok(worstT < 1e-4, `tangent error ${worstT}`, 'expected true');
  assert.equal(packOctTangent(0, 0, 1, 1) & 0x40000000, 0, 'bit 30 unused');
  assert.notEqual(packOctTangent(0, 0, 1, -1) & 0x80000000, 0, 'bit 31 is the handedness');
});

test('bind vertices pack to 8 words and unpack: position exact, joints, weights summing to 255', () => {
  const { u32, attribute } = createBindBuffer(2);
  assert.equal(attribute.array.byteLength, 64);
  packBindVertex(u32, 1, { position: [0.1, 1.2, -0.3], normal: unit(1, 2, 3), tangent: [...unit(3, -1, 0), -1], joints: [4, 5, 32, 0], weights: [0.5, 0.3, 0.2, 0], morphIndex: 77 });
  const v = unpackBindVertex(u32, 1, createUnpackedBindVertex());
  assert.deepEqual([...v.position], [Math.fround(0.1), Math.fround(1.2), Math.fround(-0.3)]);
  assert.equal(v.morphIndex, 77);
  assert.deepEqual([...v.joints], [4, 5, 32, 0]);
  assert.equal(Math.round(v.weights.reduce((s, w) => s + w, 0) * 255), 255);
  assert.ok(angleDeg(v.normal, unit(1, 2, 3)) < 0.01, 'expected true');
  assert.equal(v.tangent[3], -1);
  packBindVertex(u32, 0, { position: Z3, normal: NZ, tangent: TX, joints: [0, 0, 0, 0], weights: [1, 0, 0, 0] });
  assert.equal(u32[3], NONE, 'no morph by default');
  assert.equal(u32[7], 255, 'weight 1 is 255 in byte 0');
  assert.throws(() => packBindVertex(u32, 0, { position: Z3, normal: NZ, tangent: TX, joints: [BONE_COUNT, 0, 0, 0], weights: [1, 0, 0, 0] }), RangeError);
});

// ---------------------------------------------------------------------------------------------------------------------
// GD-5 parity with rig.ts
// ---------------------------------------------------------------------------------------------------------------------

function qmul(a: number[], b: number[]) {
  return [a[0] * b[3] + a[3] * b[0] + a[1] * b[2] - a[2] * b[1], a[1] * b[3] + a[3] * b[1] + a[2] * b[0] - a[0] * b[2],
    a[2] * b[3] + a[3] * b[2] + a[0] * b[1] - a[1] * b[0], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
}
function qrot(q: number[], v: number[]) {
  const [x, y, z] = v, tx = 2 * (q[1] * z - q[2] * y), ty = 2 * (q[2] * x - q[0] * z), tz = 2 * (q[0] * y - q[1] * x);
  return [x + q[3] * tx + q[1] * tz - q[2] * ty, y + q[3] * ty + q[2] * tx - q[0] * tz, z + q[3] * tz + q[0] * ty - q[1] * tx];
}

test('GD-5: 4-bone blend and cofactor normals match rig.ts solveFK within 0.05 mm and 0.5 degrees', () => {
  const rand = lcg(0xC4B);
  const pose = createPose(), m = createMorph(), fk = createFK();
  for (let i = 0; i < BONE_COUNT * 3; i++) pose.v[i] = (rand() - 0.5) * 1.2;
  pose.v[PI.root] = 0.02; pose.v[PI.root + 1] = 0.62; pose.v[PI.root + 2] = -0.01;
  pose.v[PI.funnel] = 0; pose.v[PI.grin] = 0;
  m.size = 1.37;
  // Non-uniform bone-local scale so the inverse transpose differs from the matrix itself.
  for (const b of [B.uarmL, B.farmL, B.thighR, B.chest]) { m.scale[b * 3] = 1.3; m.scale[b * 3 + 1] = 0.7; m.scale[b * 3 + 2] = 1.1; }
  solveFK(pose, m, fk);
  const bodyQ = new Float32Array([0, Math.sin(0.35), 0, Math.cos(0.35)]);
  const body = [3.5, 0.2, -7.25], lift = 0.04, slot = 2;
  const bones = bonesTexture(4);
  writeSkin(fk, m, bodyQ, body[0], body[1], body[2], lift, bones.image.data as Float32Array, slot * ROW_TEXELS * 4, pose);

  // One single-bone vertex per bone (offset from its joint), then 64 four-bone vertices.
  const singles = BONE_COUNT, multis = 64, vertexCount = singles + multis;
  const { u32, attribute } = createBindBuffer(vertexCount);
  const inputs: Array<{ p: number[]; n: [number, number, number]; joints: number[]; weights: number[] }> = [];
  for (let b = 0; b < BONE_COUNT; b++) {
    inputs.push({ p: [BIND[b * 3] + 0.03, BIND[b * 3 + 1] - 0.05, BIND[b * 3 + 2] + 0.02], n: unit(rand() - 0.5, rand() - 0.5, rand() - 0.5), joints: [b, 0, 0, 0], weights: [1, 0, 0, 0] });
  }
  for (let i = 0; i < multis; i++) {
    const joints = [0, 1, 2, 3].map(() => Math.floor(rand() * BONE_COUNT));
    inputs.push({ p: [(rand() - 0.5) * 0.5, rand() * 1.2, (rand() - 0.5) * 0.3], n: unit(rand() - 0.5, rand() - 0.5, rand() - 0.5), joints, weights: [rand(), rand(), rand(), rand() * 0.2] });
  }
  inputs.forEach((v, i) => packBindVertex(u32, i, { position: v.p, normal: v.n, tangent: [...unit(v.n[1], -v.n[0], 0.3), 1], joints: v.joints, weights: v.weights }));

  const skin = createComputeSkinning({ bones });
  const kind = skin.registerKind({ name: 'parity', vertexCount, bind: attribute, morphTargets: 0 });
  const job = skin.acquire(slot, kind)!;
  assert.ok(job, 'the pool has room', 'expected true');
  skin.runReference();
  const pool = skin.pool.array as Uint32Array, cur = skin.bank === 0 ? POOL.bankA : POOL.bankB;
  const unpacked = createUnpackedBindVertex(), out = new Float32Array(4);

  let worstP = 0, worstN = 0;
  // Single bone: from the quaternions and joints rig.ts solved, in double, without the row.
  for (let b = 0; b < BONE_COUNT; b++) {
    const v = unpackBindVertex(u32, b, unpacked);
    const q = qmul([...bodyQ], [...fk.q.subarray(b * 4, b * 4 + 4)]);
    const s = [m.scale[b * 3] * m.size, m.scale[b * 3 + 1] * m.size, m.scale[b * 3 + 2] * m.size];
    const local = [0, 1, 2].map(k => (v.position[k] - BIND[b * 3 + k]) * s[k]);
    const joint = qrot([...bodyQ], [fk.p[b * 3], fk.p[b * 3 + 1] + lift, fk.p[b * 3 + 2]]).map((x, k) => x + body[k]);
    const expected = qrot(q, local).map((x, k) => x + joint[k]);
    const got = poolVec(pool, job.poolBase + b, cur);
    worstP = Math.max(worstP, Math.hypot(got[0] - expected[0], got[1] - expected[1], got[2] - expected[2]));
    const expectedN = qrot(q, [v.normal[0] / s[0], v.normal[1] / s[1], v.normal[2] / s[2]]);
    unpackOct16(pool[(job.poolBase + b) * POOL_WORDS + POOL.normal], out);
    worstN = Math.max(worstN, angleDeg(out, expectedN));
  }
  // Four bones: the blend of the row matrices with the quantized weights, normal by cofactor, in double.
  const row = bones.image.data as Float32Array, base = slot * ROW_TEXELS * 4;
  for (let i = singles; i < vertexCount; i++) {
    const v = unpackBindVertex(u32, i, unpacked), M = new Array(16).fill(0);
    for (let k = 0; k < 4; k++) for (let e = 0; e < 16; e++) M[e] += row[base + v.joints[k] * 16 + e] * Math.round(v.weights[k] * 255) / 255;
    const [px, py, pz] = v.position;
    const expected = [0, 1, 2].map(r => M[r] * px + M[4 + r] * py + M[8 + r] * pz + M[12 + r]);
    const got = poolVec(pool, job.poolBase + i, cur);
    worstP = Math.max(worstP, Math.hypot(got[0] - expected[0], got[1] - expected[1], got[2] - expected[2]));
    const a = [M[0], M[1], M[2]], b = [M[4], M[5], M[6]], c = [M[8], M[9], M[10]];
    const cross = (u: number[], w: number[]) => [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const bc = cross(b, c), ca = cross(c, a), ab = cross(a, b), det = a[0] * bc[0] + a[1] * bc[1] + a[2] * bc[2];
    const n = v.normal, expectedN = [0, 1, 2].map(r => (bc[r] * n[0] + ca[r] * n[1] + ab[r] * n[2]) * Math.sign(det));
    unpackOct16(pool[(job.poolBase + i) * POOL_WORDS + POOL.normal], out);
    worstN = Math.max(worstN, angleDeg(out, expectedN));
  }
  assert.ok(worstP < 5e-5, `position error ${worstP} m`, 'expected true');
  assert.ok(worstN < 0.5, `normal error ${worstN} degrees`, 'expected true');
});

test('a collapsed blend falls back to the plain product, as cSkinNormal does', () => {
  const bones = bonesTexture(1);
  const d = bones.image.data as Float32Array;
  // Bone 0 squashes z to zero: det 0.
  d[0] = 1; d[5] = 1; d[10] = 0; d[15] = 1;
  const { u32, attribute } = createBindBuffer(1);
  packBindVertex(u32, 0, { position: [0, 0, 0], normal: unit(1, 1, 0), tangent: TX, joints: [0, 0, 0, 0], weights: [1, 0, 0, 0] });
  const skin = createComputeSkinning({ bones });
  const job = skin.acquire(0, skin.registerKind({ name: 'flat', vertexCount: 1, bind: attribute, morphTargets: 0 }))!;
  skin.runReference();
  const out = new Float32Array(3);
  unpackOct16((skin.pool.array as Uint32Array)[job.poolBase * POOL_WORDS + POOL.normal], out);
  assert.ok(angleDeg(out, unit(1, 1, 0)) < 0.01, 'expected true');
  assert.ok([...out].every(Number.isFinite), 'expected true');
});

// ---------------------------------------------------------------------------------------------------------------------
// ChimpFACS
// ---------------------------------------------------------------------------------------------------------------------

test('correctives and swelling are derived from the primaries with the 1.2 lines', () => {
  const rand = lcg(28);
  const bones = bonesTexture(1), data = bones.image.data as Float32Array;
  const f = Math.fround, clamp = (x: number) => Math.min(1, Math.max(0, x));
  for (let trial = 0; trial < 200; trial++) {
    const w = Array.from({ length: 28 }, () => f(rand()));
    w.forEach((x, i) => setFacs(bones, 0, i, x));
    const s = f(rand() * 1.2 - 0.1);
    data[ROW.P2 * 4 + 1] = s;
    for (let t = 0; t < 22; t++) assert.equal(targetWeight(data, 0, t), w[t]);
    const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`, 'expected true');
    near(targetWeight(data, 0, 22), w[22] * (1 - clamp(w[13] + w[14])));
    near(targetWeight(data, 0, 23), w[11] * clamp(w[22] + w[14]));
    near(targetWeight(data, 0, 24), 0.5 * (w[6] + w[7]) * w[14]);
    const sp = Math.max(data[ROW.P2 * 4 + 1], 0);
    near(targetWeight(data, 0, 25), sp <= 0.5 ? 2 * sp : 2 - 2 * sp);
    near(targetWeight(data, 0, 26), sp <= 0.5 ? 0 : 2 * sp - 1);
  }
  data[ROW.P2 * 4 + 1] = -0.4;
  assert.equal(targetWeight(data, 0, 25), 0, 'a tail tuft (negative P2.y) is not swelling');
});

test('face morphs: every target, its weight from the row, deltas from the 128-wide array textures', () => {
  const rand = lcg(7);
  const bones = bonesTexture(2);
  identityRow(bones, 1);
  const vertices = 300, morphed = 260, targets = 25;
  const { u32, attribute } = createBindBuffer(vertices);
  const { pos, nrm } = createMorphTextures(morphed, targets);
  assert.deepEqual([pos.image.width, pos.image.height, pos.image.depth], [128, 3, 25]);
  assert.equal(pos.type, T.HalfFloatType); assert.equal(nrm.type, T.ByteType, 'rgba8snorm');
  for (let v = 0; v < vertices; v++) {
    packBindVertex(u32, v, { position: [rand(), rand(), rand()], normal: unit(rand() - 0.5, rand() - 0.5, 1), tangent: TX, joints: [0, 0, 0, 0], weights: [1, 0, 0, 0], morphIndex: v < morphed ? v : NONE });
  }
  for (let t = 0; t < targets; t++) for (let i = 0; i < morphed; i++) {
    setMorphDelta(pos, nrm, t, i, (rand() - 0.5) * 0.01, (rand() - 0.5) * 0.01, (rand() - 0.5) * 0.01, (rand() - 0.5) * 0.4, (rand() - 0.5) * 0.4, (rand() - 0.5) * 0.4);
  }
  const w = Array.from({ length: 28 }, () => rand());
  w.forEach((x, i) => setFacs(bones, 1, i, x));
  const skin = createComputeSkinning({ bones });
  const job = skin.acquire(1, skin.registerKind({ name: 'face', vertexCount: vertices, bind: attribute, morphPos: pos, morphNrm: nrm, morphTargets: targets }))!;
  skin.runReference();
  const pool = skin.pool.array as Uint32Array, cur = skin.bank === 0 ? POOL.bankA : POOL.bankB;
  const data = bones.image.data as Float32Array, P = pos.image.data as Uint16Array, N = nrm.image.data as Int8Array;
  const unpacked = createUnpackedBindVertex(), out = new Float32Array(3);
  let worstP = 0, worstN = 0;
  for (let v = 0; v < vertices; v++) {
    const b = unpackBindVertex(u32, v, unpacked);
    const p = [...b.position], n = [...b.normal];
    if (v < morphed) {
      for (let t = 0; t < targets; t++) {
        const weight = targetWeight(data, ROW_TEXELS * 4, t);
        const o = ((t * pos.image.height + Math.floor(v / 128)) * 128 + (v % 128)) * 4;
        for (let c = 0; c < 3; c++) { p[c] += DataUtils.fromHalfFloat(P[o + c]) * weight; n[c] += Math.max(N[o + c] / 127, -1) * weight; }
      }
    }
    const got = poolVec(pool, job.poolBase + v, cur);
    worstP = Math.max(worstP, Math.hypot(got[0] - p[0], got[1] - p[1], got[2] - p[2]));
    unpackOct16(pool[(job.poolBase + v) * POOL_WORDS + POOL.normal], out);
    worstN = Math.max(worstN, angleDeg(out, n));
  }
  assert.ok(worstP < 5e-5, `morphed position error ${worstP}`, 'expected true');
  assert.ok(worstN < 0.5, `morphed normal error ${worstN}`, 'expected true');
  // The jaw-open corrective is live: lips apart and stretch at zero, jaw dropped.
  assert.ok(targetWeight(data, ROW_TEXELS * 4, 22) > 0 || w[13] + w[14] >= 1, 'expected true');
});

test('the female body part reads SWELL_MID and SWELL_PEAK from P2.y through morphFirst 25', () => {
  const bones = bonesTexture(1);
  identityRow(bones, 0);
  const { u32, attribute } = createBindBuffer(1);
  const { pos, nrm } = createMorphTextures(1, 2);
  packBindVertex(u32, 0, { position: [0, 0, 0], normal: NZ, tangent: TX, joints: [0, 0, 0, 0], weights: [1, 0, 0, 0], morphIndex: 0 });
  setMorphDelta(pos, nrm, 0, 0, 0.01, 0, 0, 0, 0, 0);    // SWELL_MID moves +x
  setMorphDelta(pos, nrm, 1, 0, 0, 0.02, 0, 0, 0, 0);    // SWELL_PEAK moves +y
  const skin = createComputeSkinning({ bones });
  const job = skin.acquire(0, skin.registerKind({ name: 'body', vertexCount: 1, bind: attribute, morphPos: pos, morphNrm: nrm, morphTargets: 2, morphFirst: 25 }))!;
  const data = bones.image.data as Float32Array;
  const at = (s: number) => {
    data[ROW.P2 * 4 + 1] = s; skin.runReference();
    return poolVec(skin.pool.array as Uint32Array, job.poolBase, skin.bank === 0 ? POOL.bankA : POOL.bankB);
  };
  const h = (x: number) => DataUtils.fromHalfFloat(DataUtils.toHalfFloat(x));
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`, 'expected true');
  let p = at(0.3); near(p[0], h(0.01) * Math.fround(0.6)); near(p[1], 0);
  p = at(0.8); near(p[0], h(0.01) * Math.fround(2 - 2 * Math.fround(0.8))); near(p[1], h(0.02) * Math.fround(2 * Math.fround(0.8) - 1));
  p = at(0); near(p[0], 0); near(p[1], 0);
  assert.throws(() => skin.registerKind({ name: 'too many', vertexCount: 1, bind: attribute, morphPos: pos, morphNrm: nrm, morphTargets: 3, morphFirst: 25 }), RangeError);
});

test('morph indices past the texture rows are ignored, never read', () => {
  const bones = bonesTexture(1);
  identityRow(bones, 0);
  const { u32, attribute } = createBindBuffer(1);
  const { pos, nrm } = createMorphTextures(1, 1);
  packBindVertex(u32, 0, { position: [0.5, 0, 0], normal: NZ, tangent: TX, joints: [0, 0, 0, 0], weights: [1, 0, 0, 0], morphIndex: 128 * 5 });
  setFacs(bones, 0, 0, 1);
  const skin = createComputeSkinning({ bones });
  const job = skin.acquire(0, skin.registerKind({ name: 'bad', vertexCount: 1, bind: attribute, morphPos: pos, morphNrm: nrm, morphTargets: 1 }))!;
  skin.runReference();
  assert.deepEqual(poolVec(skin.pool.array as Uint32Array, job.poolBase, skin.bank === 0 ? POOL.bankA : POOL.bankB), [0.5, 0, 0]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Banks, FRESH and the pool
// ---------------------------------------------------------------------------------------------------------------------

test('FRESH: a new job writes both banks (zero first-frame motion); later frames keep the previous bank', () => {
  const bones = bonesTexture(1);
  identityRow(bones, 0);
  const { u32, attribute } = createBindBuffer(4);
  for (let v = 0; v < 4; v++) packBindVertex(u32, v, { position: [v, 1, 0], normal: NZ, tangent: TX, joints: [0, 0, 0, 0], weights: [1, 0, 0, 0] });
  const skin = createComputeSkinning({ bones });
  const job = skin.acquire(0, skin.registerKind({ name: 'fresh', vertexCount: 4, bind: attribute, morphTargets: 0 }))!;
  assert.equal(job.fresh, true);
  const pool = skin.pool.array as Uint32Array;
  skin.runReference();
  assert.equal(job.fresh, false, 'FRESH lasts one frame');
  const bank1 = skin.bank;
  for (let v = 0; v < 4; v++) assert.deepEqual(poolVec(pool, job.poolBase + v, POOL.bankA), poolVec(pool, job.poolBase + v, POOL.bankB), 'no streak');
  // Move the root bone 0.1 m along x.
  (bones.image.data as Float32Array)[12] = 0.1;
  skin.runReference();
  assert.notEqual(skin.bank, bank1, 'banks rotate every run');
  const cur = skin.bank === 0 ? POOL.bankA : POOL.bankB, prev = skin.bank === 0 ? POOL.bankB : POOL.bankA;
  for (let v = 0; v < 4; v++) {
    assert.deepEqual(poolVec(pool, job.poolBase + v, prev), [v, 1, 0], 'previous is last frame\'s current, exactly');
    assert.deepEqual(poolVec(pool, job.poolBase + v, cur), [Math.fround(v + 0.1), 1, 0]);
  }
});

test('allocation: hero, portrait, 8 LOD0 and LOD1 until full; overflow returns null; offsets stay stable', () => {
  const bones = bonesTexture(16);
  const skin = createComputeSkinning({ bones });
  assert.equal(skin.capacity, SKIN_CAPACITY);
  const kind = (name: string, vertexCount: number) => skin.registerKind({ name, vertexCount, bind: createBindBuffer(vertexCount).attribute, morphTargets: 0 });
  const hero = kind('hero', 28_000), portrait = kind('portrait', 6_000), lod0 = kind('lod0', 8_000), lod1 = kind('lod1', 4_000);
  const a = skin.acquire(0, hero)!, b = skin.acquire(0, portrait)!;
  const zeros = Array.from({ length: 8 }, (_, i) => skin.acquire(i + 1, lod0)!);
  assert.ok(a && b && zeros.every(Boolean), 'expected true');
  assert.equal(a.poolBase, 0); assert.equal(b.poolBase, 28_000); assert.equal(zeros[7].poolBase, 34_000 + 7 * 8_000);
  const ones = [];
  for (let i = 0; i < 8; i++) ones.push(skin.acquire(9 + (i % 7), lod1)!);
  assert.ok(ones.every(Boolean), 'expected true');
  assert.equal(skin.largestFree(), SKIN_CAPACITY - 130_000);
  assert.equal(skin.acquire(15, lod1), null, 'the pool is full: vertex-stage skinning');
  const freed = zeros[3].poolBase;
  skin.release(zeros[3]);
  const again = skin.acquire(15, lod1)!;
  assert.equal(again.poolBase, freed, 'first fit reuses the freed range');
  assert.equal(zeros[4].poolBase, 34_000 + 4 * 8_000, 'live jobs never move');
  // Release neighbours: the ranges merge and a hero fits again.
  skin.release(a); skin.release(b);
  assert.equal(skin.largestFree() >= 34_000, true);
  assert.equal(skin.acquire(0, hero)!.poolBase, 0);
  skin.release(again); skin.release(again);   // a second release is a no-op
  assert.equal(skin.acquire(15, lod1)!.poolBase, 28_000, 'first fit: the lowest range that holds it (what the hero left)');
  assert.equal(skin.acquire(14, lod0)!.poolBase, freed, 'the merged 8,000 at the freed LOD0 range');
});

test('job records: at most MAX_SKIN_JOBS live jobs; one dispatch per kind over its jobs', () => {
  const bones = bonesTexture(1);
  const skin = createComputeSkinning({ bones });
  const k = skin.registerKind({ name: 'tiny', vertexCount: 1, bind: createBindBuffer(1).attribute, morphTargets: 0 });
  const jobs = [];
  for (let i = 0; i < MAX_SKIN_JOBS; i++) jobs.push(skin.acquire(0, k));
  assert.ok(jobs.every(Boolean), 'expected true');
  assert.equal(skin.acquire(0, k), null);
  const calls: Array<[string, number]> = [];
  const gpu = { compute: (node: T.ComputeNode) => { calls.push([node.name, node.count as number]); } } as unknown as T.WebGPURenderer;
  skin.run(gpu);
  assert.deepEqual(calls, [['skin:tiny', MAX_SKIN_JOBS]]);
  const words = skin.jobs.array as Uint32Array;
  assert.equal(words[6] & 1, 1, 'FRESH in the first run');
  assert.equal(skin.jobs.version > 0, true, 'job records uploaded');
  calls.length = 0;
  skin.run(gpu);
  assert.equal(words[6] & 1, 0, 'not in the second');
});

test('ledger: the pool reserves 5,242,880 B before it exists; a refusal leaves capacity 0 and every acquire null', () => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const skin = createComputeSkinning({ bones: bonesTexture(1), ledger });
  assert.equal(ledger.rows().get(POOL_LEDGER_ROW), 5_242_880);
  assert.equal(ledger.usedBy('char'), 5_242_880);
  assert.equal(skin.poolBytes, 5_242_880);
  skin.dispose();
  assert.equal(ledger.rows().has(POOL_LEDGER_ROW), false);

  const small = createGpuLedger(1_000_000);
  const shortfalls: number[] = [];
  small.onShortfall((_, bytes) => shortfalls.push(bytes));
  const starved = createComputeSkinning({ bones: bonesTexture(1), ledger: small });
  assert.deepEqual(shortfalls, [5_242_880]);
  assert.equal(starved.capacity, 0);
  const k = starved.registerKind({ name: 'hero', vertexCount: 10, bind: createBindBuffer(10).attribute, morphTargets: 0 });
  assert.equal(starved.acquire(0, k), null);
});

// ---------------------------------------------------------------------------------------------------------------------
// WGSL from the r186 node builder
// ---------------------------------------------------------------------------------------------------------------------

test('WGSL: the compute kernel binds 0 samplers; bones and morph deltas are load-only', () => {
  const bones = bonesTexture(2);
  const skin = createComputeSkinning({ bones });
  const { pos, nrm } = createMorphTextures(300, 25);
  const face = skin.registerKind({ name: 'face', vertexCount: 300, bind: createBindBuffer(300).attribute, morphPos: pos, morphNrm: nrm, morphTargets: 25 });
  const body = skin.registerKind({ name: 'body', vertexCount: 900, bind: createBindBuffer(900).attribute, morphTargets: 0 });
  for (const [k, textures] of [[face, 3], [body, 1]] as const) {
    const { code, bindings } = buildCompute(skin.kernel(k));
    assert.match(code, /@compute @workgroup_size\( 64, 1, 1 \)/);
    assert.equal(samplers(code), 0, 'no sampler binding');
    assert.equal(bindings.filter(b => b === 'NodeSampler').length, 0);
    assert.equal(sampled(code), textures);
    assert.ok(sampled(code) <= 16, 'expected true');
    assert.equal(storageBuffers(code), 3, 'bind, jobs, pool');
    assert.doesNotMatch(code, /textureSample/);
  }
  const { code } = buildCompute(skin.kernel(face));
  assert.match(code, /texture_2d_array<f32>/);
  assert.match(code, /skinTargetWeight/);
  assert.ok(code.includes(`vec2i(i32(${ROW.F0}u + i / 4u), slot)`), 'FACS weights from F0 of the row');
  assert.match(code, /cross\(b, c\)/, 'cofactor normal');
});

test('WGSL: the vertex-stage accessors read the pool with 0 samplers', () => {
  const skin = createComputeSkinning({ bones: bonesTexture(1) });
  const base = uint(28_000);
  const material = new T.MeshBasicNodeMaterial();
  material.positionNode = skin.position(base).add(skin.previousPosition(base).mul(0)).add(skin.normal(base).mul(0)).add(skin.tangent(base).xyz.mul(0)).add(positionLocal.mul(0));
  const { code, bindings } = buildVertex(material);
  assert.match(code, /@vertex/);
  assert.match(code, /vertex_index/);
  assert.equal(samplers(code), 0);
  assert.equal(bindings.filter(b => b === 'NodeSampler').length, 0);
  assert.match(code, /var<storage, read>/, 'the pool is read-only in the vertex stage');
  assert.match(code, /skinUnpackNormal/); assert.match(code, /skinUnpackTangent/);
});
