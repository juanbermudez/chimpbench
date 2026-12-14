// Wave 4 C4 integration tests (Node only — zero Chrome):
//  - C4-A: fillTrunkCapsules / fillTrunkCapsulesAt (<= 32 trunks, 0 alloc), 12 s lost-fruit reconciliation,
//          Float32Array fruit ID bounds (0..16,777,215), and zero-boxing typed-array query adapters.
//  - C4-D: c4-gpu-driver.ts lifecycle (setView/cut + 50 m recenter anchors, single-pyramid
//          cull->prepass->buildHiZ->retest order, 1920x1200 <-> 1440x900 <-> custom resize invalidation,
//          EnvTargets.hiZ exposure, E1 CPU/GPU culling separation, GpuLedger retirement/disposal, and
//          Three r186 WGSL verification with 0 samplers across compute and vertex stages).
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import * as T from 'three/webgpu';
import { context, positionLocal, storage, uint, vertexIndex } from 'three/tsl';
import { createWorld } from '../src/simulation';
import { BONE_COUNT, PI, ROW_TEXELS, createFK, createMorph, createPose, solveFK, writeSkin } from '../src/render/creatures/rig';
import { createCuller } from '../src/render/env/cells';
import { createOccluderTable } from '../src/render/env/occluders';
import { Owner, biomeEffects, createSharedUniforms } from '../src/render/env/shared';
import { brokenLogGeometry, createRockGeometry, createTerrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures } from '../src/render/env/vegetation';
import {
  type ContactSurface, type DynamicsQueries, type FruitEvents, type GroundQueries, type TrunkTreeLike, type Vec4Like, type VineAnchors,
  FRUIT, FRUIT_ID_MAX, FRUIT_ROW, MAX_TRUNKS, TRUNK_ROW,
  createDynamics, createPackedDynamicsQueries, createPackedGroundQueries, createTrunkCapsules, createTrunkSource,
  fillTrunkCapsules, fillTrunkCapsulesAt, fruitInFlight, isValidFruitId, rodImpulseAt, setRod, updateDynamics,
  wrapDynamicsQueries, wrapGroundQueries,
} from '../src/render/physics';
import {
  ANCHOR_FLOATS, POOL, POOL_WORDS, bitsFloat, createBindBuffer, createMorphTextures, packBindVertex, setMorphDelta,
} from '../src/render/webgpu/compute-skinning';
import {
  HIZ_BYTES, HIZ_LEVELS, createGpuCuller, packGroup, type CullKind,
} from '../src/render/webgpu/gpu-culler';
import {
  C4_EXPECTED_BYTES, C4_LEDGER_ROWS, createC4GpuDriver,
} from '../src/render/webgpu/c4-gpu-driver';
import { LEDGER_CAP, createGpuLedger } from '../src/render/webgpu/ledger';

// ---------------------------------------------------------------------------------------------------------------------
// Child-process zero-allocation probe for fillTrunkCapsulesAt (10,000 calls)
// ---------------------------------------------------------------------------------------------------------------------

function buildSyntheticForest(count: number): { trees: TrunkTreeLike[]; trunkAt: (id: number, y: number, out: Vec4Like, angle?: number) => boolean } {
  const trees: TrunkTreeLike[] = [];
  const byId = new Map<number, { x: number; z: number; g: number; r: number; lx: number; lz: number; h: number }>();
  for (let i = 0; i < count; i++) {
    const angle = i * 2.399963229728653;
    const dist = 1.5 + i * 0.45;
    const x = Math.cos(angle) * dist, z = Math.sin(angle) * dist;
    const id = 1000 + i, g = 0.5, h = 14 + (i % 7), r = 0.22 + (i % 5) * 0.04;
    trees.push({ id, position: [x, g, z], height: h });
    byId.set(id, { x, z, g, r, lx: 0.2, lz: -0.15, h });
  }
  const trunkAt = (id: number, y: number, out: Vec4Like): boolean => {
    const t = byId.get(id);
    if (!t) return false;
    const u = Math.max(0, Math.min(1, (y - t.g) / t.h));
    out.set(t.x + t.lx * u, y, t.z + t.lz * u, t.r * (1 - 0.25 * u));
    return true;
  };
  return { trees, trunkAt };
}

const newSpace = () => {
  const stats = v8.getHeapSpaceStatistics();
  for (let i = 0; i < stats.length; i++) if (stats[i].space_name === 'new_space') return stats[i].space_used_size;
  return -1;
};

function runTrunkBatch(source: ReturnType<typeof createTrunkSource>, focus: Float64Array, trunks: ReturnType<typeof createTrunkCapsules>, from: number, to: number): number {
  let total = 0;
  for (let f = from; f < to; f++) {
    focus[0] = ((f % 17) - 8) * 0.5;
    focus[1] = (((f >> 2) % 17) - 8) * 0.5;
    total += fillTrunkCapsulesAt(source, focus, 0, trunks);
  }
  return total;
}

function runTrunkProbe(collect: () => void): { growth: number; t0: number; t1: number; total: number } {
  const { trees, trunkAt } = buildSyntheticForest(64);
  const source = createTrunkSource({ trunkAt }, trees, undefined, 32);
  const trunks = createTrunkCapsules();
  const focus = new Float64Array(2);
  // Warm both the inner loop and the function entry / perf clock across several invocations before measuring.
  for (let w = 0; w < 6; w++) runTrunkBatch(source, focus, trunks, w * 1000, (w + 1) * 1000);
  for (let i = 0; i < 20; i++) { newSpace(); performance.now(); }
  collect(); collect();
  const p0 = newSpace(), p1 = newSpace(), overhead = p1 - p0;
  const before = newSpace(), t0 = performance.now();
  const total = runTrunkBatch(source, focus, trunks, 6000, 16000);
  const t1 = performance.now();
  return { growth: newSpace() - before - overhead, t0, t1, total };
}

function realEnvFixture() {
  const owner = new Owner(), world = createWorld(48), atlas = owner.own(new T.Texture());
  const u = createSharedUniforms(atlas, atlas, biomeEffects('?biome=all'));
  const occ = createOccluderTable(), culler = owner.own(createCuller());
  culler.enabled = false;
  const mat = owner.own(new T.MeshStandardMaterial());
  const terrain = createTerrain(world, u, owner, occ, culler, { kit: {
    groundMaterial: mat, farMaterial: mat, rockGeometry: owner.own(createRockGeometry(48)),
    rockMaterial: mat, logGeometry: owner.own(brokenLogGeometry(127)), logMaterial: mat,
    rockDepth: new T.MeshDepthMaterial(), logDepth: new T.MeshDepthMaterial(),
    rainAtlas: new T.DataTexture(), waterSlopes: new T.DataTexture(),
  } });
  const kit = vegetationFromTextures(48, u, owner, false, { atlas, leafDetail: atlas, bark: atlas, barkNormal: atlas });
  const vegetation = createVegetation(world, terrain, u, owner, occ, culler, { kit });
  return { owner, world, terrain, vegetation, culler };
}

function runRealE1TrunkProbe(collect: () => void): {
  bakedGrowth: number; bakedT0: number; bakedT1: number; bakedTotal: number;
  realTerrainGrowth: number; flatControlGrowth: number; flatT0: number; flatT1: number;
} {
  const env = realEnvFixture();
  const source = createTrunkSource(env.vegetation, env.world.trees, env.terrain.height, 48);
  const trunks = createTrunkCapsules();
  const focus = new Float64Array(2);

  // 1. Real seed-48 vegetation baked fillTrunkCapsulesAt over 10,000 calls (hot frame-loop path).
  for (let w = 0; w < 6; w++) runTrunkBatch(source, focus, trunks, w * 1000, (w + 1) * 1000);
  for (let i = 0; i < 20; i++) { newSpace(); performance.now(); }
  collect(); collect();
  const p0 = newSpace(), p1 = newSpace(), ov = p1 - p0;
  const b0 = newSpace(), t0 = performance.now();
  const bakedTotal = runTrunkBatch(source, focus, trunks, 6000, 16000);
  const t1 = performance.now();
  const bakedGrowth = newSpace() - b0 - ov;

  // 2. Real seed-48 terrain.contactSurface vs flat scalar terrain control over 2,000 frames with E1 PlantDynamics.
  const runGroundBench = (ground: GroundQueries) => {
    const dyn = createDynamics();
    setRod(dyn.core, dyn.rods, 0, 2, 2, 0, 1, 0, 0, 1.2, 0.025, true);
    const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
    const envObj = { ground, queries: env.vegetation, trunks };
    const batch = (n: number) => {
      for (let f = 0; f < n; f++) {
        fr.serial++;
        env.vegetation.beginDynamics(fr.serial, 0, 0, 1, false);
        updateDynamics(dyn, fr, envObj);
      }
    };
    for (let w = 0; w < 6; w++) batch(500);
    for (let i = 0; i < 20; i++) { newSpace(); performance.now(); }
    collect(); collect();
    const q0 = newSpace(), q1 = newSpace(), qov = q1 - q0;
    const s0 = newSpace(), gt0 = performance.now();
    batch(2000);
    const gt1 = performance.now();
    return { growth: newSpace() - s0 - qov, t0: gt0, t1: gt1 };
  };

  const flatGround: GroundQueries = {
    contactSurface(_x, _z, out) {
      out.y = 0; out.solidY = 0; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
      return true;
    },
  };
  const flatRes = runGroundBench(flatGround);
  const realRes = runGroundBench(env.terrain);
  env.owner.dispose();
  return {
    bakedGrowth,
    bakedT0: t0,
    bakedT1: t1,
    bakedTotal,
    realTerrainGrowth: realRes.growth,
    flatControlGrowth: flatRes.growth,
    flatT0: flatRes.t0,
    flatT1: flatRes.t1,
  };
}

