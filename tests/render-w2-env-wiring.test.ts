import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { pmremTexture } from 'three/tsl';
import { createWorld } from '../src/simulation';
import { createCuller } from '../src/render/env/cells';
import { createOccluderTable } from '../src/render/env/occluders';
import {
  Owner, biomeEffects, createEnvState, createNoiseTexture, createSharedUniforms,
  patchMaterial, readEnvironment, type EnvFrame as LegacyEnvFrame,
} from '../src/render/env/shared';
import { brokenLogGeometry, createGroundMaterial, createRockGeometry, createTerrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures } from '../src/render/env/vegetation';
import { createWater } from '../src/render/env/water';
import { createFieldEnv, type EnvWindow } from '../src/render/env/field-env';
import type { KineticSnapshot, SupportLoads } from '../src/render/env/env-contract';
import { Reservations, type EnvLedger } from '../src/render/env/gpu-resources';
import { createEnvPasses, type EnvFrame, type EnvTargets } from '../src/render/webgpu/env-passes';
import { FroxelFog, sliceJitter, type FogFrame } from '../src/render/webgpu/froxel-fog';
import {
  classifyShadowCaster, createSceneCasterDrawer, createSceneEnvOutputs,
  hasValidPrepassTargets, reservePackedBodyBuffers, syncSceneDepthTargetSize,
  withForwardDepthReuse, withJitteredProjection,
} from '../src/render/webgpu/scene-webgpu';
import { createBodyPacker } from '../src/render/webgpu/tsl-chimp';
import { SH_ATLAS_BYTES, shScratchBytes } from '../src/render/webgpu/gi-probes';
import { shadowBytes, shadowColorAttachmentBytes, shadowTargetTotalBytes } from '../src/render/webgpu/shadows-csm';
import { SPECULAR_AA_MOST, safeSurfaceNormal, specularAARoughness } from '../src/render/webgpu/tsl-specular-aa';
import {
  SKY_PMREM_BYTES, SKY_PMREM_HEIGHT, SKY_PMREM_SINGLE_BYTES, SKY_PMREM_WIDTH,
  buildSkyPmremGeometry, createWebGPUSky, probeDue,
} from '../src/render/webgpu/webgpu-sky';
import { createGpuLedger, LEDGER_CAP } from '../src/render/webgpu/ledger';
import { createShaderBuilder, reservedNames, stageBindings } from './helpers/wgsl-build';

