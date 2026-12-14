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
  ANCHORS_BYTES, ANCHORS_LEDGER_ROW, ANCHOR_FLOATS, BIND_STRIDE_BYTES, BIND_WORDS, JOBS_BYTES, JOBS_LEDGER_ROW, JOB_STRIDE_BYTES,
  MAX_SKIN_JOBS, MORPH_TARGETS, MORPH_TARGET_COUNT, MORPH_WIDTH, NONE, POOL, POOL_BYTES,
  POOL_LEDGER_ROW, POOL_STRIDE_BYTES, POOL_WORDS, SKIN_CAPACITY, SKIN_PRIORITY, bitsFloat, createBindBuffer, createComputeSkinning,
  type ComputeSkinningRuntime, type SkinJob,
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
const bankOf = (skin: ComputeSkinningRuntime, previous = false) => (skin.bank === 0) !== previous ? POOL.bankA : POOL.bankB;
/** Field position of a pool vertex: the job's anchor (double) plus the local position the pool stores. */
function fieldVec(skin: ComputeSkinningRuntime, job: SkinJob, vertex: number, previous = false) {
  const a = new Float64Array(6), o = previous ? 3 : 0;
  skin.jobAnchor(job, a);
  return poolVec(skin.pool.array as Uint32Array, vertex, bankOf(skin, previous)).map((x, k) => x + a[o + k]);
}
const dist = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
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
  const pool = skin.pool.array as Uint32Array;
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
    const got = fieldVec(skin, job, job.poolBase + b);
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
    const got = fieldVec(skin, job, job.poolBase + i);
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
// Field coordinates: the local anchor (GD-5 at 3,200 m, where one f32 step is 0.244 mm)
// ---------------------------------------------------------------------------------------------------------------------

const FIELD = [1600.25, 0.2, 3200.75] as const;
/** Astra's fixtures: packed weight bytes and the floats that produce them. */
const WEIGHT_FIXTURES: ReadonlyArray<readonly [number, number, number, number]> = [[26, 51, 77, 101], [1, 254, 0, 0], [63, 64, 64, 64], [255, 0, 0, 0]];
const FIXTURE_FLOATS = [[0.1, 0.2, 0.3, 0.4], [1 / 255, 254 / 255, 0, 0], [63 / 255, 64 / 255, 64 / 255, 64 / 255], [1, 0, 0, 0]];
/** Bone b of `slot`: rotation about y by `yaw`, translation t (column-major, as the row stores it). */
function setBone(bones: T.DataTexture, slot: number, b: number, yaw: number, t: ArrayLike<number>) {
  const d = bones.image.data as Float32Array, o = slot * ROW_TEXELS * 4 + b * 16, c = Math.cos(yaw), s = Math.sin(yaw);
  d.fill(0, o, o + 16);
  d[o] = c; d[o + 2] = -s; d[o + 5] = 1; d[o + 8] = s; d[o + 10] = c; d[o + 15] = 1;
  d[o + 12] = t[0]; d[o + 13] = t[1]; d[o + 14] = t[2];
}
/** Stationary camera 1.6 m in front of the anchor looking down -z, 60 degree vertical field, 2880 x 1800. */
function pixel(p: ArrayLike<number>, eye: ArrayLike<number>) {
  const f = 1 / Math.tan(Math.PI / 6), x = p[0] - eye[0], y = p[1] - eye[1], z = p[2] - eye[2];
  return [(f * (1800 / 2880) * x / -z + 1) * 1440, (f * y / -z + 1) * 900];
}
/** The fixture vertex skinned on the CPU at FIELD over two frames, yaw 0 then 0.1 rad (6 rad/s at 60 Hz). */
function twoFrames(weights: readonly number[], at: ArrayLike<number> = FIELD) {
  const bones = bonesTexture(1);
  for (let b = 0; b < BONE_COUNT; b++) setBone(bones, 0, b, 0, at);
  const { u32, attribute } = createBindBuffer(1);
  packBindVertex(u32, 0, { position: [0.125, 0.2, -0.25], normal: NZ, tangent: TX, joints: [0, 1, 2, 3], weights });
  const skin = createComputeSkinning({ bones });
  const job = skin.acquire(0, skin.registerKind({ name: 'fixture', vertexCount: 1, bind: attribute, morphTargets: 0 }))!;
  skin.runReference();
  const first = fieldVec(skin, job, job.poolBase);
  for (let b = 0; b < 4; b++) setBone(bones, 0, b, 0.1, at);
  skin.runReference();
  return { skin, job, u32, bones, first, now: fieldVec(skin, job, job.poolBase), last: fieldVec(skin, job, job.poolBase, true) };
}

