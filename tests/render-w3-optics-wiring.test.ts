import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as T from 'three/webgpu';
import { float, ivec2, mrt, pmremTexture, texture, textureLoad, vec3, vec4 } from 'three/tsl';
import { createCuller } from '../src/render/env/cells';
import type { EnvWindow } from '../src/render/env/field-env';
import { createOccluderTable } from '../src/render/env/occluders';
import { Owner, WATER_LEVEL, biomeEffects, createSharedUniforms, patchMaterial } from '../src/render/env/shared';
import { brokenLogGeometry, createGroundMaterial, createRockGeometry, createTerrain, type Terrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures, vegetationWind } from '../src/render/env/vegetation';
import { createWater, createWaterChart, waterInputs } from '../src/render/env/water';
import type { World } from '../src/types';
import { createEnvPasses, type LightBridge } from '../src/render/webgpu/env-passes';
import {
  IMPOSTOR_GRID, createCrownImpostors, createFallbackImpostorMaps, crownDepthWeights,
  frameDirection, octEncodeY, viewBlend,
} from '../src/render/webgpu/impostors';
import { FLOW_CHART_CELL_M, REACH_MAX_CELLS, causticApply } from '../src/render/webgpu/stream-optics';
import { EnvHistory, installSurfaces } from '../src/render/webgpu/tsl-env';
import { bindWaterSteps } from '../src/render/webgpu/tsl-water';
import { capillaryWetness, wetMaterial } from '../src/render/webgpu/tsl-wetness';
import { grassBendReference, treeBendReference } from '../src/render/webgpu/tsl-wind-bend';
import { deferWave3Irradiance } from '../src/render/webgpu/w3-scene-wiring';
import { sceneOutputs } from '../src/render/webgpu/webgpu-post';
import { createShaderBuilder, reservedNames, stageBindings } from './helpers/wgsl-build';

function fixture() {
  const owner = new Owner();
  const map = (linear: boolean) => {
    const t = owner.own(new T.DataTexture(new Uint8Array(8 * 8 * 4).fill(128),8,8));
    if (linear) t.minFilter = t.magFilter = T.LinearFilter;
    t.needsUpdate = true;
    return t;
  };
  const flat = map(false), detail = map(true), air = map(true);
  const u = createSharedUniforms(detail,flat,biomeEffects('?biome=all'));
  const pools = [{ x:-1.9375,z:.0625,r:.4,level:.6 },{ x:2.0625,z:.0625,r:.4,level:.9 }];
  const groundMaterial = owner.own(new T.MeshStandardMaterial());
  const ground = new T.Mesh(owner.own(new T.PlaneGeometry(32,32)),groundMaterial);
  ground.name = 'ground';
  const group = new T.Group();
  group.add(ground);
  const terrain = {
    river: { points: [new T.Vector3(-9,0,-5),new T.Vector3(9,0,-5)],
      tangents: [new T.Vector3(1,0,0),new T.Vector3(1,0,0)], lengths: [0,18], halfWidth: [1,1], width: 1 },
    pools, origin: [0,0], fordStones: [0,-5,.2], fordArc: [],
    height: (x: number,z: number) => {
      const pool = pools.find(p => Math.hypot(x - p.x,z - p.z) <= p.r);
      if (pool) return pool.level - .30;
      if (Math.abs(z + 5) >= 1) return 2;
      if (Math.abs(x - 1.0625) < .07) return WATER_LEVEL;
      if (Math.abs(x - 2.0625) < .07) return NaN;
      return WATER_LEVEL - .30;
    },
    walkable: () => 2, trailAt: () => 0, coverAt: () => .25, waterEdge: () => false,
    riverDistance: (_x: number,z: number) => Math.abs(z + 5),
    poolDistance: (x: number,z: number) => Math.min(...pools.map(p => Math.hypot(x - p.x,z - p.z) - p.r)),
    waterSlopes: detail, rainAtlas: flat, groundMaterial, group, groundTexture: flat, heightTexture: flat,
  } as unknown as Terrain;
  const lighting: LightBridge = {
    keyDir: vec3(.6,.8,0), keyRadiance: vec3(1),
    keyVisibility: p => (textureLoad(flat,ivec2(p.xz.abs().mod(8))) as T.Node<'vec4'>).x,
    occlusion: () => vec4(.5,.5,1,1),
    irradiance: (_p,d) => texture(detail,d.xz.mul(.5).add(.5)).rgb,
    reflection: () => vec3(.1),
    air: p => texture(air,p.xz.mul(.01)).mul(.1) as T.Node<'vec4'>,
  };
  const light = { bridge: lighting, cloud: () => float(1), smooth: () => false, shReady: float(1) };
  const water = createWater(terrain,u,owner);
  return { owner, terrain, u, water, light, ground, map };
}