if (process.env.C4_TRUNK_ALLOC_PROBE === '1') {
  const collect = (globalThis as { gc?: () => void }).gc;
  if (!collect) throw new Error('probe requires --expose-gc');
  const at: number[] = [];
  const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) at.push(e.startTime); });
  obs.observe({ entryTypes: ['gc'] });
  const { growth, t0, t1, total } = runTrunkProbe(collect);
  await new Promise(res => setTimeout(res, 50));
  obs.disconnect();
  process.stdout.write(JSON.stringify({ calls: 10000, gc: at.filter(t => t >= t0 && t <= t1).length, growth, total }) + '\n');
} else if (process.env.C4_E1_ALLOC_PROBE === '1') {
  const collect = (globalThis as { gc?: () => void }).gc;
  if (!collect) throw new Error('probe requires --expose-gc');
  const at: number[] = [];
  const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) at.push(e.startTime); });
  obs.observe({ entryTypes: ['gc'] });
  const res = runRealE1TrunkProbe(collect);
  await new Promise(resWait => setTimeout(resWait, 50));
  obs.disconnect();
  process.stdout.write(JSON.stringify({
    bakedGrowth: res.bakedGrowth,
    bakedGc: at.filter(t => t >= res.bakedT0 && t <= res.bakedT1).length,
    bakedTotal: res.bakedTotal,
    realTerrainGrowth: res.realTerrainGrowth,
    flatControlGrowth: res.flatControlGrowth,
    flatControlGc: at.filter(t => t >= res.flatT0 && t <= res.flatT1).length,
  }) + '\n');
} else {

// ---------------------------------------------------------------------------------------------------------------------
// Shared Node helpers (no Chrome / no Math.random)
// ---------------------------------------------------------------------------------------------------------------------

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function fakeRenderer() {
  return {
    contextNode: context(),
    library: new (T as unknown as { StandardNodeLibrary: new () => unknown }).StandardNodeLibrary(),
    lighting: { enabled: false }, nodes: {}, coordinateSystem: T.WebGPUCoordinateSystem,
    backend: { isWebGPUBackend: true, device: null, compatibilityMode: false, utils: { getTextureSampleData: () => ({ samples: 1, primarySamples: 1, isMSAA: false }) } },
    getRenderTarget: () => null, getOutputRenderTarget: () => null, hasCompatibility: () => false, hasFeature: () => false,
    debug: { diagnostics: { keywords: false }, onNodeBuilderCreated: null },
  } as unknown as T.Renderer;
}
interface Builder {
  build(): void; computeShader: string; vertexShader: string; getBindings(): Array<{ bindings: object[] }>;
  compute: unknown; material: unknown; scene: unknown; camera: unknown; context: { material?: unknown };
}
const nodeBuilder = (object: T.Object3D | null) => new T.WGSLNodeBuilder(object as never, fakeRenderer()) as unknown as Builder;
const bindingNames = (b: Builder) => b.getBindings().flatMap(g => g.bindings.map(x => x.constructor.name));
function buildCompute(node: T.ComputeNode) {
  const b = nodeBuilder(null);
  b.compute = node;
  b.build();
  return { code: b.computeShader, bindings: bindingNames(b) };
}
function buildVertex(material: T.NodeMaterial) {
  const b = nodeBuilder(new T.Mesh(new T.BoxGeometry(), material));
  b.material = material; b.scene = new T.Scene(); b.camera = new T.PerspectiveCamera(); b.context.material = material;
  b.build();
  return { code: b.vertexShader, bindings: bindingNames(b) };
}
const countSamplers = (code: string) => (code.match(/:\s*sampler(_comparison)?\s*;/g) ?? []).length;
const countSampled = (code: string) => (code.match(/:\s*texture_(depth_)?(2d|2d_array|3d|cube)(<f32>)?\s*;/g) ?? []).length;
const countStorageBuffers = (code: string) => (code.match(/var<storage,/g) ?? []).length;

function bonesTexture(slots: number) {
  return new T.DataTexture(new Float32Array(ROW_TEXELS * 4 * slots), ROW_TEXELS, slots, T.RGBAFormat, T.FloatType);
}
function setBone(bones: T.DataTexture, slot: number, b: number, yaw: number, t: ArrayLike<number>) {
  const d = bones.image.data as Float32Array, o = slot * ROW_TEXELS * 4 + b * 16, c = Math.cos(yaw), s = Math.sin(yaw);
  d.fill(0, o, o + 16);
  d[o] = c; d[o + 2] = -s; d[o + 5] = 1; d[o + 8] = s; d[o + 10] = c; d[o + 15] = 1;
  d[o + 12] = t[0]; d[o + 13] = t[1]; d[o + 14] = t[2];
}
function poolVec(pool: Uint32Array, vertex: number, word: number) {
  const o = vertex * POOL_WORDS + word;
  return [bitsFloat(pool[o]), bitsFloat(pool[o + 1]), bitsFloat(pool[o + 2])];
}
const dist3 = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
function yawView(yaw: number): Float32Array {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]);
}
function testKind(name: string, maxInstances = 64, extra: Partial<CullKind> = {}): CullKind {
  return { name, indexCount: 36, firstIndex: 0, baseVertex: 0, maxInstances, occlusion: true, lightMask: 0b001, ...extra };
}

// ---------------------------------------------------------------------------------------------------------------------
// Part 1: C4-A Integration Tests (trunk capsules, 12 s lost-fruit reconciliation, ID bounds, zero-boxing)
// ---------------------------------------------------------------------------------------------------------------------

test('C4-A trunks: fillTrunkCapsules collects <= 32 nearest active capsules from trunkAt and real E1 vegetation', t => {
  const { trees, trunkAt } = buildSyntheticForest(60);
  const out = createTrunkCapsules();
  // Bare trunkAt function + options.
  const n = fillTrunkCapsules(trunkAt, 0, 0, out, { trees, maxRadius: 40 });
  assert.equal(n, MAX_TRUNKS);
  assert.equal(out.count, MAX_TRUNKS);
  let prevD2 = -1;
  for (let i = 0; i < out.count; i++) {
    const o = i * TRUNK_ROW;
    const ax = out.data[o], ay = out.data[o + 1], az = out.data[o + 2];
    const bx = out.data[o + 3], by = out.data[o + 4], bz = out.data[o + 5];
    const r = out.data[o + 6], pad = out.data[o + 7];
    assert.ok(by > ay + 1, 'capsule rises upward');
    assert.ok(r > 0 && Number.isFinite(r), 'positive finite radius');
    assert.equal(pad, 0, 'lane 7 is zero');
    // Verify lean was sampled from trunkAt (bx !== ax, bz !== az).
    assert.ok(Math.abs(bx - ax) > 0.05 && Math.abs(bz - az) > 0.05, 'leaning bole sampled via trunkAt');
    const d2 = ax * ax + az * az;
    assert.ok(d2 >= prevD2 - 1e-4, 'sorted nearest-first');
    prevD2 = d2;
  }
  // Trees missing from trunkAt (out-of-window simulated trees) are skipped cleanly.
  const sparseTrees: TrunkTreeLike[] = [
    { id: 999_999, position: [0.1, 0, 0.1], height: 15 }, // absent in trunkAt
    trees[0],
  ];
  assert.equal(fillTrunkCapsules(trunkAt, 0, 0, out, { trees: sparseTrees }), 1);
  assert.equal(out.count, 1);

  // Real E1 window integration: win.vegetation.trunkAt + world.trees + win.terrain.height.
  const env = realEnvFixture();
  t.after(() => env.owner.dispose());
  const source = createTrunkSource(env.vegetation, env.world.trees, env.terrain.height, 64);
  const baked = source.baked;
  assert.ok(baked, 'createTrunkSource bakes static window trunks at mount');
  assert.equal(baked.simulatedCount, 240, 'all 240 seed-48 simulated trees baked');
  assert.equal(baked.decorativeCount, 460, 'all 460 ID-less decorative trunks baked distinctly');
  assert.equal(baked.count, 700);

  // Verify every simulated baked capsule matches E1 trunkTop.y (no 75%-height overhang!) and IDs stay distinct.
  const tl = env.vegetation.trunkList;
  const nList = tl.length / 4;
  let worstExcessTop = 0;
  for (let i = 0; i < baked.count; i++) {
    const rowId: number = baked.ids[i];
    const o = i * TRUNK_ROW;
    const rx = baked.rankXZ[i * 2], rz = baked.rankXZ[i * 2 + 1];
    assert.ok(baked.data[o + 4] > baked.data[o + 1], 'baked trunk top > base');
    assert.ok(baked.data[o + 6] > 0.05 && baked.data[o + 6] < 3);
    assert.equal(baked.data[o + 7], 0);
    if (i < baked.simulatedCount) {
      assert.ok(rowId >= 0, 'simulated trees carry non-negative integer IDs');
      let matchedTop = NaN;
      for (let j = 0; j < nList; j++) {
        if (Math.abs(tl[j * 4] - rx) <= 1e-3 && Math.abs(tl[j * 4 + 1] - rz) <= 1e-3) { matchedTop = tl[j * 4 + 3]; break; }
      }
      assert.ok(Number.isFinite(matchedTop), 'simulated tree matched E1 trunkList');
      worstExcessTop = Math.max(worstExcessTop, Math.abs(baked.data[o + 4] - matchedTop));
    } else {
      assert.ok(rowId < 0, 'ID-less decorative trunks carry distinct negative keys');
    }
  }
  assert.ok(worstExcessTop <= 1e-3, `simulated trunk tops match E1 trunkTop.y within 1 mm (got ${worstExcessTop.toFixed(6)} m)`);

  // Verify baked vs live parity across 100 focuses (15 sin i, 15 cos i): identical 32-row set & exact order.
  const liveOut = createTrunkCapsules();
  const focusBuf = new Float64Array(2);
  for (let i = 0; i < 100; i++) {
    focusBuf[0] = 15 * Math.sin(i);
    focusBuf[1] = 15 * Math.cos(i);
    const nBaked = fillTrunkCapsulesAt(source, focusBuf, 0, out);
    const nLive = fillTrunkCapsulesAt(env.vegetation, focusBuf, 0, liveOut, {
      trees: env.world.trees,
      trunkList: env.vegetation.trunkList,
      groundHeight: env.terrain.height,
      maxRadius: 64,
    });
    assert.equal(nBaked, nLive, `focus ${i}: baked and live counts match`);
    assert.deepEqual(
      Array.from(out.data.subarray(0, nBaked * TRUNK_ROW)),
      Array.from(liveOut.data.subarray(0, nLive * TRUNK_ROW)),
      `focus ${i}: baked and live rows & order match bit-for-bit`,
    );
  }

  // List-only fallback with terrain base Y (not hardcoded 0).
  const listCount = fillTrunkCapsules(env.vegetation, 0, 0, out, { groundHeight: env.terrain.height });
  assert.ok(listCount > 0 && listCount <= MAX_TRUNKS, `trunkList fallback collected ${listCount} trunks`);
  for (let i = 0; i < listCount; i++) {
    const o = i * TRUNK_ROW;
    const expectedBase = Math.fround(env.terrain.height(out.data[o], out.data[o + 2]));
    assert.ok(Math.abs(out.data[o + 1] - expectedBase) <= 1e-4, 'list fallback uses terrain base Y');
  }

  // Collision proof: a fruit dropped onto a trunk capsule collected via fillTrunkCapsules deflects sideways.
  const dyn = createDynamics();
  const singleTree: TrunkTreeLike[] = [{ id: 1, position: [0, 0, 0], height: 10 }];
  const verticalTrunk = (id: number, y: number, v: Vec4Like) => {
    if (id !== 1) return false;
    v.set(0, y, 0, 0.5);
    return true;
  };
  const trunks = createTrunkCapsules();
  assert.equal(fillTrunkCapsules(verticalTrunk, 0, 0, trunks, { trees: singleTree }), 1);
  const settled: number[][] = [];
  const q: DynamicsQueries = {
    vineAnchors(a) { a.count = 0; a.ids.fill(-1); },
    fruitDrops(ev) {
      if (settled.length === 0 && fruitInFlight(dyn.fruit) === 0 && dyn.fruit.stats.issued === 0) {
        ev.count = 1;
        // Drop just inside the trunk radius so capsule collision pushes it outward in +X.
        ev.data.set([0.2, 4.0, 0, 0.03, 0, 0, 0, 77], 0);
      } else ev.count = 0;
    },
    fruitSettled(id, x, y, z) { settled.push([id, x, y, z]); },
  };
  const flatGround: GroundQueries = {
    contactSurface(_x, _z, s) { s.y = 0; s.solidY = 0; s.nx = 0; s.ny = 1; s.nz = 0; s.kind = 0; s.objectId = -1; s.waterY = -Infinity; return true; },
  };
  const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
  for (let f = 0; f < 300; f++) { fr.serial = f + 1; updateDynamics(dyn, fr, { ground: flatGround, queries: q, trunks }); }
  assert.equal(settled.length, 1);
  assert.ok(settled[0][1] >= 0.52, `fruit deflected outside trunk radius 0.53 m, landed at x=${settled[0][1].toFixed(3)}`);
});

