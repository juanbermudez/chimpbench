import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getHeapStatistics } from 'node:v8';
import test from 'node:test';
import * as T from 'three/webgpu';
import { float, mrt, normalWorld, pmremTexture, positionWorld, vec3 } from 'three/tsl';
import { createWorld } from '../src/simulation';
import { createCuller } from '../src/render/env/cells';
import { createOccluderTable } from '../src/render/env/occluders';
import {
  Owner, biomeEffects, createEnvState, createNoiseTexture, createSharedUniforms,
  patchMaterial, readEnvironment,
} from '../src/render/env/shared';
import { brokenLogGeometry, createGroundMaterial, createRockGeometry, createTerrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures } from '../src/render/env/vegetation';
import { createWater } from '../src/render/env/water';
import type { EnvWindow } from '../src/render/env/field-env';
import type { KineticSnapshot, SupportLoads } from '../src/render/env/env-contract';
import { createEnvPasses, type EnvFrame, type EnvTargets } from '../src/render/webgpu/env-passes';
import { LEDGER_CAP, coreRows, createGpuLedger } from '../src/render/webgpu/ledger';
import { portraitLight } from '../src/render/webgpu/webgpu-portrait';
import { sceneOutputs } from '../src/render/webgpu/webgpu-post';
import { shadowBytes } from '../src/render/webgpu/shadows-csm';
import { gtaoBytes } from '../src/render/webgpu/gtao-compute';
import { SH_CALLS_HIGH, SH_CALLS_SMOOTH, shBytes } from '../src/render/webgpu/gi-probes';
import { cloudBytes, cloudSpeed, froxelBytes } from '../src/render/webgpu/froxel-fog';
import { createShaderBuilder, reservedNames, stageBindings } from './helpers/wgsl-build';

function installCanvasStub() {
  const g = globalThis as unknown as { document?: unknown };
  if (g.document) return;
  g.document = {
    createElement() {
      return {
        width: 64, height: 64, style: {},
        getContext() {
          return {
            createRadialGradient() { return { addColorStop() {} }; },
            fillRect() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
            moveTo() {}, lineTo() {}, closePath() {}, save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
            getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
            putImageData() {},
            createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
          };
        },
      };
    },
  };
}

