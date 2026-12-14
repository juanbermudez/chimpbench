// C4-C GPU culler (PLAN-FABLE-CHAR-MOTION 1.6.6, PLAN-ASTRA-ENV-WGPU sections 3 and 4, gate GD-6): binary layouts, the
// 5-level reverse-Z minimum pyramid with odd edges, frustum and occlusion, the retest, the whip-pan gate, overflow, the
// ledger rows, and the WGSL the r186 node builder emits, all in Node with no GPU.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { context } from 'three/tsl';
import { LEDGER_CAP, createGpuLedger } from '../src/render/webgpu/ledger';
import {
  CULLED, GROUP, GROUP_BYTES, GROUP_FLAG, GROUP_MAX_INSTANCES, HIZ_BYTES, HIZ_LEDGER_ROW, HIZ_LEVELS, INDIRECT, INDIRECT_BYTES,
  MAX_ROTATION, OCCLUDED, RECORD, RECORD_BYTES, VISIBLE, buildHiZReference, createGpuCuller, decideGroup, hiZLevels, hiZTexels,
  VIEWS_LEDGER_ROW, occlusionAllowed, packGroup, packInstanceRecord, viewRotation, type CullKind, type GpuCullerRuntime,
} from '../src/render/webgpu/gpu-culler';

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
const NEAR = 0.1, FOV = (60 * Math.PI) / 180;
/** Reverse-Z infinite perspective, WebGPU depth 0..1, column-major: clip z = near, clip w = -z_view. */
function perspective(aspect: number) {
  const f = 1 / Math.tan(FOV / 2), m = new Float32Array(16);
  m[0] = f / aspect; m[5] = f; m[11] = -1; m[14] = NEAR;
  return m;
}
/** View matrix of a camera at `eye` looking along yaw (0 = -Z, positive toward +X) and pitch. */
function view(eye: number[], yaw: number, pitch: number) {
  const fw = [Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch), -Math.cos(pitch) * Math.cos(yaw)];
  let r = [-fw[2], 0, fw[0]];
  const rl = Math.hypot(r[0], r[1], r[2]); r = r.map(x => x / rl);
  const u = [r[1] * fw[2] - r[2] * fw[1], r[2] * fw[0] - r[0] * fw[2], r[0] * fw[1] - r[1] * fw[0]];
  const b = fw.map(x => -x), m = new Float32Array(16);
  const dot = (a: number[]) => a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2];
  m[0] = r[0]; m[4] = r[1]; m[8] = r[2]; m[12] = -dot(r);
  m[1] = u[0]; m[5] = u[1]; m[9] = u[2]; m[13] = -dot(u);
  m[2] = b[0]; m[6] = b[1]; m[10] = b[2]; m[14] = -dot(b);
  m[15] = 1;
  return m;
}
function mul(a: Float32Array, b: Float32Array) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
/** Reverse-Z depth image of occluder spheres by ray casting (0 = sky). Row 0 is the top. */
function rayDepth(w: number, h: number, viewM: Float32Array, spheres: number[][], out = new Float32Array(w * h)) {
  const tanY = Math.tan(FOV / 2), tanX = tanY * (w / h);
  // Spheres into view space.
  const vs = spheres.map(([x, y, z, r]) => [viewM[0] * x + viewM[4] * y + viewM[8] * z + viewM[12], viewM[1] * x + viewM[5] * y + viewM[9] * z + viewM[13], viewM[2] * x + viewM[6] * y + viewM[10] * z + viewM[14], r]);
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
    const dx = (((px + 0.5) / w) * 2 - 1) * tanX, dy = (1 - ((py + 0.5) / h) * 2) * tanY;
    // Ray p = t * (dx, dy, -1): view z = -t, so depth = near / t.
    let best = Infinity;
    for (const [cx, cy, cz, r] of vs) {
      const a = dx * dx + dy * dy + 1, bq = -2 * (dx * cx + dy * cy - cz), c = cx * cx + cy * cy + cz * cz - r * r;
      const disc = bq * bq - 4 * a * c;
      if (disc < 0) continue;
      const t = (-bq - Math.sqrt(disc)) / (2 * a);
      if (t > NEAR && t < best) best = t;
    }
    out[py * w + px] = best === Infinity ? 0 : NEAR / best;
  }
  return out;
}
function kind(name: string, maxInstances: number, extra: Partial<CullKind> = {}): CullKind {
  return { name, indexCount: 36, firstIndex: 6, baseVertex: -4, maxInstances, occlusion: true, lightMask: 0b001, ...extra };
}
/** One group per sphere, `per` instances each. */
function fill(culler: GpuCullerRuntime, spheres: number[][], per: number, flags = 0, k: Partial<CullKind> = {}) {
  const h = culler.register(kind('test', Math.max(1, spheres.length * per), k));
  spheres.forEach(([x, y, z, r], g) => packGroup(h.groups, g, x, y, z, r, g * per, per, h.kind, flags));
  h.setCounts(spheres.length * per, spheres.length);
  return h;
}
const set = (a: Uint32Array, n: number) => new Set(Array.from(a.subarray(0, n)));

// r186 WGSL node builder without a device.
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
const samplers = (code: string) => (code.match(/:\s*sampler(_comparison)?\s*;/g) ?? []).length;
const sampled = (code: string) => (code.match(/:\s*texture_(depth_)?(2d|2d_array|3d|cube)(<f32>)?\s*;/g) ?? []).length;
const storageBuffers = (code: string) => (code.match(/var<storage,/g) ?? []).length;
const storageTextures = (code: string) => (code.match(/texture_storage_2d</g) ?? []).length;