test('C4-A trunks: rejects duplicate IDs, NaN/non-int IDs, duplicate list rows and malformed trunkList geometry', () => {
  // 33 distinct trees at x = 0, 0.5, ..., 16 with tree 0 repeated + NaN/fractional/negative bad IDs.
  const trees: TrunkTreeLike[] = [
    { id: 0, position: [0, 0, 0], height: 10 },
    { id: 0, position: [0, 0, 0], height: 10 }, // duplicate ID 0
    { id: NaN, position: [0.1, 0, 0], height: 10 }, // NaN must NOT alias tree 0
    { id: 1.5, position: [0.2, 0, 0], height: 10 },
    { id: -2, position: [0.3, 0, 0], height: 10 },
  ];
  for (let i = 1; i < 33; i++) trees.push({ id: i, position: [i * 0.5, 0, 0], height: 10 });
  const trunkAt = (id: number, y: number, out: Vec4Like) => {
    if (!Number.isInteger(id) || id < 0 || id >= 33) return false;
    out.set(id * 0.5, y, 0, 0.3);
    return true;
  };
  const outLive = createTrunkCapsules(), outBaked = createTrunkCapsules();
  const nLive = fillTrunkCapsules(trunkAt, 0, 0, outLive, { trees, maxRadius: 40 });
  const src = createTrunkSource({ trunkAt }, trees, undefined, 40);
  const nBaked = fillTrunkCapsules(src, 0, 0, outBaked);
  assert.equal(nLive, MAX_TRUNKS);
  assert.equal(nBaked, MAX_TRUNKS);
  // Last retained X must be 15.5 (trees 0..31), never 15.0 (which would mean duplicate 0 crowded out 31).
  assert.equal(outLive.data[(MAX_TRUNKS - 1) * TRUNK_ROW], 15.5);
  assert.equal(outBaked.data[(MAX_TRUNKS - 1) * TRUNK_ROW], 15.5);
  const xs = new Set<number>();
  for (let i = 0; i < MAX_TRUNKS; i++) xs.add(outBaked.data[i * TRUNK_ROW]);
  assert.equal(xs.size, MAX_TRUNKS, '32 distinct trunks retained');

  // Duplicate and malformed trunkList rows (NaN/negative/too-low topY or bad radius) rejected cleanly.
  const listRows: number[] = [
    0, 0, 0.3, 8,     // valid row 0
    0, 0, 0.3, 8,     // duplicate row 0
    0.1, 0, 0.3, NaN, // malformed topY (must NOT invent a 6 m segment!)
    0.2, 0, 0.3, -4,  // negative topY below base 0
    0.3, 0, 0.3, 0,   // zero height span
    0.4, 0, 0, 8,     // non-positive radius
  ];
  for (let i = 1; i < 33; i++) listRows.push(i * 0.5, 0, 0.3, 8);
  const outList = createTrunkCapsules();
  const nList = fillTrunkCapsules({ trunkAt, trunkList: new Float32Array(listRows) }, 0, 0, outList, { maxRadius: 40 });
  assert.equal(nList, MAX_TRUNKS);
  assert.equal(outList.data[(MAX_TRUNKS - 1) * TRUNK_ROW], 15.5, 'duplicate & malformed rows did not crowd out 15.5');

  // R2 collision regression: 9x9 grid at x, z in [-16, 16] step 4 (4096-aligned under *1024) + duplicate (0, 0).
  const gridRows: number[] = [];
  for (let x = -16; x <= 16; x += 4) {
    for (let z = -16; z <= 16; z += 4) {
      if (x || z) gridRows.push(x, z, 0.3, 8);
    }
  }
  gridRows.push(0, 0, 0.3, 8, 0, 0, 0.3, 8);
  const gridVeg = { trunkAt: () => false, trunkList: new Float32Array(gridRows) };
  const gridBaked = createTrunkSource(gridVeg, [], () => 0);
  assert.equal(gridBaked.baked?.count, 81, 'baker deduplicates 82 rows -> 81 distinct grid locations');
  for (const [label, srcGrid] of [['live', gridVeg], ['baked', gridBaked]] as const) {
    const outGrid = createTrunkCapsules();
    const nGrid = fillTrunkCapsules(srcGrid, 0, 0, outGrid);
    assert.equal(nGrid, MAX_TRUNKS, `${label}: 32 trunks returned`);
    const seen = new Set<string>();
    let originCount = 0;
    for (let i = 0; i < nGrid; i++) {
      const gx = outGrid.data[i * TRUNK_ROW], gz = outGrid.data[i * TRUNK_ROW + 2];
      seen.add(`${gx},${gz}`);
      if (gx === 0 && gz === 0) originCount++;
    }
    assert.equal(originCount, 1, `${label}: origin (0, 0) appears once`);
    assert.equal(seen.size, MAX_TRUNKS, `${label}: 32 distinct trunk locations returned in 32 slots`);
  }

  // R2 ordering regression: invalid low top before valid top at the same XZ must NOT suppress the later valid row.
  const orderedRows = new Float32Array([
    0, 0, 0.3, 5,  // invalid: topY <= groundHeight(6)
    0, 0, 0.3, 12, // valid row at same (0, 0)
    2, 0, 0.3, 12,
  ]);
  const orderedVeg = { trunkAt: () => false, trunkList: orderedRows };
  const orderedBaked = createTrunkSource(orderedVeg, [], () => 6);
  assert.equal(orderedBaked.baked?.count, 2, 'invalid low top did not suppress later valid row in baker');
  for (const [label, srcOrd] of [['live', orderedVeg], ['baked', orderedBaked]] as const) {
    const outOrd = createTrunkCapsules();
    const nOrd = fillTrunkCapsules(srcOrd, 0, 0, outOrd, label === 'live' ? { groundHeight: () => 6 } : undefined);
    assert.equal(nOrd, 2, `${label}: both valid rows retained`);
    assert.equal(outOrd.data[0], 0, `${label}: (0, 0) retained`);
    assert.equal(outOrd.data[1], 6, `${label}: base grounded at 6 m`);
    assert.equal(outOrd.data[4], 12, `${label}: valid topY 12 m retained`);
  }
});

test('C4-A trunks & real E1 allocation boundary: 10,000 baked fills are 0 GC / < 16 KiB on synthetic and real seed-48 E1', () => {
  const file = fileURLToPath(import.meta.url);
  const res = spawnSync(process.execPath, ['--expose-gc', '--no-concurrent-recompilation', '--import', 'tsx', file], {
    encoding: 'utf8', timeout: 120_000, env: { ...process.env, C4_TRUNK_ALLOC_PROBE: '1' },
  });
  assert.equal(res.status, 0, res.stderr.slice(-2000));
  const p = JSON.parse(res.stdout.trim().split('\n').pop()!) as { calls: number; gc: number; growth: number; total: number };
  assert.equal(p.calls, 10000);
  assert.equal(p.gc, 0, `${p.gc} GC events in 10,000 synthetic baked trunk fills`);
  assert.ok(p.growth < 16 * 1024, `synthetic baked trunk growth ${p.growth} B`);
  assert.equal(p.total, 10000 * MAX_TRUNKS);

  // Real seed-48 E1 probe: proves baked seed-48 trunks + flat control stay 0 GC / < 16 KiB while
  // honestly observing upstream E1 scalar terrain.contactSurface allocation without masking it.
  const resE1 = spawnSync(process.execPath, ['--expose-gc', '--no-concurrent-recompilation', '--import', 'tsx', file], {
    encoding: 'utf8', timeout: 180_000, env: { ...process.env, C4_E1_ALLOC_PROBE: '1' },
  });
  assert.equal(resE1.status, 0, resE1.stderr.slice(-2000));
  const e1 = JSON.parse(resE1.stdout.trim().split('\n').pop()!) as {
    bakedGrowth: number; bakedGc: number; bakedTotal: number;
    realTerrainGrowth: number; flatControlGrowth: number; flatControlGc: number;
  };
  assert.equal(e1.bakedGc, 0, `seed-48 baked trunks GC: ${e1.bakedGc}`);
  assert.ok(e1.bakedGrowth < 16 * 1024, `seed-48 baked trunks growth ${e1.bakedGrowth} B`);
  assert.ok(e1.bakedTotal > 0, 'seed-48 baked trunks returned active capsules');
  assert.equal(e1.flatControlGc, 0, `flat terrain + real PlantDynamics control GC: ${e1.flatControlGc}`);
  assert.ok(e1.flatControlGrowth < 16 * 1024, `flat control + real PlantDynamics growth ${e1.flatControlGrowth} B`);
  assert.ok(Number.isFinite(e1.realTerrainGrowth), 'real seed-48 terrain allocation observed transparently');
});