test('GD-5 at the field coordinate: Astra\'s weight fixtures within 0.05 mm, and 6 rad/s motion within 0.1 px', () => {
  const unpacked = createUnpackedBindVertex();
  const v = [0.125, 0.2, -0.25], eye = [FIELD[0], FIELD[1], FIELD[2] + 1.6];
  for (let i = 0; i < WEIGHT_FIXTURES.length; i++) {
    const { u32, first, now, last } = twoFrames(FIXTURE_FLOATS[i]);
    const bytes = [...unpackBindVertex(u32, 0, unpacked).weights].map(w => Math.round(w * 255));
    assert.deepEqual(bytes, WEIGHT_FIXTURES[i], 'the stored bytes are the fixture');
    // Every bone carries the same f32 translation, so the double truth is that translation plus the rotated vertex.
    const t = FIELD.map(Math.fround), c = Math.cos(0.1), s = Math.sin(0.1);
    const truth0 = v.map((x, k) => x + t[k]), truth1 = [c * v[0] + s * v[2] + t[0], v[1] + t[1], -s * v[0] + c * v[2] + t[2]];
    assert.ok(dist(first, truth0) < 5e-5, `${WEIGHT_FIXTURES[i]}: ${dist(first, truth0)} m`, 'expected true');
    assert.ok(dist(now, truth1) < 5e-5, `${WEIGHT_FIXTURES[i]}: ${dist(now, truth1)} m`, 'expected true');
    assert.deepEqual(last, first, 'the previous bank is last frame\'s position, exactly');
    const [mx, my] = pixel(now, eye).map((p, k) => p - pixel(last, eye)[k]);
    const [tx, ty] = pixel(truth1, eye).map((p, k) => p - pixel(truth0, eye)[k]);
    assert.ok(Math.hypot(mx - tx, my - ty) < 0.1, `${WEIGHT_FIXTURES[i]}: motion error ${Math.hypot(mx - tx, my - ty)} px`, 'expected true');
  }
});

test('GD-5 at the field coordinate: a full rig matches the row blend in double within 0.05 mm', () => {
  const rand = lcg(0xF1E1D);
  const pose = createPose(), m = createMorph(), fk = createFK();
  for (let i = 0; i < BONE_COUNT * 3; i++) pose.v[i] = (rand() - 0.5) * 1.2;
  pose.v[PI.root] = 0.02; pose.v[PI.root + 1] = 0.62; pose.v[PI.root + 2] = -0.01;
  m.size = 1.37;
  solveFK(pose, m, fk);
  const bones = bonesTexture(1);
  writeSkin(fk, m, new Float32Array([0, Math.sin(0.35), 0, Math.cos(0.35)]), FIELD[0], FIELD[1], FIELD[2], 0.04, bones.image.data as Float32Array, 0, pose);
  const n = 512, { u32, attribute } = createBindBuffer(n);
  for (let i = 0; i < n; i++) {
    const joints = [0, 1, 2, 3].map(() => Math.floor(rand() * BONE_COUNT));
    packBindVertex(u32, i, { position: [(rand() - 0.5) * 0.5, rand() * 1.2, (rand() - 0.5) * 0.3], normal: unit(rand() - 0.5, rand() - 0.5, rand() - 0.5), tangent: TX, joints, weights: [rand(), rand(), rand(), rand() * 0.2] });
  }
  const skin = createComputeSkinning({ bones });
  const job = skin.acquire(0, skin.registerKind({ name: 'field', vertexCount: n, bind: attribute, morphTargets: 0 }))!;
  skin.runReference();
  const row = bones.image.data as Float32Array, unpacked = createUnpackedBindVertex();
  let worst = 0;
  for (let i = 0; i < n; i++) {
    const v = unpackBindVertex(u32, i, unpacked), M = new Array(16).fill(0);
    for (let k = 0; k < 4; k++) for (let e = 0; e < 16; e++) M[e] += row[v.joints[k] * 16 + e] * Math.round(v.weights[k] * 255) / 255;
    const [px, py, pz] = v.position;
    worst = Math.max(worst, dist(fieldVec(skin, job, job.poolBase + i), [0, 1, 2].map(r => M[r] * px + M[4 + r] * py + M[8 + r] * pz + M[12 + r])));
  }
  assert.ok(worst < 5e-5, `field position error ${worst} m`, 'expected true');
  const local = poolVec(skin.pool.array as Uint32Array, job.poolBase, bankOf(skin));
  assert.ok(Math.hypot(local[0], local[1], local[2]) < 3, 'the pool holds local positions, not field ones');
});