// ---------------------------------------------------------------------------------------------------------------------

test('layouts: 64 B records over one buffer, 32 B groups, 20 B indirect arguments with firstInstance 0', () => {
  assert.equal(RECORD_BYTES, 64); assert.equal(GROUP_BYTES, 32); assert.equal(INDIRECT_BYTES, 20); assert.equal(GROUP_MAX_INSTANCES, 64);
  const culler = createGpuCuller({ hiZ: null });
  const h = culler.register(kind('crowns', 100));
  assert.equal(h.records.buffer, h.recordWords.buffer, 'two views of one buffer');
  assert.equal(h.records.byteLength, 100 * 64);
  assert.equal(h.groups.byteLength, 100 * 32);
  packInstanceRecord(h.records, h.recordWords, 3, [1, 0, 0, 5, 0, 1, 0, 6, 0, 0, 1, 7], 0xFF00FF00, 0xDEADBEEF, 42, 1003);
  const bytes = new DataView(h.records.buffer);
  assert.equal(bytes.getFloat32(3 * 64 + 12, true), 5, 'row 0 translation at byte 12');
  assert.equal(bytes.getFloat32(3 * 64 + 16 + 12, true), 6, 'row 1 at byte 16');
  assert.equal(bytes.getFloat32(3 * 64 + 32 + 12, true), 7, 'row 2 at byte 32');
  assert.deepEqual([48, 52, 56, 60].map(o => bytes.getUint32(3 * 64 + o, true)), [0xFF00FF00, 0xDEADBEEF, 42, 1003]);
  assert.deepEqual([RECORD.tint, RECORD.aObj, RECORD.payload, RECORD.drawId], [12, 13, 14, 15]);
  packGroup(h.groups, 2, 1, 2, 3, 0.5, 128, 64, 7, GROUP_FLAG.NO_OCCLUSION);
  const g = new DataView(h.groups.buffer);
  assert.deepEqual([0, 4, 8, 12].map(o => g.getFloat32(2 * 32 + o, true)), [1, 2, 3, 0.5]);
  assert.deepEqual([16, 20, 24, 28].map(o => g.getUint32(2 * 32 + o, true)), [128, 64, 7, GROUP_FLAG.NO_OCCLUSION]);
  assert.deepEqual([GROUP.first, GROUP.count, GROUP.kind, GROUP.flags], [4, 5, 6, 7]);
  assert.throws(() => packGroup(h.groups, 0, 0, 0, 0, 1, 0, 65, 0, 0), RangeError);
  // Indirect: one record per view plus the camera's retest list.
  assert.equal(culler.views, 4, 'camera and 3 light lists');
  assert.equal(culler.retestView, 4);
  const ind = h.indirect.array as Uint32Array;
  assert.equal(ind.length, 5 * 5);
  for (let v = 0; v <= culler.views; v++) {
    assert.equal(h.indirectOffset(v), v * 20);
    assert.equal(h.visibleBase(v), v * 100);
    const o = v * 5;
    assert.deepEqual([ind[o + INDIRECT.indexCount], ind[o + INDIRECT.instanceCount], ind[o + INDIRECT.firstIndex], ind[o + INDIRECT.baseVertex] | 0, ind[o + INDIRECT.firstInstance]], [36, 0, 6, -4, 0]);
  }
  assert.equal((h.visible.array as Uint32Array).length, 5 * 100);
  assert.throws(() => h.indirectOffset(5), RangeError);
  assert.throws(() => h.setCounts(101, 1), RangeError);
});

test('the pyramid: 5 r32float levels from 960 x 600, sizes rounding down, 3,069,120 B reserved (High), no pyramid (Smooth)', () => {
  assert.deepEqual(hiZLevels(960, 600), [[960, 600], [480, 300], [240, 150], [120, 75], [60, 37]]);
  assert.equal(HIZ_LEVELS, 5);
  assert.equal(HIZ_BYTES, 3_069_120);
  assert.equal(hiZTexels(960, 600) * 4, 3_068_880, 'the textures as allocated');
  assert.ok(hiZTexels(960, 600) * 4 <= HIZ_BYTES, 'the reservation bounds the allocation');
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const high = createGpuCuller({ ledger });
  assert.equal(ledger.rows().get(HIZ_LEDGER_ROW), 3_069_120);
  assert.equal(ledger.rows().get(VIEWS_LEDGER_ROW), 320, 'camera, previous camera and 3 light matrices');
  assert.equal(ledger.usedBy('core'), 3_069_120 + 320);
  assert.deepEqual(high.hiZ.map(t => { const i = t.image as { width: number; height: number }; return [i.width, i.height]; }), [[960, 600], [480, 300], [240, 150], [120, 75], [60, 37]]);
  assert.ok(high.hiZ.every(t => t.format === T.RedFormat && t.type === T.FloatType), 'r32float');
  const h = high.register(kind('crowns', 1000));
  const expected = 1000 * 64 + 1000 * 32 + 5 * 20 + 5 * 1000 * 4 + 1000 * 4 + 5 * 4;
  assert.equal(ledger.usedBy('char'), expected, 'records, groups, indirect, visible lists, retest flags, overflow flags');
  h.dispose();
  assert.equal(ledger.usedBy('char'), 0);
  high.dispose();
  assert.equal(ledger.used(), 0);

  const smoothLedger = createGpuLedger(LEDGER_CAP.smooth);
  const smooth = createGpuCuller({ ledger: smoothLedger, hiZ: null });
  assert.equal(smoothLedger.used(), 320, 'only the view matrices');
  assert.equal(smooth.hiZ.length, 0);
  assert.equal(smooth.hiZSize, null);
  // A ledger that refuses the pyramid leaves the culler frustum-only rather than failing.
  const tight = createGpuCuller({ ledger: createGpuLedger(1_000_000) });
  assert.equal(tight.hiZSize, null);
});