test('C4-A lost-fruit 12 s reconciliation: clamps resting position, fires fruitSettled once, prevents E1 pool leak', () => {
  // Case A: dropped from 1000 m over terrain (solidY = 2.5) -> still falling at 12 s -> clamped to solidY + r.
  {
    const dyn = createDynamics(), trunks = createTrunkCapsules();
    const settled: Array<[number, number, number, number]> = [];
    const lostEvents: number[] = [];
    let dropped = false;
    const ground = createPackedGroundQueries((_q, _o, out) => {
      out.y = 2.5; out.solidY = 2.5; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
      return true;
    });
    const queries = createPackedDynamicsQueries({
      vineAnchors(a) { a.count = 0; a.ids.fill(-1); },
      fruitDrops(ev) {
        if (!dropped) { dropped = true; ev.count = 1; ev.data.set([3, 1000, -4, 0.025, 0, 0, 0, 501], 0); }
        else ev.count = 0;
      },
      fruitSettledAt(id, p, o) { settled.push([id, p[o], p[o + 1], p[o + 2]]); },
      onFruitLost(id) { lostEvents.push(id); },
    });
    const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
    // Run 11.9 s (714 frames): must still be in flight.
    for (let f = 0; f < 714; f++) { fr.serial = f + 1; updateDynamics(dyn, fr, { ground, queries, trunks }); }
    assert.equal(fruitInFlight(dyn.fruit), 1);
    assert.equal(settled.length, 0);
    // Cross 12.0 s: reconciles and calls fruitSettled once at solidY + r = 2.525.
    for (let f = 714; f < 740; f++) { fr.serial = f + 1; updateDynamics(dyn, fr, { ground, queries, trunks }); }
    assert.equal(fruitInFlight(dyn.fruit), 0);
    assert.equal(dyn.fruit.stats.lost, 1);
    assert.equal(dyn.fruit.stats.settled, 1);
    assert.equal(settled.length, 1);
    assert.deepEqual(lostEvents, [501]);
    assert.equal(settled[0][0], 501);
    assert.ok(Math.abs(settled[0][2] - 2.525) < 1e-4, `clamped y ${settled[0][2]} to solidY + r (2.525)`);
  }

  // Case B: launched horizontally off the terrain grid (|x| <= 5 valid at solidY = 1.25) -> clamped back to release origin ground.
  {
    const dyn = createDynamics(), trunks = createTrunkCapsules();
    const settled: Array<[number, number, number, number]> = [];
    let dropped = false;
    const ground: GroundQueries = {
      contactSurface(x, z, out) {
        if (Math.abs(x) > 5 || Math.abs(z) > 5) return false;
        out.y = 1.25; out.solidY = 1.25; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
        return true;
      },
    };
    const queries: DynamicsQueries = {
      vineAnchors(a) { a.count = 0; a.ids.fill(-1); },
      fruitDrops(ev) {
        if (!dropped) { dropped = true; ev.count = 1; ev.data.set([4.5, 40, 0, 0.02, 20, 0, 0, 602], 0); }
        else ev.count = 0;
      },
      fruitSettled(id, x, y, z) { settled.push([id, x, y, z]); },
    };
    const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
    for (let f = 0; f < 740; f++) { fr.serial = f + 1; updateDynamics(dyn, fr, { ground, queries, trunks }); }
    assert.equal(settled.length, 1);
    assert.equal(dyn.fruit.stats.lost, 1);
    assert.ok(Math.abs(settled[0][1] - 4.5) < 1e-4 && Math.abs(settled[0][2] - 1.27) < 1e-4, `settled on release ground: ${settled[0]}`);
  }

  // Case C & D: 64 fruit dropped into pure void with an E1-style hidden-piece pool -> all 64 recover after 12 s, 0 leaked.
  {
    const dyn = createDynamics(), trunks = createTrunkCapsules();
    const hidden = new Map<number, { x: number; y: number; z: number }>();
    let issuedBatch = false;
    const voidGround: GroundQueries = { contactSurface: () => false };
    const queries: DynamicsQueries = {
      vineAnchors(a) { a.count = 0; a.ids.fill(-1); },
      fruitDrops(ev) {
        if (!issuedBatch) {
          issuedBatch = true;
          ev.count = 64;
          for (let i = 0; i < 64; i++) {
            const id = 10_000 + i;
            ev.data.set([i * 0.5, 12, -i * 0.25, 0.02, 0, 0, 0, id], i * FRUIT_ROW);
            hidden.set(id, { x: i * 0.5, y: 12, z: -i * 0.25 });
          }
        } else ev.count = 0;
      },
      fruitSettled(id, x, y, z) {
        assert.ok(hidden.has(id), `unexpected or duplicate settle for ${id}`);
        assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), 'finite clamped resting position');
        assert.ok(y >= 12 - FRUIT.maxLostDrop - 1e-4 && y <= 12 + 1e-4, `clamped y=${y} within maxLostDrop`);
        hidden.delete(id);
      },
    };
    const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
    for (let f = 0; f < 760; f++) { fr.serial = f + 1; updateDynamics(dyn, fr, { ground: voidGround, queries, trunks }); }
    assert.equal(hidden.size, 0, 'E1 dropped-fruit pool restored every piece; none permanently hidden');
    assert.equal(fruitInFlight(dyn.fruit), 0);
    assert.equal(dyn.fruit.stats.lost, 64);
    assert.equal(dyn.fruit.stats.settled, 64);
  }

  // Case E: wrapDynamicsQueries preserves `onFruitLost` (and `this` binding) across all 3 recovery branches,
  // firing 1 settle + 1 onFruitLost and 0 repeats across 200 extra post-settle ticks.
  for (const branch of ['currentXZ', 'originXZ', 'voidClamp'] as const) {
    const dyn = createDynamics(), trunks = createTrunkCapsules();
    class ScalarReceiver implements DynamicsQueries {
      dropped = false;
      readonly settled: Array<[number, number, number, number]> = [];
      readonly lost: Array<[number, number, number, number]> = [];
      vineAnchors(a: VineAnchors) { a.count = 0; a.ids.fill(-1); }
      fruitDrops(ev: FruitEvents) {
        if (!this.dropped) {
          this.dropped = true;
          ev.count = 1;
          const vx = branch === 'originXZ' ? 20 : 1;
          const x = branch === 'originXZ' ? 4.5 : 3.0;
          ev.data.set([x, 1000, -4, 0.02, vx, 0, 0, 707], 0);
        } else ev.count = 0;
      }
      fruitSettled(id: number, x: number, y: number, z: number) { this.settled.push([id, x, y, z]); }
      onFruitLost(id: number, p: Float32Array, o: number) { this.lost.push([id, p[o], p[o + 1], p[o + 2]]); }
    }
    const receiver = new ScalarReceiver();
    const wrapped = wrapDynamicsQueries(receiver);
    const ground: GroundQueries = {
      contactSurface(x, z, out) {
        if (branch === 'voidClamp') return false;
        if (branch === 'originXZ' && (Math.abs(x) > 5 || Math.abs(z) > 5)) return false;
        out.y = 1.25; out.solidY = 1.25; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
        return true;
      },
    };
    const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
    for (let f = 0; f < 940; f++) { fr.serial = f + 1; updateDynamics(dyn, fr, { ground, queries: wrapped, trunks }); }
    assert.equal(receiver.settled.length, 1, `${branch}: settled once through wrapDynamicsQueries`);
    assert.equal(receiver.lost.length, 1, `${branch}: onFruitLost preserved and fired once through wrapDynamicsQueries`);
    assert.deepEqual(receiver.lost[0], receiver.settled[0], `${branch}: lost pos matches settled pos`);
    if (branch === 'currentXZ' || branch === 'originXZ') {
      assert.ok(Math.abs(receiver.settled[0][2] - 1.27) < 1e-4, `${branch}: clamped to solidY + r`);
    } else {
      assert.ok(Math.abs(receiver.settled[0][2] - (1000 - FRUIT.maxLostDrop)) < 1e-3, `${branch}: clamped to oy - maxLostDrop`);
    }
  }
});

test('C4-A fruit ID bounds: Float32Array precision exact across 0..16,777,215 (E1 0x1000000 cap)', () => {
  assert.equal(FRUIT_ID_MAX, 0xFFFFFF);
  const valid = [0, 1, 2, 65_535, 1_000_000, 16_777_214, 16_777_215];
  const f32 = new Float32Array(valid.length);
  for (let i = 0; i < valid.length; i++) {
    assert.equal(isValidFruitId(valid[i]), true, `id ${valid[i]} valid`);
    f32[i] = valid[i];
    assert.equal(f32[i], valid[i], `id ${valid[i]} round-trips exact in Float32Array`);
  }
  for (const bad of [-1, -100, 0.5, 16_777_216, 16_777_217, Number.MAX_SAFE_INTEGER, NaN, Infinity, -Infinity]) {
    assert.equal(isValidFruitId(bad), false, `id ${bad} rejected`);
  }
  // End-to-end boundary IDs settle with exact integer equality.
  const dyn = createDynamics(), trunks = createTrunkCapsules();
  const settledIds: number[] = [];
  let sent = false;
  const ground: GroundQueries = {
    contactSurface(_x, _z, s) { s.y = 0; s.solidY = 0; s.nx = 0; s.ny = 1; s.nz = 0; s.kind = 0; s.objectId = -1; s.waterY = -Infinity; return true; },
  };
  const queries: DynamicsQueries = {
    vineAnchors(a) { a.count = 0; a.ids.fill(-1); },
    fruitDrops(ev) {
      if (!sent) {
        sent = true;
        const ids = [0, 1, 16_777_214, 16_777_215, 16_777_216]; // last one must be rejected
        ev.count = ids.length;
        ids.forEach((id, i) => ev.data.set([i, 0.5, 0, 0.02, 0, 0, 0, id], i * FRUIT_ROW));
      } else ev.count = 0;
    },
    fruitSettled(id) { settledIds.push(id); },
  };
  const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
  for (let f = 0; f < 180; f++) { fr.serial = f + 1; updateDynamics(dyn, fr, { ground, queries, trunks }); }
  assert.deepEqual(settledIds.sort((a, b) => a - b), [0, 1, 16_777_214, 16_777_215]);
  assert.equal(dyn.fruit.stats.rejected, 1, '16,777,216 rejected cleanly');
});