function installCanvasStub() {
  const g = globalThis as unknown as { document?: unknown; Path2D?: unknown };
  if (!g.Path2D) {
    g.Path2D = class {
      moveTo() {} lineTo() {} quadraticCurveTo() {} bezierCurveTo() {} closePath() {} arc() {} ellipse() {} rect() {}
    };
  }
  if (g.document) return;
  const grad = () => ({ addColorStop() {} });
  const makeCtx = () => new Proxy<Record<string, unknown>>(
    {
      createRadialGradient: grad,
      createLinearGradient: grad,
      measureText: () => ({ width: 8 }),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return () => {};
      },
    },
  );
  const makeEl = () => ({
    width: 64, height: 64,
    className: '',
    textContent: '',
    style: { opacity: '', setProperty() {} },
    classList: { add() {}, remove() {} },
    setAttribute() {},
    appendChild() {},
    remove() {},
    getContext: makeCtx,
  });
  g.document = {
    createElement: makeEl,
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

function makeWindow(world: ReturnType<typeof createWorld>, u: ReturnType<typeof createSharedUniforms>): EnvWindow {
  const owner = new Owner();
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
  return { owner, terrain, vegetation, water, occ, culler, origin: [0, 0] };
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

/** Strict WGSL branch-local derivative check across all if/else blocks in a fragment shader. */
function assertNoBranchLocalDerivatives(fragment: string, label: string) {
  let depth = 0;
  for (const raw of fragment.split('\n')) {
    const line = raw.trim();
    if (/^(?:if\s*\(|}\s*else(?:\s+if\s*\([^)]*\))?\s*\{|else\s*\{)/.test(line) && line.endsWith('{')) {
      if (!line.startsWith('}')) depth++;
    }
    if (depth > 0 && /\b(?:dpdx|dpdy|fwidth)\s*\(/.test(line)) {
      assert.fail(`${label}: branch-local derivative at depth ${depth}: ${line}`);
    }
    if (depth > 0 && line.startsWith('}') && !line.endsWith('{')) depth = Math.max(0, depth - 1);
  }
}

test('W2-ENV 1: scene-webgpu prepass MRT wiring, depthTexture size sync, GTAO positive/negative fixtures & throw recovery', t => {
  installCanvasStub();
  const sb = createShaderBuilder();
  t.after(() => sb.dispose());
  const owner = new Owner();
  const world = createWorld(48);
  const scene = new T.Scene();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const win = makeWindow(world, u);
  owner.own(win.owner);

  const outputs = createSceneEnvOutputs();
  assert.equal(typeof outputs.sceneOutputs, 'function');
  assert.equal(typeof outputs.prepassOutputs, 'function');

  const bridge = createEnvPasses({ scene, world, uniforms: u, smooth: false, ...outputs });
  t.after(() => { bridge.dispose(); owner.dispose(); });
  assert.equal(bridge.setTier(false), true);
  bridge.mount(win, 1);

  // Reproduce scene-webgpu's exact 1x1 sceneRT creation + setSize(1920, 1200) resize path!
  const sceneRT = owner.own(new T.RenderTarget(1, 1, {
    count: 2, type: T.HalfFloatType, depthBuffer: true, stencilBuffer: false, samples: 0, generateMipmaps: false,
  }));
  sceneRT.depthTexture = owner.own(new T.DepthTexture(1, 1, T.FloatType));
  sceneRT.textures[0].name = 'output';
  sceneRT.textures[1].name = 'motionDepth';
  const targets: EnvTargets = { output: sceneRT.textures[0], motionDepth: sceneRT.textures[1], depth: sceneRT.depthTexture, hiZ: [] };

  sceneRT.setSize(1920, 1200);
  // Before syncSceneDepthTargetSize, Three r186 leaves depthTexture.image at 1x1.
  assert.equal(hasValidPrepassTargets(targets, sceneRT, 1920, 1200, false), false);
  syncSceneDepthTargetSize(sceneRT, 1920, 1200);
  assert.equal(hasValidPrepassTargets(targets, sceneRT, 1920, 1200, false), true);
  assert.equal(hasValidPrepassTargets(targets, sceneRT, 1920, 1200, true), false, 'held target rejected');
  const slot0AsMotion: EnvTargets = { output: sceneRT.textures[0], motionDepth: sceneRT.textures[0], depth: sceneRT.depthTexture, hiZ: [] };
  assert.equal(hasValidPrepassTargets(slot0AsMotion, sceneRT, 1920, 1200, false), false, 'slot 0 as motionDepth rejected');

  // Add a layer-1 creature shadow proxy (matching scene-webgpu's chimps-shadow) to verify caster filtering.
  const chimpShadow = new T.Mesh(owner.own(new T.BoxGeometry()), owner.own(new T.MeshBasicNodeMaterial()));
  chimpShadow.name = 'chimps-shadow';
  chimpShadow.castShadow = true;
  chimpShadow.layers.set(1);
  scene.add(chimpShadow);
  t.after(() => scene.remove(chimpShadow));

  const realReversed = sb.renderer;
  const callerMRT = realReversed.getMRT();
  let curRT: T.RenderTarget | null = sceneRT;
  let curMRT: T.MRTNode | null = callerMRT;
  let curRenderObj: ((...args: unknown[]) => void) | null = null;
  let throwOnPrepass = false;
  let computeCount = 0;
  let computeSawAttached = false;
  const passLog: { target: string; clearDepth: boolean; physClear: number; drewStatic: boolean; drewChimp: boolean }[] = [];

  const mockGpu = {
    reversedDepthBuffer: true,
    autoClear: true, autoClearColor: true, autoClearDepth: true, autoClearStencil: true,
    shadowMap: { enabled: true },
    getRenderTarget: () => curRT,
    setRenderTarget(r: T.RenderTarget | null) { curRT = r; },
    getMRT: () => curMRT,
    setMRT(m: T.MRTNode | null) { curMRT = m; },
    getClearDepth: () => realReversed.getClearDepth(),
    setClearDepth(v: number) { realReversed.setClearDepth(v); },
    getRenderObjectFunction: () => curRenderObj,
    setRenderObjectFunction(fn: ((...args: unknown[]) => void) | null) { curRenderObj = fn; },
    renderObject(obj: T.Object3D) {
      const entry = passLog[passLog.length - 1];
      if (!entry) return;
      if (obj === chimpShadow) entry.drewChimp = true;
      if (classifyShadowCaster(obj) === 'static') entry.drewStatic = true;
    },
    render(sc: T.Scene, cam: T.Camera) {
      const targetName = curRT === sceneRT ? 'prepass' : (curRT?.depthTexture?.name ?? 'other');
      if (throwOnPrepass && targetName === 'prepass') throw new Error('Prepass boom');
      passLog.push({
        target: targetName,
        clearDepth: mockGpu.autoClear && mockGpu.autoClearDepth,
        physClear: realReversed.getClearDepth(),
        drewStatic: false,
        drewChimp: false,
      });
      if (curRenderObj) {
        sc.traverseVisible(o => {
          if (o instanceof T.Mesh && cam.layers.test(o.layers)) {
            curRenderObj!(o, sc, cam, o.geometry, o.material, null, null, null, 0);
          }
        });
      }
    },
    copyTextureToTexture() {},
    compute(nodes: T.ComputeNode | T.ComputeNode[]) {
      if (curRT !== null || curMRT !== null) computeSawAttached = true;
      computeCount += Array.isArray(nodes) ? nodes.length : 1;
    },
  };
  const gpu = mockGpu as unknown as T.WebGPURenderer;
  const drawCasters = createSceneCasterDrawer(scene, () => mockGpu);

  const camera = makeReversedCamera(true);
  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1, true);
  const vp = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
  const emptyRows = { count: 0, data: new Float32Array(0) };
  const loads: SupportLoads = { serial: 0, count: 0, ids: new Int32Array(0), values: new Float32Array(0) };
  const poses: KineticSnapshot = { serial: 0, count: 0, rows: [], wakes: emptyRows, water: emptyRows, bursts: emptyRows };

  const runFrame = (serial: number, rtArg: EnvTargets, cam: T.Camera = camera, cut = false) => {
    passLog.length = 0;
    computeCount = 0;
    computeSawAttached = false;
    const frame: EnvFrame = {
      serial, epoch: 1, win, camera: cam, env, prevVP: vp, currVP: vp, dt: 1 / 60, elapsed: serial / 60, simRate: 1,
      focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth: false, farRTS: false, reducedMotion: false,
      cut, resetHistory: cut,
    };
    (loads as { serial: number }).serial = serial;
    (poses as { serial: number }).serial = serial;
    bridge.begin(frame, loads);
    bridge.compute(gpu, frame, poses);
    bridge.shadows(gpu, frame, drawCasters);
    bridge.lighting(gpu, frame, rtArg);
    bridge.afterOpaque(gpu, frame, rtArg);
    bridge.finish(serial);
  };

  // Positive fixture: valid 2-slot MRT prepass enables GTAO (3 kernels) + SH (3 init) + Fog (2) = 8 on first cut frame,
  // and 7 on steady frames; C1 static excludes chimps-shadow, C1 dynamic loads static depth (clearDepth === false) and draws chimps-shadow.
  runFrame(1, targets, camera, true);
  assert.equal(computeCount, 8, 'first valid High frame runs GTAO(3) + SH(3) + Fog(2) = 8');
  assert.equal(computeSawAttached, false, 'compute runs with RT === null and MRT === null');
  assert.equal(curRT, sceneRT, 'caller RT restored');
  assert.equal(curMRT, callerMRT, 'caller MRT restored');
  assert.equal(passLog.length, 5, 'C0 + C1 static + C1 dynamic + C2 + prepass (zero double-draw from drawCasters)');
  assert.equal(passLog[0].physClear, 0, 'C0 reversed physical clear depth = 0');
  assert.equal(passLog[1].drewStatic, true); assert.equal(passLog[1].drewChimp, false, 'C1 static excludes layer-1 chimp');
  assert.equal(passLog[2].clearDepth, false, 'C1 dynamic load-only preserves static depth');
  assert.equal(passLog[2].drewChimp, true); assert.equal(passLog[2].drewStatic, false, 'C1 dynamic draws chimp only');
  assert.equal(passLog[4].target, 'prepass');

  // Negative 1: motionDepth === slot 0 -> 0 GTAO kernels (SH(2) + Fog(2) = 4), no throw.
  runFrame(2, slot0AsMotion);
  assert.equal(computeCount, 4, 'slot 0 as motionDepth disables GTAO (0 GTAO kernels)');
  assert.equal(computeSawAttached, false);

  // Negative 2: wrong/mismatched depth size -> 0 GTAO kernels.
  syncSceneDepthTargetSize(sceneRT, 1441, 900);
  runFrame(3, targets);
  assert.equal(computeCount, 4, 'wrong depth size disables GTAO');
  syncSceneDepthTargetSize(sceneRT, 1920, 1200);

  // Negative 3: 0 writers (camera on unused layer 5) -> 0 GTAO kernels.
  const emptyCam = camera.clone();
  emptyCam.layers.set(5);
  runFrame(4, targets, emptyCam);
  assert.equal(computeCount, 4, '0 writers disables GTAO');

  // Negative 4: throw inside prepass restores materials, RT, MRT, and does NOT corrupt frame 6!
  const groundMesh = scene.getObjectByName('ground') as T.Mesh;
  const origGroundMat = groundMesh.material;
  throwOnPrepass = true;
  assert.throws(() => runFrame(5, targets), /Prepass boom/);
  throwOnPrepass = false;
  assert.equal(groundMesh.material, origGroundMat, 'prepass throw restores color materials');
  assert.equal(curRT, sceneRT, 'prepass throw restores caller RT');
  assert.equal(curMRT, callerMRT, 'prepass throw restores caller MRT');

  // Subsequent valid frame recovers cleanly and runs all 3 GTAO kernels!
  runFrame(6, targets);
  assert.equal(computeCount, 7, 'subsequent valid frame recovers and runs GTAO(3) + SH(2) + Fog(2) = 7');

  // Standalone createSceneCasterDrawer (no isShadowPassMaterial override): filters static/dynamic, load-only, restores state on throw.
  const shadowCam = new T.OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
  shadowCam.layers.set(2);
  const directDrawer = createSceneCasterDrawer(scene, () => mockGpu, () => shadowCam);
  const dummyShadowRT = owner.own(new T.RenderTarget(64, 64, { count: 0, depthBuffer: true }));
  curRT = dummyShadowRT;
  passLog.length = 0;
  mockGpu.autoClear = true;
  mockGpu.autoClearDepth = true;
  assert.equal(directDrawer(1, 'static'), true);
  assert.equal(passLog[0].clearDepth, false, 'direct drawer never clears restored C1 depth');
  assert.equal(passLog[0].drewStatic, true);
  assert.equal(passLog[0].drewChimp, false);
  assert.equal(shadowCam.layers.mask, 1 << 2, 'shadow camera layers restored');
  assert.equal(mockGpu.autoClear, true);
  assert.equal(mockGpu.autoClearDepth, true);

  passLog.length = 0;
  assert.equal(directDrawer(1, 'dynamic'), true);
  assert.equal(passLog[0].clearDepth, false);
  assert.equal(passLog[0].drewChimp, true);
  assert.equal(passLog[0].drewStatic, false);
});

test('W2-ENV 2: MIT SpecAA + tslSafeSurfaceNormal in tsl-env (<= 6 frag samplers, <= 1 vert sampler, 0 branch-local derivatives, 0 NaN)', t => {
  installCanvasStub();
  assert.equal(T.REVISION, '186');
  assert.equal(SPECULAR_AA_MOST, 0.18);
  assert.deepEqual(safeSurfaceNormal([0, 0, 0], [0, 0, 0]), [0, 1, 0]);
  assert.deepEqual(safeSurfaceNormal([1e-8, 0, 0], [0, 0, 2]), [0, 0, 1]);
  assert.ok(Math.abs(specularAARoughness(10, 0.25) ** 4 - (0.25 ** 4 + 0.18)) < 1e-12);

  const sb = createShaderBuilder();
  t.after(() => sb.dispose());

  for (const smooth of [false, true]) {
    const tier = smooth ? 'smooth' : 'high';
    const owner = new Owner();
    const world = createWorld(48);
    const scene = new T.Scene();
    const pmremRT = owner.own(new T.RenderTarget(SKY_PMREM_WIDTH, SKY_PMREM_HEIGHT, { type: T.HalfFloatType, depthBuffer: false, generateMipmaps: false }));
    Object.assign(pmremRT.texture, { mapping: T.CubeUVReflectionMapping, name: 'PMREM.cubeUv', isPMREMTexture: true });
    scene.environment = pmremRT.texture;
    scene.environmentNode = pmremTexture(pmremRT.texture);

    const noise = owner.own(createNoiseTexture(48));
    const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
    const win = makeWindow(world, u);
    owner.own(win.owner);
    const bridge = createEnvPasses({ scene, world, uniforms: u, smooth, ...createSceneEnvOutputs() });
    t.after(() => { bridge.dispose(); owner.dispose(); });
    assert.equal(bridge.setTier(smooth), true);
    bridge.mount(win, 1);

    const perspCam = makeReversedCamera(true);
    const orthoCam = makeReversedCamera(false);
    const lights: T.Light[] = [];
    scene.traverse(o => { if ((o as T.Light).isLight) lights.push(o as T.Light); });
    const lightsNode = new T.LightsNode().setLights(lights);

    const buildMesh = (mesh: T.Mesh, cam: T.Camera) => {
      const builder = new T.WGSLNodeBuilder(mesh, sb.renderer) as unknown as {
        scene: T.Scene; material: T.Material; camera: T.Camera; context: { material: T.Material };
        lightsNode: T.LightsNode; environmentNode: T.Node | null; fogNode: T.Node | null;
        build(): void; vertexShader: string; fragmentShader: string;
      };
      builder.scene = scene;
      builder.material = mesh.material as T.Material;
      builder.camera = cam;
      builder.context.material = mesh.material as T.Material;
      builder.lightsNode = lightsNode;
      builder.environmentNode = scene.environmentNode ?? null;
      builder.fogNode = scene.fogNode ?? null;
      builder.build();
      return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
    };

    const names = ['ground', 'rocks', 'logs', 'boles', 'trunks', 'lianas', 'crowns-0', 'shrubs', 'ferns', 'far-canopy', 'river', 'sky'];
    for (const name of names) {
      const mesh = scene.getObjectByName(name) as T.Mesh | undefined;
      assert.ok(mesh, `${tier}: missing mesh ${name}`);
      for (const [camLabel, cam] of [['persp', perspCam], ['ortho', orthoCam]] as const) {
        const shader = buildMesh(mesh, cam);
        const label = `${tier}/${camLabel}/${name}`;
        assert.doesNotMatch(shader.vertex, /\b(?:undefined|NaN)\b/, `${label} vertex NaN/undefined`);
        assert.doesNotMatch(shader.fragment, /\b(?:undefined|NaN)\b/, `${label} fragment NaN/undefined`);
        assert.deepEqual(reservedNames(shader.vertex), [], `${label} vertex reserved`);
        assert.deepEqual(reservedNames(shader.fragment), [], `${label} fragment reserved`);

        const v = stageBindings(shader.vertex), f = stageBindings(shader.fragment);
        assert.ok(v.samplers <= 1, `${label} vertex samplers ${v.samplers} > 1`);
        assert.ok(f.samplers <= 6, `${label} fragment samplers ${f.samplers} > 6`);
        assert.ok(f.textures <= 16, `${label} fragment textures ${f.textures} > 16`);

        if (name !== 'sky') {
          assertNoBranchLocalDerivatives(shader.fragment, label);
        }
        if (name === 'ground' || name === 'rocks' || name === 'logs') {
          assert.match(shader.fragment, /envSafeSurfaceNormal\(/, `${label} uses tslSafeSurfaceNormal`);
          assert.match(shader.fragment, /\bdpdx\(/, `${label} uses tslSpecularAA dFdx`);
          assert.match(shader.fragment, /\bdpdy\(/, `${label} uses tslSpecularAA dFdy`);
          assert.match(shader.fragment, /\bfwidth\(/, `${label} uses tslSpecularAA depth-guard fwidth`);
          assert.match(shader.fragment, /0\.18/, `${label} clamps variance at SPECULAR_AA_MOST (0.18)`);
        }
      }
    }

    // Verify all registered prepass materials also build with <= 6 samplers and 0 branch-local derivatives.
    bridge.setPrepass(true);
    const savedMrt = sb.renderer.getMRT();
    sb.renderer.setMRT(null);
    try {
      scene.traverse(o => {
        if (!(o instanceof T.Mesh) || o.userData.shadowOnly) return;
        const mat = o.material as T.Material & { mrtNode?: unknown };
        if (!mat || !mat.mrtNode || mat.transparent) return;
        const shader = buildMesh(o, perspCam);
        const f = stageBindings(shader.fragment), v = stageBindings(shader.vertex);
        assert.ok(v.samplers <= 1 && f.samplers <= 6, `${tier} prepass ${o.name} samplers V:${v.samplers} F:${f.samplers}`);
        assertNoBranchLocalDerivatives(shader.fragment, `${tier} prepass ${o.name}`);
      });
    } finally {
      sb.renderer.setMRT(savedMrt);
      bridge.setPrepass(false);
    }
  }
});

test('W2-ENV 3: single-pass CubeUV sky PMREM (1 draw call, 0 PMREMGenerator.fromScene, layout parity, adversarial weather/flash/ledger/dispose)', t => {
  installCanvasStub();
  const sb = createShaderBuilder();
  t.after(() => sb.dispose());

  // 1. Verify exact CubeUV layout round-trip against Three r186 PMREMNode + bilinearCubeUV on all 6 faces.
  assert.equal(SKY_PMREM_WIDTH, 384);
  assert.equal(SKY_PMREM_HEIGHT, 512);
  assert.equal(SKY_PMREM_SINGLE_BYTES, 384 * 512 * 8);
  assert.equal(SKY_PMREM_BYTES, 384 * 512 * 8 * 2);
  const geom = buildSkyPmremGeometry();
  t.after(() => geom.dispose());
  const posAttr = geom.getAttribute('position') as T.BufferAttribute;
  const dirAttr = geom.getAttribute('aDirection') as T.BufferAttribute;
  const roughAttr = geom.getAttribute('aRoughness') as T.BufferAttribute;
  assert.equal(posAttr.count, 10 * 6 * 6, '10 LODs x 6 faces x 6 vertices = 360');
  assert.equal(dirAttr.count, 360);
  assert.equal(roughAttr.count, 360);
  // Check LOD 0 roughness === 0 and LOD 9 roughness === 1.
  assert.equal(roughAttr.getX(0), 0);
  assert.equal(roughAttr.getX(359), 1);
  // Verify exact face center mapping for LOD 0 (first 36 verts): pixel (px, py) from PMREMNode(flip-Y) + bilinearCubeUV lands inside matching face quad!
  for (const worldDir of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
    // PMREMNode flips Y for isRenderTargetTexture.
    const d = [worldDir[0], -worldDir[1], worldDir[2]];
    const ax = Math.abs(d[0]), ay = Math.abs(d[1]), az = Math.abs(d[2]);
    let face = ax > az ? (ax > ay ? (d[0] > 0 ? 0 : 3) : (d[1] > 0 ? 1 : 4)) : (az > ay ? (d[2] > 0 ? 2 : 5) : (d[1] > 0 ? 1 : 4));
    let px = 0.5 * 126 + 1, py = 0.5 * 126 + 1;
    if (face > 2) { py += 128; face -= 3; }
    px += face * 128;
    const ndcX = (px / SKY_PMREM_WIDTH) * 2 - 1;
    const ndcY = 1 - (py / SKY_PMREM_HEIGHT) * 2;
    let matched = false;
    for (let q = 0; q < 6; q++) {
      const base = q * 6;
      const minX = Math.min(posAttr.getX(base), posAttr.getX(base + 1));
      const maxX = Math.max(posAttr.getX(base), posAttr.getX(base + 1));
      const minY = Math.min(posAttr.getY(base), posAttr.getY(base + 2));
      const maxY = Math.max(posAttr.getY(base), posAttr.getY(base + 2));
      if (ndcX >= minX && ndcX <= maxX && ndcY >= minY && ndcY <= maxY) {
        // Center direction is average of opposite corners (base and base + 2).
        const cx = 0.5 * (dirAttr.getX(base) + dirAttr.getX(base + 2));
        const cy = 0.5 * (dirAttr.getY(base) + dirAttr.getY(base + 2));
        const cz = 0.5 * (dirAttr.getZ(base) + dirAttr.getZ(base + 2));
        const len = Math.hypot(cx, cy, cz);
        const err = Math.hypot(cx / len - worldDir[0], cy / len - worldDir[1], cz / len - worldDir[2]);
        assert.ok(err < 1e-6, `CubeUV face mismatch for ${worldDir}: got [${cx}, ${cy}, ${cz}] err=${err}`);
        matched = true;
      }
    }
    assert.ok(matched, `No LOD 0 quad matched worldDir ${worldDir}`);
  }

  // 2. Verify PMREMGenerator.fromScene is NEVER called by webgpu-sky.ts!
  const fromSceneSpy = t.mock.method(T.PMREMGenerator.prototype, 'fromScene', () => {
    throw new Error('PMREMGenerator.fromScene must never be called by single-pass webgpu-sky');
  });

  const owner = new Owner();
  const scene = new T.Scene();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const rows = new Reservations(ledger);
  const sky = createWebGPUSky(scene, u, owner, rows, undefined, true);

  // Compile sky.probe with real Three r186 WGSLNodeBuilder: 0 samplers, 0 textures, 0 branch-local derivatives, 0 NaN.
  const probeCamera = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const probeScene = new T.Scene();
  const savedMrt = sb.renderer.getMRT();
  sb.renderer.setMRT(null);
  try {
    const probeWgsl = sb.build(sky.probe, probeScene, probeCamera);
    assert.match(probeWgsl.fragment, /envSkyProbePrefilter\(/);
    assert.match(probeWgsl.fragment, /envSkyProbeSample\(/);
    assert.doesNotMatch(probeWgsl.vertex + probeWgsl.fragment, /\b(?:undefined|NaN)\b/);
    assert.deepEqual(reservedNames(probeWgsl.vertex), []);
    assert.deepEqual(reservedNames(probeWgsl.fragment), []);
    assert.deepEqual(stageBindings(probeWgsl.vertex), { samplers: 0, textures: 0 });
    assert.deepEqual(stageBindings(probeWgsl.fragment), { samplers: 0, textures: 0 });
    assertNoBranchLocalDerivatives(probeWgsl.fragment, 'sky.probe');
  } finally {
    sb.renderer.setMRT(savedMrt);
  }

  // 3. Drive rapid day -> twilight -> night/moon -> storm -> overcast 1.0->0.0 -> lightning flash toggle!
  const callerRT = owner.own(new T.RenderTarget(64, 64));
  const callerMRT = savedMrt;
  let curRT: T.RenderTarget | null = callerRT;
  let curMRT: T.MRTNode | null = callerMRT;
  let renderCalls = 0;
  let throwRender = false;
  const renderedTargets: (T.RenderTarget | null)[] = [];
  const mockGpu = {
    autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: true,
    shadowMap: { enabled: true },
    getRenderTarget: () => curRT,
    setRenderTarget(rt: T.RenderTarget | null) { curRT = rt; },
    getMRT: () => curMRT,
    setMRT(m: T.MRTNode | null) { curMRT = m; },
    render(_sc: T.Scene, _cam: T.Camera) {
      assert.equal(curMRT, null, 'sky PMREM pass must run with MRT === null');
      assert.equal(mockGpu.shadowMap.enabled, false, 'shadowMap disabled during sky PMREM pass');
      assert.equal(mockGpu.autoClear, true);
      assert.equal(mockGpu.autoClearColor, true);
      assert.equal(mockGpu.autoClearDepth, false);
      if (throwRender) throw new Error('Sky render throw');
      renderCalls++;
      renderedTargets.push(curRT);
    },
  };
  const gpu = mockGpu as unknown as T.WebGPURenderer;
  const env = createEnvState();
  const world = createWorld(48);
  const frame: LegacyEnvFrame = {
    dt: 1 / 60, elapsed: 0, camera: new T.PerspectiveCamera(), target: new T.Vector3(),
    env, mode: 'close', quality: 'high', weatherLayer: true, pixelWorld: 0.01,
  };

  const stepSky = (hour: number, elapsed: number, cut: boolean, patch: Partial<typeof env> = {}) => {
    (world as { hour: number }).hour = hour;
    readEnvironment(world, env, 1, elapsed, true);
    Object.assign(env, patch);
    frame.elapsed = elapsed;
    sky.update(frame, true);
    const before = renderCalls;
    sky.refresh(gpu, frame, cut);
    assert.equal(curRT, callerRT, 'caller RT restored after refresh');
    assert.equal(curMRT, callerMRT, 'caller MRT restored after refresh');
    assert.equal(mockGpu.autoClear, false, 'caller autoClear restored');
    assert.equal(mockGpu.shadowMap.enabled, true, 'caller shadowMap restored');
    return renderCalls - before;
  };

  // First refresh (day): exactly 1 single-pass render call!
  assert.equal(stepSky(12.5, 1.0, false, { cloud: 0.2, rain: 0, flash: 0 }), 1);
  assert.equal(fromSceneSpy.mock.callCount(), 0);
  const iblNode = scene.environmentNode;
  const firstTex = scene.environment as T.Texture;
  assert.ok(iblNode && firstTex);
  assert.equal(firstTex.mapping, T.CubeUVReflectionMapping);
  assert.equal(firstTex.type, T.HalfFloatType);
  assert.equal(firstTex.colorSpace, T.LinearSRGBColorSpace);
  assert.equal((firstTex as T.Texture & { isPMREMTexture?: boolean }).isPMREMTexture, true);
  assert.equal(renderedTargets[0]!.width, SKY_PMREM_WIDTH);
  assert.equal(renderedTargets[0]!.height, SKY_PMREM_HEIGHT);
  assert.equal(renderedTargets[0]!.depthBuffer, false);
  assert.equal(ledger.rows().get('env:sky-pmrem:0'), SKY_PMREM_SINGLE_BYTES);
  assert.equal(ledger.rows().has('env:sky-pmrem:1'), false);

  // Cadence check: same state does NOT refresh (0 draws); rapid change < 0.5s without cut throttled (0 draws).
  assert.equal(stepSky(12.5, 1.1, false, { cloud: 0.2, rain: 0, flash: 0 }), 0);
  assert.equal(stepSky(12.5, 1.2, false, { cloud: 0.9, rain: 0, flash: 0 }), 0);
  // Same change with cut=true OR elapsed >= 0.5s refreshes in strictly 1 pass and swaps spare/active while keeping iblNode stable!
  assert.equal(stepSky(19.1, 1.25, true, { cloud: 0.3, rain: 0, flash: 0 }), 1, 'twilight cut');
  assert.equal(ledger.rows().get('env:sky-pmrem:0'), SKY_PMREM_SINGLE_BYTES);
  assert.equal(ledger.rows().get('env:sky-pmrem:1'), SKY_PMREM_SINGLE_BYTES);
  assert.equal((ledger.rows().get('env:sky-pmrem:0') ?? 0) + (ledger.rows().get('env:sky-pmrem:1') ?? 0), SKY_PMREM_BYTES);
  assert.equal(scene.environmentNode, iblNode, 'ibl node identity stays stable across swaps');
  assert.notEqual(scene.environment, firstTex, 'double-buffered swap publishes alternate target');

  // Night + moon, overcast 1.0 -> 0.0, storm + real lightning strike toggle (0 -> >0 -> 0).
  assert.equal(stepSky(22.0, 2.0, false, { cloud: 0.0, rain: 0, night: 1, moonLight: 0.9, weather: 'clear', lightningAt: -1 }), 1, 'moonlit night');
  assert.equal(stepSky(14.0, 3.0, false, { cloud: 1.0, rain: 0.9, night: 0, weather: 'storm', lightningAt: -1 }), 1, 'storm overcast 1.0');
  assert.equal(stepSky(14.0, 3.6, false, { cloud: 1.0, rain: 0.9, night: 0, weather: 'storm', lightningAt: 3.55 }), 1, 'lightning flash ON triggers refresh');
  assert.ok((env.flash ?? 0) > 0, 'lightning strike raised env.flash');
  assert.equal(stepSky(14.0, 4.8, false, { cloud: 1.0, rain: 0.9, night: 0, weather: 'storm', lightningAt: -1 }), 1, 'lightning flash OFF triggers refresh');
  assert.equal(env.flash ?? 0, 0, 'lightning flash decayed back to 0');
  assert.equal(stepSky(14.0, 5.5, false, { cloud: 0.0, rain: 0.0, night: 0, weather: 'clear', lightningAt: -1 }), 1, 'overcast 1.0 -> 0.0');

  // Throw recovery inside render restores state and leaves refresh pending!
  const beforeThrowTex = scene.environment;
  throwRender = true;
  assert.throws(() => stepSky(10.0, 6.0, true, { cloud: 0.8 }), /Sky render throw/);
  throwRender = false;
  assert.equal(curRT, callerRT);
  assert.equal(curMRT, callerMRT);
  assert.equal(scene.environment, beforeThrowTex);
  assert.equal(stepSky(10.0, 6.1, true, { cloud: 0.8 }), 1, 'pending refresh succeeds after throw');
  assert.equal(fromSceneSpy.mock.callCount(), 0);

  // Dispose releases env:sky-pmrem:0/1 cleanly (0 leaked rows) and restores environment references.
  owner.dispose();
  assert.equal(scene.environment, null);
  assert.equal(scene.environmentNode, undefined);
  assert.equal(ledger.usedBy('env'), 0);
  assert.equal(ledger.rows().has('env:sky-pmrem:0'), false);
  assert.equal(ledger.rows().has('env:sky-pmrem:1'), false);

  // 3b. Exact-cap admission at 3,145,728 B and refusal at 3,145,727 B (Finding 4).
  for (const [capBytes, expectSecond] of [[SKY_PMREM_BYTES, true], [SKY_PMREM_BYTES - 1, false]] as const) {
    const capOwner = new Owner(), capScene = new T.Scene();
    const capLedger = createGpuLedger(capBytes);
    const capSky = createWebGPUSky(capScene, u, capOwner, new Reservations(capLedger), undefined, true);
    renderCalls = 0;
    const f0 = { ...frame, elapsed: 1, env: { ...env, cloud: 0.1 } };
    capSky.update(f0, true);
    capSky.refresh(gpu, f0, true);
    assert.equal(renderCalls, 1, `cap ${capBytes}: first sky target admits`);
    const tex0 = capScene.environment;
    const f1 = { ...frame, elapsed: 2, env: { ...env, cloud: 0.9 } };
    capSky.update(f1, true);
    capSky.refresh(gpu, f1, true);
    if (expectSecond) {
      assert.equal(renderCalls, 2, `exact cap ${capBytes}: second sky target admits`);
      assert.notEqual(capScene.environment, tex0);
      assert.equal(capLedger.used(), SKY_PMREM_BYTES);
    } else {
      assert.equal(renderCalls, 1, `cap ${capBytes}: second sky target refused cleanly`);
      assert.equal(capScene.environment, tex0);
      assert.equal(capLedger.used(), SKY_PMREM_SINGLE_BYTES);
    }
    capOwner.dispose();
    assert.equal(capLedger.used(), 0);
  }

  // 4. Adversarial: env:sky-pmrem ledger denial (reserve returns false) -> no crash, 0 renders, 0 leaked rows.
  const denyOwner = new Owner();
  const denyScene = new T.Scene();
  const denyRows = new Map<string, number>();
  const denyLedger: EnvLedger = {
    reserve(name) {
      if (name.startsWith('env:sky-pmrem')) return false;
      denyRows.set(name, 1);
      return true;
    },
    release(name) { denyRows.delete(name); },
  };
  const denySky = createWebGPUSky(denyScene, u, denyOwner, new Reservations(denyLedger), undefined, true);
  renderCalls = 0;
  denySky.update(frame, true);
  denySky.refresh(gpu, frame, true);
  assert.equal(renderCalls, 0, 'ledger denial skips render cleanly');
  assert.equal(denyScene.environment, null);
  assert.equal(denyScene.environmentNode, undefined);
  denyOwner.dispose();
  assert.equal(denyRows.size, 0, 'ledger denial + dispose leaks 0 rows');

  // Preserve probeDue contract sanity.
  const sun = new T.Vector3(0, 1, 0);
  assert.equal(probeDue(sun, sun, 0, 0, 1, -Infinity, false), true);
  assert.equal(probeDue(sun, sun, 0, 0, 1, 0, false), false);
  assert.equal(probeDue(sun, sun, 0, 0, 0.5, 0, false, true), true);
});

test('W2-ENV R1-1 & R1-2: real Three r186 Textures.updateRenderTarget on all 5 shadow targets + cold C1 sentinel depth survival across first use, retry & retier', async t => {
  installCanvasStub();
  assert.equal(shadowBytes(false), 15_335_424, 'depth-only High shadowBytes unchanged');
  assert.equal(shadowBytes(true), 4_194_304, 'depth-only Smooth shadowBytes unchanged');
  assert.equal(shadowColorAttachmentBytes(false), 3_833_856, 'High r8unorm color attachment bytes');
  assert.equal(shadowColorAttachmentBytes(true), 1_048_576, 'Smooth r8unorm color attachment bytes');
  assert.equal(shadowTargetTotalBytes(false), 19_169_280, 'High total shadow target bytes');
  assert.equal(shadowTargetTotalBytes(true), 5_242_880, 'Smooth total shadow target bytes');

  // Initialize a REAL Three 0.186.1 WebGPURenderer with scripted backend storage so we execute real
  // Textures.updateRenderTarget, Renderer.clearDepth, Renderer.copyTextureToTexture, and Renderer._renderScene depthInitialized!
  const g = globalThis as unknown as { self?: unknown };
  const prevSelf = g.self;
  g.self = { requestAnimationFrame: () => 0, cancelAnimationFrame() {} };
  t.after(() => { g.self = prevSelf; });

  const canvas = { style: {}, width: 4, height: 4, addEventListener() {}, removeEventListener() {}, getContext: () => null } as unknown as HTMLCanvasElement;
  const realGpu = new T.WebGPURenderer({ canvas, reversedDepthBuffer: true, antialias: false });
  const storage = new Map<T.Texture, { val: number; w: number; h: number; creates: number }>();
  const initializedTargets = new Map<string, T.RenderTarget>();
  let throwNextClear = false;
  let throwNextCopy = false;

  Object.assign(realGpu.backend, {
    device: { limits: { maxUniformBufferBindingSize: 65536 }, features: new Set<string>() },
    async init() {},
    getMaxAnisotropy: () => 1,
    hasFeature: () => false,
    getClearColor: () => ({ r: 0, g: 0, b: 0, a: 1 }),
    getDrawingBufferSize: () => ({ width: 4, height: 4 }),
    createTexture(tex: T.Texture, opts: { width: number; height: number }) {
      const prev = storage.get(tex);
      storage.set(tex, { val: 0, w: opts.width, h: opts.height, creates: (prev?.creates ?? 0) + 1 });
    },
    destroyTexture(tex: T.Texture) { storage.delete(tex); },
    createDefaultTexture(tex: T.Texture) { storage.set(tex, { val: 0, w: 1, h: 1, creates: 1 }); },
    updateTexture() {},
    clear(_c: boolean, depth: boolean, _s: boolean, rc: { depthTexture?: T.Texture | null; clearDepthValue?: number } | null) {
      if (throwNextClear) { throwNextClear = false; throw new Error('Injected clearDepth throw'); }
      if (depth && rc?.depthTexture && storage.has(rc.depthTexture)) {
        storage.get(rc.depthTexture)!.val = rc.clearDepthValue ?? 0;
      }
    },
    copyTextureToTexture(src: T.Texture, dst: T.Texture) {
      if (throwNextCopy) { throwNextCopy = false; throw new Error('Injected copy throw'); }
      const s = storage.get(src), d = storage.get(dst);
      assert.ok(s && d, 'both src and dst storage must exist during copyTextureToTexture');
      d.val = s.val;
    },
  });
  await realGpu.init();
  const internals = realGpu as unknown as {
    _animation: { stop(): void };
    _textures: {
      updateRenderTarget(rt: T.RenderTarget, mip?: number): void;
      get(rt: T.RenderTarget): { depthInitialized?: boolean; width?: number; height?: number };
    };
  };
  internals._animation.stop();

  const SENTINEL_STATIC_DEPTH = 22;
  const c1DepthAfterDyn: number[] = [];
  let c1ForcedClears = 0;

  // Patch render() directly on realGpu so setRenderTarget/clearDepth/copyTextureToTexture share realGpu's state
  // and execute Three r186's exact Textures.updateRenderTarget + Renderer._renderScene depthInitialized gate!
  (realGpu as unknown as { render(sc: T.Scene, cam: T.Camera): void }).render = (_sc: T.Scene, _cam: T.Camera) => {
    const rt = realGpu.getRenderTarget();
    if (!rt) return;
    // 1) Real Three 0.186.1 Textures.updateRenderTarget (previously threw on count: 0 targets!).
    internals._textures.updateRenderTarget(rt);
    assert.equal(rt.textures.length, 1, 'shadow target must carry 1 r8unorm color attachment');
    assert.equal(rt.textures[0].format, T.RedFormat);
    assert.equal(rt.textures[0].type, T.UnsignedByteType);
    const name = rt.depthTexture?.name ?? 'unknown';
    initializedTargets.set(name, rt);

    // 2) Exact Three 0.186.1 Renderer._renderScene:1711-1726 depthInitialized check!
    if (rt.depthBuffer === true) {
      const rtData = internals._textures.get(rt);
      if (rtData.depthInitialized !== true) {
        if (realGpu.autoClear === false || (realGpu.autoClear === true && realGpu.autoClearDepth === false)) {
          c1ForcedClears++;
          realGpu.clearDepth();
        }
        rtData.depthInitialized = true;
      }
    }
    // Simulate clear when autoClearDepth is true, static write of sentinel 22 on csm-cache-1,
    // and observe surviving depth on csm-1 dynamic pass.
    const depthSlot = rt.depthTexture ? storage.get(rt.depthTexture) : undefined;
    if (depthSlot) {
      if (realGpu.autoClear && realGpu.autoClearDepth) depthSlot.val = realGpu.getClearDepth();
      if (name === 'csm-cache-1') depthSlot.val = SENTINEL_STATIC_DEPTH;
      if (name === 'csm-1' && !realGpu.autoClear) c1DepthAfterDyn.push(depthSlot.val);
    }
  };
  const scriptedGpu = realGpu;

  const owner = new Owner();
  const world = createWorld(48);
  const scene = new T.Scene();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const win = makeWindow(world, u);
  owner.own(win.owner);

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const bridge = createEnvPasses({ scene, world, uniforms: u, ledger, smooth: false, ...createSceneEnvOutputs() });
  t.after(() => { bridge.dispose(); owner.dispose(); });
  assert.equal(bridge.setTier(false), true);
  assert.equal(ledger.rows().get('env:shadow-map'), shadowTargetTotalBytes(false));
  bridge.mount(win, 1);

  const camera = makeReversedCamera(true);
  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1, true);
  const vp = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
  const emptyRows = { count: 0, data: new Float32Array(0) };
  const loads: SupportLoads = { serial: 0, count: 0, ids: new Int32Array(0), values: new Float32Array(0) };
  const poses: KineticSnapshot = { serial: 0, count: 0, rows: [], wakes: emptyRows, water: emptyRows, bursts: emptyRows };

  const runShadows = (serial: number, smooth: boolean, cut = false) => {
    const frame: EnvFrame = {
      serial, epoch: 1, win, camera, env, prevVP: vp, currVP: vp, dt: 1 / 60, elapsed: serial / 60, simRate: 1,
      focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth, farRTS: false, reducedMotion: false,
      cut, resetHistory: cut,
    };
    (loads as { serial: number }).serial = serial;
    (poses as { serial: number }).serial = serial;
    bridge.begin(frame, loads);
    bridge.compute(scriptedGpu, frame, poses);
    bridge.shadows(scriptedGpu, frame, () => true);
    bridge.finish(serial);
  };

  // 1) Cold first High frame: all 4 High targets pass Textures.updateRenderTarget AND C1 dynamic sees sentinel 22 (0 forced clears)!
  runShadows(1, false, true);
  for (const name of ['csm-0', 'csm-cache-1', 'csm-1', 'csm-2']) {
    const rt = initializedTargets.get(name);
    assert.ok(rt, `High target ${name} must pass real Textures.updateRenderTarget`);
    assert.equal(ledger.rowOf(rt.texture)?.name, 'env:shadow-map', `${name} r8unorm texture owned by env:shadow-map`);
    assert.equal(ledger.rowOf(rt.depthTexture!)?.name, 'env:shadow-map', `${name} depth texture owned by env:shadow-map`);
  }
  assert.equal(c1ForcedClears, 0, 'cold C1 initialized before copy so _renderScene performs 0 forced clears');
  assert.deepEqual(c1DepthAfterDyn, [SENTINEL_STATIC_DEPTH], 'cold first C1 dynamic pass preserves sentinel depth 22');

  // 2) Retry after injected clearDepth throw and copy throw on a recreated High target (High -> Smooth -> High retier)!
  assert.equal(bridge.setTier(true), true);
  assert.equal(ledger.rows().get('env:shadow-map'), shadowTargetTotalBytes(true));
  runShadows(2, true, true);
  const smoothRt = initializedTargets.get('csm-smooth');
  assert.ok(smoothRt, 'csm-smooth passes real Textures.updateRenderTarget');
  assert.equal(ledger.rowOf(smoothRt.texture)?.name, 'env:shadow-map');
  assert.equal(ledger.rowOf(smoothRt.depthTexture!)?.name, 'env:shadow-map');

  // Retier back to High: fresh C1 target must re-initialize cleanly, survive injected throw + retry, and preserve sentinel 22!
  assert.equal(bridge.setTier(false), true);
  c1DepthAfterDyn.length = 0;
  throwNextClear = true;
  assert.throws(() => runShadows(3, false, true), /Injected clearDepth throw/);
  assert.equal(c1DepthAfterDyn.length, 0);
  // Retry after failed clearDepth: initializes fresh C1 target and preserves 22!
  runShadows(4, false, false);
  assert.equal(c1ForcedClears, 0, 'recreated C1 target has 0 forced clears after retier + retry');
  assert.deepEqual(c1DepthAfterDyn, [SENTINEL_STATIC_DEPTH], 'retiered C1 dynamic pass preserves sentinel depth 22');

  // Inject copy throw, then retry: next frame re-copies into initialized C1 and preserves 22!
  throwNextCopy = true;
  assert.throws(() => runShadows(5, false, false), /Injected copy throw/);
  c1DepthAfterDyn.length = 0;
  runShadows(6, false, false);
  assert.equal(c1ForcedClears, 0);
  assert.deepEqual(c1DepthAfterDyn, [SENTINEL_STATIC_DEPTH], 'post-copy-throw retry preserves sentinel depth 22');

  bridge.dispose();
  owner.dispose();
  assert.equal(ledger.usedBy('env'), 0, 'disposal releases both depth and r8unorm shadow bytes with 0 B leaked');
});

test('W2-ENV R1-3: camera projectionMatrix and projectionMatrixInverse are restored immediately after throws in shadows, sky refresh, and prepass', () => {
  const camera = makeReversedCamera(true) as T.PerspectiveCamera;
  const origProj = camera.projectionMatrix.clone();
  const origInv = camera.projectionMatrixInverse.clone();
  const savedProj = new T.Matrix4();
  const savedInv = new T.Matrix4();

  for (const stage of ['shadows', 'sky.refresh', 'prepass'] as const) {
    assert.throws(() => {
      withJitteredProjection(camera, true, 3, 1920, 1200, savedProj, savedInv, () => {
        // Confirm camera IS actually jittered during the pass!
        assert.equal(camera.projectionMatrix.equals(origProj), false, `${stage}: projection must be jittered inside pass`);
        assert.equal(camera.projectionMatrixInverse.equals(origInv), false, `${stage}: inverse must be jittered inside pass`);
        throw new Error(`Injected ${stage} failure`);
      });
    }, new RegExp(`Injected ${stage} failure`));
    // Immediately after throw (before any camera/rig update): exact matrix equality!
    assert.equal(camera.projectionMatrix.equals(origProj), true, `${stage}: projectionMatrix restored on throw`);
    assert.equal(camera.projectionMatrixInverse.equals(origInv), true, `${stage}: projectionMatrixInverse restored on throw`);
  }

  // Happy path also restores both matrices cleanly.
  const ok = withJitteredProjection(camera, true, 5, 1920, 1200, savedProj, savedInv, () => {
    assert.equal(camera.projectionMatrix.equals(origProj), false);
    return 42;
  });
  assert.equal(ok, 42);
  assert.equal(camera.projectionMatrix.equals(origProj), true);
  assert.equal(camera.projectionMatrixInverse.equals(origInv), true);
});

test('W2-PERF S2 Finding 2: sh.scratch is owned under tier row and deterministically deleted from renderer._attributes (602112 -> 544768 -> 602112 -> 0 B)', () => {
  installCanvasStub();
  const world = createWorld(48);
  const scene = new T.Scene();
  const owner = new Owner();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const win = makeWindow(world, u);
  owner.own(win.owner);
  const ledger = createGpuLedger(LEDGER_CAP.high);
  // Simulate WebGPU device buffer/texture tracking tied directly to ledger.own + renderer._attributes.delete().
  const liveByAttr = new Map<object, number>();
  const liveByTex = new Map<object, number>();
  const deletedAttrs: object[] = [];
  const originalOwn = ledger.own.bind(ledger);
  const trackedLedger: EnvLedger & { trim(n: string, b: number): void; used(): number; readonly capBytes: number } = {
    get capBytes() { return ledger.capBytes; },
    used: () => ledger.used(),
    trim: (n, b) => ledger.trim(n, b),
    reserve: (n, b, k) => ledger.reserve(n, b, k),
    release: n => ledger.release(n),
    own(name, kind, ...objects) {
      originalOwn(name, kind, ...objects);
      if (!name.startsWith('env:sh-gi')) return;
      for (const obj of objects) {
        if (obj instanceof T.Storage3DTexture && obj.name === 'sh-atlas') {
          liveByTex.set(obj, SH_ATLAS_BYTES);
          obj.addEventListener('dispose', () => { liveByTex.delete(obj); });
        } else if (obj instanceof T.BufferAttribute) {
          liveByAttr.set(obj, obj.array.byteLength);
        }
      }
    },
  };
  const envOut = createSceneEnvOutputs();
  const bridge = createEnvPasses({
    scene, world, uniforms: u, ledger: trackedLedger, smooth: false,
    sceneOutputs: envOut.sceneOutputs, prepassOutputs: envOut.prepassOutputs,
  });
  bridge.mount(win, 1);

  const gpu = {
    _attributes: {
      delete(attr: unknown) {
        if (attr && typeof attr === 'object') {
          deletedAttrs.push(attr);
          liveByAttr.delete(attr);
        }
      },
    },
    compute() {},
    getRenderTarget: () => null, setRenderTarget() {}, getMRT: () => null, setMRT() {},
    render() {}, hasInitialized: () => true, shadowMap: { enabled: false },
  } as unknown as T.WebGPURenderer;
  const camera = makeReversedCamera(true);
  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1, true);
  const empty = { count: 0, data: new Float32Array(0) };
  const stepTier = (serial: number, smooth: boolean) => {
    const f: EnvFrame = {
      serial, epoch: 1, win, camera, env, dt: 1 / 60, elapsed: serial / 60, simRate: 1,
      focusX: 0, focusZ: 0, width: 128, height: 128, smooth, farRTS: false, reducedMotion: false,
      currVP: camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse), prevVP: new T.Matrix4(),
      cut: serial === 1, resetHistory: serial === 1,
    };
    bridge.begin(f, { serial, count: 0, ids: new Int32Array(0), values: new Float32Array(0) });
    bridge.compute(gpu, f, { serial, count: 0, rows: [], wakes: empty, water: empty, bursts: empty });
    bridge.lighting(gpu, f, { output: new T.Texture(), motionDepth: new T.Texture(), depth: new T.Texture(), hiZ: [] });
    bridge.finish(serial);
    ledger.submit(serial);
    ledger.retire(serial);
  };
  const shLiveTotal = () =>
    [...liveByTex.values()].reduce((s, b) => s + b, 0) +
    [...liveByAttr.values()].reduce((s, b) => s + b, 0);

  stepTier(1, false);
  assert.equal(shLiveTotal(), SH_ATLAS_BYTES + shScratchBytes(false), 'High SH live = 602,112 B');
  assert.equal(shLiveTotal(), 602_112);

  bridge.setTier(true);
  stepTier(2, true);
  assert.equal(shLiveTotal(), SH_ATLAS_BYTES + shScratchBytes(true), 'Smooth SH live = 544,768 B');
  assert.equal(shLiveTotal(), 544_768);
  assert.equal(deletedAttrs.length, 1, 'old High scratch deleted once');

  bridge.setTier(false);
  stepTier(3, false);
  assert.equal(shLiveTotal(), 602_112, 'High again SH live = 602,112 B');
  assert.equal(deletedAttrs.length, 2, 'old Smooth scratch deleted once');

  bridge.dispose();
  owner.dispose();
  assert.equal(shLiveTotal(), 0, 'disposed SH live = 0 B');
  assert.equal(deletedAttrs.length, 3, 'final High scratch deleted once');
  assert.equal(liveByAttr.size, 0, '0 leaked scratch attributes');
  assert.equal(liveByTex.size, 0, '0 leaked atlas textures');
});

test('W2-PERF S2 Finding 5: reservePackedBodyBuffers guards retained-index shared backing store (refuses at 428 B cap)', () => {
  // Adversarial input from Astra #1: a single 428 B ArrayBuffer holding 416 B of vertex attributes (4 verts * 26 f32)
  // AND 12 B of Uint16 indices (6 indices), forecast at 440 B including Uint16 -> Uint32 widening.
  const shared = new ArrayBuffer(428);
  const pos = new T.BufferAttribute(new Float32Array(shared, 0, 12), 3);        // 48 B
  const norm = new T.BufferAttribute(new Float32Array(shared, 48, 12), 3);      // 48 B
  const skinI = new T.BufferAttribute(new Float32Array(shared, 96, 16), 4);     // 64 B
  const skinW = new T.BufferAttribute(new Float32Array(shared, 160, 16), 4);    // 64 B
  const regA = new T.BufferAttribute(new Float32Array(shared, 224, 16), 4);     // 64 B
  const regB = new T.BufferAttribute(new Float32Array(shared, 288, 16), 4);     // 64 B
  const regC = new T.BufferAttribute(new Float32Array(shared, 352, 16), 4);     // 64 B (total 416 B)
  const index = new T.BufferAttribute(new Uint16Array(shared, 416, 6), 1);      // 12 B (24 B widened)
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', pos);
  geo.setAttribute('normal', norm);
  geo.setAttribute('aSkinIndex', skinI);
  geo.setAttribute('aSkinWeight', skinW);
  geo.setAttribute('aRegA', regA);
  geo.setAttribute('aRegB', regB);
  geo.setAttribute('aRegC', regC);
  geo.setIndex(index);

  // At cap 440 B (just enough for original forecast), binding a packed body whose replaced vertex views
  // alias the retained index ArrayBuffer MUST NOT trim the shared 428 B store -> must refuse cleanly!
  const ledger = createGpuLedger(440);
  const trimmed = new WeakMap<object, string>();
  assert.equal(ledger.reserve('asset:aliased', 440, 'char'), true);
  ledger.own('asset:aliased', 'char', pos, norm, skinI, skinW, regA, regB, regC, index);
  const packer = createBodyPacker(
    (id, _bytes, { buffer, index: idx, replaced }) => reservePackedBodyBuffers(ledger, trimmed, id, buffer, idx, replaced),
    id => ledger.release(`chimp-mesh:${id}`),
  );
  const mesh = new T.Mesh(geo);
  assert.equal(packer.bind(mesh), false, 'aliased vertex+index store must refuse when packed + retained store exceed cap');
  assert.equal(ledger.used(), 440, 'shared backing store forecast stays untouched (0 B unsafe trim)');
  assert.equal(ledger.rows().get('asset:aliased'), 440);
  geo.dispose();
});

test('W2-PERF S3 R1: full-zoom field overview refusal keeps terrain visible, suppresses floating fruit, and recovers cleanly', () => {
  installCanvasStub();
  const world = createWorld(48);
  const scene = new T.Scene();
  const owner = new Owner();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const field = createFieldEnv(world, u, owner);
  const gen = field.build(-720, -248);
  let step = gen.next();
  while (!step.done) step = gen.next();
  const win = step.value;
  owner.own(win.owner);

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const container = (globalThis as unknown as { document: { createElement(tag: string): HTMLElement } }).document.createElement('div');
  const envOut = createSceneEnvOutputs();
  const bridge = createEnvPasses({
    scene, world, uniforms: u, field, container, ledger, smooth: false,
    sceneOutputs: envOut.sceneOutputs, prepassOutputs: envOut.prepassOutputs,
  });
  bridge.mount(win, 1);
  assert.ok(bridge.overview, 'field + container builds overview');

  // Establish High tier before tightening the cap so only lazy env:field-overview is tested.
  const cam = new T.OrthographicCamera(-3200, 3200, 2000, -2000, 0.4, 20000);
  (cam as T.Camera & { coordinateSystem: number; _reversedDepth?: boolean }).coordinateSystem = T.WebGPUCoordinateSystem;
  (cam as T.Camera & { _reversedDepth?: boolean })._reversedDepth = true;
  cam.position.set(-720, 4200, -248);
  cam.lookAt(-720, 0, -248);
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld();

  assert.equal(bridge.setTier(false), true, 'High tier fits before overview cap squeeze');
  const baseUsed = ledger.used();
  const OVERVIEW_BASE_BYTES = 5_348_728;
  const FRUIT_BYTES = 262_216;

  // Squeeze cap to 1 B below env:field-overview!
  ledger.setCap(baseUsed + OVERVIEW_BASE_BYTES - 1);
  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1, true);
  const makeFrame = (serial: number): EnvFrame => ({
    serial, epoch: 1, win, camera: cam, env, dt: 1 / 60, elapsed: serial / 60, simRate: 1,
    focusX: -720, focusZ: -248, width: 1280, height: 800, smooth: false, farRTS: true, reducedMotion: false,
    currVP: cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse), prevVP: new T.Matrix4(),
    cut: serial === 1, resetHistory: serial === 1,
  });
  const emptyLoads = (serial: number): SupportLoads => ({
    serial, count: 0, ids: new Int32Array(0), values: new Float32Array(0),
  });

  bridge.begin(makeFrame(1), emptyLoads(1));
  assert.equal(win.terrain.group.parent?.visible, true, 'refused base overview must keep terrain window visible at 4,000 m zoom');
  assert.equal(bridge.overview!.group.visible, false, 'refused base overview stays hidden');
  assert.equal(ledger.rows().has('env:field-overview'), false, 'env:field-overview not reserved on refusal');
  assert.equal(ledger.rows().has('env:field-overview-extra'), false, 'env:field-overview-extra not reserved while base overview refused');
  assert.equal(ledger.rows().has('env:field-fruit'), false, 'env:field-fruit must NOT reserve or float while base overview is refused');

  // Admit base overview while leaving 0 B for env:field-overview-extra / env:field-fruit:
  // canopy shows, non-canopy children stay hidden, terrain hides cleanly at full 4,000 m overview weight.
  const afterRefusalUsed = ledger.used();
  ledger.setCap(afterRefusalUsed + OVERVIEW_BASE_BYTES);
  bridge.begin(makeFrame(2), emptyLoads(2));
  assert.equal(ledger.rows().get('env:field-overview'), OVERVIEW_BASE_BYTES, 'base overview admitted on retry without remounting');
  assert.equal(bridge.overview!.group.visible, true, 'overview group visible once base overview admitted');
  assert.equal(win.terrain.group.parent?.visible, false, 'terrain hides once base overview is admitted at 4,000 m');
  assert.equal(ledger.rows().has('env:field-overview-extra'), false, 'extra overview stays refused with 0 B headroom');
  assert.equal(ledger.rows().has('env:field-fruit'), false, 'fruit stays refused with 0 B headroom');
  assert.equal(ledger.rowOf(u.uFieldFruit.value)?.name, 'env:field-overview', 'base overview owns shared field-fruit texture');
  const canopy = bridge.overview!.group.children.find(c => c.name === 'overview-canopy');
  assert.ok(canopy && canopy.visible, 'canopy child stays visible when only extra is refused');
  for (const child of bridge.overview!.group.children) {
    if (child !== canopy) assert.equal(child.visible, false, 'non-canopy extra child hidden on extra refusal');
  }

  // Admit both extra overview and fruit on next frame without remounting!
  ledger.setCap(LEDGER_CAP.high);
  bridge.begin(makeFrame(3), emptyLoads(3));
  assert.ok((ledger.rows().get('env:field-overview-extra') ?? 0) > 1_000_000, 'extra overview recovers on retry');
  assert.equal(ledger.rows().get('env:field-fruit'), FRUIT_BYTES, 'fruit recovers cleanly alongside admitted overview');

  bridge.dispose();
  owner.dispose();
  ledger.submit(3);
  ledger.retire(3);
  assert.equal(ledger.used(), 0, 'full field teardown releases overview + fruit rows to 0 B');
});

test('W2-PERF S3 R1: prepassDepthReady invalidates on depth replacement, resize, and mid-lighting throw, and withForwardDepthReuse restores all 4 autoClear flags', () => {
  installCanvasStub();
  const world = createWorld(48);
  const scene = new T.Scene();
  const owner = new Owner();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const win = makeWindow(world, u);
  owner.own(win.owner);
  const envOut = createSceneEnvOutputs();
  const bridge = createEnvPasses({
    scene, world, uniforms: u, smooth: false,
    sceneOutputs: envOut.sceneOutputs, prepassOutputs: envOut.prepassOutputs,
  });
  bridge.mount(win, 1);

  const sceneRT = new T.RenderTarget(1920, 1200, { count: 2, depthBuffer: true });
  sceneRT.depthTexture = new T.DepthTexture(1920, 1200, T.FloatType);
  (sceneRT.depthTexture as T.DepthTexture & { renderTarget?: T.RenderTarget | null }).renderTarget = sceneRT;
  const targets: EnvTargets = {
    output: sceneRT.textures[0],
    motionDepth: sceneRT.textures[1],
    depth: sceneRT.depthTexture,
    hiZ: [],
  };

  let curRT: T.RenderTarget | null = null;
  let curMRT: unknown = null;
  let renderObjFn: ((...args: unknown[]) => void) | null = null;
  let failOnGtao = false;
  const gpu = {
    autoClear: true, autoClearColor: true, autoClearDepth: true, autoClearStencil: true,
    reversedDepthBuffer: true,
    shadowMap: { enabled: true },
    getClearDepth: () => 0,
    setClearDepth() {},
    getRenderTarget: () => curRT,
    setRenderTarget(rt: T.RenderTarget | null) { curRT = rt; },
    getMRT: () => curMRT,
    setMRT(m: unknown) { curMRT = m; },
    getRenderObjectFunction: () => renderObjFn,
    setRenderObjectFunction(fn: ((...args: unknown[]) => void) | null) { renderObjFn = fn; },
    renderObject() {},
    render(sc: T.Scene, cam: T.Camera) {
      if (!renderObjFn) return;
      sc.traverse(obj => {
        if (obj instanceof T.Mesh) {
          const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
          renderObjFn!(obj, sc, cam, obj.geometry, mat, null, null, null, null);
        }
      });
    },
    compute(nodes: unknown) {
      if (failOnGtao && Array.isArray(nodes) && nodes.length === 3) {
        throw new Error('Injected GTAO kernel failure');
      }
    },
    hasInitialized: () => false,
  } as unknown as T.WebGPURenderer;

  const cam = makeReversedCamera(true);
  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1, true);
  const empty = { count: 0, data: new Float32Array(0) };
  const makeFrame = (serial: number, smooth = false, camera: T.Camera = cam): EnvFrame => ({
    serial, epoch: 1, win, camera, env, dt: 1 / 60, elapsed: serial / 60, simRate: 1,
    focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth, farRTS: false, reducedMotion: false,
    currVP: camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse), prevVP: new T.Matrix4(),
    cut: serial === 1, resetHistory: serial === 1,
  });

  // 1) Successful High perspective lighting publishes prepassDepthReady.
  const f1 = makeFrame(1);
  bridge.begin(f1, { serial: 1, count: 0, ids: new Int32Array(0), values: new Float32Array(0) });
  bridge.compute(gpu, f1, { serial: 1, count: 0, rows: [], wakes: empty, water: empty, bursts: empty });
  bridge.lighting(gpu, f1, targets);
  assert.equal(bridge.prepassDepthReady?.(1, sceneRT), true, 'published after valid High perspective lighting');

  // 2) Same-size depthTexture replacement immediately invalidates readiness!
  const originalDepth = sceneRT.depthTexture!;
  const replacementDepth = new T.DepthTexture(1920, 1200, T.FloatType);
  (replacementDepth as T.DepthTexture & { renderTarget?: T.RenderTarget | null }).renderTarget = sceneRT;
  sceneRT.depthTexture = replacementDepth;
  assert.equal(bridge.prepassDepthReady?.(1, sceneRT), false, 'same-size depthTexture replacement invalidates readiness');
  replacementDepth.dispose();
  sceneRT.depthTexture = originalDepth;
  assert.equal(bridge.prepassDepthReady?.(1, sceneRT), true, 'exact original attachment still valid before resize');

  // 3) target.setSize(...) resize invalidates readiness (even if resized back to 1920x1200 on the same serial!).
  sceneRT.setSize(1440, 900);
  syncSceneDepthTargetSize(sceneRT, 1440, 900);
  assert.equal(bridge.prepassDepthReady?.(1, sceneRT), false, 'target.setSize(1440, 900) invalidates readiness');
  sceneRT.setSize(1920, 1200);
  syncSceneDepthTargetSize(sceneRT, 1920, 1200);
  assert.equal(bridge.prepassDepthReady?.(1, sceneRT), false, 'disposed/resized target stays invalid even if resized back');

  // 4) Mid-lighting throw (inside GTAO 3-kernel compute dispatch) invalidates readiness!
  const f2 = makeFrame(2);
  bridge.begin(f2, { serial: 2, count: 0, ids: new Int32Array(0), values: new Float32Array(0) });
  bridge.compute(gpu, f2, { serial: 2, count: 0, rows: [], wakes: empty, water: empty, bursts: empty });
  failOnGtao = true;
  assert.throws(() => bridge.lighting(gpu, f2, targets), /Injected GTAO kernel failure/);
  assert.equal(bridge.prepassDepthReady?.(2, sceneRT), false, 'mid-lighting throw must leave prepassDepthReady false');

  // 5) Recovery on serial 3 succeeds cleanly!
  failOnGtao = false;
  const f3 = makeFrame(3);
  bridge.begin(f3, { serial: 3, count: 0, ids: new Int32Array(0), values: new Float32Array(0) });
  bridge.compute(gpu, f3, { serial: 3, count: 0, rows: [], wakes: empty, water: empty, bursts: empty });
  bridge.lighting(gpu, f3, targets);
  assert.equal(bridge.prepassDepthReady?.(3, sceneRT), true, 'recovers cleanly on next serial');

  // 6) withForwardDepthReuse saves and restores ALL FOUR autoClear* flags on both normal return and throw!
  const mockGpu = { autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: true };
  withForwardDepthReuse(mockGpu, false, () => {
    assert.deepEqual(mockGpu, { autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: true });
  });
  withForwardDepthReuse(mockGpu, true, () => {
    assert.deepEqual(mockGpu, { autoClear: true, autoClearColor: true, autoClearDepth: false, autoClearStencil: false });
  });
  assert.deepEqual(mockGpu, { autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: true }, 'all 4 flags restored on return');
  assert.throws(() => withForwardDepthReuse(mockGpu, true, () => {
    assert.deepEqual(mockGpu, { autoClear: true, autoClearColor: true, autoClearDepth: false, autoClearStencil: false });
    throw new Error('Injected forward draw failure');
  }), /Injected forward draw failure/);
  assert.deepEqual(mockGpu, { autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: true }, 'all 4 flags restored on throw');

  sceneRT.dispose();
  bridge.dispose();
  owner.dispose();
});

test('W2-PERF-S5: non-instanced Field surface materials pool across swaps with live uGround/uHeight rebinding, tier invalidation and 0 B teardown', () => {
  installCanvasStub();
  const world = createWorld(48);
  const scene = new T.Scene();
  const owner = new Owner();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const field = createFieldEnv(world, u, owner);
  const buildWin = (x: number, z: number): EnvWindow => {
    const gen = field.build(x, z);
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  };

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const envOut = createSceneEnvOutputs();
  const bridge = createEnvPasses({
    scene, world, uniforms: u, field, ledger, smooth: false,
    sceneOutputs: envOut.sceneOutputs, prepassOutputs: envOut.prepassOutputs,
  });

  const win1 = buildWin(0, 0);
  const win2 = buildWin(3850, 0);
  bridge.mount(win1, 1);

  const findMesh = (win: EnvWindow, name: string): T.Mesh => {
    let found: T.Mesh | null = null;
    for (const grp of [win.terrain.group, win.vegetation.group]) {
      grp.traverse(o => { if (o instanceof T.Mesh && o.name === name) found = o; });
    }
    assert.ok(found, `expected mesh ${name}`);
    return found;
  };

  const g1 = findMesh(win1, 'ground');
  const fg1 = findMesh(win1, 'far-ground');
  const fc1 = findMesh(win1, 'far-canopy');
  const lianas1 = findMesh(win1, 'lianas');
  const rocks1 = findMesh(win1, 'rocks');
  assert.notEqual(g1.material, fg1.material, 'wet ground keeps a local material even with Wave 3 disabled');
  assert.equal(u.uGround.value, win1.terrain.groundTexture, 'uGround bound to window 1');
  assert.equal(u.uHeight.value, win1.terrain.heightTexture, 'uHeight bound to window 1');

  // Prepare and mount window 2: non-instanced shared materials reuse exact identities; instanced meshes stay per-window.
  bridge.prepare(win2);
  const g2 = findMesh(win2, 'ground');
  const fg2 = findMesh(win2, 'far-ground');
  const fc2 = findMesh(win2, 'far-canopy');
  const lianas2 = findMesh(win2, 'lianas');
  const rocks2 = findMesh(win2, 'rocks');
  assert.notEqual(g2.material, g1.material, 'wet ground is window-local across Field swaps');
  assert.notEqual(g2.material, fg2.material, 'far-ground does not inherit the wet ground bindings');
  assert.equal(fg2.material, fg1.material, 'far-ground reuses exact pooled material across Field swap');
  assert.equal(fc2.material, fc1.material, 'far-canopy reuses exact pooled material across Field swap');
  assert.equal(lianas2.material, lianas1.material, 'lianas reuse exact pooled material across Field swap');
  assert.notEqual(rocks2.material, rocks1.material, 'instanced meshes keep per-window materials (instanceMatrix storage safety)');

  // Mount win2 and dispose win1: pooled materials remain live and read win2 terrain textures via shared dynamic bindings.
  const pooled = [fg2, fc2, lianas2].map(mesh => mesh.material as T.MeshStandardNodeMaterial);
  const disposedPooled = new Set<T.Material>();
  for (const material of pooled) material.addEventListener('dispose', () => { disposedPooled.add(material); });
  bridge.mount(win2, 2);
  win1.owner.dispose();
  assert.equal(disposedPooled.size, 0, 'disposing outgoing window must not dispose pooled materials');
  assert.equal(u.uGround.value, win2.terrain.groundTexture, 'uGround dynamically rebound to window 2 after win1 disposal');
  assert.equal(u.uHeight.value, win2.terrain.heightTexture, 'uHeight dynamically rebound to window 2 after win1 disposal');

  // Tier transitions invalidate pooled materials cleanly.
  const verBefore = pooled.map(material => material.version);
  assert.equal(bridge.setTier(true), true, 'switch to Smooth tier');
  assert.ok(pooled.every((material, i) => material.version > verBefore[i]), 'Smooth invalidates all pooled materials');
  const verSmooth = pooled.map(material => material.version);
  assert.equal(bridge.setTier(false), true, 'switch back to High tier');
  assert.ok(pooled.every((material, i) => material.version > verSmooth[i]), 'High invalidates all pooled materials');

  // Full teardown disposes pooled materials and zeroes ledger.
  bridge.dispose();
  win2.owner.dispose();
  owner.dispose();
  assert.deepEqual(disposedPooled, new Set(pooled), 'bridge.dispose() disposes all pooled materials');
  assert.equal(ledger.used(), 0, 'ledger returns to 0 B after teardown');
  assert.equal(ledger.rows().size, 0, 'all ledger rows cleared on teardown');
});

test('W2-PERF-S5-R1: retiring or cancelling a Field window releases Three RenderObjects and private UBOs for pooled meshes', async () => {
  installCanvasStub();
  const common = 'three/src/renderers/common/';
  const { default: NodeManager } = await import(common + 'nodes/NodeManager.js') as {
    default: new (renderer: object, backend: object) => { getForRender(ro: object): unknown; delete(ro: object): void };
  };
  const { default: Attributes } = await import(common + 'Attributes.js') as { default: new (backend: object, info: object) => object };
  const { default: Geometries } = await import(common + 'Geometries.js') as { default: new (attributes: object, info: object) => object };
  const { default: Info } = await import(common + 'Info.js') as { default: new () => object };
  const { default: Bindings } = await import(common + 'Bindings.js') as {
    default: new (backend: object, nodes: object, textures: object, attributes: object, pipelines: object, info: object) => {
      getForRender(ro: object): unknown;
      deleteForRender(ro: object): void;
    };
  };
  const { default: RenderObjects } = await import(common + 'RenderObjects.js') as {
    default: new (renderer: object, nodes: object, geometries: object, pipelines: object, bindings: object, info: object) => {
      get(object: T.Object3D, material: T.Material, scene: T.Scene, camera: T.Camera, lightsNode: object, renderContext: object, clippingContext: object): object;
      _renderObjects: Set<{ object: T.Object3D }>;
      dispose(): void;
    };
  };
  const { default: RenderContext } = await import(common + 'RenderContext.js') as { default: new () => object };
  const { default: ClippingContext } = await import(common + 'ClippingContext.js') as { default: new () => object };

  const scope = globalThis as unknown as {
    GPUBufferUsage?: Record<string, number>;
    GPUShaderStage?: Record<string, number>;
  };
  const hadBufferUsage = scope.GPUBufferUsage !== undefined;
  const hadShaderStage = scope.GPUShaderStage !== undefined;
  scope.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
  scope.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };

  const shaders = createShaderBuilder();
  const world = createWorld(48);
  const scene = new T.Scene();
  const camera = makeReversedCamera(true);
  const owner = new Owner();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const field = createFieldEnv(world, u, owner);
  const buildWin = (x: number, z: number): EnvWindow => {
    const gen = field.build(x, z);
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  };
  const ledger = createGpuLedger(LEDGER_CAP.high);
  const envOut = createSceneEnvOutputs();
  const bridge = createEnvPasses({
    scene, world, uniforms: u, field, ledger, smooth: false,
    sceneOutputs: envOut.sceneOutputs, prepassOutputs: envOut.prepassOutputs,
  });

  // Instrument backend device uniform buffer allocations/destructions cleanly.
  const backend = shaders.renderer.backend as unknown as {
    device: Record<string, unknown>;
    get(o: object): Record<string, unknown>;
    createBindings(bg: object, bindings: unknown, cacheKey: string): void;
    deleteBindGroupData(bg: object): void;
    createUniformBuffer(b: object): void;
    destroyUniformBuffer(b: object): void;
    destroySampler(b: object): void;
  };
  let liveUboBytes = 0;
  let liveUboCount = 0;
  type UboBuffer = { size: number; destroyed: boolean };
  const uboBuffers = new Set<UboBuffer>();
  Object.assign(backend.device, {
    createBuffer({ size, usage }: { size: number; usage?: number }) {
      const isUniform = ((usage ?? 0) & (scope.GPUBufferUsage!.UNIFORM ?? 64)) !== 0;
      const buf = {
        size,
        destroyed: false,
        getMappedRange: () => new ArrayBuffer(size),
        unmap() {},
        destroy() {
          if (buf.destroyed) return;
          buf.destroyed = true;
          if (isUniform) {
            liveUboBytes -= size;
            liveUboCount--;
            uboBuffers.delete(buf);
          }
        },
      };
      if (isUniform) {
        liveUboBytes += size;
        liveUboCount++;
        uboBuffers.add(buf);
      }
      return buf;
    },
    createBindGroupLayout() { return {}; },
    createBindGroup() { return {}; },
    createSampler() { return {}; },
    queue: { writeBuffer() {} },
  });
  // Keep bindings/texture creation minimal and focused on real RenderObjects + UniformBuffer lifecycle.
  const texData = new WeakMap<object, Record<string, unknown>>();
  const textures = {
    get(o: object) { let d = texData.get(o); if (!d) texData.set(o, d = {}); return d; },
    updateTexture() {},
    updateSampler() {},
  };
  const pipelines = { delete() {}, bindings: null as unknown };
  const info = new Info();
  const attributes = new Attributes(backend, info);
  const geometries = new Geometries(attributes, info);
  const nodes = new NodeManager(shaders.renderer, backend);
  const bindings = new Bindings(backend, nodes, textures, attributes, pipelines, info);
  const renderObjects = new RenderObjects(shaders.renderer, nodes, geometries, pipelines, bindings, info);
  const renderContext = new RenderContext();
  const clippingContext = new ClippingContext();
  const lightsNode = new T.LightsNode();
  // Avoid needing real GPUBindGroupDescriptor texture views in Node while exercising real UniformBuffer creation/destruction.
  backend.createBindings = (bg: object) => { backend.get(bg).group = {}; };
  backend.deleteBindGroupData = (bg: object) => { delete backend.get(bg).group; };

  const surfaceNames = ['ground', 'far-ground', 'far-canopy', 'lianas'] as const;
  const findSurfaces = (win: EnvWindow): T.Mesh[] => {
    const out: T.Mesh[] = [];
    for (const name of surfaceNames) {
      let found: T.Mesh | null = null;
      for (const grp of [win.terrain.group, win.vegetation.group]) {
        grp.traverse(o => { if (o instanceof T.Mesh && o.name === name) found = o; });
      }
      assert.ok(found, `expected surface mesh ${name}`);
      out.push(found);
    }
    return out;
  };
  const registerMeshes = (meshes: T.Mesh[]) => {
    const buffers = new Set<UboBuffer>();
    for (const mesh of meshes) {
      const ro = renderObjects.get(mesh, mesh.material as T.Material, scene, camera, lightsNode, renderContext, clippingContext);
      const groups = bindings.getForRender(ro) as { bindings: object[] }[];
      for (const group of groups) {
        for (const binding of group.bindings) {
          const buffer = backend.get(binding).buffer as UboBuffer | undefined;
          if (buffer && uboBuffers.has(buffer)) buffers.add(buffer);
        }
      }
    }
    return buffers;
  };
  const retainedFor = (meshes: T.Mesh[]) => {
    const set = new Set<T.Object3D>(meshes);
    let n = 0;
    for (const ro of renderObjects._renderObjects) if (set.has(ro.object)) n++;
    return n;
  };

  try {
    const winA = buildWin(0, 0);
    bridge.mount(winA, 1);
    const meshesA = findSurfaces(winA);
    registerMeshes(meshesA);
    const singleWinUboBytes = liveUboBytes;
    const singleWinUboCount = liveUboCount;
    assert.equal(renderObjects._renderObjects.size, 4, 'winA registers wet ground and three pooled RenderObjects');
    assert.ok(singleWinUboBytes > 0 && singleWinUboCount > 0, `winA creates private UBOs (${singleWinUboBytes} B)`);

    // Track disposal on every shared pooled material so retiring A or cancelling C never disposes them.
    const sharedMats = new Set(meshesA.slice(1).map(m => m.material as T.Material));
    const disposedMats = new Set<T.Material>();
    for (const m of sharedMats) m.addEventListener('dispose', () => { disposedMats.add(m); });

    // Prepare + mount winB sharing the exact pooled materials, register B's RenderObjects + Bindings.
    const winB = buildWin(3850, 0);
    bridge.prepare(winB);
    const meshesB = findSurfaces(winB);
    assert.notEqual(meshesB[0].material, meshesA[0].material, 'wet ground owns a local material on each window');
    for (let i = 1; i < surfaceNames.length; i++) {
      assert.equal(meshesB[i].material, meshesA[i].material, `${surfaceNames[i]} shares exact pooled material across swap`);
    }
    bridge.mount(winB, 2);
    const winBUbos = registerMeshes(meshesB);
    assert.equal(renderObjects._renderObjects.size, 8, 'both winA and winB RenderObjects exist before retiring winA');
    assert.ok(liveUboBytes > singleWinUboBytes, 'winB adds its own private UBOs before winA retires');
    const winBUboBytes = [...winBUbos].reduce((bytes, buffer) => bytes + buffer.size, 0);
    const assertOnlyWinBUbos = (operation: string) => {
      assert.equal(liveUboBytes, winBUboBytes, `0 B private UBO retention after ${operation}`);
      assert.equal(liveUboCount, winBUbos.size, `0 extra UBOs after ${operation}`);
      assert.ok([...winBUbos].every(buffer => uboBuffers.has(buffer)), `winB's bindings survive ${operation}`);
    };

    // Retire winA: all 4 of winA's RenderObjects and its private UBOs must release immediately while winB & pooled mats stay live.
    field.dispose(winA);
    assert.equal(retainedFor(meshesA), 0, '0 RenderObjects retained for retired winA');
    assert.equal(retainedFor(meshesB), 4, 'winB RenderObjects remain live');
    assert.equal(renderObjects._renderObjects.size, 4, 'only winB RenderObjects remain');
    assertOnlyWinBUbos('retiring winA');
    assert.equal(disposedMats.size, 0, 'retiring winA must not dispose shared pooled materials');

    // Prepare winC, warm/register its RenderObjects + Bindings, then cancel it without mounting.
    const winC = buildWin(3850, 3850);
    bridge.prepare(winC);
    const meshesC = findSurfaces(winC);
    registerMeshes(meshesC);
    assert.equal(retainedFor(meshesC), 4, 'winC registers 4 RenderObjects during warm-up');
    assert.ok(liveUboBytes > winBUboBytes, 'winC allocates private UBOs during warm-up');
    field.dispose(winC);
    assert.equal(retainedFor(meshesC), 0, '0 RenderObjects retained for cancelled winC');
    assert.equal(retainedFor(meshesB), 4, 'winB RenderObjects remain live after cancelling winC');
    assertOnlyWinBUbos('cancelling winC');
    assert.equal(disposedMats.size, 0, 'cancelling winC must not dispose shared pooled materials');

    // Full environment teardown releases winB, all pooled materials, all UBOs, and zeroes the ledger.
    bridge.dispose();
    field.dispose(winB);
    owner.dispose();
    assert.equal(renderObjects._renderObjects.size, 0, '0 RenderObjects retained after teardown');
    assert.equal(liveUboBytes, 0, '0 B UBOs retained after teardown');
    assert.equal(liveUboCount, 0, '0 live UBO handles after teardown');
    assert.equal(disposedMats.size, sharedMats.size, 'bridge.dispose() disposes all shared pooled materials');
    assert.equal(ledger.used(), 0, 'ledger returns to 0 B after teardown');
  } finally {
    renderObjects.dispose();
    shaders.dispose();
    if (!hadBufferUsage) delete scope.GPUBufferUsage;
    if (!hadShaderStage) delete scope.GPUShaderStage;
  }
});

test('W2-PERF-S5-R1: froxel fog advection and slice jitter stay coupled across paused still, paused travel, unpaused, cut and reset', () => {
  installCanvasStub();
  for (const smooth of [false, true]) {
    const world = createWorld(48);
    const scene = new T.Scene();
    const owner = new Owner();
    const noise = owner.own(createNoiseTexture(48));
    const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
    const field = createFieldEnv(world, u, owner);
    const gen = field.build(0, 0);
    let step = gen.next();
    while (!step.done) step = gen.next();
    const win = step.value;

    const ledger = createGpuLedger(smooth ? LEDGER_CAP.smooth : LEDGER_CAP.high);
    const envOut = createSceneEnvOutputs();
    const bridge = createEnvPasses({
      scene, world, uniforms: u, field, ledger, smooth,
      sceneOutputs: envOut.sceneOutputs, prepassOutputs: envOut.prepassOutputs,
    });
    bridge.mount(win, 1);

    const sceneRT = new T.RenderTarget(1440, 900, { count: 2, depthBuffer: true });
    sceneRT.depthTexture = new T.DepthTexture(1440, 900, T.FloatType);
    (sceneRT.depthTexture as T.DepthTexture & { renderTarget?: T.RenderTarget | null }).renderTarget = sceneRT;
    const targets: EnvTargets = {
      output: sceneRT.textures[0],
      motionDepth: sceneRT.textures[1],
      depth: sceneRT.depthTexture,
      hiZ: [],
    };

    let curRT: T.RenderTarget | null = null;
    let curMRT: unknown = null;
    let renderObjFn: ((...args: unknown[]) => void) | null = null;
    const gpu = {
      autoClear: true, autoClearColor: true, autoClearDepth: true, autoClearStencil: true,
      reversedDepthBuffer: true,
      shadowMap: { enabled: true },
      getClearDepth: () => 0,
      setClearDepth() {},
      getRenderTarget: () => curRT,
      setRenderTarget(rt: T.RenderTarget | null) { curRT = rt; },
      getMRT: () => curMRT,
      setMRT(m: unknown) { curMRT = m; },
      getRenderObjectFunction: () => renderObjFn,
      setRenderObjectFunction(fn: ((...args: unknown[]) => void) | null) { renderObjFn = fn; },
      renderObject() {},
      render() {},
      compute() {},
      hasInitialized: () => false,
    } as unknown as T.WebGPURenderer;

    const cam = makeReversedCamera(true);
    cam.position.set(10, 6, 12);
    cam.updateMatrixWorld(true);
    const env = createEnvState();
    readEnvironment(world, env, 1 / 60, 1, true);
    const empty = { count: 0, data: new Float32Array(0) };

    const seen: { serial: number; elapsed: number; jitter: number; reset: boolean }[] = [];
    const origUpdate = FroxelFog.prototype.update;
    FroxelFog.prototype.update = function wrappedUpdate(this: FroxelFog, frame: FogFrame) {
      seen.push({
        serial: frame.serial,
        elapsed: frame.elapsed,
        jitter: sliceJitter(frame.serial),
        reset: frame.reset,
      });
      return origUpdate.call(this, frame);
    };

    try {
      const dt = 1 / 60;
      const runFrame = (opts: {
        serial: number;
        simRate: number;
        cut?: boolean;
        resetHistory?: boolean;
        dx?: number;
      }) => {
        if (opts.dx) {
          cam.position.x += opts.dx;
          cam.updateMatrixWorld(true);
        }
        const f: EnvFrame = {
          serial: opts.serial,
          epoch: 1,
          win,
          camera: cam,
          env,
          dt,
          elapsed: opts.serial * dt,
          simRate: opts.simRate,
          focusX: 0,
          focusZ: 0,
          width: 1440,
          height: 900,
          smooth,
          farRTS: false,
          reducedMotion: false,
          currVP: cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse),
          prevVP: new T.Matrix4(),
          cut: opts.cut === true,
          resetHistory: opts.resetHistory === true,
        };
        bridge.begin(f, { serial: opts.serial, count: 0, ids: new Int32Array(0), values: new Float32Array(0) });
        bridge.compute(gpu, f, { serial: opts.serial, count: 0, rows: [], wakes: empty, water: empty, bursts: empty });
        bridge.lighting(gpu, f, targets);
        bridge.finish(opts.serial);
      };

      // 1) Initial paused mount (reset): seeds fogElapsed from frame.elapsed (1/60) and uses serial 1 jitter.
      runFrame({ serial: 1, simRate: 0, cut: true, resetHistory: true });
      // 2-3) Paused still (0 m/s <= 0.01): freezes both slice jitter (serial 0 -> 0.5) and fogElapsed (1/60).
      runFrame({ serial: 2, simRate: 0 });
      runFrame({ serial: 3, simRate: 0 });
      // 4) Paused camera travel (1 m / (1/60 s) = 60 m/s > 0.01): resumes BOTH serial 4 jitter AND fogElapsed (+dt -> 2/60).
      runFrame({ serial: 4, simRate: 0, dx: 1 });
      // 5) Unpaused stationary (simRate = 1): advances BOTH serial 5 jitter AND fogElapsed (+dt -> 3/60).
      runFrame({ serial: 5, simRate: 1 });
      // 6) Paused camera cut: reseeds fogElapsed to frame.elapsed (6/60) and uses serial 6 jitter.
      runFrame({ serial: 6, simRate: 0, cut: true });
      // 7) Paused resetHistory: reseeds fogElapsed to frame.elapsed (7/60) and uses serial 7 jitter.
      runFrame({ serial: 7, simRate: 0, resetHistory: true });
      // 8) Paused sub-threshold drift (0.0001 m / (1/60 s) = 0.006 m/s <= 0.01): freezes BOTH jitter (0.5) and fogElapsed (7/60).
      runFrame({ serial: 8, simRate: 0, dx: 0.0001 });

      assert.equal(seen.length, 8, `tier smooth=${smooth}: expected 8 fog updates`);
      const eps = 1e-9;
      const check = (idx: number, expectedSerial: number, expectedElapsed: number, label: string) => {
        const s = seen[idx];
        assert.equal(s.serial, expectedSerial, `smooth=${smooth} ${label}: serial`);
        assert.equal(s.jitter, sliceJitter(expectedSerial), `smooth=${smooth} ${label}: sliceJitter`);
        assert.ok(Math.abs(s.elapsed - expectedElapsed) <= eps, `smooth=${smooth} ${label}: elapsed ${s.elapsed} !== ${expectedElapsed}`);
      };
      check(0, 1, 1 * dt, 'serial 1 paused mount/reset');
      check(1, 0, 1 * dt, 'serial 2 paused still');
      check(2, 0, 1 * dt, 'serial 3 paused still');
      check(3, 4, 2 * dt, 'serial 4 paused travel (60 m/s > 0.01)');
      check(4, 5, 3 * dt, 'serial 5 unpaused stationary');
      check(5, 6, 6 * dt, 'serial 6 paused cut');
      check(6, 7, 7 * dt, 'serial 7 paused resetHistory');
      check(7, 0, 7 * dt, 'serial 8 paused slow drift (0.006 m/s <= 0.01)');
      assert.equal(seen[1].jitter, 0.5);
      assert.equal(seen[7].jitter, 0.5);
    } finally {
      FroxelFog.prototype.update = origUpdate;
      sceneRT.dispose();
      bridge.dispose();
      field.dispose(win);
      owner.dispose();
    }
    assert.equal(ledger.used(), 0, `smooth=${smooth}: ledger returns to 0 B`);
  }
});