test('2 x 2 minimum with odd edges: every level covers every source texel, the trailing row and column included', () => {
  const rand = lcg(960600), dw = 1920, dh = 1200;
  const depth = new Float32Array(dw * dh);
  for (let i = 0; i < depth.length; i++) depth[i] = 0.2 + rand() * 0.8;
  depth[dh * dw - 1] = 0.001;                  // bottom-right corner: reaches level 4 only through the odd edges
  depth[(dh - 1) * dw + 7] = 0.002;            // last row
  depth[5 * dw + dw - 1] = 0.003;              // last column
  const pyramid = buildHiZReference(depth, dw, dh, 960, 600, new Float32Array(hiZTexels(960, 600)));
  const levels = hiZLevels(960, 600);
  let offset = 0, prevOffset = -1, prev: [number, number] = [dw, dh];
  for (let l = 0; l < levels.length; l++) {
    const [w, h] = levels[l], src = l === 0 ? depth : pyramid, so = l === 0 ? 0 : prevOffset, [sw, sh] = prev;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const x1 = x === w - 1 ? sw : 2 * x + 2, y1 = y === h - 1 ? sh : 2 * y + 2;
      let m = Infinity;
      for (let sy = 2 * y; sy < y1; sy++) for (let sx = 2 * x; sx < x1; sx++) m = Math.min(m, src[so + sy * sw + sx]);
      if (pyramid[offset + y * w + x] !== m) assert.fail(`level ${l} texel ${x},${y}: ${pyramid[offset + y * w + x]} != ${m}`);
    }
    prevOffset = offset; prev = [w, h]; offset += w * h;
  }
  const l4 = offset - 60 * 37;
  assert.equal(pyramid[l4 + 36 * 60 + 59], Math.fround(0.001), 'the last texel of level 4 (60 x 37) holds the bottom-right corner');
  assert.equal(Math.min(...pyramid.subarray(l4)), Math.fround(0.001), 'level 4 is the minimum of the whole image');
  assert.equal(pyramid[l4 + 36 * 60 + 0], Math.fround(0.002), 'the trailing row of 75 folds into row 36');
  assert.equal(pyramid[l4 + 0 * 60 + 59], Math.fround(0.003), 'the trailing column');
});

test('frustum: in front visible, behind and beside culled, light lists frustum-only by their own matrix', () => {
  const vp = mul(perspective(1.6), view([0, 0, 0], 0, 0));
  const flags = 0;
  assert.equal(decideGroup(vp, vp, 0, 0, -10, 1, flags, null, 0, 0), VISIBLE);
  assert.equal(decideGroup(vp, vp, 0, 0, 10, 1, flags, null, 0, 0), CULLED);
  assert.equal(decideGroup(vp, vp, 100, 0, -10, 1, flags, null, 0, 0), CULLED);
  assert.equal(decideGroup(vp, vp, 0, 0, 0.5, 0.7, flags, null, 0, 0), VISIBLE, 'straddles the near plane');
  assert.equal(decideGroup(vp, vp, 0, 0, 10, 1, GROUP_FLAG.ALWAYS, null, 0, 0), VISIBLE, 'ALWAYS is never culled');
  // Edge: centre just outside the left plane but within the radius.
  const edge = Math.tan(FOV / 2) * 1.6 * 10;
  assert.equal(decideGroup(vp, vp, -edge - 0.5, 0, -10, 1, flags, null, 0, 0), VISIBLE);
  assert.equal(decideGroup(vp, vp, -edge - 2, 0, -10, 1, flags, null, 0, 0), CULLED);
  const culler = createGpuCuller({ hiZ: null });
  const h = fill(culler, [[0, 0, -10, 1], [0, 0, 10, 1], [0, 0, 20, 1]], 3);
  const out = new Uint32Array(9);
  assert.deepEqual([...set(out, culler.reference(vp, null, 0, 0, h, out))], [0, 1, 2]);
  const behind = mul(perspective(1.6), view([0, 0, 0], Math.PI, 0));
  assert.deepEqual([...set(out, culler.reference(behind, null, 0, 0, h, out))].sort((a, b) => a - b), [3, 4, 5, 6, 7, 8], 'a light looking the other way');
});