test('anchors: records hold the f32 anchor and both view-relative anchors; a window transition keeps motion exact', () => {
  // Window origins as the field recentre picks them (50 m steps near the actor), so view-relative values stay small.
  const W0 = [1550, 0, 3250], W1 = [1600, 0, 3200];
  const { skin, job, now, last } = twoFrames(FIXTURE_FLOATS[2]);
  const a = new Float64Array(6);
  skin.jobAnchor(job, a);
  assert.deepEqual([...a], [...FIELD.map(Math.fround), ...FIELD.map(Math.fround)], 'the anchor did not move');
  // Recentre the window between frames: last frame was drawn relative to W0, this one relative to W1.
  skin.setView(W1, W0);
  skin.runReference();
  const rec = (skin.anchors.array as Float32Array).subarray(job.index * ANCHOR_FLOATS, (job.index + 1) * ANCHOR_FLOATS);
  assert.deepEqual([...rec.subarray(0, 3)], FIELD.map(Math.fround));
  assert.deepEqual([...rec.subarray(4, 7)], FIELD.map((x, k) => Math.fround(Math.fround(x) - W1[k])), 'formed in double, then rounded');
  assert.deepEqual([...rec.subarray(8, 11)], FIELD.map((x, k) => Math.fround(Math.fround(x) - W0[k])));
  // What the vertex stage forms: relative anchor plus local position. Same pose both frames now, so zero world motion.
  const pool = skin.pool.array as Uint32Array;
  const viewNow = poolVec(pool, job.poolBase, bankOf(skin)).map((x, k) => Math.fround(x + rec[4 + k]));
  const viewLast = poolVec(pool, job.poolBase, bankOf(skin, true)).map((x, k) => Math.fround(x + rec[8 + k]));
  const worldNow = viewNow.map((x, k) => x + W1[k]), worldLast = viewLast.map((x, k) => x + W0[k]);
  assert.ok(dist(worldNow, now) < 5e-5 && dist(worldLast, now) < 5e-5, 'expected true');
  assert.ok(dist(worldNow, worldLast) < 1e-5, `stationary actor moved ${dist(worldNow, worldLast)} m across the window`, 'expected true');
  assert.ok(dist(last, now) > 0.01, 'the earlier frame did move');
});

test('anchors: a cut or teleport writes both anchors and both banks (zero motion)', () => {
  const MAP = [73.8, 0.32, -64.25];
  const { skin, job, bones } = twoFrames(FIXTURE_FLOATS[0], MAP);
  // Teleport the actor from the compressed map to the field, with a cut.
  for (let b = 0; b < BONE_COUNT; b++) setBone(bones, 0, b, 0.1, FIELD);
  const a = new Float64Array(6);
  skin.cut();
  assert.equal(job.fresh, true);
  skin.runReference();
  skin.jobAnchor(job, a);
  assert.deepEqual([...a.subarray(0, 3)], FIELD.map(Math.fround));
  assert.deepEqual([...a.subarray(3, 6)], FIELD.map(Math.fround), 'previous anchor = current after a cut');
  assert.deepEqual(fieldVec(skin, job, job.poolBase, true), fieldVec(skin, job, job.poolBase), 'no streak');
});

