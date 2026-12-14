import assert from 'node:assert/strict';
import { PerformanceObserver } from 'node:perf_hooks';
import { getHeapSpaceStatistics } from 'node:v8';
import test from 'node:test';
import * as T from 'three/webgpu';
import { float, mrt, normalWorld, pmremTexture, positionWorld, uniform, vec3 } from 'three/tsl';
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
import { createEnvPasses, type EnvFrame, type EnvLedger, type EnvTargets } from '../src/render/webgpu/env-passes';
import { LEDGER_CAP, coreRows, createGpuLedger } from '../src/render/webgpu/ledger';
import { portraitLight } from '../src/render/webgpu/webgpu-portrait';
import { prepassOutputs, sceneOutputs } from '../src/render/webgpu/webgpu-post';
import { shadowBytes } from '../src/render/webgpu/shadows-csm';
import { gtaoBytes } from '../src/render/webgpu/gtao-compute';
import { SH_ATLAS_DEPTH, SH_CALLS_HIGH, SH_CALLS_SMOOTH, SH_NX, SH_NY, shBytes } from '../src/render/webgpu/gi-probes';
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

function makeMipmappedLeafMap(owner: Owner, name: string, topSize = 256): T.DataTexture {
  const levels: { data: Uint8Array; width: number; height: number }[] = [];
  for (let s = topSize; s >= 1; s >>= 1) levels.push({ data: new Uint8Array(s * s * 4).fill(128), width: s, height: s });
  const tex = owner.own(new T.DataTexture(levels[0].data, topSize, topSize, T.RGBAFormat));
  tex.mipmaps = levels;
  tex.name = name;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createWiredFixture(
  smooth: boolean | undefined,
  ledger?: EnvLedger,
  withPrepass = false,
  withMipmappedLeaf = false,
) {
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
    atlas: withMipmappedLeaf ? makeMipmappedLeafMap(owner, 'leafAtlas', 512) : makeLinearMap(owner, 'leafAtlas'),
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
    prepassOutputs: withPrepass ? o => mrt({ motionDepth: prepassOutputs(o) }) : undefined,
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

type BuilderLike = {
  scene: T.Scene; material: T.Material; camera: T.Camera; context: { material: T.Material };
  lightsNode: T.LightsNode; environmentNode: T.Node | null; fogNode: T.Node | null;
  build(): void; vertexShader: string; fragmentShader: string;
  getBindings(): { name: string; bindings: { name: string; texture?: T.Texture }[] }[];
};

function boundTextures(builder: BuilderLike): T.Texture[] {
  const out: T.Texture[] = [];
  for (const group of builder.getBindings()) {
    for (const b of group.bindings) if (b.texture) out.push(b.texture);
  }
  return out;
}

function assertNoBranchLocalGroundDerivatives(fragment: string, label: string) {
  // Ground fine-detail branch (`if ( ... ) { ... }`) must reuse pre-branch dpdx/dpdy, never emit dpdx/dpdy inside.
  let depth = 0;
  for (const raw of fragment.split('\n')) {
    const line = raw.trim();
    if (/^if\s*\(/.test(line) && line.endsWith('{')) depth++;
    if (depth > 0 && /\b(?:dpdx|dpdy|fwidth)\s*\(/.test(line)) {
      assert.fail(`${label}: branch-local derivative in WGSL: ${line}`);
    }
    if (depth > 0 && line.startsWith('}')) depth = Math.max(0, depth - 1);
  }
}

function makeSceneRt(owner: Owner, w: number, h: number): { target: T.RenderTarget; envTargets: EnvTargets } {
  const target = owner.own(new T.RenderTarget(w, h, {
    count: 2, type: T.HalfFloatType, depthBuffer: true, stencilBuffer: false, samples: 0, generateMipmaps: false,
  }));
  const depth = owner.own(new T.DepthTexture(w, h, T.FloatType));
  target.depthTexture = depth;
  target.textures[0].name = 'output';
  target.textures[1].name = 'motionDepth';
  return {
    target,
    envTargets: { output: target.textures[0], motionDepth: target.textures[1], depth, hiZ: [] },
  };
}

test('WGSLNodeBuilder: full High/Smooth/ortho/actor/portrait/compute matrix, live sh-atlas binding and prewarmed Smooth river', t => {
  const sb = createShaderBuilder();
  t.after(() => sb.dispose());
  const summary: Record<string, Record<string, string>> = { high: {}, smooth: {} };

  for (const smooth of [false, true]) {
    const tier = smooth ? 'smooth' : 'high';
    const { owner, world, scene, win, bridge } = createWiredFixture(smooth, undefined, true);
    t.after(() => { bridge.dispose(); owner.dispose(); });
    assert.equal(bridge.setTier(smooth), true);
    bridge.mount(win, 1);

    assert.equal(bridge.sky.rig.key.castShadow, false, 'E2 owns cascade depth rendering so legacy ShadowNode stays off');

    const camera = makeReversedCamera(true);
    const orthoCam = makeReversedCamera(false);
    const lights: T.Light[] = [];
    scene.traverse(o => { if ((o as T.Light).isLight) lights.push(o as T.Light); });
    const lightsNode = new T.LightsNode().setLights(lights);

    const buildFull = (mesh: T.Mesh, cam: T.Camera = camera) => {
      const builder = new T.WGSLNodeBuilder(mesh, sb.renderer) as unknown as BuilderLike;
      builder.scene = scene;
      builder.material = mesh.material as T.Material;
      builder.camera = cam;
      builder.context.material = mesh.material as T.Material;
      builder.lightsNode = lightsNode;
      builder.environmentNode = scene.environmentNode ?? null;
      builder.fogNode = scene.fogNode ?? null;
      builder.build();
      return { vertex: builder.vertexShader, fragment: builder.fragmentShader, builder };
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
      assert.ok(v.samplers <= 1 && v.textures <= 5, `${tier} ${name} vertex ${v.samplers}s/${v.textures}t exceeds 1s/5t`);
      assert.ok(f.samplers <= 6, `${tier} ${name} fragment samplers ${f.samplers} > 6`);
      assert.ok(f.textures <= 16, `${tier} ${name} fragment textures ${f.textures} > 16`);
      summary[tier][name] = `V:${v.samplers}s/${v.textures}t F:${f.samplers}s/${f.textures}t`;

      if (name === 'ground') {
        const depthCount = (out.fragment.match(/texture_depth_2d/g) ?? []).length;
        const tex3dCount = (out.fragment.match(/texture_3d</g) ?? []).length;
        assert.equal(depthCount, smooth ? 1 : 3, `${tier} ground cascade depth bindings`);
        assert.equal(tex3dCount, 2, `${tier} ground SH + froxel 3D bindings`);
        assert.ok(check3dLoads(out.fragment, `${tier} ground`) >= 8, `${tier} ground 3D fog loads`);
        assertNoBranchLocalGroundDerivatives(out.fragment, `${tier} ground`);
        const orthoOut = buildFull(mesh, orthoCam);
        assertNoBranchLocalGroundDerivatives(orthoOut.fragment, `${tier} ortho ground`);
      }
      if (name === 'ground' || name === 'crowns-0' || name === 'river') {
        // Finding #3: actual sampled binding must resolve to live sh-atlas (32x8x238), never sh-dummy (1x1x1).
        const shTex = boundTextures(out.builder).find(tx => tx.name === 'sh-atlas' || tx.name === 'sh-dummy');
        assert.ok(shTex, `${tier} ${name} missing SH 3D texture binding`);
        assert.equal(shTex.name, 'sh-atlas', `${tier} ${name} bound placeholder ${shTex.name} instead of sh-atlas`);
        const img = shTex.image as { width: number; height: number; depth: number };
        assert.deepEqual([img.width, img.height, img.depth], [SH_NX, SH_NY, SH_ATLAS_DEPTH], `${tier} ${name} sh-atlas dims`);
      }
      if (name === 'sky') {
        assert.equal(f.samplers, 0, `${tier} sky uses samplerless cloud loads`);
        assert.equal(f.textures, 1, `${tier} sky binds shared cloud sheet`);
      }
    }

    // Actor consumers: both compile-time constant roughness (0.4 -> Finding #6 Naga check) AND runtime uniform roughness.
    for (const [label, roughNode] of [
      ['actor-const', float(0.4)],
      ['actor-uniform', uniform(0.4)],
    ] as const) {
      const actorMat = owner.own(new T.MeshBasicNodeMaterial());
      const p = positionWorld, n = normalWorld, light = bridge.light;
      const shSum = smooth
        ? light.irradiance(p, n)
        : light.irradiance(p, n).add(light.irradiance(p, n.negate())).add(light.irradiance(p, vec3(0, 1, 0)));
      assert.equal(smooth ? SH_CALLS_SMOOTH : SH_CALLS_HIGH, smooth ? 1 : 3);
      const occ = light.occlusion(), air = light.air(p);
      actorMat.colorNode = shSum.mul(occ.b).add(light.keyRadiance.mul(light.keyVisibility(p, n).mul(occ.a)))
        .add(light.reflection(n, roughNode)).mul(air.a.oneMinus()).add(air.rgb);
      const actorMesh = new T.Mesh(owner.own(new T.BoxGeometry()), actorMat);
      const actorOut = buildFull(actorMesh);
      const av = stageBindings(actorOut.vertex), af = stageBindings(actorOut.fragment);
      assert.ok(av.samplers <= 1 && af.samplers <= 6 && af.textures <= 16);
      assert.doesNotMatch(actorOut.fragment, /\b(?:undefined|NaN)\b|sampler_comparison/);
      // Finding #6: must never emit all-abstract-literal mix(500.0, 3.0, 0.4) that Naga rejects.
      assert.doesNotMatch(actorOut.fragment, /mix\(\s*500\.0\s*,\s*3\.0\s*,\s*0\.4\s*\)/, `${tier} ${label} abstract-literal mix`);
      const shTex = boundTextures(actorOut.builder).find(tx => tx.name === 'sh-atlas' || tx.name === 'sh-dummy');
      assert.equal(shTex?.name, 'sh-atlas', `${tier} ${label} must bind live sh-atlas`);
      if (label === 'actor-const') summary[tier]['actor-bridge'] = `V:${av.samplers}s/${av.textures}t F:${af.samplers}s/${af.textures}t`;
    }

    // Portrait bridge must also compile cleanly with 1-sample shadow depth owners.
    const pLight = portraitLight(bridge.light);
    const portraitMat = owner.own(new T.MeshBasicNodeMaterial());
    portraitMat.colorNode = pLight.irradiance(positionWorld, normalWorld).add(pLight.keyRadiance.mul(pLight.keyVisibility(positionWorld, normalWorld)));
    const pOut = buildFull(new T.Mesh(owner.own(new T.BoxGeometry()), portraitMat));
    assert.doesNotMatch(pOut.fragment, /\b(?:undefined|NaN)\b|texture_depth_multisampled_2d/);

    // Finding #2: Verify EVERY registered prepass material builds cleanly under renderer.setMRT(null) against a 2-slot target (zero MRTNode sparse slot crash).
    bridge.setPrepass(true);
    const savedRendererMrt = sb.renderer.getMRT();
    sb.renderer.setMRT(null);
    let preBuilt = 0;
    try {
      scene.traverse(o => {
        if (!(o instanceof T.Mesh) || o.userData.shadowOnly) return;
        const mat = o.material as T.Material & { mrtNode?: unknown };
        if (!mat || !mat.mrtNode || mat.transparent) return;
        const preOut = buildFull(o);
        assert.doesNotMatch(preOut.fragment, /\b(?:undefined|NaN)\b/, `${tier} prepass ${o.name} undefined/NaN`);
        preBuilt++;
      });
    } finally {
      sb.renderer.setMRT(savedRendererMrt);
      bridge.setPrepass(false);
    }
    assert.ok(preBuilt >= 10, `${tier} expected >= 10 prepass materials built under null renderer MRT, got ${preBuilt}`);

    // Tier round-trip: switch to opposite tier and back, verify live sh-atlas stays 32x8x238 (never stuck on sh-dummy).
    assert.equal(bridge.setTier(!smooth), true);
    assert.equal(bridge.setTier(smooth), true);
    const postRoundTrip = buildFull(scene.getObjectByName('ground') as T.Mesh);
    const shAfter = boundTextures(postRoundTrip.builder).find(tx => tx.name === 'sh-atlas' || tx.name === 'sh-dummy');
    assert.equal(shAfter?.name, 'sh-atlas', `${tier} ground lost live sh-atlas after tier round-trip`);
    const shImg = shAfter!.image as { width: number; height: number; depth: number };
    assert.deepEqual([shImg.width, shImg.height, shImg.depth], [SH_NX, SH_NY, SH_ATLAS_DEPTH]);

    // Drive frames with a real owned prepass draw to capture and compile every E2 compute kernel.
    const dispatched = new Set<T.ComputeNode>();
    let mockRT: T.RenderTarget | null = null, mockMRT: T.MRTNode | null = null;
    const mockGpu = {
      reversedDepthBuffer: true,
      getRenderTarget: () => mockRT,
      setRenderTarget(r: T.RenderTarget | null) { mockRT = r; },
      getMRT: () => mockMRT,
      setMRT(m: T.MRTNode | null) { mockMRT = m; },
      getClearDepth: () => 0,
      setClearDepth() {},
      render() {},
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
    const { envTargets: rt } = makeSceneRt(owner, 1920, 1200);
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

  // Finding #7: Production scene-webgpu.ts order — no initial smooth hint, prepare+mount BEFORE setTier(true).
  {
    const { owner, scene, win, bridge } = createWiredFixture(undefined);
    t.after(() => { bridge.dispose(); owner.dispose(); });
    bridge.prepare(win);
    bridge.mount(win, 1);
    assert.equal(bridge.setTier(true), true);
    const camera = makeReversedCamera(true);
    const lights: T.Light[] = [];
    scene.traverse(o => { if ((o as T.Light).isLight) lights.push(o as T.Light); });
    const lightsNode = new T.LightsNode().setLights(lights);
    const buildMesh = (name: string) => {
      const mesh = scene.getObjectByName(name) as T.Mesh;
      const builder = new T.WGSLNodeBuilder(mesh, sb.renderer) as unknown as BuilderLike;
      builder.scene = scene; builder.material = mesh.material as T.Material; builder.camera = camera;
      builder.context.material = mesh.material as T.Material; builder.lightsNode = lightsNode;
      builder.environmentNode = scene.environmentNode ?? null; builder.fogNode = scene.fogNode ?? null;
      builder.build();
      return builder;
    };
    const riverBuilder = buildMesh('river');
    const rf = stageBindings(riverBuilder.fragmentShader);
    const riverDepths = (riverBuilder.fragmentShader.match(/texture_depth_2d/g) ?? []).length;
    assert.equal(rf.samplers, 5, 'prewarmed Smooth river samplers must be 5');
    assert.equal(rf.textures, 12, 'prewarmed Smooth river textures must be 12 (not 14 with High dummies)');
    assert.equal(riverDepths, 1, 'prewarmed Smooth river must bind exactly 1 depth cascade');
    const riverSh = boundTextures(riverBuilder).find(tx => tx.name === 'sh-atlas' || tx.name === 'sh-dummy');
    assert.equal(riverSh?.name, 'sh-atlas', 'prewarmed Smooth river must bind live sh-atlas');
    const groundBuilder = buildMesh('ground');
    const gf = stageBindings(groundBuilder.fragmentShader);
    assert.equal(gf.samplers, 6);
    assert.equal(gf.textures, 12, 'prewarmed Smooth ground must bind 12 textures');
  }

  t.diagnostic('WGSL bindings: ' + JSON.stringify(summary));
});

test('EnvLedger: High/Smooth ceilings, transactional tier upgrade refusal under active fence, foliage refusal and dispose', t => {
  // Finding #4 Case A: Initial low cap (4,727,367 B) — High upgrade must NOT return true with incomplete shared+shadow only.
  {
    const tinyLedger = createGpuLedger(4_727_367);
    const { owner, bridge } = createWiredFixture(false, tinyLedger);
    try {
      assert.equal(bridge.setTier(false), false, 'initial High at 4.7 MB cap must refuse instead of claiming incomplete tier');
      assert.equal(tinyLedger.rows().get('env:shadow-map'), shadowBytes(true), 'existing Smooth shadow row stays intact');
      assert.equal(tinyLedger.pending(), 0, 'transactional refusal leaves 0 pending bytes');
    } finally {
      owner.dispose();
      bridge.dispose();
    }
    assert.equal(tinyLedger.usedBy('env'), 0);
  }

  // Finding #4 Case B: Complete Smooth -> submit(1) -> cap 21,354,055 B -> High refusal must NOT drop Smooth shadow under fence.
  {
    const fenceLedger = createGpuLedger(LEDGER_CAP.smooth);
    const { owner, bridge } = createWiredFixture(true, fenceLedger);
    try {
      assert.equal(bridge.setTier(true), true, 'complete Smooth fits');
      fenceLedger.submit(1);
      fenceLedger.setCap(21_354_055);
      const beforeUsed = fenceLedger.used();
      assert.equal(bridge.setTier(false), true, 'retains complete Smooth fallback cleanly');
      assert.equal(fenceLedger.pending(), 0, 'transactional pre-flight never drops or fences live Smooth shadow');
      assert.equal(fenceLedger.used(), beforeUsed, 'Smooth footprint unchanged on refused High upgrade');
      assert.equal(fenceLedger.rows().get('env:shadow-map'), shadowBytes(true), 'Smooth shadow stays live');
      assert.equal(fenceLedger.rows().get('env:sh-gi'), shBytes(true), 'Smooth SH stays live');
      assert.equal(fenceLedger.rows().get('env:froxel-fog'), froxelBytes(true), 'Smooth fog stays live');
      assert.equal(fenceLedger.rows().has('env:gtao'), false);
      fenceLedger.retire(1);
      assert.equal(fenceLedger.rows().get('env:shadow-map'), shadowBytes(true), 'Smooth shadow still live after retirement');
    } finally {
      owner.dispose();
      bridge.dispose();
    }
    fenceLedger.retire(1);
    assert.equal(fenceLedger.usedBy('env'), 0);
  }

  // Finding #4 Case C: Late foliage refusal under an outstanding fence keeps complete Smooth + Smooth foliage intact.
  {
    const leafLedger = createGpuLedger(LEDGER_CAP.high);
    const { owner, win, bridge } = createWiredFixture(true, leafLedger, false, true);
    try {
      bridge.mount(win, 1);
      assert.equal(bridge.setTier(true), true);
      leafLedger.submit(1);
      // Cap allows High shadow + GTAO + SH + fog (~26.5 MB), but NOT the extra 512x512 leaf mip pyramid upgrade (~1.4 MB).
      const coreUpgrade = shadowBytes(false) + gtaoBytes(false) + shBytes(false) + froxelBytes(false);
      leafLedger.setCap(leafLedger.used() + coreUpgrade + 1024);
      assert.equal(bridge.setTier(false), true, 'foliage shortfall keeps complete Smooth intact');
      assert.equal(leafLedger.pending(), 0, 'no partial E2 rows were created or fenced on foliage refusal');
      assert.equal(leafLedger.rows().get('env:shadow-map'), shadowBytes(true));
      assert.equal(leafLedger.rows().has('env:gtao'), false);
    } finally {
      owner.dispose();
      bridge.dispose();
    }
    leafLedger.retire(1);
    assert.equal(leafLedger.usedBy('env'), 0);
  }

  // Finding #3 Case D: Reserve/release-only wrapper at cap 25,962,055 B under submit(1) — live Smooth shadow & SH stay intact!
  {
    const base = createGpuLedger(LEDGER_CAP.smooth);
    const minimalWrapper: EnvLedger = {
      reserve: (n, b, k) => base.reserve(n, b, k),
      release: n => base.release(n),
    };
    const { owner, bridge } = createWiredFixture(true, minimalWrapper);
    try {
      assert.equal(bridge.setTier(true), true);
      const smoothUsed = base.used();
      base.submit(1);
      base.setCap(25_962_055);
      assert.equal(bridge.setTier(false), true, 'retains complete Smooth under reserve/release-only cap shortfall');
      assert.equal(base.rows().get('env:shadow-map'), shadowBytes(true), 'live Smooth shadow row never dropped');
      assert.equal(base.rows().get('env:sh-gi'), shBytes(true), 'live Smooth SH row never dropped');
      assert.equal(base.rows().get('env:froxel-fog'), froxelBytes(true), 'live Smooth fog row never dropped');
      assert.equal(base.rows().has('env:gtao'), false);
      base.retire(1);
      assert.equal(base.used(), smoothUsed, 'full Smooth residency preserved after retirement');
      assert.equal(base.rows().get('env:shadow-map'), shadowBytes(true));
    } finally {
      owner.dispose();
      bridge.dispose();
    }
    base.retire(1);
    assert.equal(base.usedBy('env'), 0);
  }

  // Finding #3 Case E: Fault-injected late High fog refusal (5,971,968 B) under submit(1) keeps live Smooth untouched without fencing shadow/GTAO.
  {
    const base = createGpuLedger(LEDGER_CAP.high);
    let denyHighFog = false;
    const faultLedger: EnvLedger = {
      reserve(n, b, k) {
        if (denyHighFog && b === froxelBytes(false)) return false;
        return base.reserve(n, b, k);
      },
      release: n => base.release(n),
    };
    const { owner, win, bridge } = createWiredFixture(true, faultLedger, false, true);
    try {
      bridge.mount(win, 1);
      assert.equal(bridge.setTier(true), true);
      const smoothUsed = base.used();
      base.submit(1);
      denyHighFog = true;
      assert.equal(bridge.setTier(false), true, 'late fog refusal retains complete Smooth');
      assert.equal(base.rows().get('env:shadow-map'), shadowBytes(true), 'Smooth shadow row untouched');
      assert.equal(base.rows().get('env:sh-gi'), shBytes(true), 'Smooth SH row untouched');
      assert.equal(base.rows().get('env:froxel-fog'), froxelBytes(true), 'Smooth fog row untouched');
      assert.equal(base.rows().has('env:gtao'), false);
      assert.ok(base.pending() < shadowBytes(false), `15.3 MB High shadow must not be reserved or fenced on early fog refusal (pending=${base.pending()})`);
      base.retire(1);
      assert.equal(base.used(), smoothUsed);
    } finally {
      owner.dispose();
      bridge.dispose();
    }
    base.retire(1);
    assert.equal(base.usedBy('env'), 0);
  }

  // Finding #3 Case F: Fault-injected foliage upgrade refusal (1,398,100 B) under submit(1) keeps Smooth intact with 0 B pending (never claims High with compact leaves).
  {
    const base = createGpuLedger(LEDGER_CAP.high);
    let denyHighLeaf = false;
    const leafFault: EnvLedger = {
      reserve(n, b, k) {
        if (denyHighLeaf && n.includes(':leaf:')) return false;
        return base.reserve(n, b, k);
      },
      release: n => base.release(n),
    };
    const { owner, win, bridge } = createWiredFixture(true, leafFault, false, true);
    try {
      bridge.mount(win, 1);
      assert.equal(bridge.setTier(true), true);
      base.submit(1);
      denyHighLeaf = true;
      assert.equal(bridge.setTier(false), true, 'leaf refusal retains complete Smooth');
      assert.equal(base.pending(), 0, 'foliage staged first => 0 B pending on leaf refusal');
      assert.equal(base.rows().get('env:shadow-map'), shadowBytes(true), 'must stay on Smooth shadow, never High with compact leaf');
      assert.equal(base.rows().has('env:gtao'), false);
    } finally {
      owner.dispose();
      bridge.dispose();
    }
    base.retire(1);
    assert.equal(base.usedBy('env'), 0);
  }

  // Full High <-> Smooth lifecycle under shipping LEDGER_CAP.high / LEDGER_CAP.smooth ceilings.
  const ledger = createGpuLedger(LEDGER_CAP.high);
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

    ledger.submit(1);
    ledger.release('scene'); ledger.release('history'); ledger.release('previous-z');
    ledger.release('hi-z'); ledger.release('bloom');
    bridge.retireHigh();
    assert.ok(!ledger.rows().has('env:shadow-map') && !ledger.rows().has('env:gtao')
      && !ledger.rows().has('env:sh-gi') && !ledger.rows().has('env:froxel-fog'));
    assert.ok(ledger.pending() > 0);

    ledger.retire(1);
    assert.equal(ledger.pending(), 0);
    ledger.setCap(LEDGER_CAP.smooth);
    const smoothCore = coreRows(1440, 900, 2880, 1800, true);
    assert.ok(ledger.reserve('scene', smoothCore.scene, 'core'));
    assert.ok(ledger.reserve('history', smoothCore.history, 'core'));
    assert.ok(ledger.reserve('previous-z', smoothCore.previousZ, 'core'));
    assert.equal(bridge.setTier(true), true, 'Smooth tier fits under 140 MiB');
    const smoothRows = ledger.rows();
    assert.equal(smoothRows.get('env:shadow-map'), shadowBytes(true));
    assert.equal(smoothRows.has('env:gtao'), false);
    assert.equal(gtaoBytes(true), 0);
    assert.equal(smoothRows.get('env:sh-gi'), shBytes(true));
    assert.equal(smoothRows.get('env:froxel-fog'), froxelBytes(true));
    const smoothTotal = ledger.used(), smoothEnv = ledger.usedBy('env');
    assert.ok(smoothTotal <= LEDGER_CAP.smooth, `Smooth total ${smoothTotal} exceeds 140 MiB`);

    t.diagnostic(`High total=${highTotal} B (env=${highEnv} B, cap=${LEDGER_CAP.high} B); Smooth total=${smoothTotal} B (env=${smoothEnv} B, cap=${LEDGER_CAP.smooth} B)`);
  } finally {
    owner.dispose();
    bridge.dispose();
  }
  assert.equal(ledger.usedBy('env'), 0, 'dispose releases every env byte');
  for (const key of ledger.rows().keys()) assert.ok(!key.startsWith('env:'), `leaked env row ${key}`);
});

test('Owned cascade depth pass (real reversed clear, layer-1 proxies, readiness), verified prepass GTAO, exact SH floor and V8 GC/new-space stability', async t => {
  const sb = createShaderBuilder();
  t.after(() => sb.dispose());
  const { owner, world, scene, u, win, bridge } = createWiredFixture(false, undefined, true);
  t.after(() => { bridge.dispose(); owner.dispose(); });

  // Finding #7: Inject exact half-float minimum (-0.56982421875) at non-stride-4 index 18805 in R16F height map.
  const hData = (win.terrain.heightTexture.image as { data: Uint16Array }).data;
  const exactMin = -0.56982421875;
  const minHalf = T.DataUtils.toHalfFloat(exactMin);
  // Ensure every texel is above exactMin except odd index 18805.
  for (let i = 0; i < hData.length; i++) {
    if (T.DataUtils.fromHalfFloat(hData[i]) <= exactMin) hData[i] = T.DataUtils.toHalfFloat(0);
  }
  hData[18805] = minHalf;

  // Sliced prepareSteps computes the exact height minimum and yields cleanly before binding water.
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

  // Add both a layer-0 actor caster AND a layer-1 actor shadow proxy AND an unregistered opaque mesh (no prepass material).
  const actorCaster = new T.Mesh(owner.own(new T.BoxGeometry()), owner.own(new T.MeshBasicNodeMaterial()));
  actorCaster.name = 'chimp-actor-proxy';
  actorCaster.castShadow = true;
  actorCaster.layers.set(1);
  const unregisteredOpaque = new T.Mesh(owner.own(new T.BoxGeometry()), owner.own(new T.MeshBasicNodeMaterial()));
  unregisteredOpaque.name = 'unregistered-opaque';
  scene.add(actorCaster, unregisteredOpaque);
  t.after(() => scene.remove(actorCaster, unregisteredOpaque));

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
  const { target: rtFullTarget, envTargets: rtFull } = makeSceneRt(owner, 1920, 1200);
  const { envTargets: rtOtherFull } = makeSceneRt(owner, 1920, 1200);
  const { envTargets: rtReduced } = makeSceneRt(owner, 1440, 900);
  const { envTargets: rtOdd } = makeSceneRt(owner, 1441, 900);

  // Finding #1 & #2: Non-rendering stub + bare setPrepass(true)->setPrepass(false) must NOT mark C1 valid or run GTAO!
  let stubCopies = 0, stubDispatches = 0;
  const stubGpu = {
    copyTextureToTexture() { stubCopies++; },
    compute(nodes: T.ComputeNode | T.ComputeNode[]) { stubDispatches += Array.isArray(nodes) ? nodes.length : 1; },
  } as unknown as T.WebGPURenderer;
  {
    const frame1: EnvFrame = {
      serial: 1, epoch: 1, win, camera, env, prevVP: vp, currVP: vp, dt: 1 / 60, elapsed: 1 / 60, simRate: 1,
      focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth: false, farRTS: false, reducedMotion: false,
      cut: true, resetHistory: true,
    };
    (loads as { serial: number }).serial = 1;
    (poses as { serial: number }).serial = 1;
    bridge.begin(frame1, loads);
    bridge.compute(stubGpu, frame1, poses);
    bridge.shadows(stubGpu, frame1, () => {});
    // Bare setPrepass toggle without an actual draw must NOT authorize GTAO.
    bridge.setPrepass(true);
    bridge.setPrepass(false);
    bridge.lighting(stubGpu, frame1, rtFull);
    bridge.afterOpaque(stubGpu, frame1, rtFull);
    bridge.finish(1);
    assert.equal(stubCopies, 0, 'unrendered C1 static cache must NOT be marked valid or restored');
    assert.equal(stubDispatches, 5, 'bare setPrepass toggle without draw must NOT dispatch GTAO (SH(3)+Fog(2)=5)');

    stubDispatches = 0;
    const frame2: EnvFrame = { ...frame1, serial: 2, elapsed: 2 / 60, cut: false, resetHistory: false };
    (loads as { serial: number }).serial = 2;
    (poses as { serial: number }).serial = 2;
    bridge.begin(frame2, loads);
    bridge.compute(stubGpu, frame2, poses);
    bridge.shadows(stubGpu, frame2, () => {});
    bridge.lighting(stubGpu, frame2, rtFull);
    bridge.afterOpaque(stubGpu, frame2, rtFull);
    bridge.finish(2);
    assert.equal(stubDispatches, 4, 'steady High without prepass skips GTAO: SH(2) + Fog(2) = 4');
  }

  // Finding #1 & #2: Delegate getClearDepth/setClearDepth to a REAL Three r186 reversed-depth WebGPURenderer
  // and enforce real Three Renderer.js layer tests (cam.layers.test(obj.layers))!
  const realReversed = sb.renderer;
  assert.equal(realReversed.reversedDepthBuffer, true);
  assert.equal(realReversed.getClearDepth(), 0, 'Three r186 reversed renderer starts at physical clear depth 0');

  interface RenderLog {
    target: string; w: number; h: number; clearDepth: boolean; physClearVal: number;
    drewActor: boolean; drewStatic: boolean; layer1Proxies: number; drewUnregistered: boolean;
  }
  const renderLogs: RenderLog[] = [];
  let copies = 0, dispatches = 0, setClearCalls = 0, allowCopy = true;
  let curRT: T.RenderTarget | null = null, curMRT: T.MRTNode | null = null;
  let curRenderObj: ((...args: unknown[]) => void) | null = null;
  let rtDuringCompute: T.RenderTarget | null = null;
  const fullGpu = {
    reversedDepthBuffer: true,
    autoClear: true, autoClearColor: true, autoClearDepth: true, autoClearStencil: true,
    shadowMap: { enabled: true },
    getRenderTarget: () => curRT,
    setRenderTarget(rt: T.RenderTarget | null) { curRT = rt; },
    getMRT: () => curMRT,
    setMRT(m: T.MRTNode | null) { curMRT = m; },
    getClearDepth: () => realReversed.getClearDepth(),
    setClearDepth(v: number) { setClearCalls++; realReversed.setClearDepth(v); },
    getRenderObjectFunction: () => curRenderObj,
    setRenderObjectFunction(fn: ((...args: unknown[]) => void) | null) { curRenderObj = fn; },
    renderObject(obj: T.Object3D) {
      if (obj === actorCaster) lastLog.drewActor = true;
      if (obj === unregisteredOpaque) lastLog.drewUnregistered = true;
      if (obj.userData.shadowOnly && (obj.layers.mask & 2) !== 0) lastLog.layer1Proxies++;
      if (obj.name.startsWith('trunks') || obj.name === 'ground' || obj.name.startsWith('rocks')) lastLog.drewStatic = true;
    },
    render(sc: T.Scene, cam: T.Camera) {
      const log: RenderLog = {
        target: curRT?.depthTexture?.name ?? 'scene',
        w: curRT?.width ?? 0, h: curRT?.height ?? 0,
        clearDepth: fullGpu.autoClear && fullGpu.autoClearDepth,
        physClearVal: realReversed.getClearDepth(),
        drewActor: false, drewStatic: false, layer1Proxies: 0, drewUnregistered: false,
      };
      lastLog = log;
      if (curRenderObj) {
        sc.traverse(o => {
          // Real Three Renderer.js:3246 checks cam.layers.test(o.layers) BEFORE renderObjectFunction!
          if (o instanceof T.Mesh && cam.layers.test(o.layers)) {
            curRenderObj!(o, sc, cam, o.geometry, o.material, null, null, null, 0);
          }
        });
      }
      renderLogs.push(log);
    },
    get copyTextureToTexture() {
      return allowCopy ? () => { copies++; } : undefined;
    },
    compute(nodes: T.ComputeNode | T.ComputeNode[]) {
      rtDuringCompute = curRT;
      dispatches += Array.isArray(nodes) ? nodes.length : 1;
    },
  };
  let lastLog: RenderLog = { target: '', w: 0, h: 0, clearDepth: false, physClearVal: 0, drewActor: false, drewStatic: false, layer1Proxies: 0, drewUnregistered: false };
  const gpu = fullGpu as unknown as T.WebGPURenderer;
  const calls: string[] = [];

  const runFullFrame = (serial: number, opts: Partial<EnvFrame> & { rt?: EnvTargets } = {}) => {
    calls.length = 0;
    renderLogs.length = 0;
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
    bridge.compute(gpu, frame, poses);
    bridge.shadows(gpu, frame, (c, g) => calls.push(`${c}:${g}`));
    bridge.lighting(gpu, frame, opts.rt ?? rtFull);
    bridge.afterOpaque(gpu, frame, opts.rt ?? rtFull);
    bridge.finish(serial);
    vp.copy(curVp);
  };

  // Frame 3 (cut): pre-bind caller sceneRT + sceneMRT to test unconditional RT/MRT restoration even when origRT === preTarget!
  const callerMRT = sb.renderer.getMRT();
  curRT = rtFullTarget;
  curMRT = callerMRT;
  copies = dispatches = setClearCalls = 0;
  runFullFrame(3, { cut: true, resetHistory: false });
  assert.deepEqual(calls, ['0:all', '1:static', '1:dynamic', '2:all']);
  assert.equal(copies, 1, 'C1 restores populated static cache');
  assert.equal(dispatches, 7, 'verified same-serial prepass enables GTAO(3) + SH(2) + Fog(2)');
  assert.equal(rtDuringCompute, null, 'render target must stay detached during GTAO compute');
  assert.equal(curRT, rtFullTarget, 'caller RT restored unconditionally even when origRT === preTarget');
  assert.equal(curMRT, callerMRT, 'caller MRT restored unconditionally');
  assert.equal(realReversed.getClearDepth(), 0, 'physical reversed clear depth stays 0 after exit');
  assert.equal(setClearCalls, 0, 'already-correct reversed default clear depth needs 0 mutating setClearDepth calls');
  const c0Log = renderLogs[0], c1StaticLog = renderLogs[1], c1DynLog = renderLogs[2], c2Log = renderLogs[3], preLog = renderLogs[4];
  assert.equal(c0Log.w, 1280); assert.equal(c0Log.clearDepth, true); assert.equal(c0Log.physClearVal, 0);
  assert.equal(c0Log.drewActor, true, 'layer-1 actor proxy passes shadowCam layers');
  assert.ok(c0Log.layer1Proxies >= 5, `expected layer-1 shadow proxies in C0, got ${c0Log.layer1Proxies}`);
  assert.equal(c1StaticLog.w, 896); assert.equal(c1StaticLog.clearDepth, true); assert.equal(c1StaticLog.physClearVal, 0);
  assert.equal(c1StaticLog.drewStatic, true); assert.equal(c1StaticLog.drewActor, false, 'actor excluded from C1 static cache');
  assert.ok(c1StaticLog.layer1Proxies >= 3, 'layer-1 rigid wood/rock proxies render into C1 static');
  assert.equal(c1DynLog.w, 896); assert.equal(c1DynLog.clearDepth, false, 'C1 dynamic loads restored static depth');
  assert.equal(c1DynLog.drewActor, true, 'layer-1 actor renders into C1 dynamic'); assert.equal(c1DynLog.drewStatic, false);
  assert.equal(c2Log.w, 768); assert.equal(c2Log.clearDepth, true); assert.equal(c2Log.physClearVal, 0);
  assert.equal(preLog.physClearVal, 0, 'prepass clears reversed depth to physical 0');
  assert.equal(preLog.drewUnregistered, false, 'unregistered opaque mesh without normal writer excluded from prepass');

  // Verify odd/even pass counts with a non-default initial clear depth (logical 0.5 -> physical 0.5) restore cleanly!
  realReversed.setClearDepth(0.5);
  assert.equal(realReversed.getClearDepth(), 0.5);
  runFullFrame(4, { resetHistory: true });
  assert.equal(realReversed.getClearDepth(), 0.5, 'non-default clear depth restored accurately on odd pass count');
  assert.equal(renderLogs[0].physClearVal, 0, 'C0 still cleared physical depth 0 under reversed depth');
  assert.equal(renderLogs[1].clearDepth, false, 'C1 dynamic load-only');
  runFullFrame(5);
  assert.equal(realReversed.getClearDepth(), 0.5, 'non-default clear depth restored accurately on even pass count');
  realReversed.setClearDepth(1); // restore standard reversed default (physical 0)
  assert.equal(realReversed.getClearDepth(), 0);

  // Finding #2: Depth from target A paired with equal-sized forward motion from target B must NOT run prepass or GTAO!
  dispatches = 0;
  const mismatchedRt: EnvTargets = { output: rtFull.output, motionDepth: rtOtherFull.motionDepth, depth: rtFull.depth, hiZ: [] };
  runFullFrame(6, { rt: mismatchedRt });
  assert.equal(dispatches, 4, 'mismatched target A depth + target B motionDepth must skip GTAO (SH(2)+Fog(2)=4)');

  // Finding #1: C1 cache hit WITHOUT copyTextureToTexture must NOT run load-only 1:dynamic — must clear & draw 1:all!
  allowCopy = false;
  copies = 0;
  runFullFrame(7, { rt: rtFull });
  assert.equal(copies, 0);
  assert.deepEqual(calls, ['0:all', '1:all'], 'without copyTextureToTexture, C1 falls back to clearing and drawing 1:all');
  assert.equal(renderLogs[1].clearDepth, true, 'C1 fallback clears depth instead of loading un-restored target');
  allowCopy = true;

  // Frame 8: Purely temporal resetHistory=true + dynamic canopy visibility toggle must NOT invalidate C1 static cache!
  bridge.view.layers = { canopy: false, weather: true, fruit: true, territory: false };
  copies = dispatches = 0;
  runFullFrame(8, { resetHistory: true });
  assert.deepEqual(calls, ['0:all', '1:dynamic', '2:all'], 'resetHistory and canopy toggle must not dirty C1 static cache');
  assert.equal(copies, 1);
  assert.equal(dispatches, 8, 'resetHistory re-inits SH(+1) + GTAO(3) + SH(2) + Fog(2) = 8');
  bridge.view.layers.canopy = true;

  // Frame 9: Reduced internal resolution (1440x900) adapts GTAO cleanly to 720x450 and runs 7 dispatches.
  dispatches = 0;
  runFullFrame(9, { rt: rtReduced });
  assert.deepEqual(calls, ['0:all', '1:dynamic']);
  assert.equal(dispatches, 7, 'reduced 1440x900 internal resolution runs resized GTAO(3) + SH(2) + Fog(2)');

  // Frame 10: Odd resolution (1441x900) safely gates GTAO off (SH(2)+Fog(2)=4).
  dispatches = 0;
  runFullFrame(10, { rt: rtOdd });
  assert.equal(dispatches, 4, 'odd internal resolution safely falls back without dispatching GTAO');

  // Frame 11: Sun drift >= 0.25 deg DOES invalidate C1 static cache and forces C2 redraw!
  env.sunDir.set(0.34, 0.84, 0.42).normalize();
  env.sunAltitude = Math.asin(env.sunDir.y);
  runFullFrame(11, { rt: rtFull });
  assert.deepEqual(calls, ['0:all', '1:static', '1:dynamic', '2:all']);

  // Finding #1: Success followed by cut with NO renderer and void callback invalidates prior readiness cleanly!
  {
    const cutFrame: EnvFrame = {
      serial: 12, epoch: 1, win, camera, env, prevVP: vp, currVP: vp, dt: 1 / 60, elapsed: 12 / 60, simRate: 1,
      focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth: false, farRTS: false, reducedMotion: false,
      cut: true, resetHistory: false,
    };
    (loads as { serial: number }).serial = 12;
    (poses as { serial: number }).serial = 12;
    stubCopies = 0;
    bridge.begin(cutFrame, loads);
    bridge.compute(stubGpu, cutFrame, poses);
    bridge.shadows(stubGpu, cutFrame, () => {});
    bridge.lighting(stubGpu, cutFrame, rtFull);
    bridge.afterOpaque(stubGpu, cutFrame, rtFull);
    bridge.finish(12);
    assert.equal(stubCopies, 0, 'failed cut invalidates C1 cache and does not restore');
  }

  // Cloud sheet drift at cloudSpeed(wind) * dt and reducedMotion (0.3x wind).
  const offsetBefore = u.uCloudOffset.value.clone();
  runFullFrame(13, { dt: 1, elapsed: 2, cut: true });
  const deltaNormal = u.uCloudOffset.value.distanceTo(offsetBefore);
  assert.ok(Math.abs(deltaNormal - cloudSpeed(env.wind)) < 1e-4, `cloud drift ${deltaNormal} vs ${cloudSpeed(env.wind)}`);
  const offsetMid = u.uCloudOffset.value.clone();
  runFullFrame(14, { dt: 1, elapsed: 3, reducedMotion: true });
  const deltaReduced = u.uCloudOffset.value.distanceTo(offsetMid);
  assert.ok(Math.abs(deltaReduced - cloudSpeed(env.wind * 0.3)) < 1e-4, 'reducedMotion scales wind speed');

  // Storm envelope keeps exposure finite and single-applied.
  env.weather = 'storm'; env.rain = 0.9; env.cloud = 0.95; env.wet = 0.9; env.flash = 0.8;
  runFullFrame(15, { dt: 1 / 60, elapsed: 3.1 });
  assert.ok(Number.isFinite(bridge.sky.rig.exposure) && bridge.sky.rig.exposure > 0.5 && bridge.sky.rig.exposure < 5);

  // Orthographic RTS view uses single cascade and skips perspective-only GTAO/Froxel compute.
  dispatches = 0;
  runFullFrame(16, { camera: orthoCam, cut: true, elapsed: 3.2 });
  assert.deepEqual(calls, ['0:all']);
  assert.equal(dispatches, 2, 'RTS orthographic skips GTAO and FroxelFog compute (SH gather+scatter only)');

  // Finding #7 verification: stride-1 R16F height minimum equals -0.56982421875.
  let scannedMin = Infinity;
  for (let i = 0; i < hData.length; i++) {
    const v = T.DataUtils.fromHalfFloat(hData[i]);
    if (v < scannedMin) scannedMin = v;
  }
  assert.equal(scannedMin, exactMin, 'stride-1 R16F height minimum equals -0.56982421875');

  // Finding #4: Async-drained V8 PerformanceObserver + new_space stability across warmed steady frames.
  env.weather = 'clear'; env.rain = 0; env.flash = 0;
  runFullFrame(17, { cut: true, elapsed: 4 });
  for (let s = 18; s < 50; s++) runFullFrame(s, { elapsed: 4 + (s - 17) / 60 });

  const newSpaceUsed = () => getHeapSpaceStatistics().find(s => s.space_name === 'new_space')?.space_used_size ?? 0;
  const oldSpaceUsed = () => getHeapSpaceStatistics().find(s => s.space_name === 'old_space')?.space_used_size ?? 0;
  const steadyFrame: EnvFrame = {
    serial: 60, epoch: 1, win, camera, env, prevVP: vp, currVP: vp, dt: 1 / 60, elapsed: 5, simRate: 1,
    focusX: 0, focusZ: 0, width: 1920, height: 1200, smooth: false, farRTS: false, reducedMotion: false,
    cut: false, resetHistory: false,
  };
  const noop = () => {};
  const runSteadyBatch = (startSerial: number) => {
    for (let k = 0; k < 60; k++) {
      const ser = startSerial + k;
      (steadyFrame as { serial: number }).serial = ser;
      (steadyFrame as { elapsed: number }).elapsed = 5 + (ser - 60) / 60;
      (loads as { serial: number }).serial = ser;
      (poses as { serial: number }).serial = ser;
      bridge.begin(steadyFrame, loads);
      bridge.compute(stubGpu, steadyFrame, poses);
      bridge.shadows(stubGpu, steadyFrame, noop);
      bridge.lighting(stubGpu, steadyFrame, rtFull);
      bridge.afterOpaque(stubGpu, steadyFrame, rtFull);
      bridge.finish(ser);
    }
  };
  // Settle and measure retained old_space across consecutive 60-frame full-pipeline batches.
  runSteadyBatch(60);
  const oldDeltas: number[] = [];
  let newDeltaAll = 0;
  for (let trial = 0; trial < 3; trial++) {
    const oldBefore = oldSpaceUsed();
    const newBefore = newSpaceUsed();
    runSteadyBatch(120 + trial * 60);
    newDeltaAll = newSpaceUsed() - newBefore;
    oldDeltas.push(oldSpaceUsed() - oldBefore);
  }
  const minOldDelta = Math.min(...oldDeltas);

  // Drain any pending GC notifications from full-pipeline setup, then observe ONLY the 60-frame E2 shadows+lighting window.
  await new Promise<void>(r => setTimeout(r, 20));
  const gcEvents: string[] = [];
  const obs = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) gcEvents.push(entry.name);
  });
  obs.observe({ entryTypes: ['gc'] });
  t.after(() => obs.disconnect());

  const newBeforeE2 = newSpaceUsed();
  for (let k = 0; k < 60; k++) {
    const ser = 360 + k;
    (steadyFrame as { serial: number }).serial = ser;
    (steadyFrame as { elapsed: number }).elapsed = 12 + k / 60;
    bridge.shadows(stubGpu, steadyFrame, noop);
    bridge.lighting(stubGpu, steadyFrame, rtFull);
  }
  const newDeltaE2 = newSpaceUsed() - newBeforeE2;
  await new Promise<void>(r => setTimeout(r, 20));
  const e2GcCount = gcEvents.length;
  t.diagnostic(`60-frame full-loop new_space=${newDeltaAll} B, old_space trials=[${oldDeltas.join(', ')}] B; 60-frame E2 shadows+lighting new_space=${newDeltaE2} B, GC events=${e2GcCount}`);
  assert.equal(e2GcCount, 0, `expected 0 GC events during 60 steady E2 shadows+lighting frames, got ${e2GcCount}`);
  assert.ok(minOldDelta < 512 * 1024, `unexpected retained old_space growth across settled batches: ${oldDeltas.join(', ')} B`);
  assert.ok(newDeltaE2 >= 0 && newDeltaE2 < 384 * 1024, `unexpected E2 shadows+lighting new_space allocation: ${newDeltaE2} B`);
});