test('occlusion: hidden behind a wall culled; in front, straddling, FRESH, NO_OCCLUSION and half-covered kept', () => {
  const W = 192, H = 120, hw = 96, hh = 60;
  const P = perspective(W / H), V = view([0, 0, 0], 0, 0), vp = mul(P, V);
  // A wall: a huge sphere whose near face sits 5 m away, covering the left half of the view only.
  const wall = [[-1000.3, 0, -5, 1000]];
  const depth = rayDepth(W, H, V, wall);
  const hiZ = buildHiZReference(depth, W, H, hw, hh, new Float32Array(hiZTexels(hw, hh)));
  const left = -Math.tan(FOV / 2) * (W / H) * 20 * 0.6;
  assert.equal(decideGroup(vp, vp, left, 0, -20, 0.5, 0, hiZ, hw, hh), OCCLUDED, 'behind the wall');
  assert.equal(decideGroup(vp, vp, left * 0.1, 0, -3, 0.2, 0, hiZ, hw, hh), VISIBLE, 'in front of it');
  assert.equal(decideGroup(vp, vp, 6, 0, -20, 0.5, 0, hiZ, hw, hh), VISIBLE, 'right half: nothing in front');
  assert.equal(decideGroup(vp, vp, 0.5, 0, -20, 1.5, 0, hiZ, hw, hh), VISIBLE, 'pokes out past the wall edge');
  assert.equal(decideGroup(vp, vp, left, 0, -20, 0.5, GROUP_FLAG.NO_OCCLUSION, hiZ, hw, hh), VISIBLE);
  assert.equal(decideGroup(vp, vp, left, 0, -20, 0.5, GROUP_FLAG.FRESH, hiZ, hw, hh), VISIBLE, 'a new asset is not hidden by a pyramid drawn without it');
  assert.equal(decideGroup(vp, vp, -0.05, 0, -0.08, 0.2, 0, hiZ, hw, hh), VISIBLE, 'near-plane straddler');
  // markDirty sets FRESH on the touched groups; the first phase clears it.
  const culler = createGpuCuller({ hiZ: { width: hw, height: hh } });
  const h = fill(culler, [[left, 0, -20, 0.5], [left, 0, -21, 0.5]], 4);
  h.markDirty(5, 1);
  const out = new Uint32Array(8);
  assert.deepEqual([...set(out, culler.reference(vp, hiZ, hw, hh, h, out))], [4, 5, 6, 7], 'only the dirty group survives');
  const gpu = { compute: () => undefined } as unknown as T.WebGPURenderer;
  culler.setFrame({ viewProj: vp, previousViewProj: vp, cut: false, rotation: 0 });
  culler.cull(gpu, 'previousHiZ');
  assert.equal(culler.reference(vp, hiZ, hw, hh, h, out), 0, 'FRESH lasted one frame');
});

test('a rectangle in the trailing rows of a rounded-down level reads the last texel instead of nothing', () => {
  // 96 x 60: level 4 is 6 x 3, so level-0 rows 48..59 belong to its last row. Sky everywhere: nothing may be hidden.
  const hw = 96, hh = 60, vp = mul(perspective(1.6), view([0, 0, 0], 0, 0));
  const hiZ = buildHiZReference(new Float32Array(192 * 120), 192, 120, hw, hh, new Float32Array(hiZTexels(hw, hh)));
  const f = 1 / Math.tan(FOV / 2), z = -2.08;
  // Lower-left, partly below the screen, wide enough to need level 4.
  const y = (-1.1 * -z) / f, x = (-0.72 * -z * 1.6) / f;
  assert.equal(decideGroup(vp, vp, x, y, z, 0.26, 0, hiZ, hw, hh), VISIBLE);
  const wall = buildHiZReference(new Float32Array(192 * 120).fill(0.9), 192, 120, hw, hh, new Float32Array(hiZTexels(hw, hh)));
  assert.equal(decideGroup(vp, vp, x, y, z, 0.26, 0, wall, hw, hh), OCCLUDED, 'and still hidden behind a near wall');
});

test('retest: groups the previous pyramid hid come back when the fresh depth shows them; missing depth keeps all', () => {
  const W = 192, H = 120, hw = 96, hh = 60;
  const P = perspective(W / H), V = view([0, 0, 0], 0, 0), vp = mul(P, V);
  const wallDepth = rayDepth(W, H, V, [[0, 0, -1005, 1000]]);          // last frame: a wall at 5 m
  const openDepth = rayDepth(W, H, V, [[3, 0, -12, 2]]);              // this frame: the wall is gone, one rock remains
  const pyr = (d: Float32Array) => buildHiZReference(d, W, H, hw, hh, new Float32Array(hiZTexels(hw, hh)));
  const previous = pyr(wallDepth), fresh = pyr(openDepth);
  const culler = createGpuCuller({ hiZ: { width: hw, height: hh } });
  const spheres = [[0, 0, -20, 0.5], [-2, 1, -15, 0.5], [7.5, 0, -30, 0.3], [0, 0, -2, 0.3], [0, 0, 20, 1]];
  const h = fill(culler, spheres, 2);
  const main = new Uint32Array(10), retest = new Uint32Array(10);
  const [n1, n2] = culler.referenceTwoPhase(vp, vp, previous, fresh, hw, hh, h, main, retest, true);
  assert.deepEqual([...set(main, n1)], [6, 7], 'phase 1: only the group in front of the old wall');
  assert.deepEqual([...set(retest, n2)].sort((a, b) => a - b), [0, 1, 2, 3], 'phase 2 recovers what the wall no longer hides; the one behind the rock stays hidden');
  const all = new Uint32Array(10), nAll = culler.reference(vp, fresh, hw, hh, h, all);
  assert.deepEqual(new Set([...set(main, n1), ...set(retest, n2)]), set(all, nAll), 'the union equals one pass against fresh depth');
  const [m1, m2] = culler.referenceTwoPhase(vp, vp, previous, null, hw, hh, h, main, retest, true);
  assert.equal(m1 + m2, 8, 'no fresh depth: every frustum-visible group is drawn');
});

