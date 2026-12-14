import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import * as T from 'three/webgpu';
import { float, ivec2, positionWorld, texture, textureLoad, uniform, vec3, vec4 } from 'three/tsl';
import { ROW_TEXELS } from '../src/render/creatures/rig';
import { WAVE_DT } from '../src/render/env/physics-env';
import { createPackedGroundQueries, fruitInFlight, type FruitEvents, type VineAnchors } from '../src/render/physics';
import { ANCHOR, ANCHOR_FLOATS, POOL, POOL_WORDS, createBindBuffer, packBindVertex } from '../src/render/webgpu/compute-skinning';
import { createC4GpuDriver, type C4FrameOutput, type CullHandleRuntime } from '../src/render/webgpu/c4-gpu-driver';
import { INDIRECT, GROUP, packGroup } from '../src/render/webgpu/gpu-culler';
import { createGpuLedger, type GpuLedger } from '../src/render/webgpu/ledger';
import type { GpuFormat, GpuKernel, GpuResource, PhysicsFrameInput } from '../src/render/webgpu/physics-env';
import { FLOW_CHART_BYTES, flowChartOrigin } from '../src/render/webgpu/stream-optics';
import { createMudSurfaceHook, createWave4Bridge, WAVE4_ENV_LEDGER_ROW, type Wave4Options } from '../src/render/webgpu/w4-bridge';
import { createShaderBuilder, stageBindings } from './helpers/wgsl-build';

const X = 1600.25, Z = 3200.75;
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const COUNT = 10_000;
const WARM_FRAMES = 3_000;
const CULL_KIND = { name: 'chimp', indexCount: 3, firstIndex: 0, baseVertex: 0, maxInstances: 2, occlusion: true, lightMask: 1 };

class Port {
  readonly resources = new Set<GpuResource>();
  readonly kernels = new Set<GpuKernel>();
  readonly waveParams = new Int32Array(12);
  readonly waveStamps = new Float32Array(256 * 4);
  wakeUploads = 0;
  wakeCount = 0;
  stampUploads = 0;
  bitsUploads = 0;
  causticUploads = 0;
  windDispatches = 0;
  waveDispatches = 0;
  ledger: GpuLedger | null = null;
  failOnWrite = false;
  failOnKernel = false;

  createBuffer(label: string, bytes: number) {
    const resource = { label, bytes };
    this.resources.add(resource);
    return resource;
  }
  createTexture(label: string, width: number, height: number, format: GpuFormat) {
    return this.createBuffer(label, width * height * (format === 'r8unorm' ? 1 : 8));
  }
  createKernel(label: string) {
    if (this.failOnKernel && label === 'physics.wave.flux') throw new Error('test kernel refused');
    const kernel = { label };
    this.kernels.add(kernel);
    return kernel;
  }
  writeBuffer(target: GpuResource, data: ArrayBufferView, byteLength: number) {
    if (this.failOnWrite && this.ledger) {
      this.failOnWrite = false;
      const ticket = this.ledger.created(WAVE4_ENV_LEDGER_ROW, 'env', this.ledger.capBytes + 1);
      this.ledger.destroyed(ticket);
    }
    switch (target.label) {
      case 'physics.wakeEvents': this.wakeUploads++; this.wakeCount = byteLength / 32; break;
      case 'physics.waveParams0': this.waveParams.set(data as Int32Array); break;
      case 'physics.waveStamps': this.stampUploads++; this.waveStamps.set(data as Float32Array); break;
      case 'physics.streamBitset': this.bitsUploads++; break;
    }
  }
  writeTexture(target: GpuResource) { if (target.label === 'physics.caustics') this.causticUploads++; }
  copyTexture() {}
  dispatch(kernel: { label: string }) {
    if (kernel.label === 'physics.wind') this.windDispatches++;
    else this.waveDispatches++;
  }
  destroy(resource: GpuResource) { this.resources.delete(resource); }
  destroyKernel(kernel: GpuKernel) { this.kernels.delete(kernel); }
}