test('C4-A zero-boxing adapters: wrapped and packed queries match locked scalar queries bit-for-bit', () => {
  const runMode = (mode: 'scalar' | 'wrapped' | 'packed') => {
    const dyn = createDynamics(), trunks = createTrunkCapsules();
    setRod(dyn.core, dyn.rods, 0, 1, 2, 0, 1, 0, 0, 1.2, 0.025, true);
    const settled: number[] = [];
    const evalGround = (x: number, z: number, out: ContactSurface): boolean => {
      if (Math.abs(x) > 50 || Math.abs(z) > 50) return false;
      out.solidY = 0.1 * x; out.y = out.solidY; out.nx = -0.099503719; out.ny = 0.99503719; out.nz = 0;
      out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
      return true;
    };
    const scalarGround: GroundQueries = { contactSurface: evalGround };
    const ground: GroundQueries = mode === 'scalar' ? scalarGround
      : mode === 'wrapped' ? wrapGroundQueries(scalarGround)
      : createPackedGroundQueries((q, o, out) => evalGround(q[o], q[o + 1], out));

    let nextDrop = 0;
    const fillVines = (out: VineAnchors) => {
      out.serial++; out.count = 1; out.ids.fill(-1); out.ids[0] = 5;
      out.ends.set([-1, 5, 0, 0.014, 1, 5, 0, 3.0], 0);
    };
    const fillDrops = (out: FruitEvents) => {
      if (nextDrop < 3) {
        const id = 100 + nextDrop++;
        out.count = 1; out.data.set([nextDrop * 0.5, 4, 0, 0.02, 0.4, 0, -0.2, id], 0);
      } else out.count = 0;
    };
    const scalarQueries: DynamicsQueries = {
      vineAnchors: fillVines, fruitDrops: fillDrops,
      fruitSettled(id, x, y, z) { settled.push(id, x, y, z); },
    };
    const queries: DynamicsQueries = mode === 'scalar' ? scalarQueries
      : mode === 'wrapped' ? wrapDynamicsQueries(scalarQueries)
      : createPackedDynamicsQueries({
        vineAnchors: fillVines, fruitDrops: fillDrops,
        fruitSettledAt(id, p, o) { settled.push(id, p[o], p[o + 1], p[o + 2]); },
      });
    const imp = Float64Array.of(0, 0, 1.2);
    const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
    for (let f = 0; f < 300; f++) {
      if (f % 30 === 0) rodImpulseAt(dyn.rods, 0, 4, imp, 0);
      fr.serial = f + 1;
      updateDynamics(dyn, fr, { ground, queries, trunks });
    }
    return {
      cur: Buffer.from(dyn.banks.current.buffer).toString('base64'),
      prev: Buffer.from(dyn.banks.previous.buffer).toString('base64'),
      settled,
    };
  };
  const a = runMode('scalar'), b = runMode('wrapped'), c = runMode('packed');
  assert.equal(b.cur, a.cur); assert.equal(b.prev, a.prev); assert.deepEqual(b.settled, a.settled);
  assert.equal(c.cur, a.cur); assert.equal(c.prev, a.prev); assert.deepEqual(c.settled, a.settled);
  assert.equal(a.settled.length, 12, '3 fruit settled');
});

// ---------------------------------------------------------------------------------------------------------------------
// Part 2: C4-D GPU Driver Integration Tests (c4-gpu-driver.ts)
// ---------------------------------------------------------------------------------------------------------------------

test('C4-D driver: anchor setView/cut stays within 0.0004 mm (full rig) and preserves motion across 50 m recentering', () => {
  const FIELD = [1600.25, 0.2, 3200.75] as const;
  const W0: [number, number] = [1550, 3250];
  const W1: [number, number] = [1600, 3200];
  const bones = bonesTexture(2);
  const rand = lcg(0xC4D01);
  const pose = createPose(), morph = createMorph(), fk = createFK();
  for (let i = 0; i < BONE_COUNT * 3; i++) pose.v[i] = (rand() - 0.5) * 1.1;
  pose.v[PI.root] = 0.02; pose.v[PI.root + 1] = 0.62; pose.v[PI.root + 2] = -0.01;
  morph.size = 1.37;
  solveFK(pose, morph, fk);
  writeSkin(fk, morph, new Float32Array([0, Math.sin(0.35), 0, Math.cos(0.35)]), FIELD[0], FIELD[1], FIELD[2], 0.04, bones.image.data as Float32Array, 0, pose);
  for (let b = 0; b < BONE_COUNT; b++) setBone(bones, 1, b, 0, FIELD);

  const nRig = 128, rigBind = createBindBuffer(nRig);
  for (let i = 0; i < nRig; i++) {
    const joints = [0, 1, 2, 3].map(() => Math.floor(rand() * BONE_COUNT));
    packBindVertex(rigBind.u32, i, {
      position: [(rand() - 0.5) * 0.5, rand() * 1.2, (rand() - 0.5) * 0.3],
      normal: [0, 0, 1], tangent: [1, 0, 0, 1], joints, weights: [rand(), rand(), rand(), rand() * 0.2],
    });
  }
  const fixBind = createBindBuffer(1);
  packBindVertex(fixBind.u32, 0, {
    position: [0.125, 0.2, -0.25], normal: [0, 0, 1], tangent: [1, 0, 0, 1],
    joints: [0, 1, 2, 3], weights: [63 / 255, 64 / 255, 64 / 255, 64 / 255],
  });

  const driver = createC4GpuDriver({ bones, smooth: true });
  const rigKind = driver.registerSkinKind({ name: 'rig', vertexCount: nRig, bind: rigBind.attribute, morphTargets: 0 });
  const fixKind = driver.registerSkinKind({ name: 'fix', vertexCount: 1, bind: fixBind.attribute, morphTargets: 0 });
  const rigJob = driver.acquireSkinJob(0, rigKind)!;
  const fixJob = driver.acquireSkinJob(1, fixKind)!;
  const depth = new T.DepthTexture(1920, 1200);
  const noopGpu = { compute() {} } as unknown as T.WebGPURenderer;

  const stepRef = (serial: number, origin: ArrayLike<number>, cut: boolean) => {
    driver.beginFrame({ serial, origin, viewProj: IDENTITY, cut, depth });
    driver.runSkinningReference();
    driver.cullPrevious(noopGpu);
    driver.markPrepassComplete();
    driver.buildHiZ(noopGpu, depth);
    driver.cullRetest(noopGpu);
    return driver.endFrame();
  };

  // Frame 1 at W0 (first frame => cut): both view anchors match W0.
  const r1 = stepRef(1, W0, true);
  assert.equal(r1.cut, true);
  // Frame 2: rotate fixture bones 0.1 rad, stay at W0.
  for (let b = 0; b < 4; b++) setBone(bones, 1, b, 0.1, FIELD);
  const r2 = stepRef(2, W0, false);
  assert.equal(r2.cut, false);
  // Frame 3: 50 m continuous recentering W0 -> W1 (NO cut!), same pose -> stationary actor must stay anchored.
  const r3 = stepRef(3, W1, false);
  assert.equal(r3.cut, false);

  const anchors = driver.skinning.anchors.array as Float32Array;
  const pool = driver.skinning.pool.array as Uint32Array;
  const curBank = driver.skinning.bank === 0 ? POOL.bankA : POOL.bankB;
  const prevBank = driver.skinning.bank === 0 ? POOL.bankB : POOL.bankA;

  // Verify view-relative anchor records for fixJob: viewNow = anchor - W1, viewLast = anchor - W0.
  const recFix = anchors.subarray(fixJob.index * ANCHOR_FLOATS, (fixJob.index + 1) * ANCHOR_FLOATS);
  assert.deepEqual([...recFix.subarray(4, 7)], [Math.fround(FIELD[0] - W1[0]), Math.fround(FIELD[1]), Math.fround(FIELD[2] - W1[1])]);
  assert.deepEqual([...recFix.subarray(8, 11)], [Math.fround(FIELD[0] - W0[0]), Math.fround(FIELD[1]), Math.fround(FIELD[2] - W0[1])]);

  // Verify full-rig viewPosition (near W1) <= 0.0004 mm AND previousViewPosition / stationary world drift across
  // the 50 m recentering <= 0.004 mm (single float32 ULP at 50 m is 0.003815 mm, > 12x below 0.05 mm GD-5 gate).
  const recRig = anchors.subarray(rigJob.index * ANCHOR_FLOATS, (rigJob.index + 1) * ANCHOR_FLOATS);
  const aRig = new Float64Array(6);
  driver.skinning.jobAnchor(rigJob, aRig);
  let worstCurrentMm = 0, worstPreviousMm = 0, worstRecenterMm = 0;
  for (let i = 0; i < nRig; i++) {
    const curLocal = poolVec(pool, rigJob.poolBase + i, curBank);
    const prevLocal = poolVec(pool, rigJob.poolBase + i, prevBank);
    // Reconstruct viewPosition (W1-relative) and previousViewPosition (W0-relative), then compare in world double.
    const viewNow = [Math.fround(curLocal[0] + recRig[4]), Math.fround(curLocal[1] + recRig[5]), Math.fround(curLocal[2] + recRig[6])];
    const viewLast = [Math.fround(prevLocal[0] + recRig[8]), Math.fround(prevLocal[1] + recRig[9]), Math.fround(prevLocal[2] + recRig[10])];
    const truthNow = [curLocal[0] + aRig[0], curLocal[1] + aRig[1], curLocal[2] + aRig[2]];
    const truthPrev = [prevLocal[0] + aRig[3], prevLocal[1] + aRig[4], prevLocal[2] + aRig[5]];
    const worldNow = [viewNow[0] + W1[0], viewNow[1], viewNow[2] + W1[1]];
    const worldLast = [viewLast[0] + W0[0], viewLast[1], viewLast[2] + W0[1]];
    worstCurrentMm = Math.max(worstCurrentMm, dist3(worldNow, truthNow) * 1000);
    worstPreviousMm = Math.max(worstPreviousMm, dist3(worldLast, truthPrev) * 1000);
    worstRecenterMm = Math.max(worstRecenterMm, dist3(worldNow, worldLast) * 1000);
  }
  assert.ok(worstCurrentMm <= 0.0004, `W1 current viewPosition error ${worstCurrentMm.toFixed(6)} mm > 0.0004 mm`);
  assert.ok(worstPreviousMm <= 0.004, `W0 previousViewPosition error at 50 m ${worstPreviousMm.toFixed(6)} mm > 0.004 mm (1 float32 ULP = 0.003815 mm)`);
  assert.ok(worstRecenterMm <= 0.004, `50 m recentering drift ${worstRecenterMm.toFixed(6)} mm > 0.004 mm (GD-5 gate = 0.05 mm)`);

  // Frame 4: real camera cut + teleport -> both anchors & both banks equalized (0 mm motion).
  const TELEPORT = [3200.5, 0.4, -1500.25] as const;
  for (let b = 0; b < BONE_COUNT; b++) setBone(bones, 1, b, 0.25, TELEPORT);
  const r4 = stepRef(4, [3200, 0, -1500], true);
  assert.equal(r4.cut, true);
  const recCut = anchors.subarray(fixJob.index * ANCHOR_FLOATS, (fixJob.index + 1) * ANCHOR_FLOATS);
  assert.deepEqual([...recCut.subarray(4, 7)], [...recCut.subarray(8, 11)], 'cut equalizes viewNow and viewLast anchors');
  assert.deepEqual(poolVec(pool, fixJob.poolBase, POOL.bankA), poolVec(pool, fixJob.poolBase, POOL.bankB), 'cut equalizes both banks');
  driver.dispose();
});