function checkWGSL(label: string, stages: { vertex: string; fragment: string }, cap: number) {
  let bindings = '';
  for (const [stage,wgsl] of Object.entries(stages)) {
    assert.match(wgsl,stage === 'vertex' ? /@vertex/ : /@fragment/,label);
    assert.doesNotMatch(wgsl,/\b(?:NaN|undefined|sampler_comparison|textureSampleCompare(?:Level)?)\b/,label);
    assert.deepEqual(reservedNames(wgsl),[],label);
    const { samplers } = stageBindings(wgsl);
    assert.ok(samplers <= (stage === 'vertex' ? 1 : cap),`${label} ${stage} ${samplers} samplers`);
    bindings += ` ${stage}=${samplers}`;
    const filename = `${label}-${stage}.wgsl`;
    const dump = process.env.W3_WGSL_DIR;
    const naga = process.env.W3_NAGA;
    if (dump || naga) {
      const dir = dump ?? mkdtempSync(join(tmpdir(),'chimpbench-wgsl-'));
      const path = join(dir,filename);
      writeFileSync(path,wgsl);
      try {
        if (naga) execFileSync(naga,[path],{ timeout:15_000 });
      } finally {
        if (!dump) { unlinkSync(path); rmdirSync(dir); }
      }
    }
  }
  console.log(`[W3] ${label}${bindings}`);
}

function assertUniformDerivatives(label: string, wgsl: string) {
  const scopes: boolean[] = [];
  let conditional = false;
  const clean = wgsl.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,'');
  for (const [token] of clean.matchAll(/\b(?:if|else)\b|\b(?:dpdx|dpdy|fwidth)(?:Fine|Coarse)?\s*\(|[{}]/g)) {
    if (token === 'if' || token === 'else') conditional = true;
    else if (token === '{') { scopes.push(conditional); conditional = false; }
    else if (token === '}') scopes.pop();
    else assert.equal(conditional || scopes.some(Boolean),false,`${label}: ${token} inside a branch`);
  }
}

function litShader(mesh: T.Mesh, renderer: T.WebGPURenderer, scene: T.Scene, camera: T.Camera) {
  const builder = new T.WGSLNodeBuilder(mesh,renderer) as unknown as {
    scene: T.Scene; camera: T.Camera; material: T.Material; context: { material: T.Material }; lightsNode: T.LightsNode;
    environmentNode: T.Node | null; fogNode: T.Node | null;
    build(): void; vertexShader: string; fragmentShader: string;
    getBindings(): { bindings: { texture?: T.Texture }[] }[];
  };
  builder.scene = scene;
  builder.camera = camera;
  builder.material = mesh.material as T.Material;
  builder.context.material = builder.material;
  const lights: T.Light[] = [];
  scene.traverse(o => { if (o instanceof T.Light) lights.push(o); });
  builder.lightsNode = new T.LightsNode().setLights(lights.length ? lights : [new T.DirectionalLight(),new T.HemisphereLight()]);
  builder.environmentNode = scene.environmentNode ?? null;
  builder.fogNode = scene.fogNode ?? null;
  builder.build();
  return { stages: { vertex: builder.vertexShader, fragment: builder.fragmentShader }, bindings: builder.getBindings() };
}