function makeFixture({ cpu = false, trace = false, cap = 16_000_000, stamp = false } = {}) {
  const ledger = createGpuLedger(cap);
  const port = new Port();
  port.ledger = ledger;
  const marks: string[] = [];
  let c4Dispatches = 0;
  const renderer = {
    compute(node: T.ComputeNode) {
      c4Dispatches++;
      if (trace) marks.push(node.name);
    },
  } as unknown as T.WebGPURenderer;
  const bones = new T.DataTexture(new Float32Array(ROW_TEXELS * 4), ROW_TEXELS, 1, T.RGBAFormat, T.FloatType);
  const bone = bones.image.data as Float32Array;
  bone.set(IDENTITY);
  bone[12] = X + 0.125; bone[13] = 0.4375; bone[14] = Z + 0.375;
  const borrowedChart = { label: 'E3.flow', bytes: FLOW_CHART_BYTES };
  const borrowedBitset = { label: 'physics.streamBitset', bytes: 8192 };
  const flow = { origin: new T.Vector2(flowChartOrigin(X) - 0.25, flowChartOrigin(Z) + 0.375),
    texture: new T.DataTexture(), bits: new Uint32Array(8192 / 4) };
  const stampTexture = new T.DataTexture(new Uint8Array(256 * 256), 256, 256, T.RedFormat);
  const rect = new T.Vector4(X, Z, 1 / 12, 0);
  const origin = new Float64Array([X, 0.2, Z]);
  const water = { data: new Float32Array(32 * 8), count: 0 };
  const wakes = { data: new Float32Array(8), count: 0 };
  const kinetic = { serial: 0, count: 0, rows: [], wakes, water, bursts: { data: new Float32Array(0), count: 0 } };
  const physics: PhysicsFrameInput = {
    focusX: X, focusZ: Z, realDt: WAVE_DT, elapsed: 0, simRate: 1,
    farRTS: false, reducedMotion: false, cut: false, frozen: false, paused: false,
    suppressedPlayback: false, backgroundResume: false, windX: 0.25, windZ: 0.125, rain: 0,
    daylight: 1, cover: 0, sunVisible: 1, waterVisible: true, riverDistance: 0, poolDistance: Infinity,
  };
  const c4 = { serial: 0, origin, viewProj: IDENTITY, lightViewProj: [IDENTITY], cut: false, depth: new T.DepthTexture(32, 32) };
  const frame = { epoch: 0, kinetic, physics, c4, loads: { serial: 0, count: 0, ids: new Int32Array(), values: new Float32Array() } };

  const treeCount = 40;
  const trees = Array.from({ length: treeCount }, (_, i) => ({
    id: i, position: [X + 2 + i * 0.5, 0, Z] as const, height: 4,
  }));
  const trunkList = new Float32Array(treeCount * 4);
  for (let i = 0; i < treeCount; i++) trunkList.set([trees[i].position[0], Z, 0.2, 4], i * 4);
  const trunkInput: Wave4Options['trunks'] = [
    { trunkList, trunkAt(id, y, out) { out.set(trees[id].position[0], y, Z, 0.2); return true; } },
    [trees[0], ...trees], () => 0,
  ];
  const fruit = new Float32Array(8);
  let drop = false, wetY = -Infinity, settled = 0, captureY = NaN, captureId = -1, hasVine = false;
  const options: Wave4Options = {
    environment: {
      limbs: { limbInfo: () => false, limbGeometry: () => false },
      mask: { blocked: () => false }, cover: { coverPermille: () => 0 }, ground: { groundMm: () => 0 },
    },
    c4: { bones, skinCapacity: 4, lightViews: 1, hiZSize: { width: 16, height: 16 } },
    gpu: cpu ? undefined : { renderer, physics: port, chart: { texture: borrowedChart, streamBitset: borrowedBitset, flow } },
    ledger, trunks: trunkInput, window: { culler: { kinds: [{ name: 'trees' }] } },
    ground: createPackedGroundQueries((_q, _o, out) => {
      out.solidY = 0; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.waterY = wetY;
      return true;
    }),
    queries: {
      vineAnchors(out: VineAnchors) {
        if (!hasVine) { out.count = 0; return; }
        out.count = 1; out.serial = 1; out.ids[0] = 1;
        out.ends[0] = X; out.ends[1] = 4; out.ends[2] = Z; out.ends[3] = 0.03;
        out.ends[4] = X; out.ends[5] = 1; out.ends[6] = Z; out.ends[7] = 3;
      },
      fruitDrops(out: FruitEvents) {
        out.count = +drop;
        if (drop) out.data.set(fruit);
        drop = false;
      },
      fruitSettled() { throw new Error('packed fruit callback required'); },
      fruitSettledAt(id, p, o) { settled++; captureY = p[o + 1]; captureId = id; },
    },
    mudStamp: stamp ? { texture: stampTexture, rect } : undefined,
  };

  const hooks = {
    drawPrepass() { if (trace) marks.push('prepass'); },
    drawRetest() { if (trace) marks.push('drawRetest'); },
  };
  return {
    options, frame, hooks, flow, port, ledger, marks, borrowedChart, borrowedBitset, origin, stampTexture, rect, wakes, water,
    get settled() { return settled; },
    get settledY() { return captureY; },
    get settledId() { return captureId; },
    get c4Dispatches() { return c4Dispatches; },
    setWater(y: number) { wetY = y; },
    enableVine() { hasVine = true; },
    drop(id: number, y: number) { fruit[0] = X; fruit[1] = y; fruit[2] = Z; fruit[3] = 0.025; fruit[7] = id; drop = true; },
    events(surfaceY = 0.5) {
      wakes.count = 1;
      wakes.data.set([1, 1, X, Z, 0.5, 0.25, 0.5, 1]);
      water.count = 2;
      water.data.set([X, Z, 0.2, surfaceY, 0, 0, -0.025, 1, X, Z + 1, 0.2, surfaceY, 0, 0, -0.025, 2]);
    },
    advance(bridge: ReturnType<typeof createWave4Bridge>, fresh = true) {
      frame.c4.serial++;
      frame.loads.serial++;
      if (fresh) frame.kinetic.serial++;
      frame.physics.elapsed = frame.c4.serial * WAVE_DT;
      bridge.step(frame, hooks);
    },
  };
}