test('C4-D driver: enforces single-pyramid pass order (skin -> cull -> prepass -> buildHiZ -> retest) and whip-pan gate', () => {
  const bones = bonesTexture(2);
  const driver = createC4GpuDriver({ bones });
  const skinKind = driver.registerSkinKind({ name: 'hero', vertexCount: 16, bind: createBindBuffer(16).attribute, morphTargets: 0 });
  driver.acquireSkinJob(0, skinKind);
  const cullHandle = driver.registerCullKind(testKind('actors', 32));
  packGroup(cullHandle.groups, 0, 0, 0, -5, 1, 0, 4, cullHandle.kind, 0);
  cullHandle.setCounts(4, 1);

  const depth = new T.DepthTexture(1920, 1200);
  depth.type = T.FloatType;
  const trace: string[] = [];
  const gpu = { compute: (node: T.ComputeNode) => { trace.push(node.name); } } as unknown as T.WebGPURenderer;
  const hooks = {
    drawPrepass: () => { trace.push('prepass'); },
    drawRetest: () => { trace.push('retest-draw'); },
  };

  // Frame 1 (cut): primary frustum cull -> prepass -> buildHiZ (5 levels); no retest dispatch or retest draw.
  const f1 = driver.runFrame(gpu, { serial: 1, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0), cut: true, depth }, hooks);
  assert.equal(f1.occlusionActive, false);
  assert.equal(f1.hiZLevels, HIZ_LEVELS);
  assert.deepEqual(trace, [
    'skin:hero', 'cull-clear:actors', 'cull:actors', 'cull-fixup:actors',
    'prepass', 'hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4',
  ]);

  // Frame 2 (steady, small rotation): full two-phase single-pyramid pass order!
  trace.length = 0;
  const f2 = driver.runFrame(gpu, { serial: 2, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.02), cut: false, depth }, hooks);
  assert.equal(f2.occlusionActive, true);
  assert.deepEqual(trace, [
    'skin:hero', 'cull-clear:actors', 'cull:actors', 'cull-fixup:actors',
    'prepass', 'hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4',
    'cull-retest:actors', 'cull-fixup:actors', 'retest-draw',
  ]);

  // Frame 3 (whip-pan > 8 deg = 0.14 rad): disables occlusion automatically via viewMatrix rotation delta.
  trace.length = 0;
  const f3 = driver.runFrame(gpu, { serial: 3, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.35), cut: false, depth }, hooks);
  assert.equal(f3.occlusionActive, false);
  assert.ok(f3.rotation > 0.3, `computed whip-pan rotation ${f3.rotation.toFixed(3)} rad`);
  assert.equal(trace.includes('cull-retest:actors'), false);
  assert.equal(trace.includes('retest-draw'), false);

  // Frame 4 (steady again): two-phase occlusion resumes cleanly.
  trace.length = 0;
  const f4 = driver.runFrame(gpu, { serial: 4, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.36), cut: false, depth }, hooks);
  assert.equal(f4.occlusionActive, true);
  assert.equal(f4.retestPending, false, 'drawRetest consumed phase-2 survivors');
  assert.ok(trace.includes('cull-retest:actors') && trace.includes('retest-draw'));

  // drawRetest consumption contract: omitting drawRetest in High mode without externalRetestDraw throws;
  // explicit externalRetestDraw: true succeeds and sets retestPending: true.
  assert.throws(
    () => driver.runFrame(gpu, { serial: 5, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.37), cut: false, depth }, { drawPrepass() {} }),
    /hooks\.drawRetest/,
  );
  const fExt = driver.runFrame(
    gpu,
    { serial: 6, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.38), cut: false, depth },
    { drawPrepass() {}, externalRetestDraw: true },
  );
  assert.equal(fExt.occlusionActive, true);
  assert.equal(fExt.retestPending, true, 'externalRetestDraw signals caller to consume culler.retestView');

  // Strict phase-order guards throw on invalid call order.
  assert.throws(() => driver.cullPrevious(gpu), /out of order/);
  driver.beginFrame({ serial: 7, origin: [0, 0], viewProj: IDENTITY, cut: false, depth });
  assert.throws(() => driver.buildHiZ(gpu, depth), /out of order/);
  assert.throws(() => driver.cullRetest(gpu), /out of order/);
  driver.cullPrevious(gpu);
  assert.throws(() => driver.buildHiZ(gpu, depth), /out of order/);
  driver.markPrepassComplete();
  assert.throws(() => driver.cullRetest(gpu), /out of order/);
  driver.buildHiZ(gpu, depth);
  assert.throws(() => driver.endFrame(), /out of order/);
  driver.cullRetest(gpu);
  driver.endFrame();

  driver.dispose();

  // R2 empty-batch retest accuracy: steady High frames with 0 handles or only empty handles (groupCount === 0)
  // dispatch only Hi-Z (no retest survivors), keep retestPending === false, and do NOT require hooks.drawRetest.
  const emptyDriver = createC4GpuDriver({ bones: bonesTexture(1) });
  const emptyTrace: string[] = [];
  const emptyGpu = { compute: (node: T.ComputeNode) => { emptyTrace.push(node.name); } } as unknown as T.WebGPURenderer;
  const emptyDepth = new T.DepthTexture(1920, 1200);
  emptyDepth.type = T.FloatType;

  // Two successive steady High frames with 0 skin jobs and 0 cull handles.
  const e1 = emptyDriver.runFrame(
    emptyGpu,
    { serial: 1, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0), cut: true, depth: emptyDepth },
    { drawPrepass() {} },
  );
  assert.equal(e1.retestPending, false);
  emptyTrace.length = 0;
  const e2 = emptyDriver.runFrame(
    emptyGpu,
    { serial: 2, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.01), cut: false, depth: emptyDepth },
    { drawPrepass() {} },
  );
  assert.equal(e2.occlusionActive, true);
  assert.equal(e2.retestPending, false, '0-handle steady frame never marks retestPending');
  assert.deepEqual(emptyTrace, ['hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4']);
  const e2Ext = emptyDriver.runFrame(
    emptyGpu,
    { serial: 3, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.02), cut: false, depth: emptyDepth },
    { drawPrepass() {}, externalRetestDraw: true },
  );
  assert.equal(e2Ext.retestPending, false, '0-handle steady frame with externalRetestDraw stays retestPending=false');

  // Empty registered cull handle (groupCount === 0): still no retest dispatch and no required drawRetest.
  const emptyHandle = emptyDriver.registerCullKind(testKind('emptyActors', 32));
  emptyHandle.setCounts(0, 0);
  emptyDriver.runFrame(
    emptyGpu,
    { serial: 4, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.02), cut: false, depth: emptyDepth },
    { drawPrepass() {} },
  );
  emptyTrace.length = 0;
  const eEmptyHandle = emptyDriver.runFrame(
    emptyGpu,
    { serial: 5, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.03), cut: false, depth: emptyDepth },
    { drawPrepass() {}, externalRetestDraw: true },
  );
  assert.equal(eEmptyHandle.occlusionActive, true);
  assert.equal(eEmptyHandle.retestPending, false, 'empty cull handle (groupCount=0) never sets retestPending');
  assert.equal(emptyTrace.includes('cull-retest:emptyActors'), false);

  // Once the handle becomes nonempty, strict drawRetest consumption applies cleanly.
  packGroup(emptyHandle.groups, 0, 0, 0, -5, 1, 0, 4, emptyHandle.kind, 0);
  emptyHandle.setCounts(4, 1);
  assert.throws(
    () => emptyDriver.runFrame(
      emptyGpu,
      { serial: 6, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.04), cut: false, depth: emptyDepth },
      { drawPrepass() {} },
    ),
    /hooks\.drawRetest/,
  );
  const ePopulated = emptyDriver.runFrame(
    emptyGpu,
    { serial: 7, origin: [0, 0], viewProj: IDENTITY, viewMatrix: yawView(0.05), cut: false, depth: emptyDepth },
    { drawPrepass() {}, externalRetestDraw: true },
  );
  assert.equal(ePopulated.retestPending, true, 'nonempty occlusion batch reports retestPending when externally consumed');
  emptyDriver.dispose();

  // R3 regression: registering via the public `driver.culler.register(kind)` route (and the culler passed to hooks)
  // MUST go through the exact same handle tracking & retest consumption rules across all 3 consumer modes!
  for (const mode of ['no-consumer', 'external', 'draw-callback'] as const) {
    const pubDriver = createC4GpuDriver({ bones: bonesTexture(1) });
    const pubTrace: string[] = [];
    const pubGpu = { compute: (node: T.ComputeNode) => { pubTrace.push(node.name); } } as unknown as T.WebGPURenderer;
    const pubDepth = new T.DepthTexture(1920, 1200);
    pubDepth.type = T.FloatType;
    const h = pubDriver.culler.register(testKind('actors', 32));
    packGroup(h.groups, 0, 0, 0, -5, 1, 0, 4, h.kind, 0);
    h.setCounts(4, 1);

    // Frame 1: prepass only (no cut, fresh handle + no previous Hi-Z -> no retest).
    let hookCuller: unknown = null;
    const pf1 = pubDriver.runFrame(
      pubGpu,
      { serial: 1, origin: [0, 0], viewProj: IDENTITY, cut: false, rotation: 0, depth: pubDepth },
      { drawPrepass(_g, c) { hookCuller = c; pubTrace.push('prepass'); } },
    );
    assert.equal(hookCuller, pubDriver.culler, 'hook receives the guarded culler facade');
    assert.equal(pf1.retestPending, false);

    // Frame 2: nonempty recovery dispatch (`cull-retest:actors`) must enforce all 3 consumer modes identically.
    pubTrace.length = 0;
    if (mode === 'no-consumer') {
      assert.throws(
        () => pubDriver.runFrame(
          pubGpu,
          { serial: 2, origin: [0, 0], viewProj: IDENTITY, cut: false, rotation: 0, depth: pubDepth },
          { drawPrepass() { pubTrace.push('prepass'); } },
        ),
        /hooks\.drawRetest/,
      );
      assert.ok(pubTrace.includes('cull-retest:actors'), 'retest dispatched before missing-consumer throw');
    } else if (mode === 'external') {
      const pf2 = pubDriver.runFrame(
        pubGpu,
        { serial: 2, origin: [0, 0], viewProj: IDENTITY, cut: false, rotation: 0, depth: pubDepth },
        { drawPrepass() { pubTrace.push('prepass'); }, externalRetestDraw: true },
      );
      assert.equal(pf2.occlusionActive, true);
      assert.equal(pf2.retestPending, true, 'public culler.register reports retestPending=true for externalRetestDraw');
      assert.ok(pubTrace.includes('cull-retest:actors'));
    } else {
      let retestCalls = 0;
      const pf2 = pubDriver.runFrame(
        pubGpu,
        { serial: 2, origin: [0, 0], viewProj: IDENTITY, cut: false, rotation: 0, depth: pubDepth },
        {
          drawPrepass() { pubTrace.push('prepass'); },
          drawRetest(_g, c) {
            assert.equal(c, pubDriver.culler, 'drawRetest receives guarded culler facade');
            retestCalls++;
            pubTrace.push('retest-draw');
          },
        },
      );
      assert.equal(retestCalls, 1, 'public culler.register invokes drawRetest exactly once');
      assert.equal(pf2.retestPending, false, 'drawRetest cleared retestPending');
      assert.ok(pubTrace.includes('cull-retest:actors') && pubTrace.includes('retest-draw'));
    }
    pubDriver.dispose();
  }
});