test('water ribbon supplies exact wet cells, isolated 0.30 m pools and dry receivers', t => {
  const { owner,water,terrain } = fixture();
  t.after(() => owner.dispose());
  const source = waterInputs.get(water.mesh)!;
  const { chart,update } = createWaterChart(source,owner);
  const at = (x: number,z: number) => {
    const i = Math.floor((x - chart.origin.x) / FLOW_CHART_CELL_M);
    const j = Math.floor((z - chart.origin.y) / FLOW_CHART_CELL_M);
    return { cell: chart.data[(j * chart.size + i) * 4 + 2], stream: chart.isStream(i,j) };
  };
  for (const p of terrain.pools) {
    assert.ok(Math.abs(p.level - terrain.height(p.x,p.z) - .30) < 1e-12);
    assert.ok(at(p.x,p.z).cell > 0);
    assert.equal(at(p.x,p.z).stream,false);
  }
  assert.ok(at(0,.0625).cell <= 0);
  assert.equal(at(-.4375,-4.9375).stream,true);
  for (const x of [.0625,1.0625,2.0625]) {
    const z = -4.9375;
    const sample = at(x,z);
    assert.ok(sample.cell <= 0);
    assert.equal(sample.stream,false);
    assert.equal(causticApply(1.65,WATER_LEVEL - terrain.height(x,z),1,+sample.stream),1);
  }
  assert.equal(update(1,1),false);
  assert.equal(update(15,0),true);
});