test('malformed morph pairs are rejected at registration; well-formed ones register', () => {
  const skin = createComputeSkinning({ bones: bonesTexture(1) });
  const bind = createBindBuffer(256).attribute;
  const ok = createMorphTextures(256, 2), short = createMorphTextures(128, 2), shallow = createMorphTextures(256, 1);
  const kind = (morphPos: T.DataArrayTexture | undefined, morphNrm: T.DataArrayTexture | undefined, morphTargets: number, morphFirst?: number) =>
    () => skin.registerKind({ name: 'm', vertexCount: 256, bind, morphPos, morphNrm, morphTargets, morphFirst });
  assert.doesNotThrow(kind(ok.pos, ok.nrm, 2), 'control');
  assert.doesNotThrow(kind(ok.pos, ok.nrm, 1, 26), 'control: the last target');
  assert.doesNotThrow(kind(undefined, undefined, 0), 'control: no morphs');
  assert.doesNotThrow(kind(undefined, undefined, 0, MORPH_TARGET_COUNT), 'control: the empty range at the end');
  assert.throws(kind(undefined, undefined, 0, MORPH_TARGET_COUNT + 1), /exceed/);
  assert.throws(kind(ok.pos, ok.nrm, 0, MORPH_TARGET_COUNT + 1), /exceed/);
  assert.throws(kind(undefined, undefined, 0, 28), /exceed/, 'morphFirst 28, no targets, no textures');
  assert.throws(kind(ok.pos, short.nrm, 2), /differ/, '128x2x2 vs 128x1x2');
  assert.throws(kind(ok.pos, shallow.nrm, 1), /differ/, '128x2x2 vs 128x2x1');
  assert.throws(kind(ok.pos, undefined, 0), /pair/);
  assert.throws(kind(undefined, undefined, 1), /without morph textures/);
  assert.throws(kind(ok.pos, ok.nrm, 1.5), /not a count/);
  assert.throws(kind(ok.pos, ok.nrm, -1), /not a count/);
  assert.throws(kind(ok.pos, ok.nrm, 1, 0.5), /not a target index/);
  assert.throws(kind(ok.pos, ok.nrm, 3), /layers/);
  assert.throws(kind(ok.pos, ok.nrm, 2, 26), /exceed/);
  const narrow = (type: T.TextureDataType, data: Uint16Array | Int8Array) => {
    const t = new T.DataArrayTexture(data, 64, 4, 2); t.format = T.RGBAFormat; t.type = type; return t;
  };
  assert.throws(kind(narrow(T.HalfFloatType, new Uint16Array(64 * 4 * 2 * 4)), narrow(T.ByteType, new Int8Array(64 * 4 * 2 * 4)), 2), /wide/);
  assert.throws(kind(ok.nrm, ok.pos, 2), /rgba16float/);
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
    // The root bone carries the anchor: the local position stays put and the anchor moves.
    assert.deepEqual(poolVec(pool, job.poolBase + v, cur), [v, 1, 0]);
    assert.ok(dist(fieldVec(skin, job, job.poolBase + v), [v + 0.1, 1, 0]) < 1e-7, 'expected true');
    assert.deepEqual(fieldVec(skin, job, job.poolBase + v, true), [v, 1, 0]);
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
  assert.deepEqual([words[7], words[8 + 7], words[(MAX_SKIN_JOBS - 1) * 8 + 7]], [0, 1, MAX_SKIN_JOBS - 1], 'each job names its anchor record');
  assert.equal(skin.anchors.version > 0, true, 'anchor records uploaded');
  assert.equal(skin.jobs.version > 0, true, 'job records uploaded');
  calls.length = 0;
  skin.run(gpu);
  assert.equal(words[6] & 1, 0, 'not in the second');
});

test('ledger: pool 5,242,880 B, jobs 2,048 B and anchors 3,072 B reserved before they exist; a refusal leaves capacity 0', () => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const skin = createComputeSkinning({ bones: bonesTexture(1), ledger });
  assert.equal(ledger.rows().get(POOL_LEDGER_ROW), 5_242_880);
  assert.equal(ledger.rows().get(JOBS_LEDGER_ROW), 2_048);
  assert.equal(ledger.rows().get(ANCHORS_LEDGER_ROW), 3_072);
  assert.equal(JOBS_BYTES, (skin.jobs.array as Uint32Array).byteLength);
  assert.equal(ANCHORS_BYTES, (skin.anchors.array as Float32Array).byteLength);
  assert.equal(ledger.usedBy('char'), 5_242_880 + 2_048 + 3_072);
  assert.equal(skin.poolBytes, 5_242_880);
  skin.dispose();
  for (const row of [POOL_LEDGER_ROW, JOBS_LEDGER_ROW, ANCHORS_LEDGER_ROW]) assert.equal(ledger.rows().has(row), false);
  assert.equal(ledger.used(), 0, 'nothing submitted: the rows return at once');

  const small = createGpuLedger(1_000_000);
  const shortfalls: number[] = [];
  small.onShortfall((_, bytes) => shortfalls.push(bytes));
  const starved = createComputeSkinning({ bones: bonesTexture(1), ledger: small });
  assert.deepEqual(shortfalls, [5_242_880]);
  assert.equal(starved.capacity, 0);
  const k = starved.registerKind({ name: 'hero', vertexCount: 10, bind: createBindBuffer(10).attribute, morphTargets: 0 });
  assert.equal(starved.acquire(0, k), null);
  assert.equal(small.used(), 0, 'a partial grant is handed back');

  // The jobs row refused after the pool fit: the pool row is returned too.
  const tight = createGpuLedger(5_242_880 + 1_000);
  const partial = createComputeSkinning({ bones: bonesTexture(1), ledger: tight });
  assert.equal(partial.capacity, 0);
  assert.equal(tight.used(), 0);
});