test('C4-D driver: resize (1920x1200 <-> 1440x900 <-> custom) invalidates Hi-Z, disposes stale kernels, keeps pyramid textures', () => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const driver = createC4GpuDriver({ bones: bonesTexture(1), ledger });
  const handle = driver.registerCullKind(testKind('actors', 16));
  packGroup(handle.groups, 0, 0, 0, -5, 1, 0, 1, handle.kind, 0);
  handle.setCounts(1, 1);

  const depth = new T.DepthTexture(1920, 1200);
  depth.type = T.FloatType;
  const initialHiZ = driver.hiZ.slice();
  assert.equal(initialHiZ.length, 5);
  const gpu = { compute() {} } as unknown as T.WebGPURenderer;
  const hooks = { drawPrepass() {}, drawRetest() {} };

  // Warm at 1920x1200.
  driver.runFrame(gpu, { serial: 1, origin: [0, 0], viewProj: IDENTITY, cut: true, depth }, hooks);
  const steady1 = driver.runFrame(gpu, { serial: 2, origin: [0, 0], viewProj: IDENTITY, cut: false, depth }, hooks);
  assert.equal(steady1.occlusionActive, true);
  assert.deepEqual(driver.viewportSize(), [1920, 1200]);

  // Sequence: 1920x1200 -> 1440x900 (explicit resize) -> 1280x720 (implicit depth resize) -> 1920x1200 (explicit resize).
  const transitions: Array<{ w: number; h: number; explicit: boolean; serial: number }> = [
    { w: 1440, h: 900, explicit: true, serial: 3 },
    { w: 1280, h: 720, explicit: false, serial: 5 },
    { w: 1920, h: 1200, explicit: true, serial: 7 },
  ];
  for (const step of transitions) {
    const beforeKernels = driver.culler.hiZKernels(depth);
    const disposedNames: string[] = [];
    beforeKernels.forEach(k => k.addEventListener('dispose', () => disposedNames.push(k.name)));
    const img = depth.image as { width: number; height: number };
    img.width = step.w; img.height = step.h;
    if (step.explicit) driver.resize(step.w, step.h, depth);

    // Resize frame: even if caller passed cut: false, Hi-Z is invalidated so occlusion stays off!
    const rResize = driver.runFrame(gpu, { serial: step.serial, origin: [0, 0], viewProj: IDENTITY, cut: false, depth }, hooks);
    assert.equal(rResize.cullCut, true, `${step.w}x${step.h}: resize forces cullCut`);
    assert.equal(rResize.occlusionActive, false, `${step.w}x${step.h}: stale pyramid not read on resize frame`);
    assert.equal(rResize.hiZRebuilt, true, `${step.w}x${step.h}: rebuilt Hi-Z`);
    assert.deepEqual(disposedNames, ['hiz:0', 'hiz:1', 'hiz:2', 'hiz:3', 'hiz:4']);
    assert.deepEqual(driver.viewportSize(), [step.w, step.h]);

    // Verify new L0 kernel spans match the resized depth dimensions.
    const l0Code = buildCompute(driver.culler.hiZKernels(depth)[0]).code;
    assert.match(l0Code, new RegExp(`hizSpan\\( nodeVar0, 960u, ${step.w}u \\)`));
    assert.match(l0Code, new RegExp(`hizSpan\\( nodeVar1, 600u, ${step.h}u \\)`));

    // Pyramid textures themselves stay resident (fixed 960x600, 3,069,120 B).
    assert.deepEqual(driver.hiZ, initialHiZ);
    assert.equal(ledger.rows().get(C4_LEDGER_ROWS.hiZ), HIZ_BYTES);

    // Next steady frame resumes occlusion against the newly built pyramid!
    const rNext = driver.runFrame(gpu, { serial: step.serial + 1, origin: [0, 0], viewProj: IDENTITY, cut: false, depth }, hooks);
    assert.equal(rNext.occlusionActive, true, `${step.w}x${step.h}: occlusion resumes after rebuild`);
  }
  driver.dispose();
});

test('C4-D driver: EnvTargets.hiZ exposure (High vs Smooth) and E1 CPU vegetation culling separation', t => {
  // High mode: exposes 5-level r32float pyramid (3,069,120 B).
  const highLedger = createGpuLedger(LEDGER_CAP.high);
  const high = createC4GpuDriver({ bones: bonesTexture(1), ledger: highLedger });
  const outTex = new T.Texture(), motionTex = new T.Texture(), depthTex = new T.DepthTexture(1920, 1200);
  const targets = high.createEnvTargets(outTex, motionTex, depthTex);
  assert.equal(targets.hiZ.length, 5);
  assert.equal(targets.hiZ, high.hiZ);
  assert.equal(highLedger.rows().get(C4_LEDGER_ROWS.hiZ), 3_069_120);
  const rebound = high.bindTargets({ output: outTex, motionDepth: motionTex, depth: depthTex, hiZ: [] });
  assert.equal(rebound.hiZ.length, 5);

  // E1 CPU culling separation against a real E1 window (`win.culler.kinds`).
  const env = realEnvFixture();
  t.after(() => env.owner.dispose());
  high.syncCpuCulledWindow({ culler: env.culler });
  assert.ok(env.culler.kinds.length > 0, 'E1 window registers CPU-culled kinds');
  const cpuKindName = env.culler.kinds[0].name;
  assert.equal(high.isCpuCulled(cpuKindName), true);
  assert.equal(high.isCpuCulled('chimps-lod0'), false);
  // Registering an E1 CPU-culled window kind on the GPU culler is rejected (no double culling).
  assert.throws(() => high.registerCullKind(testKind(cpuKindName, 64)), /already culled on the CPU/);
  // Handing off a kind while it STILL lives in the mounted window's CPU culler MUST throw!
  assert.throws(() => high.handoffCpuKind(cpuKindName), /remains active in mounted win\.culler\.kinds/);
  assert.equal(high.isCpuCulled(cpuKindName), true);
  // Registering an actor kind succeeds cleanly.
  const actorHandle = high.registerCullKind(testKind('chimps-lod0', 160));
  assert.equal(actorHandle.cullKind.name, 'chimps-lod0');
  // Removing the kind from the mounted window's CPU culler list and re-syncing unlocks GPU registration.
  const remainingKinds = env.culler.kinds.filter(k => k.name !== cpuKindName);
  high.syncCpuCulledWindow({ culler: { kinds: remainingKinds } });
  assert.equal(high.isCpuCulled(cpuKindName), false);
  const migratedHandle = high.registerCullKind(testKind(cpuKindName, 64, { owner: 'env' }));
  assert.equal(migratedHandle.cullKind.name, cpuKindName);
  // Failed sync while GPU handle is live MUST throw AND preserve previous windowCpuKinds state!
  assert.throws(
    () => high.syncCpuCulledWindow({ culler: { kinds: [{ name: cpuKindName }, { name: 'new-window-only' }] } }),
    /overlaps live GPU cull kind/,
  );
  assert.equal(high.isCpuCulled(cpuKindName), false, 'failed sync did not corrupt active ownership');
  assert.equal(high.isCpuCulled('new-window-only'), false, 'failed sync did not leak partial list');
  if (remainingKinds.length > 0) {
    assert.equal(high.isCpuCulled(remainingKinds[0].name), true, 'failed sync preserved prior window CPU kinds');
  }
  // Dispose GPU handle, unmount (sync null), remount with cpuKindName back -> authoritative CPU ownership restored!
  migratedHandle.dispose();
  high.syncCpuCulledWindow(null);
  high.syncCpuCulledWindow({ culler: env.culler });
  assert.equal(high.isCpuCulled(cpuKindName), true);
  assert.throws(() => high.registerCullKind(testKind(cpuKindName, 64)), /already culled on the CPU/);
  high.dispose();

  // Mount-scoped handoff on static cpuCulledKinds expires after sync(null) -> remount!
  const scoped = createC4GpuDriver({ bones: bonesTexture(1), smooth: true, cpuCulledKinds: ['rocks'] });
  assert.equal(scoped.isCpuCulled('rocks'), true);
  scoped.handoffCpuKind('rocks');
  assert.equal(scoped.isCpuCulled('rocks'), false, 'handed off for current mount generation');
  scoped.syncCpuCulledWindow(null);
  assert.equal(scoped.isCpuCulled('rocks'), true, 'handoff expired on sync(null)');
  scoped.syncCpuCulledWindow({ culler: { kinds: [{ name: 'rocks' }] } });
  assert.equal(scoped.isCpuCulled('rocks'), true, 'remount containing rocks stays CPU-owned');
  assert.throws(() => scoped.registerCullKind(testKind('rocks', 32)), /already culled on the CPU/);
  assert.throws(() => scoped.culler.register(testKind('rocks', 32)), /already culled on the CPU/, 'public culler.register also rejects CPU-owned rocks');
  scoped.dispose();

  // Reverse-order guard + failed-sync state preservation.
  const guardDriver = createC4GpuDriver({ bones: bonesTexture(1), smooth: true });
  guardDriver.syncCpuCulledWindow({ culler: { kinds: [{ name: 'ferns' }] } });
  guardDriver.registerCullKind(testKind('rocks', 32));
  assert.throws(
    () => guardDriver.syncCpuCulledWindow({ culler: { kinds: [{ name: 'rocks' }, { name: 'palms' }] } }),
    /overlaps live GPU cull kind/,
  );
  assert.equal(guardDriver.isCpuCulled('ferns'), true, 'prior window kind preserved after failed sync');
  assert.equal(guardDriver.isCpuCulled('palms'), false, 'rejected window kind not applied');
  guardDriver.dispose();

  // Smooth mode: frustum-only, empty hiZ array, 0 B hiZ row.
  const smoothLedger = createGpuLedger(LEDGER_CAP.smooth);
  const smooth = createC4GpuDriver({ bones: bonesTexture(1), ledger: smoothLedger, smooth: true });
  assert.equal(smooth.smooth, true);
  assert.equal(smooth.hiZ.length, 0);
  assert.equal(smooth.createEnvTargets(outTex, motionTex, depthTex).hiZ.length, 0);
  assert.equal(smoothLedger.rows().has(C4_LEDGER_ROWS.hiZ), false);
  assert.equal(smooth.ledgerSnapshot().hiZ, 0);
  smooth.dispose();
});