test('wired water builds E3 and MIT shaders and captures detached opaque inputs before tier-specific SSR', t => {
  const { owner,terrain,u,water,light,ground } = fixture();
  const sb = createShaderBuilder(), scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const history = owner.own(new EnvHistory());
  t.after(() => { sb.dispose(); owner.dispose(); });
  const vegetation = { group: new T.Group() } as EnvWindow['vegetation'];
  for (const _ of installSurfaces({ owner,terrain,vegetation } as EnvWindow,u,history)) { /* prepare terrain */ }
  let smooth = false;
  const steps = bindWaterSteps(water,u,owner,o => mrt({ motionDepth: sceneOutputs(o) }),false,
    { ...light,smooth: () => smooth });
  let step = steps.next();
  while (!step.done) step = steps.next();
  const sync = step.value;
  assert.ok(sync.captureOpaque && sync.clearOpaque);
  water.perspective.value = 1;
  water.ripple(1,-5,.8,6);
  sync();
  assert.deepEqual(Array.from((sync.records.image.data as Float32Array).slice(24 * 4,25 * 4)),[1,-5,6,Math.fround(.8)]);

  const detached = owner.own(new T.RenderTarget(8,8,{ type: T.HalfFloatType }));
  const depth = owner.own(new T.DepthTexture(8,8,T.FloatType));
  detached.depthTexture = depth;
  const draws: T.Mesh[] = [];
  const renderer = sb.renderer;
  const current = renderer.getRenderTarget();
  const originalMRT = renderer.getMRT();
  // QuadMesh.render forwards to this public entry. Build each product while
  // it still sees the right target instead of substituting a mock shader.
  renderer.render = object => {
    assert.equal(renderer.getMRT(),null);
    assert.notEqual(renderer.getRenderTarget(),detached);
    assert.ok(object instanceof T.Mesh);
    draws.push(object);
    const shader = sb.build(object,scene,camera);
    checkWGSL((object.material as T.Material).name + (smooth ? '-smooth' : '-high'),shader,1);
  };
  const frame = { renderer,camera,color:detached.texture,depth,serial:1,width:8,height:8,focusX:0,focusZ:0 };
  assert.equal(sync.captureOpaque(frame),true);
  assert.deepEqual(draws.map(o => (o.material as T.Material).name),['stream-opaque-snapshot','stream-ssr']);
  assert.equal(renderer.getRenderTarget(),current);
  assert.equal(renderer.getMRT(),originalMRT);
  const high = sb.build(water.mesh,scene,camera);
  checkWGSL('water-high',high,6);
  assertUniformDerivatives('captured High water',high.fragment);
  assert.match(high.fragment,new RegExp(`k<${REACH_MAX_CELLS}`));
  assert.match(high.fragment,/streamReach\(.*\)/);
  assert.match(high.fragment,/streamUnpackSSR\(/);
  assert.match(high.fragment,/streamRefractSample\(/);
  assert.match(high.fragment,/abs\(t\.w-zRef\)>tol/);
  assert.match(high.fragment,/streamPointB\(chart,bed\.xz,origin\)<=0\./);
  assert.match(high.fragment,/streamPointB\(/);
  assert.match(high.fragment,/envSafeSurfaceNormal\(/);
  const { stages: shore } = litShader(ground,renderer,scene,camera);
  checkWGSL('wet-bank-high',shore,6);
  assert.match(shore.fragment,/envSafeSurfaceNormal\(/);
  assert.match(shore.fragment,/\.07\b/);
  // Build the tier switch from the same prepared material.
  smooth = true;
  draws.length = 0;
  assert.equal(sync.captureOpaque({ ...frame,serial:2 }),true);
  assert.deepEqual(draws.map(o => (o.material as T.Material).name),['stream-opaque-snapshot']);
  const low = sb.build(water.mesh,scene,camera);
  checkWGSL('water-smooth',low,5);
  assertUniformDerivatives('captured Smooth water',low.fragment);
  assert.doesNotMatch(low.fragment,/streamUnpackSSR\(/);
  checkWGSL('wet-bank-smooth',litShader(ground,renderer,scene,camera).stages,5);
  renderer.setRenderTarget(detached);
  assert.equal(sync.captureOpaque(frame),false,'attached scene textures are rejected');
  renderer.setRenderTarget(current);
  const dry = wetMaterial({ albedo:[.3,.2,.1], normal:[0,0,0], surfaceNormal:[0,0,0],
    roughness:.85, metallic:0, wetness:0, submerged:0 });
  assert.deepEqual(dry.normal,[0,1,0]);
  const wet = wetMaterial({ albedo:[.3,.2,.1], normal:[0,0,0], surfaceNormal:[0,1,0],
    roughness:.85, metallic:0, wetness:capillaryWetness(0,1,0,1), submerged:0 });
  assert.ok(wet.albedo[0] < dry.albedo[0]);
  assert.ok(Math.abs(wet.roughness - .07) < 1e-12);
});

test('3D bark, leaves and grass use the shared vertex bend without new samplers', t => {
  const { owner,u,terrain,light,map } = fixture();
  t.after(() => owner.dispose());
  const world = { seed: 48, trees: [{ id:7,species:'Ficus mucuso',position:[12,2,4],height:23,canopy:5,fruit:0,maxFruit:1 }] } as World;
  const kit = vegetationFromTextures(48,u,owner,false,{ atlas:map(true),leafDetail:map(true),bark:map(true),barkNormal:map(true) });
  const occ = createOccluderTable(), culler = owner.own(createCuller());
  const vegetation = createVegetation(world,terrain,u,owner,occ,culler,{ kit,sweptWood:true });
  const sb = createShaderBuilder(), scene = new T.Scene(), camera = new T.PerspectiveCamera();
  t.after(() => sb.dispose());
  const pmrem = owner.own(new T.RenderTarget(384,512,{ type: T.HalfFloatType }));
  Object.assign(pmrem.texture,{ mapping:T.CubeUVReflectionMapping,isPMREMTexture:true });
  scene.environmentNode = pmremTexture(pmrem.texture);
  const history = owner.own(new EnvHistory());
  history.light = light;
  const window = { owner,terrain,vegetation,culler,occ } as EnvWindow;
  const original = vegetation.group.getObjectByName('boles') as T.InstancedMesh;
  assert.ok(original.geometry.hasAttribute('aWindAnchor'));
  const anchor = vegetation.windAnchor?.(vegetation.objOfTree(7));
  assert.ok(anchor);
  assert.deepEqual(anchor.slice(0,3),[12,2,4]);
  for (const _ of installSurfaces(window,u,history,o => mrt({ motionDepth: sceneOutputs(o) }))) { /* prepare scene materials */ }
  for (const name of ['boles','trunks','knees','crowns-0','crowns-0-shadow-inner','herbs','ferns']) {
    const mesh = vegetation.group.getObjectByName(name) as T.InstancedMesh;
    assert.ok(mesh,name);
    const { stages: stage } = litShader(mesh,sb.renderer,scene,camera);
    checkWGSL(name,stage,5);
    assert.match(stage.vertex,/aWindAnchor/);
    const bend = name === 'herbs' || name === 'ferns' ? 'envGrassArc' : 'envTreeBend';
    const entry = stage.vertex.slice(stage.vertex.indexOf('@vertex'));
    assert.equal((entry.match(new RegExp(`\\b${bend}\\(`,'g')) ?? []).length,name.endsWith('inner') ? 1 : 2,name);
    assert.match(entry,/textureLoad\(\s*\w+,\s*vec2<i32>\(\s*40,\s*0\s*\)/,name);
    if (!name.endsWith('inner')) assert.match(entry,/textureLoad\(\s*\w+,\s*vec2<i32>\(\s*40,\s*1\s*\)/,name);
  }
  assert.deepEqual(treeBendReference(0,anchor[3],[1,0]),[0,-0,0]);
  const wind = vegetationWind(u);
  const maps = createFallbackImpostorMaps(64);
  const impostors = createCrownImpostors({ light: light.bridge,maps,time:wind.time,wind,capacity:1 });
  t.after(() => { impostors.dispose(); maps.albedoCoverage.dispose(); maps.normalDepth.dispose(); });
  impostors.setCrown(0,13,20,4,6,.3,0,1,0,0,0,0,0,anchor);
  impostors.commit(1);
  const shader = sb.build(impostors.mesh,scene,camera);
  checkWGSL('impostor',shader,5);
  assertUniformDerivatives('impostor',shader.fragment);
  assert.equal((shader.fragment.match(/textureSampleGrad\(/g) ?? []).length,9);
  assert.equal(stageBindings(shader.vertex).samplers,0);
  assert.equal(stageBindings(shader.fragment).samplers,4);
  assert.match(shader.vertex,/envTreeBend\(/);
  assert.match(shader.fragment,/crownDepthWeights\(/);
  assert.deepEqual(Array.from(impostors.mesh.geometry.getAttribute('aWindAnchor').array),Array.from(Float32Array.from(anchor)));

  const weather = (row: number) => {
    const i = (64 * row + 40) * 4;
    const [dx,dz,w,t] = history.data.subarray(i,i + 4);
    const gust = .65 + .35 * Math.sin(anchor[0] * .071 + anchor[2] * .093 + t * (.45 + .35 * w));
    return [dx * w * w * gust,dz * w * w * gust] as const;
  };
  const pivotHeight = 20 - anchor[1];
  const tree = (row: number) => treeBendReference(pivotHeight,anchor[3],weather(row));
  const blade = (row: number) => {
    const along = weather(row);
    return grassBendReference(.8,along,Math.hypot(...along) * .8 * Math.PI / 2,[0,1,0]).offset;
  };
  const delta = (bend: (row: number) => readonly number[]) => bend(0).map((v,i) => v - bend(1)[i]);
  u.uWindDir.value.set(1,0); u.uWind.value = 1; u.uTime.value = 0;
  const vp = new T.Matrix4();
  history.upload(u,vp,false);
  assert.deepEqual(delta(tree),[0,0,0]);
  assert.deepEqual(delta(blade),[0,0,0]);
  const previous = tree(0), previousBlade = blade(0);
  u.uWindDir.value.set(0,1); u.uWind.value = .5; u.uTime.value = 3;
  history.upload(u,vp,false);
  assert.deepEqual(tree(1),previous);
  assert.deepEqual(blade(1),previousBlade);
  const live = history.data.subarray(160,164);
  assert.deepEqual(Array.from(live),[0,1,.5,3]);
  const gust = (.65 + .35 * Math.sin(anchor[0] * .071 + anchor[2] * .093 + 3 * (.45 + .35 * .5))) * .25;
  const impostorOffset = treeBendReference(pivotHeight,anchor[3],[0,gust]);
  assert.deepEqual(delta(tree),impostorOffset.map((v,i) => v - previous[i]));
  assert.notDeepEqual(delta(blade),[0,0,0]);
  assert.deepEqual(tree(0),impostorOffset);
  vp.makeTranslation(1,2,3);
  history.upload(u,vp,true);
  assert.ok(history.previousVP.value.equals(vp));
  assert.deepEqual(delta(tree),[0,0,0]);
  assert.deepEqual(delta(blade),[0,0,0]);
});

test('real E2 builds zero-pool receivers and keeps crown impostors on the live SH atlas across tiers', t => {
  const globals = globalThis as unknown as { document?: unknown };
  if (!globals.document) {
    globals.document = { createElement: () => ({ width: 64, height: 64, style: {}, getContext: () => ({
      createRadialGradient: () => ({ addColorStop() {} }), fillRect() {}, clearRect() {},
      getImageData: (_x: number,_y: number,width: number,height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),width,height,
      }),
    }) }) };
    t.after(() => { delete globals.document; });
  }
  const owner = new Owner(), sb = createShaderBuilder(), scene = new T.Scene();
  const compressed: Pick<World,'seed' | 'chimps' | 'troops' | 'water' | 'trees'> = {
    seed:48, chimps:[], troops:[], water:[],
    trees:[{ id:7,species:'Ficus mucuso',common:'fig',position:[12,2,4],height:23,canopy:5,fruit:0,maxFruit:1 }],
  };
  const world = compressed as World;
  t.after(() => { sb.dispose(); owner.dispose(); });
  const map = () => {
    const tex = owner.own(new T.DataTexture(new Uint8Array(8 * 8 * 4).fill(128),8,8));
    tex.minFilter = tex.magFilter = T.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  };
  const pmrem = owner.own(new T.RenderTarget(384,512,{ type: T.HalfFloatType, depthBuffer:false }));
  Object.assign(pmrem.texture,{ mapping:T.CubeUVReflectionMapping,isPMREMTexture:true });
  scene.environment = pmrem.texture;
  scene.environmentNode = pmremTexture(pmrem.texture);
  const noise = map(), u = createSharedUniforms(noise,noise,biomeEffects('?biome=all'));
  const occ = createOccluderTable(), culler = owner.own(createCuller());
  culler.enabled = false;
  const rainAtlas = map(), waterSlopes = map();
  const groundMaterial = createGroundMaterial(u,owner,{ albedo:map(),normal:map(),mean:new T.Vector4(.2,.18,.12,.5) },rainAtlas);
  const rockMaterial = owner.own(new T.MeshStandardMaterial({ roughness:.9 }));
  patchMaterial(rockMaterial,u,{ cloud:true,wet:1,moss:.22,forestAO:true,stone:true,fade:'wood' });
  const terrain = createTerrain(world,u,owner,occ,culler,{ kit: {
    groundMaterial, rockMaterial, rainAtlas, waterSlopes,
    farMaterial: owner.own(new T.MeshStandardMaterial()), rockGeometry: owner.own(createRockGeometry(48)),
    logMaterial: owner.own(new T.MeshStandardMaterial()), logGeometry: owner.own(brokenLogGeometry(127)),
  } });
  assert.equal(terrain.pools.length,0);
  const kit = vegetationFromTextures(48,u,owner,false,{ atlas:map(),leafDetail:map(),bark:map(),barkNormal:map() });
  const vegetation = createVegetation(world,terrain,u,owner,occ,culler,{ kit });
  const water = createWater(terrain,u,owner);
  const passes = createEnvPasses({ scene,world,uniforms:u,sceneOutputs:o => mrt({ motionDepth:sceneOutputs(o) }) });
  t.after(() => passes.dispose());
  passes.mount({ owner,terrain,vegetation,water,occ,culler,origin:[0,0] },1);
  const cameras = {
    perspective: new T.PerspectiveCamera(42,1.6,.4,9000),
    ortho: new T.OrthographicCamera(-48,48,30,-30,.4,9000),
  };
  for (const [view,camera] of Object.entries(cameras)) {
    camera.coordinateSystem = T.WebGPUCoordinateSystem;
    Object.assign(camera,{ _reversedDepth:true });
    camera.updateProjectionMatrix();
    camera.position.set(0,view === 'ortho' ? 148 : 8,view === 'ortho' ? 196 : 16);
    camera.lookAt(0,0,0);
    camera.updateMatrixWorld();
  }
  const maps = createFallbackImpostorMaps(64);
  t.after(() => { maps.albedoCoverage.dispose(); maps.normalDepth.dispose(); });
  const wind = vegetationWind(u);
  const light = passes.light;
  type Traverse = (callback: (node: T.Node) => void) => void;
  const node = T.Node.prototype as unknown as { traverse: Traverse };
  const original = node.traverse;
  let visits = 0, maxVisits = 0;
  const countedLight: LightBridge = {
    ...light,
    irradiance: deferWave3Irradiance((p,n) => {
      let outer = true;
      let evaluationVisits = 0;
      node.traverse = function (callback) {
        if (!outer) return original.call(this,callback);
        outer = false;
        try {
          return original.call(this,child => {
            assert.ok(++evaluationVisits < 5_000,'E2 SH traversal repeated the hit reconstruction graph');
            callback(child);
          });
        } finally { outer = true; }
      };
      try { return light.irradiance(p,n); }
      finally {
        node.traverse = original;
        visits += evaluationVisits;
        maxVisits = Math.max(maxVisits,evaluationVisits);
      }
    }),
  };

  const vegetationNames = ['boles','trunks','knees','limbs','twigs','buttresses','lianas','crowns-0','crowns-1','shrubs','ferns','herbs'];
  let impostors: ReturnType<typeof createCrownImpostors> | undefined;
  let ms = 0;
  const atlases: T.Texture[] = [];
  for (const [index,smooth] of [false,true,false].entries()) {
    const tier = smooth ? 'smooth' : 'high';
    assert.equal(passes.setTier(smooth),true);
    if (index < 2) {
      for (const [view,camera] of Object.entries(cameras)) {
        for (const name of ['ground','rocks',...vegetationNames]) {
          const mesh = scene.getObjectByName(name);
          assert.ok(mesh instanceof T.Mesh,name);
          const { stages } = litShader(mesh,sb.renderer,scene,camera);
          // The frozen E2 ground shader keeps its original six-sampler layout.
          checkWGSL(`zero-pool-${tier}-${view}-${name}`,stages,name === 'ground' || !smooth ? 6 : 5);
        }
      }
    }
    const start = performance.now();
    if (!impostors) {
      impostors = createCrownImpostors({ light:countedLight,maps,wind,time:wind.time,capacity:1 });
      impostors.setCrown(0,13,20,4,6,.3,0,1,0,0,0,0,0,[12,2,4,23]);
      impostors.commit(1);
      const batch = impostors;
      t.after(() => batch.dispose());
    }
    const { stages,bindings } = litShader(impostors.mesh,sb.renderer,scene,cameras.perspective);
    if (index < 2) ms += performance.now() - start;
    checkWGSL(`e2-impostor-${tier}-${index}`,stages,smooth ? 5 : 6);
    assertUniformDerivatives(`E2 ${tier} impostor`,stages.fragment);
    const atlas = bindings.flatMap(g => g.bindings).find(b => b.texture?.name === 'sh-atlas')?.texture;
    assert.ok(atlas,`${tier} impostor sampled the live SH atlas`);
    const { width,height,depth } = atlas.image as { width: number; height: number; depth: number };
    assert.deepEqual([width,height,depth],[32,8,238]);
    atlases.push(atlas);
  }
  assert.notEqual(atlases[0],atlases[1],'Smooth replaces the atlas');
  assert.notEqual(atlases[1],atlases[2],'High promotion replaces the atlas');
  assert.ok(maxVisits > 0 && maxVisits < 5_000,`${maxVisits} SH traversal visits per evaluation`);
  assert.ok(visits < 10_000,`${visits} SH traversal visits across all three tier builds`);
  assert.ok(ms < 500,`High + Smooth impostor construction and WGSL build took ${ms.toFixed(2)} ms`);
  t.diagnostic(`E2 impostor: ${maxVisits} max SH traversal visits per evaluation, ${visits} total over three builds, ${ms.toFixed(2)} ms High + Smooth construction and WGSL build`);
});

test('all octahedral centers preserve unit view weight and malformed hits contribute zero', () => {
  for (let y = 0; y < IMPOSTOR_GRID; y++) for (let x = 0; x < IMPOSTOR_GRID; x++) {
    const d = frameDirection(x,y,new Float64Array(3));
    const encoded = new Float64Array(2);
    octEncodeY(d[0],d[1],d[2],encoded);
    const blend = new Float64Array(9);
    viewBlend(encoded[0],encoded[1],blend);
    const weights = [blend[6],blend[7],blend[8]] as const;
    assert.ok(Math.abs(weights.reduce((sum,w) => sum + w,0) - 1) < 1e-6,`${x}, ${y}`);
  }
  assert.deepEqual(crownDepthWeights([.5,NaN,1.01],[0,.6,.4]),[0,0,0]);
  assert.deepEqual(crownDepthWeights([.5,NaN,-1.01],[1,.6,.4]),[1,0,0]);
});