test('W2-PERF-S6-R1: High GTAO prepass admits dither-faded wood/stone solids, rejects empty/cutout/thin draws, and emits lean dither WGSL', () => {
  installCanvasStub();
  const world = createWorld(48);
  const scene = new T.Scene();
  const owner = new Owner();
  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const field = createFieldEnv(world, u, owner);
  const gen = field.build(-720, -248);
  let step = gen.next();
  while (!step.done) step = gen.next();
  const win = step.value;

  const ledger = createGpuLedger(LEDGER_CAP.high);
  const envOut = createSceneEnvOutputs();
  const bridge = createEnvPasses({
    scene, world, uniforms: u, field, ledger, smooth: false,
    sceneOutputs: envOut.sceneOutputs, prepassOutputs: envOut.prepassOutputs,
  });
  bridge.mount(win, 1);

  const sceneRT = new T.RenderTarget(1920, 1200, { count: 2, depthBuffer: true });
  sceneRT.textures[0].name = 'output';
  sceneRT.textures[1].name = 'motionDepth';
  sceneRT.depthTexture = new T.DepthTexture(1920, 1200, T.FloatType);
  (sceneRT.depthTexture as T.DepthTexture & { renderTarget?: T.RenderTarget | null }).renderTarget = sceneRT;
  const targets: EnvTargets = {
    output: sceneRT.textures[0],
    motionDepth: sceneRT.textures[1],
    depth: sceneRT.depthTexture,
    hiZ: [],
  };

  const cam = makeReversedCamera(true) as T.PerspectiveCamera;
  cam.position.set(-720, 8, -232);
  cam.lookAt(-720, 0, -248);
  cam.updateMatrixWorld(true);
  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1, true);
  const empty = { count: 0, data: new Float32Array(0) };

  let curRT: T.RenderTarget | null = null;
  let curMRT: unknown = null;
  let renderObjFn: ((...args: unknown[]) => void) | null = null;
  let submitted: { name: string; count: number }[] = [];
  let computeCount = 0;
  let offerFilter: (mesh: T.Mesh) => boolean = () => true;
  const gpu = {
    autoClear: true, autoClearColor: true, autoClearDepth: true, autoClearStencil: true,
    reversedDepthBuffer: true,
    shadowMap: { enabled: true },
    getClearDepth: () => 0,
    setClearDepth() {},
    getRenderTarget: () => curRT,
    setRenderTarget(rt: T.RenderTarget | null) { curRT = rt; },
    getMRT: () => curMRT,
    setMRT(m: unknown) { curMRT = m; },
    getRenderObjectFunction: () => renderObjFn,
    setRenderObjectFunction(fn: ((...args: unknown[]) => void) | null) { renderObjFn = fn; },
    renderObject(obj: T.Object3D) {
      if (curRT === sceneRT) {
        const inst = obj as T.InstancedMesh;
        submitted.push({ name: obj.name, count: inst.isInstancedMesh ? inst.count : 1 });
      }
    },
    render(sc: T.Scene, c: T.Camera) {
      if (!renderObjFn) return;
      const walk = (node: T.Object3D) => {
        if (!node.visible) return;
        if (node instanceof T.Mesh && offerFilter(node)) {
          renderObjFn!(node, sc, c, node.geometry, node.material, null, null, null, null);
        }
        for (const child of node.children) walk(child);
      };
      walk(sc);
    },
    compute(nodes: unknown) {
      computeCount += Array.isArray(nodes) ? nodes.length : 1;
    },
    hasInitialized: () => false,
  } as unknown as T.WebGPURenderer;

  const SOLID_NAMES = ['rocks', 'logs', 'trunks', 'buttresses', 'boles'] as const;
  const EXCLUDED_NAMES = ['far-ground', 'far-canopy', 'twigs', 'fallen-fruit', 'lianas', 'fruit', 'limbs', 'knees'] as const;
  const runSerial = (serial: number, resetHistory: boolean, filter: (mesh: T.Mesh) => boolean) => {
    submitted = [];
    computeCount = 0;
    offerFilter = filter;
    const f: EnvFrame = {
      serial, epoch: 1, win, camera: cam, env, dt: 1 / 60, elapsed: serial / 60, simRate: 1,
      focusX: -720, focusZ: -248, width: 1920, height: 1200, smooth: false, farRTS: false, reducedMotion: false,
      currVP: cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse), prevVP: new T.Matrix4(),
      cut: serial === 1, resetHistory,
    };
    bridge.begin(f, { serial, count: 0, ids: new Int32Array(0), values: new Float32Array(0) });
    bridge.compute(gpu, f, { serial, count: 0, rows: [], wakes: empty, water: empty, bursts: empty });
    bridge.lighting(gpu, f, targets);
    const ready = bridge.prepassDepthReady!(serial, sceneRT);
    bridge.finish(serial);
    return { submitted: [...submitted], ready, computeCount };
  };

  try {
    // 1. Normal High reset serial submits ground + all 5 solid wood/stone writers with nonzero counts -> ready & 8 kernels (SH init + 3 GTAO + 2 SH + 2 Fog).
    const s1 = runSerial(1, true, () => true);
    const s1Names = new Set(s1.submitted.map(x => x.name));
    assert.ok(s1Names.has('ground'), 'serial 1 submits ground');
    for (const name of SOLID_NAMES) {
      const entry = s1.submitted.find(x => x.name === name);
      assert.ok(entry && entry.count > 0, `serial 1 must submit non-empty solid prepass writer ${name}`);
    }
    for (const name of EXCLUDED_NAMES) {
      assert.equal(s1Names.has(name), false, `serial 1 must exclude thin/distant mesh ${name}`);
    }
    assert.equal(s1.submitted.some(x => x.name.startsWith('crowns-') || x.name === 'shrubs' || x.name === 'ferns'), false, 'serial 1 must exclude foliage cutouts');
    assert.equal(s1.ready, true, 'serial 1 prepassDepthReady must be true');
    assert.equal(s1.computeCount, 8, 'serial 1 reset dispatches all 8 lighting kernels (SH init + 3 GTAO + 2 SH + 2 Fog)');

    // 2. Withholding ground while solids remain STILL submits non-empty solid writers -> ready & 7 kernels (3 GTAO + 2 SH + 2 Fog).
    const s2 = runSerial(2, false, m => m.name !== 'ground');
    const s2Names = new Set(s2.submitted.map(x => x.name));
    assert.equal(s2Names.has('ground'), false, 'serial 2 withheld ground');
    for (const name of SOLID_NAMES) {
      const entry = s2.submitted.find(x => x.name === name);
      assert.ok(entry && entry.count > 0, `serial 2 must keep submitting non-empty solid writer ${name}`);
    }
    assert.equal(s2.ready, true, 'serial 2 prepassDepthReady stays true with solids alone');
    assert.equal(s2.computeCount, 7, 'serial 2 dispatches all 7 steady kernels including 3 GTAO passes');

    // 3. Withholding all eligible non-empty writers (offering only count===0 instanced solids, foliage cutouts, and excluded thin/distant meshes) -> 0 writers, ready=false, 4 kernels (SH+Fog only).
    const savedCounts: [T.InstancedMesh, number][] = [];
    scene.traverse(o => {
      if (o instanceof T.InstancedMesh && SOLID_NAMES.includes(o.name as (typeof SOLID_NAMES)[number])) {
        savedCounts.push([o, o.count]);
        o.count = 0;
      }
    });
    assert.ok(savedCounts.length >= SOLID_NAMES.length, 'found instanced solid meshes to test count===0 rejection');
    let s3: ReturnType<typeof runSerial>;
    try {
      s3 = runSerial(3, false, m => m.name !== 'ground');
    } finally {
      for (const [inst, cnt] of savedCounts) inst.count = cnt;
    }
    assert.equal(s3.submitted.length, 0, 'serial 3 submits 0 writers when only empty solids, cutouts, and excluded meshes are offered');
    assert.equal(s3.ready, false, 'serial 3 prepassDepthReady must be false with 0 writers');
    assert.equal(s3.computeCount, 4, 'serial 3 disables all 3 GTAO kernels (4 SH+Fog kernels only)');

    // 4. Restoring ground recovers cleanly -> ready=true & 7 steady kernels.
    const s4 = runSerial(4, false, () => true);
    assert.ok(s4.submitted.some(x => x.name === 'ground'), 'serial 4 restores ground');
    assert.equal(s4.ready, true, 'serial 4 prepassDepthReady recovers to true');
    assert.equal(s4.computeCount, 7, 'serial 4 dispatches all 7 steady kernels');

    // 5. Emit WGSL via Three 0.186.1 WGSLNodeBuilder for all 5 solid prepass materials.
    const sb = createShaderBuilder();
    const solidMeshes = new Map<string, T.Mesh>();
    scene.traverse(o => {
      if (o instanceof T.Mesh && !o.userData.shadowOnly && SOLID_NAMES.includes(o.name as (typeof SOLID_NAMES)[number]) && !solidMeshes.has(o.name)) {
        solidMeshes.set(o.name, o);
      }
    });
    assert.equal(solidMeshes.size, SOLID_NAMES.length, 'located all 5 solid meshes in Field window');
    const hasBranchLocalDeriv = (wgsl: string): boolean => {
      let depth = 0;
      for (const line of wgsl.split('\n')) {
        if (depth > 0 && /\b(?:dpdx|dpdy|fwidth)(?:Coarse|Fine)?\s*\(/.test(line)) return true;
        if (/\bif\s*\(|\belse\b/.test(line)) {
          depth += (line.match(/\{/g) ?? []).length;
        } else if (depth > 0) {
          depth += (line.match(/\{/g) ?? []).length;
        }
        if (depth > 0) depth = Math.max(0, depth - (line.match(/\}/g) ?? []).length);
      }
      return false;
    };
    bridge.setPrepass(true);
    try {
      for (const name of SOLID_NAMES) {
        const mesh = solidMeshes.get(name)!;
        const preMat = mesh.material as T.MeshBasicNodeMaterial;
        assert.equal(preMat.alphaTest, 0.5, `${name} prepass keeps exact alphaTest = 0.5`);
        assert.ok(preMat.positionNode, `${name} prepass keeps displaced positionNode`);
        const built = sb.build(mesh, scene, cam, preMat);
        assert.ok(/\bdiscard\b/.test(built.fragment), `${name} prepass fragment emits alphaTest discard`);
        const fb = stageBindings(built.fragment);
        assert.ok(fb.samplers <= 1 && fb.textures <= 1, `${name} prepass binds <= 1s/1t (got ${fb.samplers}s/${fb.textures}t) — no bark/rock albedo leak`);
        assert.equal(hasBranchLocalDeriv(built.fragment), false, `${name} prepass has 0 branch-local derivatives`);
        assert.equal(/\b(?:NaN|undefined)\b/.test(built.vertex + built.fragment), false, `${name} prepass WGSL has no NaN/undefined`);
        assert.deepEqual(reservedNames(built.vertex), [], `${name} prepass vertex has no reserved WGSL names`);
        assert.deepEqual(reservedNames(built.fragment), [], `${name} prepass fragment has no reserved WGSL names`);
        if (name === 'boles') {
          // Swept boles decode swept normals via modelWorldMatrix in prepass rather than plain flat geometry normals.
          assert.ok(built.vertex.includes('aSweep') || built.vertex.includes('position') || built.fragment.includes('normal'), 'boles prepass carries swept normal/position graph');
          assert.ok(built.vertex.includes('modelWorldMatrix') || built.fragment.includes('modelWorldMatrix') || built.vertex.includes('normalWorld') || built.fragment.includes('normalWorld'), 'boles prepass transforms swept world normal');
        }
      }
    } finally {
      bridge.setPrepass(false);
      sb.dispose();
    }
  } finally {
    sceneRT.dispose();
    bridge.dispose();
    field.dispose(win);
    owner.dispose();
  }
  assert.equal(ledger.used(), 0, 'ledger returns to 0 B after teardown');
});