test('C4-D driver: GpuLedger rows, fence retirement, and disposal keep borrowed resources untouched', () => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const bones = bonesTexture(2);
  const bind = createBindBuffer(32).attribute;
  const { pos: morphPos, nrm: morphNrm } = createMorphTextures(32, 2);
  const depth = new T.DepthTexture(1920, 1200);
  depth.type = T.FloatType;

  let bonesDisposed = false, morphPosDisposed = false, morphNrmDisposed = false, depthDisposed = false;
  bones.addEventListener('dispose', () => { bonesDisposed = true; });
  morphPos.addEventListener('dispose', () => { morphPosDisposed = true; });
  morphNrm.addEventListener('dispose', () => { morphNrmDisposed = true; });
  depth.addEventListener('dispose', () => { depthDisposed = true; });

  const driver = createC4GpuDriver({ bones, ledger });
  const sk = driver.registerSkinKind({ name: 'face', vertexCount: 32, bind, morphPos, morphNrm, morphTargets: 2 });
  driver.acquireSkinJob(0, sk);
  const ch = driver.registerCullKind(testKind('chimps-lod0', 64));
  packGroup(ch.groups, 0, 0, 0, -5, 1, 0, 4, ch.kind, 0);
  ch.setCounts(4, 1);

  const snap = driver.ledgerSnapshot();
  assert.equal(snap.skinPool, C4_EXPECTED_BYTES.skinPool);
  assert.equal(snap.skinJobs, C4_EXPECTED_BYTES.skinJobs);
  assert.equal(snap.skinAnchors, C4_EXPECTED_BYTES.skinAnchors);
  assert.equal(snap.cullViews, 320);
  assert.equal(snap.hiZ, HIZ_BYTES);
  assert.equal(snap.handles, ch.bytes);
  assert.equal(snap.total, ledger.used());

  const freedAttrs: unknown[] = [];
  const disposedNodes: string[] = [];
  const gpu = {
    compute() {},
    _attributes: { delete: (a: unknown) => { freedAttrs.push(a); } },
  } as unknown as T.WebGPURenderer;

  driver.runFrame(gpu, { serial: 9, origin: [0, 0], viewProj: IDENTITY, cut: true, depth }, { drawPrepass() {} });
  for (const entry of driver.collectComputeNodes(depth)) {
    entry.node.addEventListener('dispose', () => disposedNodes.push(entry.name));
  }
  const hiZTextures = driver.hiZ.slice();
  let hiZDisposed = 0;
  hiZTextures.forEach(tex => tex.addEventListener('dispose', () => { hiZDisposed++; }));

  ledger.submit(9);
  const totalBefore = ledger.used();
  driver.dispose();
  assert.equal(driver.disposed, true);
  assert.equal(driver.hiZ.length, 0);
  assert.equal(hiZDisposed, 5, 'all 5 owned Hi-Z textures disposed');
  assert.ok(disposedNodes.includes('skin:face') && disposedNodes.includes('hiz:0') && disposedNodes.includes('cull:chimps-lod0'));
  // Owned attributes freed, borrowed bind buffer NOT freed.
  assert.ok(freedAttrs.includes(driver.skinning.pool) && freedAttrs.includes(driver.skinning.jobs) && freedAttrs.includes(driver.skinning.anchors));
  assert.ok(freedAttrs.includes(ch.indirect) && freedAttrs.includes(ch.visible));
  assert.equal(freedAttrs.includes(bind), false, 'borrowed bind buffer untouched');
  assert.equal(bonesDisposed, false, 'borrowed bones texture untouched');
  assert.equal(morphPosDisposed, false, 'borrowed morphPos untouched');
  assert.equal(morphNrmDisposed, false, 'borrowed morphNrm untouched');
  assert.equal(depthDisposed, false, 'borrowed scene depth texture untouched');

  // Fenced until serial 9 retires.
  assert.equal(ledger.used(), totalBefore);
  assert.equal(ledger.pending(), totalBefore);
  assert.equal(ledger.rows().size, 0, 'all live ledger rows released');
  ledger.retire(9);
  assert.equal(ledger.used(), 0);
  assert.equal(ledger.pending(), 0);

  // Disposal is idempotent; post-dispose calls reject cleanly.
  driver.dispose();
  assert.throws(() => driver.beginFrame({ serial: 10, origin: [0, 0], viewProj: IDENTITY, cut: true, depth }), /disposed/);
});

test('C4-D driver WGSL: 0 samplers across all compute and vertex stages via Three r186', () => {
  const bones = bonesTexture(2);
  const driver = createC4GpuDriver({ bones });
  const { pos, nrm } = createMorphTextures(256, 25);
  setMorphDelta(pos, nrm, 0, 0, 0.01, 0, 0, 0, 0, 0);
  driver.registerSkinKind({ name: 'face', vertexCount: 256, bind: createBindBuffer(256).attribute, morphPos: pos, morphNrm: nrm, morphTargets: 25 });
  driver.registerSkinKind({ name: 'body', vertexCount: 512, bind: createBindBuffer(512).attribute, morphTargets: 0 });
  const handle = driver.registerCullKind(testKind('chimps-lod0', 160, { lightMask: 0b111 }));
  const depth = new T.DepthTexture(1920, 1200);
  depth.type = T.FloatType;

  // All compute shaders: 2 skin kernels + 4 culler kernels + 5 Hi-Z reduction kernels = 11 compute stages.
  const nodes = driver.collectComputeNodes(depth);
  assert.equal(nodes.length, 11, '2 skin + 4 culler + 5 Hi-Z compute nodes');
  for (const { name, node } of nodes) {
    const { code, bindings } = buildCompute(node);
    assert.equal(countSamplers(code), 0, `${name}: 0 WGSL samplers`);
    assert.equal(bindings.filter(b => b === 'NodeSampler').length, 0, `${name}: 0 NodeSampler bindings`);
    assert.doesNotMatch(code, /textureSample/, `${name}: load-only`);
    assert.ok(countSampled(code) <= 16, `${name}: sampled textures within WebGPU floor`);
    assert.ok(countStorageBuffers(code) <= 8, `${name}: storage buffers within WebGPU floor`);
  }

  // Vertex stage reading both compute-skinning viewPosition/previousViewPosition/normal/tangent AND culler visible list.
  const visRead = storage(handle.visible, 'uint', (handle.visible.array as Uint32Array).length).toReadOnly();
  const base = uint(0), jobIdx = uint(0);
  const inst = visRead.element(uint(handle.visibleBase(0)).add(vertexIndex.mod(uint(160))));
  const mat = new T.MeshBasicNodeMaterial();
  mat.positionNode = driver.skinning.viewPosition(base, jobIdx)
    .add(driver.skinning.previousViewPosition(base, jobIdx).mul(0))
    .add(driver.skinning.normal(base).mul(0))
    .add(driver.skinning.tangent(base).xyz.mul(0))
    .add(positionLocal.mul(inst.toFloat().mul(0)));
  const vert = buildVertex(mat);
  assert.match(vert.code, /@vertex/);
  assert.equal(countSamplers(vert.code), 0, 'vertex stage binds 0 samplers');
  assert.equal(vert.bindings.filter(b => b === 'NodeSampler').length, 0);
  assert.ok(countStorageBuffers(vert.code) <= 8);

  // Check unused import hygiene: createGpuCuller standalone smooth mode matches driver smooth mode.
  const standalone = createGpuCuller({ hiZ: null });
  assert.equal(standalone.hiZ.length, 0);
  standalone.dispose();
  driver.dispose();
});

}