type Bridge = ReturnType<typeof createWave4Bridge>;

function skinOne(bridge: Bridge) {
  const bind = createBindBuffer(1);
  packBindVertex(bind.u32, 0, { position: [0.125, -0.125, 0.125], normal: [0, 1, 0], tangent: [1, 0, 0],
    joints: [0, 0, 0, 0], weights: [1, 0, 0, 0] });
  const kind = bridge.registerSkinKind({ name: 'probe', vertexCount: 1, bind: bind.attribute, morphTargets: 0 });
  const job = bridge.acquireSkinJob(0, kind);
  assert.ok(job);
  return job;
}

function loadGroups(bridge: Bridge, cpuOwned: boolean) {
  const handle = bridge.registerCullKind({ ...CULL_KIND, cpuOwned });
  fillGroups(handle);
  return handle;
}

function fillGroups(handle: CullHandleRuntime): void {
  packGroup(handle.groups, 0, 0.5, 0.3, 0.5, 0.05, 0, 1, handle.kind, 0);
  packGroup(handle.groups, 1, -2, 0.3, 0.5, 0.05, 1, 1, handle.kind, 0);
  handle.setCounts(2, 2);
}

if (process.argv.includes('--w4-gp1') || process.argv.includes('--w4-gp1-c4')) {
  const gc = global.gc;
  assert.ok(gc, 'GP-1 child needs --expose-gc');
  const f = makeFixture();
  const standalone = process.argv.includes('--w4-gp1-c4');
  const bridge = standalone ? null : createWave4Bridge(f.options);
  const driver = standalone ? createC4GpuDriver(f.options.c4) : null;
  const frame = f.frame;
  const hooks = f.hooks;
  const renderer = f.options.gpu!.renderer;
  const output: C4FrameOutput = {
    serial: 0, cut: false, cullCut: false, occlusionActive: false, retestPending: false,
    hiZRebuilt: false, hiZLevels: 0, skinBank: 0, rotation: 0,
  };

  if (bridge) {
    skinOne(bridge);
    loadGroups(bridge, false);
    f.events();
    f.enableVine();
    f.setWater(0.5);
  } else if (driver) {
    const kind = driver.registerSkinKind({ name: 'probe', vertexCount: 1, bind: createBindBuffer(1).attribute, morphTargets: 0 });
    assert.ok(driver.acquireSkinJob(0, kind));
    fillGroups(driver.culler.register(CULL_KIND));
  }
  function bridgeFrame(i: number) {
    frame.c4.serial = i; frame.kinetic.serial = i; frame.loads.serial = i;
    frame.physics.elapsed = i * WAVE_DT;
    frame.physics.focusX = X + (i & 7) * 0.0625;
    if (i % 120 === 0) f.drop(i, 0.75);
    bridge!.step(frame, hooks);
  }
  function standaloneFrame(i: number) {
    frame.c4.serial = i;
    driver!.runFrame(renderer, frame.c4, hooks, output);
  }
  const runFrame = standalone ? standaloneFrame : bridgeFrame;
  function run(from: number, to: number) {
    for (let i = from; i < to; i++) runFrame(i);
  }
  for (let i = 1; i <= WARM_FRAMES; i += 50) run(i, i + 50);
  // Let the renderer-independent compiler tasks and measurement helpers
  // finish warm-up before starting the measured frame sequence.
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < 20; i++) { getHeapStatistics(); performance.now(); }
  const gcTimes: number[] = [];
  const observer = new PerformanceObserver(entries => {
    for (const entry of entries.getEntries()) gcTimes.push(entry.startTime);
  });
  observer.observe({ entryTypes: ['gc'] });
  gc(); gc();
  const before = getHeapStatistics().used_heap_size;
  const begin = performance.now();
  for (let i = WARM_FRAMES + 1; i <= WARM_FRAMES + COUNT; i += 50) run(i, i + 50);
  const end = performance.now();
  const growth = getHeapStatistics().used_heap_size - before;
  await new Promise(resolve => setTimeout(resolve, 40));
  const gcEntries = gcTimes.filter(time => time >= begin && time <= end).length;
  observer.disconnect();
  process.stdout.write(JSON.stringify({
    growth, gcEntries, frames: (bridge?.dynamics.banks.serial ?? output.serial) - WARM_FRAMES, settled: f.settled,
    waveDispatches: f.port.waveDispatches, c4Dispatches: f.c4Dispatches, trunks: bridge?.trunks.count ?? 0,
  }));
  bridge?.dispose();
  driver?.dispose();
} else {

test('E4 shares the 0.125 m chart, caustics and bitset, and gates cut, pause, remount and playback history', t => {
  const f = makeFixture();
  const bridge = createWave4Bridge(f.options);
  t.after(bridge.dispose);
  assert.equal(bridge.environmentBytes, 2_966_272);
  assert.ok(bridge.environmentBytes <= 3_670_016);
  assert.equal(bridge.physics.bytesAllocated + f.borrowedChart.bytes, bridge.environmentBytes);
  assert.equal(f.ledger.rows().get(WAVE4_ENV_LEDGER_ROW), bridge.environmentBytes);
  assert.equal(bridge.sharedResources?.caustics.bytes, 65_536);
  assert.equal(bridge.sharedResources?.streamBitset, f.borrowedBitset);
  assert.equal(f.port.causticUploads, 1);
  f.events();
  f.advance(bridge); // Initial cut.
  assert.equal(bridge.physics.windBinding(), null);
  assert.equal(bridge.physics.waveBinding(), null);
  f.advance(bridge, false); // No replay from the cut snapshot.
  assert.equal(f.port.wakeUploads, 0);
  assert.equal(f.port.stampUploads, 0);
  assert.deepEqual(Array.from(f.port.waveParams.slice(4, 6)), [2, -3]);
  assert.equal(f.port.bitsUploads, 1);
  assert.equal(bridge.trunks.count, 32);
  for (let i = 0; i < 32; i++) assert.equal(bridge.trunks.data[i * 8], X + 2 + i * 0.5);

  f.frame.physics.realDt = 0;
  f.advance(bridge);
  assert.equal(f.port.wakeUploads, 0);
  assert.equal(bridge.physics.windBinding()?.previous, bridge.physics.windBinding()?.current);
  f.frame.physics.realDt = WAVE_DT;
  f.frame.physics.paused = true;
  f.advance(bridge, false);
  assert.equal(f.port.wakeUploads, 0);
  f.frame.physics.paused = false;
  f.advance(bridge, false);
  f.advance(bridge, false);
  assert.equal(f.port.wakeUploads, 1);
  assert.equal(f.port.wakeCount, 1);
  assert.equal(f.port.stampUploads, 1, 'splash and footstep consumed on their first advancing frame');
  assert.equal(f.port.waveParams[9], 0, 'the same serial carries no impulses on a later step');

  for (const rate of [180, 320]) {
    f.drop(rate - 1, 1);
    f.advance(bridge);
    assert.equal(fruitInFlight(bridge.dynamics.fruit), 1);
    const before: number = f.port.wakeUploads;
    f.frame.physics.simRate = rate;
    f.drop(rate, 2);
    f.advance(bridge);
    assert.equal(fruitInFlight(bridge.dynamics.fruit), 0);
    assert.ok(Math.abs(f.settledY - 0.025) < 1e-8);
    assert.equal(bridge.physics.windBinding(), null);
    assert.equal(bridge.physics.waveBinding(), null);
    f.frame.physics.simRate = 1;
    f.frame.physics.realDt = 0;
    f.advance(bridge, false);
    assert.equal(bridge.physics.windBinding(), null);
    assert.equal(bridge.physics.waveBinding(), null);
    f.frame.physics.realDt = WAVE_DT;
    f.advance(bridge, false);
    assert.equal(f.port.wakeUploads, before);
    assert.ok(bridge.physics.windBinding());
    const wave = bridge.physics.waveBinding();
    assert.ok(wave && wave.current === wave.previous);
  }
  assert.equal(f.settled, 4);

  f.drop(400, 1);
  f.advance(bridge);
  f.frame.c4.cut = true;
  f.drop(401, 2);
  f.advance(bridge);
  assert.equal(f.settled, 6);
  assert.equal(fruitInFlight(bridge.dynamics.fruit), 0);
  assert.equal(bridge.physics.windBinding(), null);
  assert.equal(bridge.physics.waveBinding(), null);
  f.frame.c4.cut = false;
  f.advance(bridge, false);
  const beforeRemount = f.port.wakeUploads;
  bridge.remount(f.options.trunks, null);
  f.frame.epoch++;
  f.frame.kinetic.serial = 0;
  f.advance(bridge, false);
  assert.equal(bridge.physics.waveBinding(), null);
  f.advance(bridge, false);
  assert.equal(f.port.wakeUploads, beforeRemount);
  f.advance(bridge);
  assert.equal(f.port.wakeUploads, beforeRemount + 1);

  f.frame.physics.elapsed = 0;
  f.frame.kinetic.serial = 0;
  bridge.step(f.frame, f.hooks);
  assert.equal(bridge.physics.waveBinding(), null);
  f.advance(bridge);
  assert.equal(f.port.wakeUploads, beforeRemount + 2);
});

test('hidden to visible injects the wake, splash and footstep once on the same step', t => {
  const f = makeFixture();
  const bridge = createWave4Bridge(f.options);
  t.after(bridge.dispose);
  f.frame.physics.waterVisible = false;
  f.advance(bridge);
  f.advance(bridge);
  assert.equal(bridge.physics.waveBinding(), null);
  assert.equal(f.port.waveDispatches, 0);
  f.events();
  f.frame.physics.waterVisible = true;
  f.flow.origin.x += 0.125;
  f.flow.texture.needsUpdate = true;
  f.advance(bridge);
  assert.ok(bridge.physics.waveBinding());
  assert.equal(f.port.waveParams[4], 1);
  assert.equal(f.port.bitsUploads, 2);
  assert.equal(f.port.waveParams[9], 4);
  assert.equal(f.port.wakeUploads, 1);
  assert.equal(f.port.stampUploads, 1);
  f.advance(bridge, false);
  assert.equal(f.port.stampUploads, 1);
  assert.equal(f.port.wakeUploads, 1);
  f.frame.physics.backgroundResume = true;
  f.advance(bridge);
  assert.equal(bridge.physics.windBinding(), null);
  assert.equal(bridge.physics.waveBinding(), null);
  f.frame.physics.backgroundResume = false;
  f.advance(bridge, false);
  assert.equal(f.port.wakeUploads, 1);
  assert.equal(f.port.stampUploads, 1);
});

test('the final pose is read at cull and late cut or fast-forward events are retired in that frame', t => {
  const f = makeFixture();
  const bridge = createWave4Bridge(f.options);
  t.after(bridge.dispose);
  f.advance(bridge);
  for (const mode of ['normal', 'cut', 'fast'] as const) {
    f.frame.c4.cut = mode === 'cut';
    f.frame.physics.simRate = mode === 'fast' ? 180 : 1;
    f.frame.c4.serial++;
    f.frame.loads.serial++;
    const wakes = f.port.wakeUploads, stamps = f.port.stampUploads;
    bridge.begin(f.frame);
    assert.equal(f.port.wakeUploads, wakes);
    if (mode !== 'normal') {
      assert.equal(bridge.physics.windBinding(), null);
      assert.equal(bridge.physics.waveBinding(), null);
    }
    f.events();
    f.frame.kinetic.serial++;
    bridge.cull();
    bridge.prepass(f.hooks);
    bridge.buildHiZ();
    bridge.retest(f.hooks);
    assert.equal(f.port.wakeUploads, wakes + +(mode === 'normal'));
    assert.equal(f.port.stampUploads, stamps + +(mode === 'normal'));
    f.frame.c4.cut = false;
    f.frame.physics.simRate = 1;
    f.advance(bridge, false);
    assert.equal(f.port.wakeUploads, wakes + +(mode === 'normal'));
    assert.equal(f.port.stampUploads, stamps + +(mode === 'normal'));
  }
  const wakes = f.port.wakeUploads;
  bridge.step(f.frame, {
    ...f.hooks,
    publishPoses() {
      assert.equal(bridge.phase, 'begun');
      assert.equal(f.port.wakeUploads, wakes);
      f.frame.kinetic.serial++;
    },
  });
  assert.equal(f.port.wakeUploads, wakes + 1);
});

test('remount, dispose and GPU rollback settle an in-flight fruit once while its window owns it', () => {
  for (const action of ['remount', 'dispose', 'register-refusal', 'write-refusal'] as const) {
    const f = makeFixture();
    const bridge = createWave4Bridge(f.options);
    f.advance(bridge);
    f.drop(77, 3);
    f.advance(bridge);
    assert.equal(fruitInFlight(bridge.dynamics.fruit), 1);
    assert.equal(f.settled, 0);
    switch (action) {
      case 'remount':
        bridge.remount(f.options.trunks, f.options.window!);
        assert.equal(bridge.disposed, false);
        for (let i = 0; i < 45; i++) f.advance(bridge, false);
        break;
      case 'dispose':
        bridge.dispose();
        break;
      case 'register-refusal':
        f.ledger.setCap(f.ledger.used());
        assert.throws(() => loadGroups(bridge, false), /fit the GPU ledger/);
        break;
      case 'write-refusal':
        f.port.failOnWrite = true;
        assert.throws(() => f.advance(bridge), /ledger refused/);
        break;
    }
    assert.equal(f.settled, 1, action);
    assert.equal(f.settledId, 77, action);
    assert.ok(Math.abs(f.settledY - 0.025) < 1e-8, action);
    assert.equal(fruitInFlight(bridge.dynamics.fruit), 0, action);
    assert.equal(f.port.stampUploads, 0, action);
    bridge.dispose();
    assert.equal(f.settled, 1, action);
    assert.equal(f.ledger.used(), 0, action);
  }

  const f = makeFixture();
  const bridge = createWave4Bridge(f.options);
  f.advance(bridge);
  f.drop(38, 3);
  f.advance(bridge);
  f.frame.epoch++;
  f.advance(bridge);
  bridge.dispose();
  assert.equal(f.settled, 0, 'a new epoch must never receive an old fruit ID');
});

test('settled fruit uses the existing mud pixels and only finite water rows become splashes', t => {
  const f = makeFixture({ stamp: true });
  const bridge = createWave4Bridge(f.options);
  t.after(bridge.dispose);
  f.advance(bridge);
  const pixels = f.stampTexture.image.data as unknown as Uint8Array;
  const centre = 128 * 256 + 128;
  pixels[100] = 51;
  f.rect.w = 1;

  for (const [id, waterY] of [NaN, -Infinity, 0.5].entries()) {
    f.setWater(waterY);
    f.events(waterY);
    const before = f.port.stampUploads;
    // Drop below the waterline so any splash at settle cannot come from the crossing hook.
    f.drop(id, 0.025);
    for (let i = 0; i < 24 && f.settled <= id; i++) f.advance(bridge, false);
    assert.equal(f.settledId, id);
    assert.equal(f.settled, id + 1);
    assert.ok(Math.abs(f.settledY - 0.025) < 1e-8);
    assert.ok(pixels[centre] > 0);
    assert.equal(pixels[100], 51);
    assert.equal(f.port.stampUploads, before + +(id === 2));
    if (id === 2) {
      assert.equal(f.port.waveParams[9], 2);
      assert.equal(f.port.waveStamps[0], X);
      assert.equal(f.port.waveStamps[1], Z);
    }
    f.advance(bridge, false);
    assert.equal(pixels[centre], 0);
  }

  // Actor rows go through the same finite-water check independently of XPBD.
  f.events(-Infinity);
  f.water.data[11] = NaN;
  const before = f.port.stampUploads;
  f.advance(bridge);
  assert.equal(f.port.stampUploads, before);
});

test('ground and bank mud reuse the E1 WGSL texture binding and guard degenerate normals', t => {
  const f = makeFixture();
  const builder = createShaderBuilder();
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const geometry = new T.PlaneGeometry(), material = new T.MeshBasicNodeMaterial();
  const mesh = new T.Mesh(geometry, material);
  t.after(() => { builder.dispose(); geometry.dispose(); material.dispose(); f.stampTexture.dispose(); });
  const stamp = texture(f.stampTexture);
  const u = { uRain: { value: 0.5 }, uContactRect: { value: f.rect } };
  const hook = createMudSurfaceHook(u, stamp, uniform(f.rect));
  material.fragmentNode = vec4(textureLoad(f.stampTexture, ivec2(0)).r);
  const baseline = builder.build(mesh, scene, camera);
  const detail = hook.surface({
    worldXZ: positionWorld.xz, surfaceNormal: vec3(0), albedo: vec3(0.36, 0.16, 0.05),
    roughness: float(0.85), cavity: float(1), wetness: float(0.25), silt: vec3(0.25, 0.12, 0.05),
  });
  material.fragmentNode = vec4(detail.albedo.add(detail.normal).add(textureLoad(f.stampTexture, ivec2(0)).rrr),
    detail.roughness.add(detail.cavity).add(detail.wetness));
  const shader = builder.build(mesh, scene, camera);
  assert.deepEqual(stageBindings(shader.vertex), stageBindings(baseline.vertex));
  assert.deepEqual(stageBindings(shader.fragment), { samplers: 0, textures: 1 });
  assert.deepEqual(stageBindings(shader.fragment), stageBindings(baseline.fragment));
  assert.match(shader.fragment, /if \(rect\.w <= 0\.0 \|\| rect\.z <= 0\.0 \|\| any\(abs\(q - 0\.5\)/);
  assert.match(shader.fragment, /envSafeSurfaceNormal\(surfaceNormal, vec3f\(0\.0, 1\.0, 0\.0\)\)/);
  assert.doesNotMatch(shader.vertex + shader.fragment, /\b(?:NaN|undefined)\b/);
  const zero = [0, 0, 0] as const, gradient = [0.3, -0.2] as const;
  const gpuSafe = (n: readonly number[]) => n.map(x => x === 0 ? 0 : x);
  assert.deepEqual(gpuSafe(hook.normalAt(X, Z, zero, gradient)), [0, 1, 0]);
  f.rect.w = 1;
  assert.deepEqual(gpuSafe(hook.normalAt(X + 6, Z, zero, gradient)), [0, 1, 0]);
  const active = hook.normalAt(X, Z, zero, gradient);
  assert.ok(active.every(Number.isFinite));
  assert.ok(Math.abs(Math.hypot(...active) - 1) < 1e-12 && active[0] < 0 && active[2] > 0);
});

test('C4 phased GPU dispatch, two-phase retest and disposal own the shared device rows', () => {
  const f = makeFixture({ trace: true });
  const borrowedCaustic = { label: 'E3.caustics', bytes: 65_536 };
  const bridge = createWave4Bridge({ ...f.options, gpu: { ...f.options.gpu!, caustics: borrowedCaustic } });
  assert.equal(bridge.sharedResources?.caustics, borrowedCaustic);
  assert.equal(f.port.causticUploads, 0);
  skinOne(bridge);
  const handle = loadGroups(bridge, false);
  assert.throws(() => bridge.registerCullKind({ ...CULL_KIND, name: 'trees' }), /already culled/);
  assert.throws(() => bridge.buildHiZ(), /requires phase prepassed/);
  bridge.begin(f.frame);
  assert.throws(() => bridge.prepass(f.hooks), /requires phase culled/);
  bridge.cull();
  bridge.prepass(f.hooks);
  bridge.buildHiZ();
  assert.equal(bridge.retest(f.hooks), false);
  assert.equal(bridge.phase, 'idle');
  assert.ok(f.marks.indexOf('skin:probe') < f.marks.indexOf('cull:chimp'));
  assert.ok(f.marks.indexOf('cull:chimp') < f.marks.indexOf('prepass'));
  assert.ok(f.marks.indexOf('prepass') < f.marks.indexOf('hiz:0'));
  assert.equal(f.marks.includes('drawRetest'), false);
  f.marks.length = 0;
  f.advance(bridge);
  assert.ok(f.marks.indexOf('hiz:4') < f.marks.indexOf('cull-retest:chimp') && f.marks.indexOf('cull-retest:chimp') >= 0, f.marks.join(', '));
  assert.equal(f.marks.at(-1), 'drawRetest');

  let hiZDisposed = 0, borrowedDisposed = 0;
  for (const texture of bridge.hiZ) texture.addEventListener('dispose', () => { hiZDisposed++; });
  for (const texture of [f.options.c4.bones, f.frame.c4.depth, f.flow.texture]) {
    texture.addEventListener('dispose', () => { borrowedDisposed++; });
  }
  assert.ok(f.ledger.rows().has(`cull:chimp:${handle.kind}`));
  f.ledger.submit(2);
  bridge.dispose();
  bridge.dispose();
  assert.equal(hiZDisposed, 5);
  assert.equal(borrowedDisposed, 0);
  assert.equal(f.port.resources.size, 0);
  assert.equal(f.port.kernels.size, 0);
  assert.equal(f.ledger.rows().size, 0);
  f.ledger.retire(2);
  assert.equal(f.ledger.used(), 0);
  assert.equal(bridge.sharedResources, null);
  assert.equal(bridge.environmentBytes, 0);
  assert.throws(() => bridge.begin(f.frame), /disposed/);
});

test('full CPU fallback keeps skinning and culling anchored through a 50 m recenter', t => {
  const f = makeFixture({ cpu: true });
  const bridge = createWave4Bridge(f.options);
  t.after(bridge.dispose);
  assert.throws(() => bridge.registerCullKind(CULL_KIND), /cpuOwned: true/);
  assert.throws(() => bridge.registerCullKind({ ...CULL_KIND, name: 'trees', cpuOwned: true }), /already culled/);
  const job = skinOne(bridge);
  const handle = loadGroups(bridge, true);
  f.origin[0] -= 50;
  f.frame.c4.viewProj = IDENTITY.slice();
  f.frame.c4.viewProj[12] = -50;
  handle.groups[GROUP.cx] += 50;
  handle.groups[8 + GROUP.cx] += 50;
  f.advance(bridge);
  f.origin[0] = X;
  f.frame.c4.viewProj[12] = 0;
  handle.groups[GROUP.cx] -= 50;
  handle.groups[8 + GROUP.cx] -= 50;
  f.events();
  f.advance(bridge);
  const anchor = bridge.skinning.anchors.array as Float32Array;
  const pool = new Float32Array((bridge.skinning.pool.array as Uint32Array).buffer);
  const a = job.index * ANCHOR_FLOATS;
  const o = job.poolBase * POOL_WORDS + (bridge.skinning.bank ? POOL.bankB : POOL.bankA);
  const local = [0.25, 0.1125, 0.5];
  for (let i = 0; i < 3; i++) {
    const currentError = Math.abs(anchor[a + ANCHOR.viewNow + i] + pool[o + i] - local[i]);
    const previousError = Math.abs(anchor[a + ANCHOR.viewLast + i] + pool[o + i] - local[i] - (i === 0 ? 50 : 0));
    assert.ok(Math.max(currentError, previousError) < 0.00005);
  }
  assert.equal(handle.indirect.array[INDIRECT.instanceCount], 1);
  assert.equal(handle.visible.array[0], 0);
  assert.equal(bridge.hiZ.length, 0);
  assert.equal(f.c4Dispatches, 0);
  assert.equal(bridge.physics.readWaterRings()?.forwarded, 2);
  assert.equal(bridge.physics.localBend?.count, 1);
  assert.equal(f.ledger.used(), 0);
});

test('ledger refusal unwinds partial mounts, registrations and in-frame residency with queued fruit delivered', () => {
  const first = makeFixture({ cap: 1 });
  assert.throws(() => createWave4Bridge(first.options), /ledger refused/);
  assert.equal(first.port.resources.size, 0);
  assert.equal(first.ledger.used(), 0);
  const later = makeFixture({ cap: 2_966_272 + 5000 });
  assert.throws(() => createWave4Bridge(later.options), /ledger/);
  assert.equal(later.ledger.used(), 0);
  assert.equal(later.port.resources.size, 0);
  assert.equal(later.port.kernels.size, 0);
  const kernel = makeFixture();
  kernel.port.failOnKernel = true;
  assert.throws(() => createWave4Bridge(kernel.options), /test kernel refused/);
  assert.equal(kernel.ledger.used(), 0);
  assert.equal(kernel.port.resources.size, 0);
  assert.equal(kernel.port.kernels.size, 0);

  const reg = makeFixture();
  const regBridge = createWave4Bridge(reg.options);
  reg.ledger.setCap(reg.ledger.used());
  assert.throws(() => loadGroups(regBridge, false), /fit the GPU ledger/);
  assert.equal(regBridge.disposed, true);
  assert.equal(reg.ledger.used(), 0);

  const step = makeFixture();
  let listening = 0;
  const onShortfall = step.ledger.onShortfall;
  step.ledger.onShortfall = fn => {
    listening++;
    const unsub = onShortfall(fn);
    return () => { listening--; unsub(); };
  };
  const stepBridge = createWave4Bridge(step.options);
  step.advance(stepBridge);
  step.setWater(NaN);
  step.drop(41, 0.025);
  for (let i = 0; i < 14; i++) step.advance(stepBridge);
  step.port.failOnWrite = true;
  assert.throws(() => step.advance(stepBridge), /ledger refused/);
  assert.equal(step.settled, 1, 'delivery precedes the failed GPU work');
  assert.equal(step.settledId, 41);
  assert.ok(Math.abs(step.settledY - 0.025) < 1e-8);
  assert.equal(listening, 0);
  assert.equal(stepBridge.disposed, true);
  assert.equal(step.ledger.used(), 0);
  assert.equal(step.port.resources.size, 0);
  assert.equal(step.port.kernels.size, 0);
});

for (const [mode, label] of [
  ['--w4-gp1', 'combined E4, live XPBD and C4'],
  ['--w4-gp1-c4', 'standalone C4'],
] as const) {
  test(`GP-1 ${label} for 10,000 frames after 3,000 warm-up frames`, t => {
    // Complete V8 tier-up during the bounded warm-up. Late background compilation
    // makes the measured heap depend on how busy the host is.
    const receipt = JSON.parse(execFileSync(process.execPath, [
      '--expose-gc', '--no-concurrent-recompilation', '--invocation-count-for-turbofan=1000',
      '--import', 'tsx', fileURLToPath(import.meta.url), mode,
    ], { encoding: 'utf8', timeout: 120_000 }));
    t.diagnostic(JSON.stringify(receipt));
    assert.equal(receipt.frames, COUNT);
    assert.equal(receipt.c4Dispatches, 11 * (COUNT + WARM_FRAMES) - 2);
    if (mode === '--w4-gp1') {
      assert.equal(receipt.trunks, 32);
      assert.ok(receipt.settled > 50);
      assert.equal(receipt.waveDispatches, 2 * (COUNT + WARM_FRAMES - 1));
    }
    assert.equal(receipt.gcEntries, 0);
    assert.ok(receipt.growth <= 65_536, `GP-1 grew by ${receipt.growth} B`);
  });
}

}