test('dispose: kernels, pool, job and anchor buffers freed; bind buffers, bones and morph maps left to their owners', () => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const bones = bonesTexture(1);
  identityRow(bones, 0);
  const skin = createComputeSkinning({ bones, ledger });
  const bind = createBindBuffer(4).attribute;
  const { pos, nrm } = createMorphTextures(4, 1);
  const k = skin.registerKind({ name: 'd', vertexCount: 4, bind, morphPos: pos, morphNrm: nrm, morphTargets: 1 });
  skin.acquire(0, k);
  const freed: unknown[] = [], disposedNodes: string[] = [];
  const gpu = { compute() {}, _attributes: { delete: (a: unknown) => { freed.push(a); } } } as unknown as T.WebGPURenderer;
  skin.kernel(k).addEventListener('dispose', () => disposedNodes.push('skin:d'));
  let textureDisposed = false;
  pos.addEventListener('dispose', () => { textureDisposed = true; });
  skin.run(gpu);
  ledger.submit(1);
  skin.dispose();
  assert.deepEqual(disposedNodes, ['skin:d']);
  assert.deepEqual(freed, [skin.pool, skin.jobs, skin.anchors]);
  assert.equal(freed.includes(bind), false);
  assert.equal(textureDisposed, false, 'the morph maps belong to the asset');
  assert.equal(ledger.used(), 5_242_880 + 2_048 + 3_072, 'rows wait for frame 1 to retire');
  ledger.retire(1);
  assert.equal(ledger.used(), 0);
  assert.equal(skin.acquire(0, k), null);
  assert.throws(() => skin.registerKind({ name: 'late', vertexCount: 1, bind, morphTargets: 0 }), /disposed/);
  skin.dispose();   // twice is a no-op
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
    assert.equal(storageBuffers(code), 4, 'bind, jobs, anchors, pool');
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
  const index = uint(3);
  material.positionNode = skin.viewPosition(base, index).add(skin.previousViewPosition(base, index).mul(0)).add(skin.position(base).mul(0))
    .add(skin.previousPosition(base).mul(0)).add(skin.normal(base).mul(0)).add(skin.tangent(base).xyz.mul(0)).add(positionLocal.mul(0));
  const { code, bindings } = buildVertex(material);
  assert.match(code, /@vertex/);
  assert.match(code, /vertex_index/);
  assert.equal(samplers(code), 0);
  assert.equal(bindings.filter(b => b === 'NodeSampler').length, 0);
  assert.match(code, /var<storage, read>/, 'the pool is read-only in the vertex stage');
  assert.match(code, /skinUnpackNormal/); assert.match(code, /skinUnpackTangent/);
});

// ---------------------------------------------------------------------------------------------------------------------
// Chrome Metal (opt-in: C4BC_WEBGPU=1). Compiles the real kernels and reads back a few dispatches; no timing loops.
// ---------------------------------------------------------------------------------------------------------------------

interface ChromePage { shaders: number; compileErrors: string[]; samplerBindings: number; validation: string[]; fatal?: string }
/**
 * Bundles `entry` (a module that sets window.__result) with vite into a temporary directory, serves it on 127.0.0.1
 * (WebGPU needs a secure context) and runs it in the installed Chrome on Metal. Shader modules are counted in the page.
 */