test('whip pan: above 8 degrees a frame uses no pyramid, so nothing is culled that the frustum keeps', () => {
  assert.ok(Math.abs(MAX_ROTATION - (8 * Math.PI) / 180) < 1e-12, '8 degrees');
  const rand = lcg(808);
  const W = 192, H = 120, hw = 96, hh = 60, P = perspective(W / H);
  const occluders = [[0, 0, -6, 2.5], [4, 0, 0, 2], [-3, 1, 5, 2]];
  const culler = createGpuCuller({ hiZ: { width: hw, height: hh } });
  const spheres: number[][] = [];
  for (let i = 0; i < 40; i++) spheres.push([(rand() - 0.5) * 30, (rand() - 0.5) * 4, (rand() - 0.5) * 30, 0.3 + rand() * 0.5]);
  const h = fill(culler, spheres, 1);
  const main = new Uint32Array(40), retest = new Uint32Array(40), truth = new Uint32Array(40);
  const depth = new Float32Array(W * H), hiZ = new Float32Array(hiZTexels(hw, hh));
  for (let trial = 0; trial < 200; trial++) {
    const eye = [(rand() - 0.5) * 4, 0.5, (rand() - 0.5) * 4], yaw = rand() * Math.PI * 2;
    const turn = MAX_ROTATION + 0.01 + rand() * 1.2;
    const prevV = view(eye, yaw, 0), V = view(eye, yaw + turn, 0);
    assert.ok(viewRotation(prevV, V) > MAX_ROTATION, 'the pan is fast');
    const allowed = occlusionAllowed({ hasHiZ: true, previousValid: true, cut: false, rotation: viewRotation(prevV, V) });
    assert.equal(allowed, false);
    buildHiZReference(rayDepth(W, H, prevV, occluders, depth), W, H, hw, hh, hiZ);
    const vp = mul(P, V);
    const [n1] = culler.referenceTwoPhase(vp, mul(P, prevV), hiZ, null, hw, hh, h, main, retest, allowed);
    const nT = culler.reference(vp, null, 0, 0, h, truth);
    assert.deepEqual(set(main, n1), set(truth, nT), `trial ${trial}: no missing ids against the frustum-only reference`);
  }
  assert.equal(occlusionAllowed({ hasHiZ: true, previousValid: true, cut: false, rotation: 0.05 }), true);
  assert.equal(occlusionAllowed({ hasHiZ: true, previousValid: true, cut: true, rotation: 0 }), false, 'cuts');
  assert.equal(occlusionAllowed({ hasHiZ: true, previousValid: false, cut: false, rotation: 0 }), false, 'missing depth');
  assert.equal(occlusionAllowed({ hasHiZ: false, previousValid: true, cut: false, rotation: 0 }), false, 'Smooth');
});

test('GD-6 analogue: over random views, no group with a visible surface point is ever culled', () => {
  const rand = lcg(66);
  const W = 192, H = 120, hw = 96, hh = 60, P = perspective(W / H);
  const tanY = Math.tan(FOV / 2), tanX = tanY * (W / H);
  const culler = createGpuCuller({ hiZ: { width: hw, height: hh } });
  const occluders: number[][] = [], spheres: number[][] = [];
  for (let i = 0; i < 12; i++) occluders.push([(rand() - 0.5) * 24, (rand() - 0.5) * 3, (rand() - 0.5) * 24, 0.8 + rand() * 2]);
  for (let i = 0; i < 60; i++) spheres.push([(rand() - 0.5) * 30, (rand() - 0.5) * 3, (rand() - 0.5) * 30, 0.2 + rand() * 0.6]);
  const h = fill(culler, spheres, 1);
  const samples: number[][] = [];
  for (let i = 0; i < 96; i++) { const y = 1 - (2 * (i + 0.5)) / 96, r = Math.sqrt(1 - y * y), a = i * 2.39996; samples.push([Math.cos(a) * r, y, Math.sin(a) * r]); }
  const main = new Uint32Array(60), retest = new Uint32Array(60), frustum = new Uint32Array(60);
  const depth = new Float32Array(W * H), hiZ = new Float32Array(hiZTexels(hw, hh));
  let hidden = 0, checked = 0;
  for (let trial = 0; trial < 150; trial++) {
    const V = view([(rand() - 0.5) * 6, (rand() - 0.5) * 1.5, (rand() - 0.5) * 6], rand() * Math.PI * 2, (rand() - 0.5) * 0.4);
    rayDepth(W, H, V, occluders, depth);
    buildHiZReference(depth, W, H, hw, hh, hiZ);
    const vp = mul(P, V);
    // Static camera: last frame's pyramid equals this frame's.
    const [n1, n2] = culler.referenceTwoPhase(vp, vp, hiZ, hiZ, hw, hh, h, main, retest, true);
    const drawn = new Set([...set(main, n1), ...set(retest, n2)]);
    const nF = culler.reference(vp, null, 0, 0, h, frustum);
    hidden += nF - drawn.size;
    for (let g = 0; g < spheres.length; g++) {
      const [cx, cy, cz, r] = spheres[g];
      let seen = false;
      for (const [sx, sy, sz] of samples) {
        const x = cx + sx * r, y = cy + sy * r, z = cz + sz * r;
        const vx = V[0] * x + V[4] * y + V[8] * z + V[12], vy = V[1] * x + V[5] * y + V[9] * z + V[13], vz = V[2] * x + V[6] * y + V[10] * z + V[14];
        if (vz > -NEAR * 1.01) continue;
        const u = (vx / -vz / tanX) * 0.5 + 0.5, v = 0.5 - (vy / -vz / tanY) * 0.5;
        if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
        const d = NEAR / -vz, px = Math.floor(u * W), py = Math.floor(v * H);
        if (d > depth[py * W + px] + 1e-6) { seen = true; break; }
      }
      if (!seen) continue;
      checked++;
      if (!drawn.has(g)) assert.fail(`trial ${trial}: group ${g} has a visible point and was culled`);
    }
  }
  assert.ok(checked > 1000, `visible groups checked: ${checked}`);
  assert.ok(hidden > 50, `occlusion did cull something (${hidden} group-views)`);
});

