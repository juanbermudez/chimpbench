import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { GCProfiler, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as T from 'three/webgpu';
import { mrt, pmremTexture, texture, uniform } from 'three/tsl';
import { createWorld } from '../src/simulation';
import { createCreatures, type CreatureFrame } from '../src/render/creatures';
import type { KineticSnapshot, SupportLoads } from '../src/render/env/env-contract';
import { createCuller } from '../src/render/env/cells';
import { createFieldEnv, type EnvWindow } from '../src/render/env/field-env';
import { createOccluderTable } from '../src/render/env/occluders';
import { biomeEffects, createEnvState, createSharedUniforms, Owner } from '../src/render/env/shared';
import { brokenLogGeometry, createGroundMaterial, createRockGeometry, createTerrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures } from '../src/render/env/vegetation';
import { createWater, waterInputs } from '../src/render/env/water';
import { fruitInFlight } from '../src/render/physics';
import { createEmptyKinetics, createEmptyLoads, createEnvFrame } from '../src/render/webgpu/env-bridge-stub';
import { createEnvPasses } from '../src/render/webgpu/env-passes';
import { createGpuLedger, type GpuLedger } from '../src/render/webgpu/ledger';
import { createWave2FrameCoupler, forwardJoinedCreatureRipple } from '../src/render/webgpu/scene-webgpu';
import { CAUSTIC_TILE_BYTES, FLOW_CHART_BITS_BYTES, FLOW_CHART_BYTES, FlowChart } from '../src/render/webgpu/stream-optics';
import { PHYSICS_KERNELS } from '../src/render/webgpu/physics-env';
import { createMudSurfaceHook, WAVE4_ENV_LEDGER_ROW } from '../src/render/webgpu/w4-bridge';
import { createWave4Scene, createWave4SceneGpu } from '../src/render/webgpu/w4-scene-wiring';
import { prepassOutputs, sceneOutputs } from '../src/render/webgpu/webgpu-post';
import { installDom, stubContainer } from './helpers/dom-stub';
import { createShaderBuilder, stageBindings } from './helpers/wgsl-build';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
installDom();
if (typeof Path2D === 'undefined') Object.assign(globalThis, { Path2D: class {
  moveTo() {} lineTo() {} quadraticCurveTo() {} bezierCurveTo() {} closePath() {} arc() {} ellipse() {} rect() {}
} });

const createElement = document.createElement.bind(document);
document.createElement = ((tag: string) => {
  const element = createElement(tag);
  return tag !== 'canvas' ? element : Object.assign(element, {
    getContext: () => new Proxy({
      createRadialGradient() { return { addColorStop() {} }; },
      createLinearGradient() { return { addColorStop() {} }; },
      createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
      getImageData(_x: number, _y: number, w: number, h: number) {
        return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
      },
    }, { get(target, key) { return Reflect.get(target, key) ?? (() => {}); } }),
  });
}) as typeof document.createElement;

function fixture({ wave3 = true, wave4 = true, streamed = false } = {}) {
  const owner = new Owner(), windowOwner = owner.own(new Owner());
  const scene = new T.Scene(), world = createWorld(48), ledger = createGpuLedger(512 * 1024 ** 2);
  const tex = () => {
    const map = owner.own(new T.DataTexture(new Uint8Array(8 * 8 * 4).fill(128), 8, 8));
    map.minFilter = map.magFilter = T.LinearFilter;
    map.needsUpdate = true;
    return map;
  };
  const noise = tex(), u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const field = streamed ? createFieldEnv(world, u, owner) : null;
  const pmrem = owner.own(new T.RenderTarget(384, 512, { type: T.HalfFloatType, depthBuffer: false }));
  Object.assign(pmrem.texture, { mapping: T.CubeUVReflectionMapping, isPMREMTexture: true });
  scene.environment = pmrem.texture; scene.environmentNode = pmremTexture(pmrem.texture);
  const options = {
    scene, uniforms: u, world, field, ledger, wave3: wave3 ? ledger : undefined, wave4: wave4 ? ledger : undefined,
    sceneOutputs: (o: Parameters<typeof sceneOutputs>[0]) => mrt({ motionDepth: sceneOutputs(o) }),
    prepassOutputs: (o: Parameters<typeof prepassOutputs>[0]) => mrt({ motionDepth: prepassOutputs(o) }),
  };
  const passes = owner.own(createEnvPasses(options));
  function window(own = windowOwner): EnvWindow {
    const culler = own.own(createCuller()), occ = createOccluderTable(), rainAtlas = tex();
    const groundMaterial = createGroundMaterial(u, own, { albedo: tex(), normal: tex(), mean: new T.Vector4(.2,.18,.12,.5) }, rainAtlas);
    const terrain = createTerrain(world, u, own, occ, culler, { kit: {
      groundMaterial, farMaterial: own.own(new T.MeshStandardMaterial()), rockMaterial: own.own(new T.MeshStandardMaterial()),
      rockGeometry: own.own(createRockGeometry(48)), logGeometry: own.own(brokenLogGeometry(127)),
      logMaterial: own.own(new T.MeshStandardMaterial()), rainAtlas, waterSlopes: tex(),
    } });
    const kit = vegetationFromTextures(48, u, own, false, { atlas: tex(), leafDetail: tex(), bark: tex(), barkNormal: tex() });
    return { owner: own, culler, occ, terrain, vegetation: createVegetation(world, terrain, u, own, occ, culler, { kit }),
      water: createWater(terrain, u, own), origin: [0, 0] };
  }
  const camera = new T.PerspectiveCamera(44, 1.6, .35, 900);
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  Object.assign(camera, { _reversedDepth: true });
  camera.position.set(0, 12, 20); camera.lookAt(0, 0, 0); camera.updateProjectionMatrix(); camera.updateMatrixWorld();
  const target = owner.own(new T.RenderTarget(32, 32, { count: 2, type: T.HalfFloatType }));
  target.depthTexture = owner.own(new T.DepthTexture(32, 32));
  const targets = { output: target.textures[0], motionDepth: target.textures[1], depth: target.depthTexture, hiZ: [] };
  const bones = owner.own(new T.DataTexture(new Float32Array(16), 4, 1, T.RGBAFormat, T.FloatType));
  return { owner, scene, world, field, ledger, u, passes, window, camera, target, targets, bones };
}

function nativeFixture(gpu: T.WebGPURenderer, ledger: GpuLedger, record = true) {
  const trace: string[] = [];
  const nativeBuffers = new Set<string>(), nativeTextures = new Set<string>();
  const shaders = new Set<string>();
  const backend = gpu.backend as unknown as { get(object: object): { texture?: GPUTexture; buffer?: GPUBuffer } };
  function textureResource(label: string, width: number, height: number, bytes: number, object?: T.Texture) {
    const scope = ledger.scope()!;
    const ticket = ledger.created(scope.name, scope.owner, bytes, object);
    nativeTextures.add(label);
    const tex = { label, width, height, createView() { return { tex }; }, destroy() {
      nativeTextures.delete(label); ledger.destroyed(ticket);
    } };
    return tex as unknown as GPUTexture;
  }
  function bufferResource(label: string, bytes: number) {
    const scope = ledger.scope()!;
    const ticket = ledger.created(scope.name, scope.owner, bytes);
    nativeBuffers.add(label);
    return { label, destroy() { nativeBuffers.delete(label); ledger.destroyed(ticket); } } as GPUBuffer;
  }
  Object.assign(gpu, { _attributes: {
    update(attribute: T.StorageBufferAttribute) {
      backend.get(attribute).buffer ??= bufferResource('E3 stream bitset', attribute.array.byteLength);
    },
    delete(attribute: T.StorageBufferAttribute) {
      const record = backend.get(attribute);
      record.buffer?.destroy(); record.buffer = undefined;
    },
  } });
  gpu.initTexture = object => {
    const data = backend.get(object);
    if (data.texture) return;
    const image = object.image as { width: number; height: number };
    const tex = data.texture = textureResource('E3 chart', image.width, image.height, 524_288, object);
    object.addEventListener('dispose', function destroyTexture() {
      object.removeEventListener('dispose', destroyTexture);
      data.texture = undefined;
      tex.destroy();
    });
  };
  gpu.compute = (node: T.ComputeNode | T.ComputeNode[]) => {
    if (record) trace.push(Array.isArray(node) ? node[0].name : node.name);
  };
  const command = {};
  const pass = {
    setPipeline(p: GPUComputePipeline) { if (record) trace.push(p.label); },
    setBindGroup() {}, dispatchWorkgroups() {}, end() {},
  };
  const encoder = {
    beginComputePass() { return pass; },
    copyTextureToTexture() { if (record) trace.push('wave-copy'); },
    finish() { return command; },
  };
  const device = {
    createBuffer(o: GPUBufferDescriptor) { return bufferResource(o.label!, o.size); },
    createTexture(o: GPUTextureDescriptor) {
      const size = o.size as GPUExtent3DDict;
      return textureResource(o.label!, size.width, size.height!, size.width * size.height! * (o.format === 'rgba16float' ? 8 : 1));
    },
    createShaderModule(o: GPUShaderModuleDescriptor) { shaders.add(o.label!); return o; },
    createComputePipeline(o: GPUComputePipelineDescriptor) { return { label: o.label!, getBindGroupLayout: () => ({}) }; },
    createBindGroup(o: GPUBindGroupDescriptor) { return o; },
    createCommandEncoder() { return encoder; },
    queue: {
      writeBuffer(buffer: GPUBuffer) { if (record) trace.push('upload ' + buffer.label); },
      submit() { if (record) trace.push('submit native'); },
    },
  } as unknown as GPUDevice;
  return { device, trace, nativeTextures, nativeBuffers, shaders };
}

test('live and replay env passes consume W4 poses before real E1 culling and shadows', t => {
  const f = fixture(), sb = createShaderBuilder(), gpu = sb.renderer;
  const first = f.window(), next = f.window(f.owner.own(new Owner()));
  t.after(() => { f.passes.dispose(); f.owner.dispose(); sb.dispose(); });
  const native = nativeFixture(gpu, f.ledger);
  const wave4 = f.passes.wave4!;
  const order: string[] = [];
  for (const window of [first, next]) {
    const update = window.culler.update.bind(window.culler);
    window.culler.update = (...args) => { order.push('window-cull'); update(...args); };
  }
  const consume = wave4.compute.bind(wave4);
  wave4.compute = (frame, poses) => { consume(frame, poses); order.push(`W4-consume-${poses.serial}`); };
  const shadows = f.passes.shadows.bind(f.passes);
  f.passes.shadows = (...args) => { order.push('shadows'); shadows(...args); };
  gpu.setRenderTarget(f.target);
  const saved = gpu.getRenderTarget();
  wave4.configure(f.bones, f.targets.depth, (water, epoch) => {
    assert.ok(water.chart.bitsAttribute && water.chart.texture && water.caustics);
    return createWave4SceneGpu(gpu, native.device, f.ledger, water, epoch);
  });
  let drop = 0, settled = 0, lastFruit = -1;
  const origBegin = first.vegetation.beginDynamics.bind(first.vegetation);
  first.vegetation.beginDynamics = (serial, x, z, rate, reset) => {
    if (reset && serial === 3) assert.equal(lastFruit, 11, 'old owner settles before E1 clears the token');
    origBegin(serial, x, z, rate, reset);
  };
  first.vegetation.fruitDrops = out => {
    if (!drop) return;
    out.count = 1; out.data[0] = 0; out.data[1] = 10; out.data[2] = 0; out.data[3] = 0.025; out.data[7] = drop;
    drop = 0;
  };
  first.vegetation.fruitSettled = (id, _x, y, _z) => {
    assert.ok(Number.isFinite(y)); settled++; lastFruit = id;
  };
  f.passes.mount(first, 1);
  const env = createEnvFrame(first, createEnvState(), f.camera);
  const loads = createEmptyLoads() as Mutable<SupportLoads>;
  const poses = createEmptyKinetics() as Mutable<KineticSnapshot>;
  const coupler = createWave2FrameCoupler();
  const wakes = poses.wakes as Mutable<KineticSnapshot['wakes']>;
  wakes.data.set([1,1,0,0,0.5,0,0.5,1]);
  env.width = env.height = 32; env.dt = 1 / 60; env.epoch = 1;
  function step(serial: number, cut: boolean, simRate = 1, replay = false) {
    env.serial = loads.serial = serial; env.elapsed = serial * env.dt;
    env.cut = env.resetHistory = cut; env.simRate = simRate;
    const before = native.trace.length;
    order.length = 0;
    if (replay) { coupler.prepareReplay(serial); order.push(`publish-${serial}`); }
    else coupler.liveBegin(serial, loads);
    f.passes.begin(env, coupler.loads);
    assert.equal(native.trace.length, before, 'begin leaves kinetic and compute for the publication phase');
    if (!replay) {
      wakes.count = 1;
      poses.serial = serial;
      coupler.liveUpdate(serial, poses);
      order.push(`publish-${serial}`);
    }
    f.passes.compute(gpu, env, coupler.poses);
    assert.equal(wave4.bridge?.phase, 'prepassed');
    f.passes.shadows({} as T.WebGPURenderer, env, () => {});
    assert.deepEqual(order, [`publish-${serial}`, `W4-consume-${serial}`, 'window-cull', 'shadows']);
    f.passes.afterOpaque(gpu, env, f.targets);
    assert.equal(gpu.getRenderTarget(), saved);
    f.passes.finish(serial);
    assert.equal(wave4.bridge?.phase, 'idle');
    return native.trace.slice(before);
  }
  step(1,true);
  assert.equal(wave4.bridge?.environmentBytes, 2_966_272);
  assert.equal(f.ledger.rows().get(WAVE4_ENV_LEDGER_ROW), 2_368_256);
  assert.ok(native.nativeBuffers.has('E3 stream bitset'));
  assert.equal(native.nativeTextures.has('physics.chart.fallback'), false);
  drop = 11;
  const normal = step(2,false);
  assert.ok(normal.indexOf('physics.wind') < normal.indexOf('hiz:0'));
  assert.equal(normal.filter(label => label === 'upload physics.wakeEvents').length, 1);
  assert.equal(fruitInFlight(wave4.bridge!.dynamics.fruit), 1);
  assert.equal(step(3,true).includes('upload physics.wakeEvents'), false);
  assert.equal(settled, 1);
  assert.equal(step(4,false,180).includes('upload physics.wakeEvents'), false);
  drop = 12;
  step(5,false);
  assert.equal(fruitInFlight(wave4.bridge!.dynamics.fruit), 1);
  assert.equal(step(6,false,1,true).includes('upload physics.wakeEvents'), false);

  f.ledger.submit(6);
  f.passes.mount(next, 2);
  assert.equal(lastFruit, 12);
  assert.equal(settled, 2);
  assert.equal(f.ledger.rows().has(WAVE4_ENV_LEDGER_ROW), false);
  assert.equal(native.nativeBuffers.size, 0);
  first.owner.dispose();
  assert.equal(native.nativeTextures.size, 0);
  f.ledger.retire(6);
  assert.equal(f.ledger.pending(), 0);
  env.win = next; env.epoch = 2;
  step(7,true);
  f.passes.dispose(); next.owner.dispose();
  assert.equal(native.nativeBuffers.size, 0);
  assert.equal(native.nativeTextures.size, 0);
  assert.equal(f.ledger.used(), 0);
  assert.deepEqual([...native.shaders].sort(), ['physics.wave.flux','physics.wave.height','physics.wind']);
});

type SurfaceBinding = {
  texture?: T.Texture;
  textureNode?: T.TextureNode;
  nodeUniform?: { array?: unknown };
  update?(): unknown;
};
type SurfaceGroup = { bindings: SurfaceBinding[] };
type SurfaceObject = { object: T.Mesh; getNodeBuilderState(): { createBindings(): SurfaceGroup[] } };

async function trackSurfaceBindings(f: ReturnType<typeof fixture>, t: TestContext) {
  // Exercise Three's actual render-object and binding lifetime. Only the device allocations are simulated.
  async function load<T>(name: string) {
    const path = `three/src/renderers/common/${name}.js`;
    const { default: Class } = await import(path) as { default: new (...args: object[]) => T };
    return Class;
  }
  const [NodeManager, Bindings, RenderObjects, Info] = await Promise.all([
    load<object>('nodes/NodeManager'),
    load<{ getForRender(ro: SurfaceObject): SurfaceGroup[] }>('Bindings'),
    load<{
      get(mesh: T.Mesh, material: T.Material, scene: T.Scene, camera: T.Camera, lights: object, context: object, clipping: null): SurfaceObject;
      readonly _renderObjects: Set<SurfaceObject>;
      dispose(): void;
    }>('RenderObjects'),
    load<object>('Info'),
  ]);
  const sb = createShaderBuilder(), gpu = sb.renderer;
  const ubos = new Map<SurfaceBinding, number>();
  const backend = Object.assign(gpu.backend, {
    createUniformBuffer(binding: SurfaceBinding & { byteLength: number }) { ubos.set(binding, binding.byteLength); },
    destroyUniformBuffer(binding: SurfaceBinding) { assert.ok(ubos.delete(binding)); },
    createBindings() {}, deleteBindGroupData() {}, destroySampler() {},
  });
  const nodes = new NodeManager(gpu, backend), info = new Info(), pipelines = { delete() {} };
  const textures = { get: () => ({}), updateTexture() {}, updateSampler() {} };
  const bindings = new Bindings(backend, nodes, textures, {}, pipelines, info);
  const objects = new RenderObjects(gpu, nodes, {}, pipelines, bindings, info);
  const lights = new T.LightsNode();
  const sceneLights: T.Light[] = [];
  f.scene.traverse(o => { if (o instanceof T.Light) sceneLights.push(o); });
  lights.setLights(sceneLights);
  const context = { id: 1 }, frame = new T.NodeFrame();
  Object.assign(frame, { renderer: gpu, scene: f.scene, camera: f.camera });
  t.after(() => { objects.dispose(); sb.dispose(); });
  return {
    frame, ubos, objects: objects._renderObjects,
    bind(mesh: T.Mesh, material: T.MeshStandardNodeMaterial) {
      const ro = objects.get(mesh, material, f.scene, f.camera, lights, context, null);
      return { ro, groups: bindings.getForRender(ro), state: ro.getNodeBuilderState() };
    },
  };
}

for (const wave4Enabled of [false, true]) test(`window-local shore and pooled surface retirement with Wave 3 off and Wave 4 ${wave4Enabled ? 'on' : 'off'}`, async t => {
  const f = fixture({ wave3: false, wave4: wave4Enabled, streamed: true }), field = f.field!;
  const windows = new Set<EnvWindow>();
  t.after(() => { f.passes.dispose(); for (const win of windows) field.dispose(win); f.owner.dispose(); });
  function build(x: number, z = 0) {
    const steps = field.build(x, z);
    let step = steps.next();
    while (!step.done) step = steps.next();
    windows.add(step.value);
    return step.value;
  }
  const names = ['ground', 'far-ground', 'far-canopy', 'lianas'];
  function surfaces(win: EnvWindow) {
    return names.map(name => {
      const mesh = win.terrain.group.getObjectByName(name) ?? win.vegetation.group.getObjectByName(name);
      assert.ok(mesh instanceof T.Mesh && mesh.material instanceof T.MeshStandardNodeMaterial, name);
      return { mesh, material: mesh.material };
    });
  }
  const first = build(0), next = build(3850);
  const wave4 = f.passes.wave4;
  assert.equal(!!wave4, wave4Enabled);
  wave4?.configure(f.bones, f.targets.depth);
  const env = createEnvFrame(first, createEnvState(), f.camera);
  const loads = createEmptyLoads() as Mutable<SupportLoads>;
  const poses = createEmptyKinetics() as Mutable<KineticSnapshot>;
  env.width = env.height = 32; env.dt = 1 / 60; env.simRate = 1;
  function step(win: EnvWindow, serial: number) {
    env.win = win; env.epoch = env.serial = loads.serial = poses.serial = serial;
    env.focusX = win.origin[0]; env.focusZ = win.origin[1]; env.elapsed = serial / 60;
    f.passes.begin(env, loads);
    f.passes.compute({} as T.WebGPURenderer, env, poses);
    if (wave4) assert.equal(wave4.bridge?.phase, 'prepassed');
    f.passes.finish(serial);
  }
  f.passes.mount(first, 1);
  step(first, 1);
  const render = await trackSurfaceBindings(f, t);
  const firstSurfaces = surfaces(first);
  const firstDraws = firstSurfaces.map(({ mesh, material }) => render.bind(mesh, material));
  const graph = (m: T.MeshStandardNodeMaterial) => [m.colorNode, m.normalNode, m.roughnessNode];
  const visibleGraphs = firstSurfaces.map(({ material }) => graph(material));
  const firstRipples = waterInputs.get(first.water.mesh)!.ripples;
  const nextRipples = waterInputs.get(next.water.mesh)!.ripples;
  const arrays = (groups: SurfaceGroup[]) => groups.flatMap(({ bindings }) => bindings.map(b => b.nodeUniform?.array));
  const stamp = f.u.uContactStamp.value;
  f.passes.prepare(next);
  const nextSurfaces = surfaces(next);
  assert.notEqual(firstSurfaces[0].material, nextSurfaces[0].material);
  assert.notEqual(firstSurfaces[0].material, firstSurfaces[1].material);
  firstSurfaces.forEach(({ material }, i) => graph(material).forEach((node, j) => {
    assert.equal(node, visibleGraphs[i][j], `preparing the next window leaves visible ${names[i]} intact`);
  }));
  assert.ok(arrays(firstDraws[0].groups).includes(firstRipples));
  assert.ok(!arrays(firstDraws[0].groups).includes(nextRipples));
  const pooled = firstSurfaces.slice(1).map(({ material }, i) => {
    assert.equal(nextSurfaces[i + 1].material, material, names[i + 1]);
    return material;
  });
  let groundDisposed = false, pooledDisposals = 0;
  firstSurfaces[0].material.addEventListener('dispose', () => { groundDisposed = true; });
  for (const m of pooled) m.addEventListener('dispose', () => { pooledDisposals++; });

  f.passes.mount(next, 2);
  const nextDraws = nextSurfaces.map(({ mesh, material }) => render.bind(mesh, material));
  const nextUbos = new Set(nextDraws.flatMap(({ groups }) => groups.flatMap(({ bindings }) => bindings))
    .filter(b => render.ubos.has(b)));
  assert.ok(nextUbos.size > 0);
  assert.equal(render.objects.size, 8);
  assert.ok(render.ubos.size > nextUbos.size, 'the departing window still holds its private UBOs');
  function assertActiveBindingsOnly() {
    assert.deepEqual(render.objects, new Set(nextDraws.map(({ ro }) => ro)));
    assert.deepEqual(new Set(render.ubos.keys()), nextUbos);
  }
  field.dispose(first);
  windows.delete(first);
  assertActiveBindingsOnly();
  step(next, 2);
  assert.ok(groundDisposed);
  assert.equal(pooledDisposals, 0);
  assert.equal(f.u.uContactStamp.value, stamp);
  assert.equal(f.u.uGround.value, next.terrain.groundTexture);
  assert.equal(f.u.uHeight.value, next.terrain.heightTexture);

  const retiredMaps: T.Texture[] = [first.terrain.groundTexture, first.terrain.heightTexture];
  const activeMaps: T.Texture[] = [next.terrain.groundTexture, next.terrain.heightTexture];
  function checkBindings(groups: SurfaceGroup[], label: string, pooled: boolean) {
    const ripples = arrays(groups);
    assert.ok(!ripples.includes(firstRipples), `${label} retains an old ripple array`);
    assert.equal(ripples.includes(nextRipples), !pooled, `${label} uses the current ripple array`);
    let terrainBindings = 0;
    for (const { bindings } of groups) for (const binding of bindings) {
      const baked = binding.texture;
      if (!baked || !binding.textureNode) continue;
      assert.ok(!retiredMaps.includes(baked), `${label} bakes a retired terrain map`);
      const image = baked.image as { width?: number; height?: number } | undefined;
      const isSeed = image?.width === 1 && image.height === 1;
      if (isSeed || activeMaps.includes(baked)) {
        binding.textureNode.update(render.frame);
        binding.update?.();
        assert.ok(binding.texture && !retiredMaps.includes(binding.texture), `${label} revives a retired map`);
        if (activeMaps.includes(binding.texture)) {
          terrainBindings++;
          if (pooled) assert.ok(isSeed, `${label} must bake a 1×1 terrain seed`);
        }
      }
    }
    assert.ok(terrainBindings > 0, `${label} must read a live terrain map`);
  }
  nextDraws.forEach(({ state }, i) => checkBindings(state.createBindings(), names[i], i > 0));
  firstDraws.slice(1).forEach(({ state }, i) => checkBindings(state.createBindings(), names[i + 1], true));

  const cancelled = build(3850, 3850);
  f.passes.prepare(cancelled);
  surfaces(cancelled).forEach(({ mesh, material }) => render.bind(mesh, material));
  assert.equal(render.objects.size, 8);
  assert.ok(render.ubos.size > nextUbos.size, 'warming a detached window creates private UBOs');
  field.dispose(cancelled);
  windows.delete(cancelled);
  assertActiveBindingsOnly();
  assert.equal(pooledDisposals, 0);

  f.passes.dispose();
  field.dispose(next);
  windows.delete(next);
  assert.equal(pooledDisposals, pooled.length);
  assert.equal(render.objects.size, 0);
  assert.equal(render.ubos.size, 0);
  assert.equal(f.ledger.used(), 0);
  assert.equal(f.ledger.pending(), 0);
  assert.equal(f.ledger.rows().size, 0);
});

test('contact capsules and R8 stamps use the first frame of each camera and quality mode', t => {
  const f = fixture(), win = f.window(), wave4 = f.passes.wave4!;
  t.after(() => { f.passes.dispose(); f.owner.dispose(); });
  f.passes.mount(win, 1);
  wave4.configure(f.bones, f.targets.depth);
  const ortho = new T.OrthographicCamera(-12, 12, 8, -8, .35, 900);
  ortho.position.copy(f.camera.position);
  ortho.quaternion.copy(f.camera.quaternion);
  ortho.updateMatrixWorld();
  const env = createEnvFrame(win, createEnvState(), f.camera);
  env.epoch = 1; env.dt = 1 / 60; env.simRate = 1; env.width = env.height = 32;
  const loads = createEmptyLoads() as Mutable<SupportLoads>;
  const poses = createEmptyKinetics() as Mutable<KineticSnapshot>;
  const points = new Float64Array(27);
  poses.count = 1;
  poses.rows = [{
    id: 1, hostTree: -1, size: 1, ageS: 0, carried: false, low: true, points,
    vx: 0, vy: 0, vz: 0, massKg: 40, limbContactMask: 0, eventFlags: 0,
    branchSeed: 0, branchU: 0, releaseVX: 0, releaseVY: 0, releaseVZ: 0, eventSerial: 0,
  }];
  const stamp = f.u.uContactStamp.value as T.DataTexture;
  const pixels = stamp.image.data as Uint8Array;
  let eligible = true, readAtConsume = 0;
  const consume = wave4.compute.bind(wave4);
  wave4.compute = (frame, kinetic) => {
    const label = `serial ${frame.serial}`;
    assert.equal(frame.win.vegetation.contacts.mesh.count, eligible ? 5 : 0, label);
    assert.equal(f.u.uContactRect.value.w, +eligible, label);
    assert.equal(pixels.some(value => value !== 0), eligible, label);
    readAtConsume++;
    consume(frame, kinetic);
  };
  function step(camera: T.Camera, smooth: boolean, cut: boolean, expected: boolean) {
    eligible = expected;
    env.serial++; loads.serial = poses.serial = env.serial;
    env.elapsed = env.serial * env.dt;
    env.camera = camera; env.smooth = smooth; env.cut = env.resetHistory = cut;
    for (let i = 0; i < 9; i++) {
      const x = (i % 3 - 1) * .21, z = (Math.floor(i / 3) - 1) * .31;
      points[i * 3] = x; points[i * 3 + 1] = env.win.terrain.walkable(x, z); points[i * 3 + 2] = z;
    }
    f.passes.begin(env, loads);
    f.passes.compute({} as T.WebGPURenderer, env, poses);
    f.passes.finish(env.serial);
  }
  step(f.camera, false, true, true); // First mount.
  step(f.camera, true, true, false);
  step(f.camera, true, false, false);
  step(f.camera, false, true, true);
  step(ortho, false, true, false);
  step(ortho, false, false, false);
  step(f.camera, false, true, true);
  const next = f.window(f.owner.own(new Owner()));
  f.passes.mount(next, 2);
  env.win = next; env.epoch = 2;
  step(f.camera, false, true, true); // A new window in the same camera and tier.
  assert.equal(readAtConsume, env.serial);
});

test('real drinking lips leave the joined water ring empty at 180x and on the following 1x frame', t => {
  const f = fixture(), win = f.window();
  t.after(() => { f.passes.dispose(); f.owner.dispose(); });
  f.passes.mount(win, 1);
  f.passes.wave4!.configure(f.bones, f.targets.depth);
  const actor = f.world.chimps[0];
  f.world.chimps.length = 1;
  actor.alive = true; actor.action = 'drink'; actor.position = [0, 0, 0];
  const env = createEnvFrame(win, createEnvState(), f.camera);
  env.epoch = 1; env.width = env.height = 32; env.dt = 1 / 60;
  const cf: CreatureFrame = {
    dt: env.dt, elapsed: 0, simRate: 180, playbackRate: 180, subTick: 0,
    camera: f.camera, selectedId: actor.id, daylight: 1, rain: 0, highlightTroopId: null,
    layers: { labels: false, social: false, perception: false }, closeView: true, quality: 'high',
    shadowUpdate: true, aspect: f.camera.aspect, heroHint: -1, focusX: 0, focusZ: 0, epoch: 1, serial: 0, cut: true,
  };
  let drinks = 0;
  const creatures = f.owner.own(createCreatures({
    scene: f.scene, world: f.world, container: stubContainer(640, 400),
    groundHeight: () => 0, treeAnchor: () => false,
    waterEdge(_x, _z, out, into) { out.set(1, 0, 0); into?.set(1, 0, 0); return true; },
    ripple(x, z, strength) {
      if (strength === 0.5) drinks++;
      forwardJoinedCreatureRipple(f.passes, env, x, z, strength);
    },
  }));
  const rings = waterInputs.get(win.water.mesh)!.ripples;
  const gpu = {} as T.WebGPURenderer;
  function step(simRate: number) {
    cf.serial = ++env.serial; env.simRate = cf.simRate = cf.playbackRate = simRate;
    env.elapsed = cf.elapsed = env.serial * env.dt;
    env.cut = env.resetHistory = cf.cut = env.serial === 1;
    f.passes.begin(env, creatures.collectSupports(cf));
    creatures.update(cf);
    f.passes.compute(gpu, env, creatures.kinetic.snapshot);
    f.passes.finish(env.serial);
  }
  step(180);
  assert.equal(drinks, 0);
  for (let i = 0; i < 120 && drinks === 0; i++) step(180);
  assert.ok(drinks > 0, 'the actor attempted a drinking ripple at exactly 180x');
  assert.ok(rings.every(r => r.w === 0));
  const before = drinks;
  step(1);
  assert.equal(drinks, before, 'no new drink event on the first 1x frame');
  assert.ok(rings.every(r => r.w === 0));
  for (let i = 0; i < 120 && drinks === before; i++) step(60);
  assert.ok(rings.some(r => r.w === 0.5), 'normal playback writes the same ring through the scene sink');
});

function thinFixture(cap = 1) {
  const ledger = createGpuLedger(cap);
  const owner = new Owner(), texture = owner.own(new T.DataTexture(new Uint8Array(64), 8, 8, T.RedFormat));
  const u = createSharedUniforms(texture, texture, biomeEffects('?biome=all'));
  const bones = owner.own(new T.DataTexture(new Float32Array(16), 4, 1, T.RGBAFormat, T.FloatType));
  const depth = owner.own(new T.DepthTexture(32, 32));
  let fruit = 0, settled = 0;
  const window = (origin: [number, number]) => ({
    origin,
    culler: { kinds: [] },
    vegetation: {
      trunkAt: () => false, limbInfo: () => false,
      vineAnchors(out: { count: number }) { out.count = 0; },
      fruitDrops(out: { count: number; data: Float32Array }) {
        out.count = +!!fruit;
        if (!fruit) return;
        out.data[1] = 3; out.data[3] = 0.025; out.data[7] = fruit;
        fruit = 0;
      },
      fruitSettled() { settled++; },
    },
    terrain: {
      riverDistance: () => 0, poolDistance: () => Infinity, height: () => 0, coverAt: () => 0,
      contactSurface(_x: number, _z: number, out: { waterY: number; solidY: number; ny: number }) {
        out.waterY = 1; out.solidY = 0; out.ny = 1; return true;
      },
    },
    water: { mesh: new T.Mesh() },
  }) as unknown as EnvWindow;
  const win = window([0,0]);
  const frame = createEnvFrame(win, createEnvState(), new T.PerspectiveCamera());
  frame.width = frame.height = 32; frame.epoch = 1; frame.dt = 1 / 60; frame.simRate = 1;
  const wave4 = createWave4Scene({ ledger, world: { trees: [] }, stamp: texture, uniforms: u });
  const loads = createEmptyLoads() as Mutable<SupportLoads>;
  const poses = createEmptyKinetics() as Mutable<KineticSnapshot>;
  function begin(i: number) {
    frame.serial = loads.serial = i; frame.elapsed = i / 60;
    wave4.begin(frame, loads);
  }
  function compute(i: number) {
    poses.serial = i;
    wave4.compute(frame, poses);
  }
  function step(i: number, gpu?: T.WebGPURenderer) {
    begin(i);
    compute(i);
    wave4.finish(i, gpu);
  }
  return { ledger, owner, wave4, win, window, frame, begin, compute, step, depth, bones,
    setFruit(id: number) { fruit = id; }, get settled() { return settled; } };
}

function thinGpuFixture(t: TestContext, cap = 32 * 1024 ** 2) {
  const f = thinFixture(cap), sb = createShaderBuilder();
  const gpu = sb.renderer, native = nativeFixture(gpu, f.ledger);
  const chart = f.owner.own(new FlowChart());
  const water = { chart, caustics: chart.texture, update: () => false };
  t.after(() => { f.wave4.dispose(); f.owner.dispose(); sb.dispose(); });
  function configure(depth: T.Texture | undefined) {
    f.wave4.configure(f.bones, depth, (shared, epoch) => createWave4SceneGpu(gpu, native.device, f.ledger, shared, epoch));
  }
  configure(f.depth);
  f.wave4.mount(f.win, 1, water);
  return { f, gpu, native, chart, configure };
}

for (const kind of ['missing', 'zero-sized'] as const) test(`${kind} scene depth opens CPU Wave 4 without dispatches`, t => {
  const { f, gpu, native, configure } = thinGpuFixture(t);
  f.depth.image.width = 0;
  configure(kind === 'missing' ? undefined : f.depth);
  f.begin(1);
  f.compute(1);
  assert.equal(f.wave4.bridge?.phase, 'prepassed');
  assert.equal(f.wave4.bridge?.environmentBytes, 0);
  f.wave4.finish(1, gpu);
  assert.deepEqual(native.trace, []);
  assert.equal(f.ledger.used(), 0);
});

function assertFruitAfterHandoff(f: ReturnType<typeof thinFixture>) {
  const fruit = f.wave4.bridge!.dynamics.fruit;
  f.frame.cut = f.frame.resetHistory = false;
  f.setFruit(13);
  f.step(2);
  assert.equal(fruitInFlight(fruit), 1, 'the first uncut CPU serial keeps fresh fruit in flight');
  assert.equal(f.settled, 0);
  for (let i = 3; i <= 180 && !f.settled; i++) f.step(i);
  assert.equal(fruitInFlight(fruit), 0);
  assert.equal(f.settled, 1);
  assert.equal(fruit.stats.flushed + fruit.stats.lost, 0, 'the fruit settles through normal physics');
}

test('scene depth invalidated after begin or prepass cannot dispatch Hi-Z', t => {
  for (const stage of ['begun', 'prepassed'] as const) {
    const { f, gpu, native } = thinGpuFixture(t);
    f.begin(1);
    assert.equal(f.wave4.bridge?.hiZ.length, 5);
    if (stage === 'prepassed') f.compute(1);
    f.depth.image.height = 0;
    if (stage === 'begun') {
      f.compute(1);
      assert.equal(f.wave4.bridge?.phase, 'prepassed');
    }
    f.wave4.finish(1, gpu);
    assert.equal(f.wave4.bridge?.environmentBytes, 0);
    assert.equal(native.trace.some(label => label.startsWith('hiz:')), false);
    assert.equal(f.ledger.used(), 0);
    if (stage === 'begun') assertFruitAfterHandoff(f);
  }
});

test('pre-dispatch E3 reservation refusal consumes the current serial on CPU', t => {
  const { f, gpu, native } = thinGpuFixture(t, 5_500_000);
  f.begin(1);
  assert.equal(f.wave4.bridge?.hiZ.length, 5, 'only the shared E3 reservation is refused');
  f.compute(1);
  assert.equal(f.wave4.bridge?.phase, 'prepassed', 'CPU consumed this serial');
  assert.equal(f.wave4.bridge?.environmentBytes, 0);
  f.wave4.finish(1, gpu);
  assert.deepEqual(native.trace, []);
  assert.equal(f.ledger.used(), 0);
  assertFruitAfterHandoff(f);
});

const SHARED_WATER_BYTES = FLOW_CHART_BYTES + FLOW_CHART_BITS_BYTES + CAUSTIC_TILE_BYTES;
const WATER_ROW = 'env:w3:water:1';
for (const wave3OwnsWater of [false, true]) test(`live shortfall releases GPU Wave 4 with ${wave3OwnsWater ? 'Wave 3-owned' : 'adapter-owned'} water`, t => {
  const { f, gpu, native, chart } = thinGpuFixture(t);
  if (wave3OwnsWater) {
    assert.ok(f.ledger.reserve(WATER_ROW, SHARED_WATER_BYTES + 12, 'env'));
    f.ledger.within(WATER_ROW, 'env', () => gpu.initTexture(chart.texture));
  }
  f.step(1, gpu);
  f.frame.cut = f.frame.resetHistory = false;
  f.setFruit(13);
  f.step(2, gpu);
  assert.equal(fruitInFlight(f.wave4.bridge!.dynamics.fruit), 1);
  assert.ok(native.nativeTextures.has('E3 chart'));
  assert.ok(native.nativeBuffers.has('E3 stream bitset'));
  const before = native.trace.length;
  f.ledger.setCap(f.ledger.used());
  const shortfall = f.ledger.created(WAVE4_ENV_LEDGER_ROW, 'env', 1024);
  f.ledger.destroyed(shortfall);
  f.step(3, gpu);
  assert.equal(f.wave4.bridge?.environmentBytes, 0);
  assert.deepEqual(native.trace.slice(before), []);
  assert.equal(f.settled, 1);
  assert.equal(f.ledger.used(), wave3OwnsWater ? SHARED_WATER_BYTES + 12 : 0);
  assert.equal(f.ledger.resident(chart.texture), wave3OwnsWater);
  assert.deepEqual([...f.ledger.rows().keys()], wave3OwnsWater ? [WATER_ROW] : []);
  f.wave4.dispose();
  assert.equal(f.settled, 1);
  assert.equal(f.ledger.resident(chart.texture), wave3OwnsWater);
  f.owner.dispose();
  if (wave3OwnsWater) f.ledger.release(WATER_ROW);
  assert.equal(native.nativeBuffers.size + native.nativeTextures.size, 0);
  assert.equal(f.ledger.used(), 0);
});

test('GPU refusal falls back to CPU, and the departing window keeps its fruit settlement', t => {
  const f = thinFixture(), sb = createShaderBuilder();
  const gpu = sb.renderer;
  t.after(() => { f.wave4.dispose(); f.owner.dispose(); sb.dispose(); });
  const native = nativeFixture(gpu, f.ledger);
  const chart = f.owner.own(new FlowChart());
  const water = { chart, caustics: chart.texture, update: () => false };
  f.wave4.configure(f.bones, f.depth, (shared, epoch) => createWave4SceneGpu(gpu, native.device, f.ledger, shared, epoch));
  f.wave4.mount(f.win, 1, water);
  f.step(1);
  assert.ok(f.wave4.bridge?.physics.localBend);
  assert.equal(f.wave4.bridge?.environmentBytes, 0);
  assert.equal(native.nativeBuffers.size + native.nativeTextures.size, 0);
  f.frame.cut = f.frame.resetHistory = false;
  f.setFruit(12);
  f.step(2);
  assert.equal(fruitInFlight(f.wave4.bridge!.dynamics.fruit), 1);
  const next = f.window([32,0]);
  f.wave4.mount(next, 2);
  assert.equal(f.settled, 1);
  f.frame.win = next; f.frame.epoch = 2;
  f.step(3);
  f.wave4.dispose();
  assert.equal(f.settled, 1);
  assert.equal(f.ledger.used(), 0);
});

for (const useGPU of [false, true]) test(`scene Wave 4 ${useGPU ? 'GPU scheduling' : 'CPU'} steady-state frames do not collect`, t => {
  const f = thinFixture(32 * 1024 ** 2);
  const sb = useGPU ? createShaderBuilder() : undefined;
  const gpu = sb?.renderer;
  t.after(() => { f.wave4.dispose(); f.owner.dispose(); sb?.dispose(); });
  if (gpu) {
    const native = nativeFixture(gpu, f.ledger, false);
    const chart = f.owner.own(new FlowChart());
    f.wave4.configure(f.bones, f.depth, (water, epoch) => createWave4SceneGpu(gpu, native.device, f.ledger, water, epoch));
    f.wave4.mount(f.win, 1, { chart, caustics: chart.texture, update: () => false });
  } else {
    f.wave4.configure(f.bones, f.depth);
    f.wave4.mount(f.win, 1);
  }
  f.step(1, gpu);
  assert.equal(f.wave4.bridge?.hiZ.length, useGPU ? 5 : 0);
  f.frame.cut = f.frame.resetHistory = false;
  for (let i = 2; i <= 3000; i++) f.step(i, gpu);
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  gc();
  const profiler = new GCProfiler();
  profiler.start();
  for (let i = 3001; i <= 13_000; i++) f.step(i, gpu);
  const result = profiler.stop();
  assert.ok(result);
  assert.equal(result.statistics.length, 0);
  t.diagnostic('0 GC events over 10,000 steady-state scene frames');
});

type Stage = { vertex: string; fragment: string; updateNodes: Array<{ update?(frame: unknown): void }> };

function buildGround(sb: ReturnType<typeof createShaderBuilder>, f: ReturnType<typeof fixture>, mesh: T.Mesh): Stage {
  const builder = new T.WGSLNodeBuilder(mesh, sb.renderer) as unknown as {
    scene: T.Scene; camera: T.Camera; material: T.Material; context: { material: T.Material };
    lightsNode: T.LightsNode; environmentNode: T.Node | null; fogNode: T.Node | null;
    updateNodes?: Array<{ update?(frame: unknown): void }>;
    build(): void; vertexShader: string; fragmentShader: string;
  };
  builder.scene = f.scene; builder.camera = f.camera; builder.material = mesh.material as T.Material;
  builder.context.material = builder.material;
  const lights: T.Light[] = [];
  f.scene.traverse(object => { if (object instanceof T.Light) lights.push(object); });
  builder.lightsNode = new T.LightsNode().setLights(lights);
  builder.environmentNode = f.scene.environmentNode ?? null;
  builder.fogNode = f.scene.fogNode ?? null;
  builder.build();
  return { vertex: builder.vertexShader, fragment: builder.fragmentShader, updateNodes: builder.updateNodes ?? [] };
}

function branchLocalDerivatives(wgsl: string): number {
  const scopes: boolean[] = [];
  let conditional = false, count = 0;
  for (const match of wgsl.matchAll(/\b(if|else|switch|for|while|loop|dpdx|dpdy|fwidth)\b|[{}]/g)) {
    const word = match[0];
    if (word === 'dpdx' || word === 'dpdy' || word === 'fwidth') {
      if (scopes.includes(true)) count++;
    } else if (word === '{') {
      scopes.push(conditional);
      conditional = false;
    } else if (word === '}') scopes.pop();
    else conditional = true;
  }
  return count;
}

test('joined ground and bank shader use the existing R8 binding in both tiers', t => {
  const f = fixture(), sb = createShaderBuilder(), win = f.window();
  t.after(() => { f.owner.dispose(); sb.dispose(); });
  f.passes.mount(win, 1);
  const ground = win.terrain.group.getObjectByName('ground');
  assert.ok(ground instanceof T.Mesh);
  const naga = process.env.W4_JOIN_NAGA;
  const temp = naga ? mkdtempSync(join(tmpdir(), 'w4join-wgsl.')) : undefined;
  if (temp) t.after(() => rmSync(temp, { recursive: true }));
  const validate = (label: string, wgsl: string) => {
    if (!naga || !temp) return;
    const path = join(temp, label + '.wgsl');
    writeFileSync(path, wgsl);
    execFileSync(naga, [path], { timeout: 15_000 });
  };
  const trunks = win.vegetation.group.getObjectByName('trunks');
  assert.ok(trunks instanceof T.Mesh);
  for (const smooth of [false, true]) {
    assert.equal(f.passes.setTier(smooth), true);
    const shader = buildGround(sb, f, ground), tier = smooth ? 'Smooth' : 'High';
    const vertex = stageBindings(shader.vertex), fragment = stageBindings(shader.fragment);
    assert.ok(vertex.samplers <= 1, tier);
    assert.ok(fragment.samplers <= (smooth ? 5 : 6), tier);
    assert.ok(fragment.textures <= 16, tier + ' fragment textures');
    if (!smooth) {
      assert.ok(f.scene.environmentNode, 'High rebuild probe requires active PMREM environmentNode');
      for (const mesh of [trunks, ground]) {
        const built = buildGround(sb, f, mesh);
        for (const node of built.updateNodes) {
          node.update?.({ renderer: sb.renderer, scene: f.scene, camera: f.camera, object: mesh, material: mesh.material });
        }
      }
      const rebuilt = stageBindings(buildGround(sb, f, ground).fragment);
      assert.ok(rebuilt.samplers <= 6, 'High post-update ground rebuild samplers');
      assert.ok(rebuilt.textures <= 16, 'High post-update ground rebuild textures');
    }
    assert.equal(branchLocalDerivatives(shader.fragment), 0);
    assert.doesNotMatch(shader.vertex + shader.fragment, /\b(?:NaN|undefined)\b/);
    const stamp = shader.fragment.match(/envContactMud\(\s*(\w+\.\w+|\w+)\s*,/)?.[1];
    assert.ok(stamp, 'ground and bank graph reaches the contact-mud shader');
    const binding = stamp.split('.').at(-1)!;
    assert.doesNotMatch(shader.fragment, new RegExp(`\\b${binding}_sampler\\b`));
    assert.match(shader.fragment, /textureLoad\(stamp,/);
    validate(`${tier}-ground-vertex`, shader.vertex);
    validate(`${tier}-ground-fragment`, shader.fragment);
    t.diagnostic(`${tier} ground and bank ${vertex.samplers}v/${fragment.samplers}f, 0 contact samplers, 0 branch-local derivatives`);
  }
  for (const name of ['wind', 'waveFlux', 'waveHeight'] as const) validate(name, PHYSICS_KERNELS[name]);
  if (naga) t.diagnostic('Naga validated four joined shader stages and the three native E4 compute modules');

  const rect = f.u.uContactRect.value;
  const hook = createMudSurfaceHook(f.u, texture(f.u.uContactStamp.value), uniform(rect));
  for (const [x, z, w] of [[0,0,0], [100,100,1], [0,0,1]]) {
    rect.set(0,0,.125,w);
    const result = hook.normalAt(x,z,[0,0,0],[1,-1]);
    assert.ok(result.every(Number.isFinite));
    assert.ok(Math.abs(Math.hypot(...result)-1) < 1e-7);
  }
});