async function inChrome<R extends ChromePage>(t: { after(fn: () => unknown): void; diagnostic(s: string): void }, entry: string): Promise<R> {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync } = await import('node:fs');
  const { join, extname, resolve } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const http = await import('node:http');
  const { build } = await import('vite');
  const dir = mkdtempSync(join(tmpdir(), 'c4bc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const three = realpathSync(resolve('node_modules/three/build'));
  const probe = `
const modules: Array<{ code: string; module: GPUShaderModule }> = [];
const create = GPUDevice.prototype.createShaderModule;
GPUDevice.prototype.createShaderModule = function (this: GPUDevice, d: GPUShaderModuleDescriptor) {
  const module = create.call(this, d); modules.push({ code: d.code, module }); return module;
};
export const validation: string[] = [];
export function watch(device: GPUDevice) { device.addEventListener('uncapturederror', e => validation.push((e as GPUUncapturedErrorEvent).error.message)); }
export async function shaderReport() {
  const compileErrors: string[] = [];
  for (const m of modules) for (const msg of (await m.module.getCompilationInfo()).messages) if (msg.type === 'error') compileErrors.push(msg.message);
  return { shaders: modules.length, compileErrors, samplerBindings: modules.reduce((n, m) => n + (m.code.match(/:\\s*sampler(_comparison)?\\s*;/g) ?? []).length, 0), validation };
}`;
  writeFileSync(join(dir, 'probe.ts'), probe);
  writeFileSync(join(dir, 'entry.ts'), `import './probe.ts';\n${entry}`);
  writeFileSync(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><script type="module" src="./entry.ts"></script>');
  await build({
    configFile: false, root: dir, logLevel: 'error', cacheDir: join(dir, '.vite'),
    resolve: { alias: [
      { find: /^three\/(webgpu|tsl)$/, replacement: `${three}/three.$1.js` },
      { find: /^three$/, replacement: `${three}/three.module.js` },
    ] },
    build: { outDir: join(dir, 'dist'), emptyOutDir: true, target: 'es2022', minify: false, reportCompressedSize: false },
  });
  const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript' };
  const server = http.createServer((req, res) => {
    const path = join(dir, 'dist', (req.url ?? '/') === '/' ? 'index.html' : (req.url ?? '').split('?')[0]);
    let body: Buffer;
    try { body = readFileSync(path); } catch { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }); res.end(body);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  // Chrome holds keep-alive sockets open, so close them rather than wait for them.
  t.after(() => { server.closeAllConnections(); server.close(); });
  const helper = '../scripts/lib/playwright.mjs';
  const { chromium } = await import(helper);
  const browser = await chromium.launch({ headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu'] });
  t.after(() => browser.close());
  t.diagnostic(`Chrome ${browser.version()}`);
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (e: Error) => pageErrors.push(e.message));
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  await page.waitForFunction('window.__result !== undefined', null, { timeout: 60000 });
  const result = await page.evaluate('window.__result') as R;
  assert.equal(result.fatal, undefined, result.fatal ?? "page failed");
  assert.deepEqual(pageErrors, []);
  return result;
}

interface SkinPage extends ChromePage {
  gpu: number[]; cpu: number[]; bank: number; bases: number[]; counts: number[]; anchors: number[][];
}
if (process.env.C4BC_WEBGPU === '1') test('Chrome Metal: kernels compile with 0 samplers; field-coordinate GPU banks match the reference (GD-5)', { timeout: 180000 }, async t => {
  const root = process.cwd();
  const r = await inChrome<SkinPage>(t, `
import * as T from 'three/webgpu';
import { watch, shaderReport } from './probe.ts';
import { createComputeSkinning, createBindBuffer, packBindVertex, createMorphTextures, setMorphDelta, type SkinJobRuntime } from '${root}/src/render/webgpu/compute-skinning.ts';
import { B, BONE_COUNT, PI, ROW, ROW_TEXELS, createFK, createMorph, createPose, solveFK, writeSkin } from '${root}/src/render/creatures/rig.ts';
const FIELD = ${JSON.stringify(FIELD)}, FIXTURES = ${JSON.stringify(FIXTURE_FLOATS)};
function lcg(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function setBone(d: Float32Array, b: number, yaw: number) {
  const o = b * 16, c = Math.cos(yaw), s = Math.sin(yaw);
  d.fill(0, o, o + 16); d[o] = c; d[o + 2] = -s; d[o + 5] = 1; d[o + 8] = s; d[o + 10] = c; d[o + 15] = 1;
  d[o + 12] = FIELD[0]; d[o + 13] = FIELD[1]; d[o + 14] = FIELD[2];
}
async function main() {
  const renderer = new T.WebGPURenderer();
  await renderer.init();
  watch((renderer.backend as unknown as { device: GPUDevice }).device);
  const rand = lcg(0xC4BC);
  const bones = new T.DataTexture(new Float32Array(ROW_TEXELS * 4 * 2), ROW_TEXELS, 2, T.RGBAFormat, T.FloatType);
  const data = bones.image.data as Float32Array;
  // Slot 0: Astra's four weight fixtures. Slot 1: a full rig at the field coordinate with a morphed face.
  const fixture = createBindBuffer(4);
  FIXTURES.forEach((w: number[], i: number) => packBindVertex(fixture.u32, i, { position: [0.125, 0.2, -0.25], normal: [0, 0, 1], tangent: [1, 0, 0, 1], joints: [0, 1, 2, 3], weights: w }));
  const n = 512, body = createBindBuffer(n);
  for (let i = 0; i < n; i++) {
    const joints = [0, 1, 2, 3].map(() => Math.floor(rand() * BONE_COUNT));
    const nx = rand() - 0.5, ny = rand() - 0.5, nz = rand() - 0.5, l = Math.hypot(nx, ny, nz);
    packBindVertex(body.u32, i, { position: [(rand() - 0.5) * 0.5, rand() * 1.2, (rand() - 0.5) * 0.3], normal: [nx / l, ny / l, nz / l], tangent: [ny / l, -nx / l, 0, 1], joints, weights: [rand(), rand(), rand(), rand() * 0.2] });
  }
  const faceN = 256, face = createBindBuffer(faceN), { pos, nrm } = createMorphTextures(faceN, 25);
  for (let i = 0; i < faceN; i++) packBindVertex(face.u32, i, { position: [rand() * 0.1, 1.1 + rand() * 0.1, 0.1], normal: [0, 0, 1], tangent: [1, 0, 0, 1], joints: [B.head, 0, 0, 0], weights: [1, 0, 0, 0], morphIndex: i });
  for (let tg = 0; tg < 25; tg++) for (let i = 0; i < faceN; i++) setMorphDelta(pos, nrm, tg, i, (rand() - 0.5) * 0.01, (rand() - 0.5) * 0.01, (rand() - 0.5) * 0.01, (rand() - 0.5) * 0.4, (rand() - 0.5) * 0.4, (rand() - 0.5) * 0.4);
  const make = () => {
    const skin = createComputeSkinning({ bones });
    const kinds = [
      skin.registerKind({ name: 'fixture', vertexCount: 4, bind: fixture.attribute, morphTargets: 0 }),
      skin.registerKind({ name: 'body', vertexCount: n, bind: body.attribute, morphTargets: 0 }),
      skin.registerKind({ name: 'face', vertexCount: faceN, bind: face.attribute, morphPos: pos, morphNrm: nrm, morphTargets: 25 }),
    ];
    const jobs = [skin.acquire(0, kinds[0])!, skin.acquire(1, kinds[1])!, skin.acquire(1, kinds[2])!];
    return { skin, jobs };
  };
  const gpu = make(), cpu = make();
  const pose = createPose(), m = createMorph(), fk = createFK();
  for (let i = 0; i < BONE_COUNT * 3; i++) pose.v[i] = (rand() - 0.5) * 1.2;
  pose.v[PI.root] = 0.02; pose.v[PI.root + 1] = 0.62; pose.v[PI.root + 2] = -0.01;
  m.size = 1.37;
  solveFK(pose, m, fk);
  for (let frame = 0; frame < 2; frame++) {
    const yaw = 0.1 * frame;
    for (let b = 0; b < 4; b++) setBone(data, b, yaw);
    writeSkin(fk, m, new Float32Array([0, Math.sin(0.35 + yaw / 2), 0, Math.cos(0.35 + yaw / 2)]), FIELD[0], FIELD[1], FIELD[2], 0.04, data, ROW_TEXELS * 4, pose);
    for (let i = 0; i < 28; i++) data[ROW_TEXELS * 4 + (ROW.F0 + (i >> 2)) * 4 + (i & 3)] = rand();
    bones.needsUpdate = true;
    gpu.skin.run(renderer);
    cpu.skin.runReference();
  }
  const read = new Uint32Array(await renderer.getArrayBufferAsync(gpu.skin.pool));
  const words = (4 + n + faceN) * 10;
  const anchors = gpu.jobs.map((j: SkinJobRuntime) => { const a = new Float64Array(6); gpu.skin.jobAnchor(j, a); return [...a]; });
  (window as unknown as { __result: unknown }).__result = {
    ...(await shaderReport()), gpu: [...read.subarray(0, words)], cpu: [...(cpu.skin.pool.array as Uint32Array).subarray(0, words)],
    bank: gpu.skin.bank, bases: gpu.jobs.map((j: SkinJobRuntime) => j.poolBase), counts: [4, n, faceN], anchors,
  };
}
main().catch(e => { (window as unknown as { __result: unknown }).__result = { fatal: String(e?.stack ?? e) }; });
`);
  t.diagnostic(`${r.shaders} shader modules`);
  assert.deepEqual(r.compileErrors, []);
  assert.deepEqual(r.validation, []);
  assert.equal(r.samplerBindings, 0);
  const gpu = Uint32Array.from(r.gpu), cpu = Uint32Array.from(r.cpu);
  const cur = r.bank === 0 ? POOL.bankA : POOL.bankB, prev = r.bank === 0 ? POOL.bankB : POOL.bankA;
  const n3 = new Float32Array(3), t4 = new Float32Array(4), m3 = new Float32Array(3), u4 = new Float32Array(4);
  let worstP = 0, worstN = 0, worstT = 0;
  r.bases.forEach((base, j) => {
    for (let v = base; v < base + r.counts[j]; v++) {
      for (const bank of [cur, prev]) worstP = Math.max(worstP, dist(poolVec(gpu, v, bank), poolVec(cpu, v, bank)));
      unpackOct16(gpu[v * POOL_WORDS + POOL.normal], n3); unpackOct16(cpu[v * POOL_WORDS + POOL.normal], m3);
      worstN = Math.max(worstN, angleDeg(n3, m3));
      unpackOctTangent(gpu[v * POOL_WORDS + POOL.tangent], t4); unpackOctTangent(cpu[v * POOL_WORDS + POOL.tangent], u4);
      worstT = Math.max(worstT, angleDeg(t4, u4));
    }
  });
  t.diagnostic(`GPU vs reference at ${FIELD}: ${worstP * 1000} mm, normal ${worstN} deg, tangent ${worstT} deg`);
  assert.ok(worstP <= 5e-5, `position ${worstP} m`, 'expected true');
  assert.ok(worstN <= 0.5 && worstT <= 0.5, `normal ${worstN}, tangent ${worstT} degrees`, 'expected true');
  // The fixtures against the double truth: field positions and the projected 6 rad/s motion.
  const a = r.anchors[0], eye = [FIELD[0], FIELD[1], FIELD[2] + 1.6], v = [0.125, 0.2, -0.25];
  const t0 = FIELD.map(Math.fround), c = Math.cos(0.1), s = Math.sin(0.1);
  const truth0 = v.map((x, k) => x + t0[k]), truth1 = [c * v[0] + s * v[2] + t0[0], v[1] + t0[1], -s * v[0] + c * v[2] + t0[2]];
  let worstF = 0, worstPx = 0;
  for (let i = 0; i < WEIGHT_FIXTURES.length; i++) {
    const now = poolVec(gpu, r.bases[0] + i, cur).map((x, k) => x + a[k]), last = poolVec(gpu, r.bases[0] + i, prev).map((x, k) => x + a[3 + k]);
    worstF = Math.max(worstF, dist(now, truth1), dist(last, truth0));
    const got = pixel(now, eye).map((p, k) => p - pixel(last, eye)[k]), want = pixel(truth1, eye).map((p, k) => p - pixel(truth0, eye)[k]);
    worstPx = Math.max(worstPx, Math.hypot(got[0] - want[0], got[1] - want[1]));
  }
  t.diagnostic(`fixtures: ${worstF * 1000} mm, motion ${worstPx} px`);
  assert.ok(worstF <= 5e-5, `fixture position ${worstF} m`, 'expected true');
  assert.ok(worstPx <= 0.1, `motion ${worstPx} px`, 'expected true');
});