test('overflow: more entries than instances fall back to the uncropped list; out-of-range lanes are never written', () => {
  const culler = createGpuCuller({ hiZ: null });
  const vp = mul(perspective(1.6), view([0, 0, 0], 0, 0));
  const h = culler.register(kind('overlap', 64));
  // Two groups both claim instances 0..63: 128 scatters for 64 instances.
  packGroup(h.groups, 0, 0, 0, -10, 1, 0, 64, h.kind, 0);
  packGroup(h.groups, 1, 0, 0, -11, 1, 0, 64, h.kind, 0);
  h.setCounts(64, 2);
  const out = new Uint32Array(64);
  const n = culler.reference(vp, null, 0, 0, h, out);
  assert.equal(n, 64);
  assert.deepEqual([...out], Array.from({ length: 64 }, (_, i) => i), 'identity: every instance, in order');
  // A group running past the instance count is clipped to it.
  const g = culler.register(kind('clip', 64));
  packGroup(g.groups, 0, 0, 0, -10, 1, 40, 64, g.kind, 0);
  g.setCounts(50, 1);
  const n2 = culler.reference(vp, null, 0, 0, g, out);
  assert.deepEqual([...out.subarray(0, n2)], Array.from({ length: 10 }, (_, i) => 40 + i));
});

test('cull() schedule: counts cleared before every first phase; retest only after an occlusion phase with fresh depth', () => {
  const calls: string[] = [];
  const gpu = { compute: (node: T.ComputeNode) => { calls.push(node.name); } } as unknown as T.WebGPURenderer;
  const culler = createGpuCuller({ hiZ: { width: 96, height: 60 } });
  const h = fill(culler, [[0, 0, -10, 1]], 4);
  const vp = mul(perspective(1.6), view([0, 0, 0], 0, 0));
  const depth = new T.DepthTexture(192, 120);
  culler.setFrame({ viewProj: vp, previousViewProj: vp, cut: false, rotation: 0 });
  culler.cull(gpu, 'previousHiZ');
  assert.deepEqual(calls, ['cull-clear:test', 'cull:test', 'cull-fixup:test']);
  assert.equal(culler.occlusionActive, false, 'first frame: no previous pyramid');
  culler.buildHiZ(gpu, depth);
  culler.cull(gpu, 'retest');
  assert.deepEqual(calls.slice(3), ['hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4'], 'nothing was hidden, so no retest dispatch');
  calls.length = 0;
  culler.cull(gpu, 'previousHiZ');
  assert.equal(culler.occlusionActive, true, 'the pyramid from last frame is trusted');
  culler.buildHiZ(gpu, depth);
  culler.cull(gpu, 'retest');
  assert.deepEqual(calls, ['cull-clear:test', 'cull:test', 'cull-fixup:test', 'hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4', 'cull-retest:test', 'cull-fixup:test']);
  calls.length = 0;
  culler.setFrame({ viewProj: vp, previousViewProj: vp, cut: false, rotation: 0.3 });
  culler.cull(gpu, 'previousHiZ');
  assert.equal(culler.occlusionActive, false, 'whip pan');
  culler.setFrame({ viewProj: vp, previousViewProj: vp, cut: true, rotation: 0 });
  culler.buildHiZ(gpu, depth);
  culler.cull(gpu, 'previousHiZ');
  assert.equal(culler.occlusionActive, false, 'cut');
  assert.equal(h.groupCount, 1);
});

// The resize case from Astra's audit: the same depth object, whose half size (the 960 x 600 pyramid) does not change.
const EDGE_SPHERES = (w: number, h: number) => [[1 - 1 / w, 0, 0.25, 0.004], [0, -1 + 1 / h, 0.25, 0.004], [0, 0, 0.25, 0.004], [0, 0, 0.97, 0.004]];
/** 0.9 everywhere except a far (0) last column and last row. Row 0 is the top. */
function edgeDepth(w: number, h: number) {
  const d = new Float32Array(w * h).fill(0.9);
  for (let y = 0; y < h; y++) d[y * w + w - 1] = 0;
  d.fill(0, (h - 1) * w);
  return d;
}
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

test('resize: the same depth texture 1920x1200 -> 1921x1201 and back rebuilds level 0 and keeps the new edges', () => {
  const calls: string[] = [];
  const gpu = { compute: (node: T.ComputeNode) => { calls.push(node.name); } } as unknown as T.WebGPURenderer;
  const culler = createGpuCuller();
  const depth = new T.DepthTexture(1920, 1200); depth.type = T.FloatType;
  const first = culler.hiZKernels(depth);
  assert.equal(culler.hiZKernels(depth), first, 'same texture, same size: cached');
  for (const [w, h, back] of [[1921, 1201, 1920], [1920, 1200, 1921]] as const) {
    const before = culler.hiZKernels(depth), disposed: string[] = [];
    before.forEach(k => k.addEventListener('dispose', () => disposed.push(k.name)));
    const image = depth.image as { width: number; height: number };
    image.width = w; image.height = h;      // what RenderTarget.setSize does: one object, new size
    culler.setFrame({ viewProj: IDENTITY, previousViewProj: IDENTITY, cut: true, rotation: 0 });
    culler.cull(gpu, 'previousHiZ');
    calls.length = 0;
    culler.buildHiZ(gpu, depth);
    const after = culler.hiZKernels(depth);
    assert.notEqual(after, before, `${back} -> ${w}: rebuilt before dispatch`);
    assert.deepEqual(disposed, ['hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4'], 'the superseded kernels are released');
    assert.deepEqual(calls, ['hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4']);
    assert.match(buildCompute(after[0]).code, new RegExp(`hizSpan\\( nodeVar0, 960u, ${w}u \\)`), 'level 0 spans the new width');
    assert.match(buildCompute(after[0]).code, new RegExp(`hizSpan\\( nodeVar1, 600u, ${h}u \\)`), 'and the new height');
    // The frame after the cut trusts the pyramid built from the resized depth.
    culler.setFrame({ viewProj: IDENTITY, previousViewProj: IDENTITY, cut: false, rotation: 0 });
    culler.cull(gpu, 'previousHiZ');
    assert.equal(culler.occlusionActive, true, 'valid once all 5 levels were dispatched');
    // The lists that pyramid must give: the edge spheres stay, the hidden one goes, nothing to recover.
    const c = createGpuCuller({ hiZ: { width: 960, height: 600 } });
    const handle = fill(c, EDGE_SPHERES(w, h), 1);
    const pyramid = buildHiZReference(edgeDepth(w, h), w, h, 960, 600, new Float32Array(hiZTexels(960, 600)));
    const main = new Uint32Array(4), retest = new Uint32Array(4);
    const [n1, n2] = c.referenceTwoPhase(IDENTITY, IDENTITY, pyramid, pyramid, 960, 600, handle, main, retest, true);
    assert.deepEqual([[...main.subarray(0, n1)], [...retest.subarray(0, n2)]], [[0, 1, 3], []], `${w}x${h}`);
  }
});