function makeLinearMap(owner: Owner, name: string, size = 8): T.DataTexture {
  const tex = owner.own(new T.DataTexture(new Uint8Array(size * size * 4).fill(128), size, size, T.RGBAFormat));
  tex.name = name;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.wrapS = tex.wrapT = T.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

function createWiredFixture(smooth: boolean, ledger?: ReturnType<typeof createGpuLedger>, withPrepass = false) {
  installCanvasStub();
  const owner = new Owner();
  const world = createWorld(48);
  const scene = new T.Scene();
  // Active PMREM CubeUV environment matching real WebGPU frames after sky.refresh().
  const pmremRT = owner.own(new T.RenderTarget(384, 512, { type: T.HalfFloatType, depthBuffer: false, generateMipmaps: false }));
  Object.assign(pmremRT.texture, { mapping: T.CubeUVReflectionMapping, name: 'PMREM.cubeUv', isPMREMTexture: true });
  scene.environment = pmremRT.texture;
  scene.environmentNode = pmremTexture(pmremRT.texture);

  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const occ = createOccluderTable();
  const culler = owner.own(createCuller());
  culler.enabled = false;
  const litterAlbedo = makeLinearMap(owner, 'litterAlbedo');
  const litterNormal = makeLinearMap(owner, 'litterNormal');
  const rainAtlas = makeLinearMap(owner, 'rainAtlas');
  const waterSlopes = makeLinearMap(owner, 'waterSlopes');
  const groundMaterial = createGroundMaterial(u, owner, { albedo: litterAlbedo, normal: litterNormal, mean: new T.Vector4(0.2, 0.18, 0.12, 0.5) }, rainAtlas);
  const farMaterial = owner.own(new T.MeshStandardMaterial({ color: 0x3a5228, roughness: 0.9 }));
  patchMaterial(farMaterial, u, { ring: false, cloud: true, wet: 0.6 });
  const rockMaterial = owner.own(new T.MeshStandardMaterial({ color: 0x777770, roughness: 0.9 }));
  patchMaterial(rockMaterial, u, { cloud: true, wet: 1, moss: 0.22, forestAO: true, stone: true, fade: 'wood' });
  const logMaterial = owner.own(new T.MeshStandardMaterial({ color: 0x6b5842, roughness: 0.92, map: makeLinearMap(owner, 'logMap'), normalMap: makeLinearMap(owner, 'logNorm') }));
  patchMaterial(logMaterial, u, { cloud: true, wet: 1, moss: 0.55, log: true, forestAO: true, fade: 'wood' });
  const terrain = createTerrain(world, u, owner, occ, culler, {
    kit: {
      groundMaterial, farMaterial,
      rockGeometry: owner.own(createRockGeometry(48)), rockMaterial,
      logGeometry: owner.own(brokenLogGeometry(127)), logMaterial,
      rockDepth: owner.own(new T.MeshDepthMaterial()), logDepth: owner.own(new T.MeshDepthMaterial()),
      rainAtlas, waterSlopes,
    },
  });
  const kit = vegetationFromTextures(48, u, owner, false, {
    atlas: makeLinearMap(owner, 'leafAtlas'),
    leafDetail: makeLinearMap(owner, 'leafDetail'),
    bark: makeLinearMap(owner, 'bark'),
    barkNormal: makeLinearMap(owner, 'barkNorm'),
  });
  const vegetation = createVegetation(world, terrain, u, owner, occ, culler, { kit });
  const water = createWater(terrain, u, owner);
  const win: EnvWindow = { owner, terrain, vegetation, water, occ, culler, origin: [0, 0] };
  const bridge = createEnvPasses({
    scene, world, uniforms: u, ledger, smooth,
    sceneOutputs: o => mrt({ motionDepth: sceneOutputs(o) }),
    prepassOutputs: withPrepass ? o => mrt({ motionDepth: o.normalWorld }) : undefined,
  });
  return { owner, world, scene, u, win, bridge };
}

function makeReversedCamera(perspective = true): T.PerspectiveCamera | T.OrthographicCamera {
  const cam = perspective
    ? new T.PerspectiveCamera(42, 1.6, 0.4, 9000)
    : new T.OrthographicCamera(-48, 48, 30, -30, 0.4, 9000);
  const c = cam as T.Camera & { coordinateSystem: number; _reversedDepth?: boolean };
  c.coordinateSystem = T.WebGPUCoordinateSystem;
  c._reversedDepth = true;
  cam.updateProjectionMatrix();
  if (perspective) cam.position.set(0, 8, 16);
  else cam.position.set(0, 148, 196);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  return cam;
}

function check3dLoads(code: string, label: string): number {
  const vols = [...code.matchAll(/var\s+(\w+)\s*:\s*texture_3d</g)].map(m => m[1]);
  let checked = 0;
  for (const v of vols) {
    for (const m of code.matchAll(new RegExp(`textureLoad\\(\\s*${v},\\s*(\\w+<\\w+>)`, 'g'))) {
      assert.equal(m[1], 'vec3<i32>', `${label}: ${v} textureLoad must take vec3<i32>, got ${m[1]}`);
      checked++;
    }
  }
  return checked;
}

test('WGSLNodeBuilder: terrain, wood, foliage, water, sky, actor and compute kernels compile within resource limits on High and Smooth', t => {
  const sb = createShaderBuilder();
  t.after(() => sb.dispose());
  const summary: Record<string, Record<string, string>> = { high: {}, smooth: {} };

  for (const smooth of [false, true]) {
    const tier = smooth ? 'smooth' : 'high';
    const { owner, world, scene, win, bridge } = createWiredFixture(smooth);
    t.after(() => { bridge.dispose(); owner.dispose(); });
    assert.equal(bridge.setTier(smooth), true);
    bridge.mount(win, 1);

    // Disable key.castShadow verification (no legacy single-map ShadowNode)
    assert.equal(bridge.sky.rig.key.castShadow, false, 'legacy DirectionalLight.castShadow must stay false under E2');

    const camera = makeReversedCamera(true);
    const lights: T.Light[] = [];
    scene.traverse(o => { if ((o as T.Light).isLight) lights.push(o as T.Light); });
    const lightsNode = new T.LightsNode().setLights(lights);

    const buildFull = (mesh: T.Mesh) => {
      const builder = new T.WGSLNodeBuilder(mesh, sb.renderer) as unknown as {
        scene: T.Scene; material: T.Material; camera: T.Camera; context: { material: T.Material };
        lightsNode: T.LightsNode; environmentNode: T.Node | null; fogNode: T.Node | null;
        build(): void; vertexShader: string; fragmentShader: string;
      };
      builder.scene = scene;
      builder.material = mesh.material as T.Material;
      builder.camera = camera;
      builder.context.material = mesh.material as T.Material;
      builder.lightsNode = lightsNode;
      builder.environmentNode = scene.environmentNode ?? null;
      builder.fogNode = scene.fogNode ?? null;
      builder.build();
      return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
    };

    const targets = ['ground', 'far-canopy', 'rocks', 'boles', 'logs', 'trunks', 'lianas', 'crowns-0', 'shrubs', 'ferns', 'river', 'sky'];
    for (const name of targets) {
      const mesh = scene.getObjectByName(name) as T.Mesh | undefined;
      assert.ok(mesh, `missing scene mesh ${name}`);
      const out = buildFull(mesh);
      assert.ok(out.vertex.length > 50 && out.fragment.length > 50, `${tier} ${name} empty WGSL`);
      assert.doesNotMatch(out.vertex, /\b(?:undefined|NaN)\b/, `${tier} ${name} vertex undefined/NaN`);
      assert.doesNotMatch(out.fragment, /\b(?:undefined|NaN)\b/, `${tier} ${name} fragment undefined/NaN`);
      assert.doesNotMatch(out.fragment, /sampler_comparison|textureSampleCompare/, `${tier} ${name} comparison sampler forbidden`);
      assert.deepEqual(reservedNames(out.vertex), [], `${tier} ${name} vertex reserved names`);
      assert.deepEqual(reservedNames(out.fragment), [], `${tier} ${name} fragment reserved names`);

      const v = stageBindings(out.vertex), f = stageBindings(out.fragment);
      assert.ok(v.samplers <= 1, `${tier} ${name} vertex samplers ${v.samplers} > 1`);
      assert.ok(f.samplers <= 6, `${tier} ${name} fragment samplers ${f.samplers} > 6`);
      assert.ok(f.textures <= 16, `${tier} ${name} fragment textures ${f.textures} > 16`);
      summary[tier][name] = `V:${v.samplers}s/${v.textures}t F:${f.samplers}s/${f.textures}t`;

      if (name === 'ground') {
        const depthCount = (out.fragment.match(/texture_depth_2d/g) ?? []).length;
        const tex3dCount = (out.fragment.match(/texture_3d</g) ?? []).length;
        assert.equal(depthCount, smooth ? 1 : 3, `${tier} ground cascade depth bindings`);
        assert.equal(tex3dCount, 2, `${tier} ground SH + froxel 3D bindings`);
        assert.ok(check3dLoads(out.fragment, `${tier} ground`) >= 8, `${tier} ground 3D fog loads`);
      }
      if (name === 'sky') {
        assert.equal(f.samplers, 0, `${tier} sky uses samplerless cloud loads`);
        assert.equal(f.textures, 1, `${tier} sky binds shared cloud sheet`);
      }
    }

    // Actor + portrait LightBridge consumers (SH_CALLS_HIGH=3 on High, SH_CALLS_SMOOTH=1 on Smooth).
    const actorMat = owner.own(new T.MeshBasicNodeMaterial());
    const p = positionWorld, n = normalWorld, light = bridge.light;
    const shSum = smooth
      ? light.irradiance(p, n)
      : light.irradiance(p, n).add(light.irradiance(p, n.negate())).add(light.irradiance(p, vec3(0, 1, 0)));
    assert.equal(smooth ? SH_CALLS_SMOOTH : SH_CALLS_HIGH, smooth ? 1 : 3);
    const occ = light.occlusion(), air = light.air(p);
    actorMat.colorNode = shSum.mul(occ.b).add(light.keyRadiance.mul(light.keyVisibility(p, n).mul(occ.a)))
      .add(light.reflection(n, float(0.4))).mul(air.a.oneMinus()).add(air.rgb);
    const actorMesh = new T.Mesh(owner.own(new T.BoxGeometry()), actorMat);
    const actorOut = buildFull(actorMesh);
    const av = stageBindings(actorOut.vertex), af = stageBindings(actorOut.fragment);
    assert.ok(av.samplers <= 1 && af.samplers <= 6 && af.textures <= 16);
    assert.doesNotMatch(actorOut.fragment, /\b(?:undefined|NaN)\b|sampler_comparison/);
    summary[tier]['actor-bridge'] = `V:${av.samplers}s/${av.textures}t F:${af.samplers}s/${af.textures}t`;

    // Portrait bridge must also compile cleanly with 1-sample shadow depth owners.
    const pLight = portraitLight(light);
    const portraitMat = owner.own(new T.MeshBasicNodeMaterial());
    portraitMat.colorNode = pLight.irradiance(p, n).add(pLight.keyRadiance.mul(pLight.keyVisibility(p, n)));
    const pOut = buildFull(new T.Mesh(owner.own(new T.BoxGeometry()), portraitMat));
    assert.doesNotMatch(pOut.fragment, /\b(?:undefined|NaN)\b|texture_depth_multisampled_2d/);

    // Drive two frames to capture and compile every dispatched E2 compute kernel.
    const dispatched = new Set<T.ComputeNode>();
    const mockGpu = {
      copyTextureToTexture() {},
      compute(nodes: T.ComputeNode | T.ComputeNode[]) {
        for (const node of Array.isArray(nodes) ? nodes : [nodes]) dispatched.add(node);
      },
    } as unknown as T.WebGPURenderer;
    const env = createEnvState();
    readEnvironment(world, env, 1 / 60, 1, true);
    const vp = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
    const emptyRows = { count: 0, data: new Float32Array(0) };
    const loads: SupportLoads = { serial: 1, count: 0, ids: new Int32Array(0), values: new Float32Array(0) };
    const poses: KineticSnapshot = { serial: 1, count: 0, rows: [], wakes: emptyRows, water: emptyRows, bursts: emptyRows };
    const depth = owner.own(new T.DepthTexture(1920, 1200, T.FloatType));
    owner.own(new T.RenderTarget(1920, 1200, { count: 0, depthBuffer: true, depthTexture: depth, samples: 0 }));
    const rt: EnvTargets = { output: makeLinearMap(owner, 'out'), motionDepth: makeLinearMap(owner, 'norm'), depth, hiZ: [] };
    for (const serial of [1, 2, 3]) {
      const frame: EnvFrame = {
        serial, epoch: 1, win, camera, env, prevVP: vp, currVP: vp, dt: 1 / 60, elapsed: serial / 60, simRate: 1,
        focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth, farRTS: false, reducedMotion: false,
        cut: serial === 1, resetHistory: serial === 1,
      };
      (loads as { serial: number }).serial = serial;
      (poses as { serial: number }).serial = serial;
      bridge.begin(frame, loads);
      bridge.compute(mockGpu, frame, poses);
      bridge.shadows(mockGpu, frame, () => {});
      bridge.lighting(mockGpu, frame, rt);
      bridge.afterOpaque(mockGpu, frame, rt);
      bridge.finish(serial);
    }
    assert.equal(dispatched.size, smooth ? 7 : 10, `${tier} unique compute kernels`);
    for (const node of dispatched) {
      const b = new T.WGSLNodeBuilder(null as unknown as T.Object3D, sb.renderer) as unknown as { compute: unknown; build(): void; computeShader: string };
      b.compute = node;
      b.build();
      assert.doesNotMatch(b.computeShader, /\b(?:undefined|NaN)\b/);
      const c = stageBindings(b.computeShader);
      const storageCount = (b.computeShader.match(/:\s*texture_storage_/g) ?? []).length;
      assert.ok(c.samplers <= 6 && c.textures <= 16 && storageCount <= 4, `${tier} compute binding limits`);
      check3dLoads(b.computeShader, `${tier} compute`);
    }
  }
  t.diagnostic('WGSL bindings: ' + JSON.stringify(summary));
});

test('EnvLedger: E2 allocations fit Smooth (<= 140 MiB) and High (<= 210 MiB) ceilings, retire cleanly on tier switch and dispose', t => {
  const ledger = createGpuLedger(LEDGER_CAP.high);
  // Reserve full C1 High core targets (1920x1200 -> 2880x1800) + representative char budget.
  const highCore = coreRows(1920, 1200, 2880, 1800, false);
  assert.ok(ledger.reserve('scene', highCore.scene, 'core'));
  assert.ok(ledger.reserve('history', highCore.history, 'core'));
  assert.ok(ledger.reserve('previous-z', highCore.previousZ, 'core'));
  assert.ok(ledger.reserve('hi-z', highCore.hiZ, 'core'));
  assert.ok(ledger.reserve('bloom', highCore.bloom, 'core'));
  assert.ok(ledger.reserve('metering', highCore.metering, 'core'));
  assert.ok(ledger.reserve('char-budget', 14_336_000, 'char'));

  const { owner, win, bridge } = createWiredFixture(false, ledger);
  try {
    bridge.mount(win, 1);
    assert.equal(bridge.setTier(false), true, 'High tier fits');
    const highRows = ledger.rows();
    assert.equal(highRows.get('env:shadow-map'), shadowBytes(false), 'High CSM D32 bytes');
    assert.equal(highRows.get('env:gtao'), gtaoBytes(false), 'High GTAO bytes');
    assert.equal(highRows.get('env:sh-gi'), shBytes(false), 'High SH GI bytes');
    assert.equal(highRows.get('env:froxel-fog'), froxelBytes(false), 'High Froxel bytes');
    assert.ok((highRows.get('env:shared') ?? 0) >= cloudBytes(), 'env:shared accounts for CloudSheet');
    const highTotal = ledger.used(), highEnv = ledger.usedBy('env');
    assert.ok(highTotal <= LEDGER_CAP.high, `High total ${highTotal} exceeds 210 MiB`);

    // Simulate submitted GPU frame, then downgrade High -> Smooth with fenced retirement.
    ledger.submit(1);
    ledger.release('scene'); ledger.release('history'); ledger.release('previous-z');
    ledger.release('hi-z'); ledger.release('bloom');
    bridge.retireHigh();
    assert.ok(!ledger.rows().has('env:shadow-map') && !ledger.rows().has('env:gtao')
      && !ledger.rows().has('env:sh-gi') && !ledger.rows().has('env:froxel-fog'),
    'retireHigh releases every High E2 row');
    assert.ok(ledger.pending() > 0, 'released High rows wait for GPU fence');

    // Once GPU finishes frame 1, Smooth core + Smooth E2 must fit under 140 MiB (with 0 B GTAO).
    ledger.retire(1);
    assert.equal(ledger.pending(), 0);
    ledger.setCap(LEDGER_CAP.smooth);
    const smoothCore = coreRows(1440, 900, 2880, 1800, true);
    assert.ok(ledger.reserve('scene', smoothCore.scene, 'core'));
    assert.ok(ledger.reserve('history', smoothCore.history, 'core'));
    assert.ok(ledger.reserve('previous-z', smoothCore.previousZ, 'core'));
    assert.equal(bridge.setTier(true), true, 'Smooth tier fits under 140 MiB');
    const smoothRows = ledger.rows();
    assert.equal(smoothRows.get('env:shadow-map'), shadowBytes(true), 'Smooth single 1024 D32 shadow');
    assert.equal(smoothRows.has('env:gtao'), false, 'Smooth allocates 0 B for GTAO');
    assert.equal(gtaoBytes(true), 0);
    assert.equal(smoothRows.get('env:sh-gi'), shBytes(true), 'Smooth SH GI bytes');
    assert.equal(smoothRows.get('env:froxel-fog'), froxelBytes(true), 'Smooth Froxel bytes');
    const smoothTotal = ledger.used(), smoothEnv = ledger.usedBy('env');
    assert.ok(smoothTotal <= LEDGER_CAP.smooth, `Smooth total ${smoothTotal} exceeds 140 MiB`);

    // Denied upgrade while capped at Smooth keeps Smooth rows intact without leaking.
    const capRoom = LEDGER_CAP.smooth - smoothTotal;
    assert.ok(ledger.reserve('pressure', Math.max(0, capRoom - 1024), 'core'));
    assert.equal(bridge.setTier(false), true, 'denied High upgrade retains Smooth gracefully');
    assert.equal(ledger.rows().get('env:shadow-map'), shadowBytes(true));
    assert.equal(ledger.rows().has('env:gtao'), false);
    ledger.release('pressure');

    t.diagnostic(`High total=${highTotal} B (env=${highEnv} B, cap=${LEDGER_CAP.high} B); Smooth total=${smoothTotal} B (env=${smoothEnv} B, cap=${LEDGER_CAP.smooth} B)`);
  } finally {
    owner.dispose();
    bridge.dispose();
  }
  assert.equal(ledger.usedBy('env'), 0, 'dispose releases every env byte');
  for (const key of ledger.rows().keys()) assert.ok(!key.startsWith('env:'), `leaked env row ${key}`);
});

test('Physical & temporal contracts: CSM cadence, C1 cache invalidation, cut resets, cloud drift, dawn/storm, slicing and zero-GC frames', t => {
  const { owner, world, u, win, bridge } = createWiredFixture(false);
  t.after(() => { bridge.dispose(); owner.dispose(); });

  // 1. Sliced prepareSteps yields multiple steps before binding materials and is idempotent.
  const beforeMat = win.water.mesh.material;
  const steps = bridge.prepareSteps(win);
  let slices = 0;
  for (let step = steps.next(); !step.done; step = steps.next()) {
    slices++;
    assert.equal(win.water.mesh.material, beforeMat, 'detached water stays unbound during slicing');
  }
  assert.ok(slices >= 10, `expected sliced preparation, got ${slices} slices`);
  assert.notEqual(win.water.mesh.material, beforeMat);
  assert.equal(bridge.prepareSteps(win).next().done, true, 'prepareSteps is idempotent');

  bridge.setTier(false);
  bridge.mount(win, 1);

  const camera = makeReversedCamera(true);
  const orthoCam = makeReversedCamera(false);
  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1, true);
  env.hour = 6.5; env.humidity = 0.9; env.cloud = 0.5; env.wind = 0.6; env.daylight = 1; env.night = 0;
  env.sunDir.set(0.3, 0.85, 0.42).normalize();
  env.sunAltitude = Math.asin(env.sunDir.y);

  const vp = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
  const emptyRows = { count: 0, data: new Float32Array(0) };
  const loads: SupportLoads = { serial: 0, count: 0, ids: new Int32Array(0), values: new Float32Array(0) };
  const poses: KineticSnapshot = { serial: 0, count: 0, rows: [], wakes: emptyRows, water: emptyRows, bursts: emptyRows };
  const depth = owner.own(new T.DepthTexture(1920, 1200, T.FloatType));
  owner.own(new T.RenderTarget(1920, 1200, { count: 0, depthBuffer: true, depthTexture: depth, samples: 0 }));
  const rt: EnvTargets = { output: makeLinearMap(owner, 'o'), motionDepth: makeLinearMap(owner, 'n'), depth, hiZ: [] };

  let copies = 0, dispatches = 0;
  const mockGpu = {
    copyTextureToTexture() { copies++; },
    compute(nodes: T.ComputeNode | T.ComputeNode[]) { dispatches += Array.isArray(nodes) ? nodes.length : 1; },
  } as unknown as T.WebGPURenderer;

  const calls: string[] = [];
  const runFrame = (serial: number, opts: Partial<EnvFrame> = {}) => {
    calls.length = 0;
    const cam = opts.camera ?? camera;
    const curVp = cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse);
    const frame: EnvFrame = {
      serial, epoch: 1, win, camera: cam, env, prevVP: vp, currVP: curVp,
      dt: opts.dt ?? 1 / 60, elapsed: opts.elapsed ?? serial / 60, simRate: 1,
      focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth: opts.smooth ?? false,
      farRTS: opts.farRTS ?? false, reducedMotion: opts.reducedMotion ?? false,
      cut: opts.cut ?? false, resetHistory: opts.resetHistory ?? false,
    };
    (loads as { serial: number }).serial = serial;
    (poses as { serial: number }).serial = serial;
    bridge.begin(frame, loads);
    bridge.compute(mockGpu, frame, poses);
    bridge.shadows(mockGpu, frame, (c, g) => calls.push(`${c}:${g}`));
    bridge.lighting(mockGpu, frame, rt);
    bridge.afterOpaque(mockGpu, frame, rt);
    bridge.finish(serial);
    vp.copy(curVp);
  };

  // Frame 1 (initial cut): C0 all, C1 static + restore + dynamic, C2 all.
  // Without prepassOutputs, cut suppresses stale GTAO dispatch (SH init + gather + scatter + fog inject + integrate = 5).
  copies = dispatches = 0;
  runFrame(1, { cut: true, resetHistory: true });
  assert.deepEqual(calls, ['0:all', '1:static', '1:dynamic', '2:all']);
  assert.equal(copies, 1, 'C1 restores static cache');
  assert.equal(dispatches, 5, 'cut runs SH init+gather+scatter and Froxel inject+integrate, skips stale GTAO');

  // Steady frames 2, 3: C1 reuses static cache (no 1:static), C2 skips until serial % 4 === 0, GTAO runs (+3 = 7 dispatches).
  copies = dispatches = 0;
  runFrame(2);
  assert.deepEqual(calls, ['0:all', '1:dynamic']);
  assert.equal(copies, 1);
  assert.equal(dispatches, 7, 'steady High runs GTAO(3) + SH(2) + Fog(2)');
  runFrame(3);
  assert.deepEqual(calls, ['0:all', '1:dynamic']);
  // Frame 4 (serial % 4 === 0): C2 refreshes!
  runFrame(4);
  assert.deepEqual(calls, ['0:all', '1:dynamic', '2:all']);

  // Sun drift >= 0.25 deg invalidates C1 static cache and forces C2 redraw on frame 5.
  env.sunDir.set(0.34, 0.84, 0.42).normalize();
  env.sunAltitude = Math.asin(env.sunDir.y);
  runFrame(5);
  assert.deepEqual(calls, ['0:all', '1:static', '1:dynamic', '2:all']);

  // Cloud sheet drifts at cloudSpeed(wind) * dt and respects reducedMotion (0.3x wind).
  const offsetBefore = u.uCloudOffset.value.clone();
  runFrame(6, { dt: 1, elapsed: 2 });
  const deltaNormal = u.uCloudOffset.value.distanceTo(offsetBefore);
  assert.ok(Math.abs(deltaNormal - cloudSpeed(env.wind)) < 1e-4, `cloud drift ${deltaNormal} vs ${cloudSpeed(env.wind)}`);
  const offsetMid = u.uCloudOffset.value.clone();
  runFrame(7, { dt: 1, elapsed: 3, reducedMotion: true });
  const deltaReduced = u.uCloudOffset.value.distanceTo(offsetMid);
  assert.ok(Math.abs(deltaReduced - cloudSpeed(env.wind * 0.3)) < 1e-4, 'reducedMotion scales wind speed');

  // Storm envelope: rain + lightning flash keeps exposure finite and single-applied.
  env.weather = 'storm'; env.rain = 0.9; env.cloud = 0.95; env.wet = 0.9; env.flash = 0.8;
  runFrame(8, { dt: 1 / 60, elapsed: 3.1 });
  assert.ok(Number.isFinite(bridge.sky.rig.exposure) && bridge.sky.rig.exposure > 0.5 && bridge.sky.rig.exposure < 5);

  // Orthographic RTS view uses single cascade and skips perspective-only GTAO/Froxel compute!
  dispatches = 0;
  runFrame(9, { camera: orthoCam, cut: true, elapsed: 3.2 });
  assert.deepEqual(calls, ['0:all']);
  assert.equal(dispatches, 2, 'RTS orthographic skips GTAO and FroxelFog compute (SH gather+scatter only)');

  // Zero-GC E2 hot-path verification:
  // 1) Static audit of our E2 hot methods in env-passes.ts and tsl-env.ts (zero new/clone/array allocations).
  const envPassesSrc = readFileSync('src/render/webgpu/env-passes.ts', 'utf8');
  const fitOrthoSrc = envPassesSrc.slice(envPassesSrc.indexOf('function fitOrthoShadow('), envPassesSrc.indexOf('function scanMinGround('));
  const hotPassSrc = envPassesSrc.slice(envPassesSrc.indexOf('    shadows(gpu,frame,drawCasters) {'), envPassesSrc.indexOf('    dispose() {'));
  assert.doesNotMatch(fitOrthoSrc + '\n' + hotPassSrc, /\bnew\s+|\.(?:clone|map|filter|slice|subarray)\(/, 'E2 hot pass methods must not allocate');
  const tslEnvSrc = readFileSync('src/render/webgpu/tsl-env.ts', 'utf8');
  const histSrc = tslEnvSrc.slice(tslEnvSrc.indexOf('  upload(u: SharedUniforms'), tslEnvSrc.indexOf('  dispose() { this.map.dispose(); }'));
  assert.doesNotMatch(histSrc, /\bnew\s+|\.(?:clone|map|filter|slice|subarray)\(/, 'EnvHistory.upload/advance must not allocate');

  // 2) Runtime warmed 60-frame steady E2 loop (full pipeline stability + bounded E2 shadows/lighting heap).
  env.weather = 'clear'; env.rain = 0; env.flash = 0;
  runFrame(10, { cut: true, elapsed: 4 });
  for (let s = 11; s < 35; s++) runFrame(s, { elapsed: 4 + (s - 10) / 60 });
  const steadyFrame: EnvFrame = {
    serial: 35, epoch: 1, win, camera, env, prevVP: vp, currVP: vp, dt: 1 / 60, elapsed: 5, simRate: 1,
    focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth: false, farRTS: false, reducedMotion: false,
    cut: false, resetHistory: false,
  };
  const noopCasters = () => {};
  const heapSamples: number[] = [];
  for (let trial = 0; trial < 4; trial++) {
    const before = getHeapStatistics().used_heap_size;
    for (let k = 0; k < 60; k++) {
      const ser = 40 + trial * 60 + k;
      (steadyFrame as { serial: number }).serial = ser;
      (steadyFrame as { elapsed: number }).elapsed = 5 + (trial * 60 + k) / 60;
      bridge.shadows(mockGpu, steadyFrame, noopCasters);
      bridge.lighting(mockGpu, steadyFrame, rt);
    }
    const delta = getHeapStatistics().used_heap_size - before;
    if (delta >= 0) heapSamples.push(delta);
  }
  const minDelta = heapSamples.length ? Math.min(...heapSamples) : 0;
  t.diagnostic(`60-frame steady E2 shadows+lighting heap deltas: ${heapSamples.join(', ')} B (min ${minDelta} B)`);
  assert.ok(minDelta < 512 * 1024, `unexpected per-frame E2 heap growth: ${heapSamples.join(', ')}`);
});