test('handle IDs stay unique: register two, dispose the first, a third with the same name gets its own ledger row', () => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const culler = createGpuCuller({ ledger, hiZ: null });
  const a = culler.register(kind('rocks', 30)), b = culler.register(kind('rocks', 30));
  const bytes = ledger.rows().get(`cull:rocks:${a.kind}`)!;
  assert.ok(bytes > 0, 'expected true');
  a.dispose();
  const c = culler.register(kind('rocks', 30));
  assert.notEqual(c.kind, b.kind);
  assert.deepEqual([a.kind, b.kind, c.kind], [0, 1, 2]);
  assert.equal(ledger.usedBy('char'), 2 * bytes, 'both live handles are charged');
  c.dispose();
  assert.equal(ledger.rows().get(`cull:rocks:${b.kind}`), bytes, 'disposing the third leaves the survivor\'s row');
  b.dispose(); b.dispose();
  assert.equal(ledger.usedBy('char'), 0);
});

test('dispose: kernels, buffers, indirect arguments and the pyramid freed after the last frame; scene depth left alone', () => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const culler = createGpuCuller({ ledger });
  const h = fill(culler, [[0, 0, -10, 1]], 4);
  const freed: unknown[] = [], disposed: string[] = [];
  const gpu = { compute() {}, _attributes: { delete: (a: unknown) => { freed.push(a); } } } as unknown as T.WebGPURenderer;
  const depth = new T.DepthTexture(192, 120);
  let depthDisposed = false;
  depth.addEventListener('dispose', () => { depthDisposed = true; });
  culler.setFrame({ viewProj: IDENTITY, previousViewProj: IDENTITY, cut: false, rotation: 0 });
  culler.cull(gpu, 'previousHiZ');
  culler.buildHiZ(gpu, depth);
  const k = culler.kernels(h);
  for (const node of [k.clear, k.cull, k.retest!, k.fixup, ...culler.hiZKernels(depth)]) node.addEventListener('dispose', () => disposed.push(node.name));
  const levels = culler.hiZ.slice();
  levels.forEach((t, i) => t.addEventListener('dispose', () => disposed.push(`level${i}`)));
  ledger.submit(7);
  const charged = ledger.used();
  culler.dispose();
  assert.deepEqual(disposed.sort(), ['cull-clear:test', 'cull-fixup:test', 'cull-retest:test', 'cull:test', 'hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4', 'level0', 'level1', 'level2', 'level3', 'level4']);
  assert.equal(freed.length, 7, 'records, groups, indirect, visible, retest flags, overflow, view matrices');
  assert.ok(freed.includes(h.indirect) && freed.includes(h.visible), 'expected true');
  assert.equal(depthDisposed, false, 'the depth texture belongs to the scene target');
  assert.equal(culler.hiZ.length, 0, 'references cleared');
  assert.equal(ledger.used(), charged, 'rows wait for frame 7 to retire');
  ledger.retire(7);
  assert.equal(ledger.used(), 0);
  assert.throws(() => culler.register(kind('late', 1)), /disposed/);
});

test('WGSL: every culler kernel binds 0 samplers, at most 16 sampled textures and 8 storage buffers', () => {
  for (const options of [{}, { hiZ: null }] as const) {
    const culler = createGpuCuller(options);
    const h = culler.register(kind('crowns', 4096, { lightMask: 0b111 }));
    const k = culler.kernels(h);
    const depth = new T.DepthTexture(1920, 1200); depth.type = T.FloatType;
    const nodes: Array<[string, T.ComputeNode]> = [['clear', k.clear], ['cull', k.cull], ['fixup', k.fixup]];
    if (k.retest) nodes.push(['retest', k.retest]);
    culler.hiZKernels(depth).forEach((n, i) => nodes.push([`hiz${i}`, n]));
    for (const [name, node] of nodes) {
      const { code, bindings } = buildCompute(node);
      assert.equal(samplers(code), 0, `${name}: no sampler`);
      assert.equal(bindings.filter(b => b === 'NodeSampler').length, 0, `${name}: no sampler binding`);
      assert.ok(sampled(code) <= 16, `${name}: sampled textures`);
      assert.ok(storageBuffers(code) <= 8, `${name}: ${storageBuffers(code)} storage buffers`);
      assert.doesNotMatch(code, /textureSample/, `${name}: load-only`);
      if (name === 'cull' || name === 'retest') assert.equal(sampled(code), options.hiZ === null ? 0 : 5, `${name}: the 5 pyramid levels`);
      if (name.startsWith('hiz')) assert.equal(storageTextures(code), 1, `${name}: writes one r32float level`);
      if (name === 'hiz0') assert.match(code, /texture_depth_2d/);
      if (name === 'hiz0') assert.match(code, /hizSpan\( nodeVar0, 960u, 1920u \)/);
    }
    if (options.hiZ === null) assert.equal(k.retest, null, 'Smooth has no second phase');
    const cull = buildCompute(k.cull).code;
    assert.match(cull, /atomicAdd/, 'compaction by atomic count');
    assert.match(cull, /< 4096u/, 'scatters range-checked against the list size');
    assert.match(buildCompute(k.clear).code, /atomicStore/);
  }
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

interface CullPage extends ChromePage { frames: Array<{ size: string; cut: boolean; main: number[]; retest: number[]; corner: number[] }> }
if (process.env.C4BC_WEBGPU === '1') test('Chrome Metal: kernels compile with 0 samplers; same-object depth resize keeps the new edges on the frame after the cut', { timeout: 180000 }, async t => {
  const root = process.cwd();
  const r = await inChrome<CullPage>(t, `
import * as T from 'three/webgpu';
import { float, screenCoordinate, select, uniform } from 'three/tsl';
import { watch, shaderReport } from './probe.ts';
import { INDIRECT, INDIRECT_WORDS, createGpuCuller, packGroup } from '${root}/src/render/webgpu/gpu-culler.ts';
const I = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
async function main() {
  const renderer = new T.WebGPURenderer();
  await renderer.init();
  watch((renderer.backend as unknown as { device: GPUDevice }).device);
  // A persistent depth texture resized in place, as the scene target does. 0.9 except a far last column and row.
  const depth = new T.DepthTexture(1920, 1200); depth.type = T.FloatType;
  const target = new T.RenderTarget(1920, 1200, { depthBuffer: true });
  target.depthTexture = depth;
  const w = uniform(1920), h = uniform(1200);
  const material = new T.MeshBasicNodeMaterial();
  material.depthTest = false; material.depthWrite = true;
  material.depthNode = select(screenCoordinate.x.greaterThan(w.sub(1)).or(screenCoordinate.y.greaterThan(h.sub(1))), float(0), float(0.9));
  const quad = new T.QuadMesh(material);
  const culler = createGpuCuller();
  const handle = culler.register({ name: 'edges', indexCount: 36, firstIndex: 0, baseVertex: 0, maxInstances: 4, occlusion: true, lightMask: 0 });
  const place = (W: number, H: number) => {
    [[1 - 1 / W, 0, 0.25], [0, -1 + 1 / H, 0.25], [0, 0, 0.25], [0, 0, 0.97]].forEach(([x, y, z], g) => packGroup(handle.groups, g, x, y, z, 0.004, g, 1, handle.kind, 0));
    handle.setCounts(4, 4);
  };
  const frames = [];
  const frame = async (W: number, H: number, cut: boolean) => {
    if (target.width !== W || target.height !== H) { target.setSize(W, H); w.value = W; h.value = H; place(W, H); handle.markDirty(0, 4); }
    culler.setFrame({ viewProj: I, previousViewProj: I, cut, rotation: 0 });
    culler.cull(renderer, 'previousHiZ');
    renderer.setRenderTarget(target); quad.render(renderer); renderer.setRenderTarget(null);
    culler.buildHiZ(renderer, depth);
    culler.cull(renderer, 'retest');
    const ind = new Uint32Array(await renderer.getArrayBufferAsync(handle.indirect));
    const vis = new Uint32Array(await renderer.getArrayBufferAsync(handle.visible));
    const list = (view: number) => [...vis.subarray(handle.visibleBase(view), handle.visibleBase(view) + ind[view * INDIRECT_WORDS + INDIRECT.instanceCount])].sort();
    frames.push({ size: W + 'x' + H, cut, main: list(0), retest: list(culler.retestView), corner: [] });
  };
  place(1920, 1200);
  await frame(1920, 1200, true); await frame(1920, 1200, false);
  await frame(1921, 1201, true); await frame(1921, 1201, false);
  await frame(1920, 1200, true); await frame(1920, 1200, false);
  (window as unknown as { __result: unknown }).__result = { ...(await shaderReport()), frames };
}
main().catch(e => { (window as unknown as { __result: unknown }).__result = { fatal: String(e?.stack ?? e) }; });
`);
  t.diagnostic(`${r.shaders} shader modules`);
  for (const f of r.frames) t.diagnostic(`${f.size}${f.cut ? ' cut' : ''}: main [${f.main}] retest [${f.retest}]`);
  assert.deepEqual(r.compileErrors, []);
  assert.deepEqual(r.validation, []);
  assert.equal(r.samplerBindings, 0);
  const lists = r.frames.map(f => [f.size, f.cut, f.main, f.retest]);
  assert.deepEqual(lists, [
    ['1920x1200', true, [0, 1, 2, 3], []], ['1920x1200', false, [0, 1, 3], []],
    ['1921x1201', true, [0, 1, 2, 3], []], ['1921x1201', false, [0, 1, 3], []],
    ['1920x1200', true, [0, 1, 2, 3], []], ['1920x1200', false, [0, 1, 3], []],
  ]);
});
