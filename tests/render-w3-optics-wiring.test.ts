import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import * as T from 'three/webgpu';
import { float, ivec2, mrt, pmremTexture, texture, textureLoad, vec3, vec4 } from 'three/tsl';
import { createCuller } from '../src/render/env/cells';
import type { EnvWindow } from '../src/render/env/field-env';
import { createOccluderTable } from '../src/render/env/occluders';
import { Owner, WATER_LEVEL, biomeEffects, createSharedUniforms } from '../src/render/env/shared';
import type { Terrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures, vegetationWind } from '../src/render/env/vegetation';
import { createWater, createWaterChart, waterInputs } from '../src/render/env/water';
import type { World } from '../src/types';
import type { LightBridge } from '../src/render/webgpu/env-passes';
import {
  IMPOSTOR_GRID, createCrownImpostors, createFallbackImpostorMaps, crownDepthWeights,
  frameDirection, octEncodeY, viewBlend,
} from '../src/render/webgpu/impostors';
import { FLOW_CHART_CELL_M, REACH_MAX_CELLS, causticApply } from '../src/render/webgpu/stream-optics';
import { EnvHistory, installSurfaces } from '../src/render/webgpu/tsl-env';
import { bindWaterSteps } from '../src/render/webgpu/tsl-water';
import { capillaryWetness, wetMaterial } from '../src/render/webgpu/tsl-wetness';
import { treeBendReference } from '../src/render/webgpu/tsl-wind-bend';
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
    if (process.env.W3_WGSL_DIR) writeFileSync(join(process.env.W3_WGSL_DIR,`${label}-${stage}.wgsl`),wgsl);
  }
  console.log(`[W3] ${label}${bindings}`);
}

function litShader(mesh: T.Mesh, renderer: T.WebGPURenderer, scene: T.Scene, camera: T.Camera) {
  const builder = new T.WGSLNodeBuilder(mesh,renderer) as unknown as {
    scene: T.Scene; camera: T.Camera; material: T.Material; context: { material: T.Material }; lightsNode: T.LightsNode;
    environmentNode: T.Node | null;
    build(): void; vertexShader: string; fragmentShader: string;
  };
  builder.scene = scene;
  builder.camera = camera;
  builder.material = mesh.material as T.Material;
  builder.context.material = builder.material;
  builder.lightsNode = new T.LightsNode().setLights([new T.DirectionalLight(),new T.HemisphereLight()]);
  builder.environmentNode = scene.environmentNode ?? null;
  builder.build();
  return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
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
  assert.match(high.fragment,new RegExp(`k<${REACH_MAX_CELLS}`));
  assert.match(high.fragment,/streamReach\(.*\)/);
  assert.match(high.fragment,/streamUnpackSSR\(/);
  assert.match(high.fragment,/streamRefractSample\(/);
  assert.match(high.fragment,/abs\(t\.w-zRef\)>tol/);
  assert.match(high.fragment,/streamPointB\(chart,bed\.xz,origin\)<=0\./);
  assert.match(high.fragment,/streamPointB\(/);
  assert.match(high.fragment,/envSafeSurfaceNormal\(/);
  const shore = litShader(ground,renderer,scene,camera);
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
  assert.doesNotMatch(low.fragment,/streamUnpackSSR\(/);
  checkWGSL('wet-bank-smooth',litShader(ground,renderer,scene,camera),5);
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
  for (const _ of installSurfaces(window,u,history)) { /* prepare normal scene materials */ }
  for (const name of ['boles','trunks','knees','crowns-0','crowns-0-shadow-inner','herbs','ferns']) {
    const mesh = vegetation.group.getObjectByName(name) as T.InstancedMesh;
    assert.ok(mesh,name);
    const stage = litShader(mesh,sb.renderer,scene,camera);
    checkWGSL(name,stage,5);
    assert.match(stage.vertex,/aWindAnchor/);
    assert.match(stage.vertex,name === 'herbs' || name === 'ferns' ? /envGrassArc\(/ : /envTreeBend\(/);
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
  assert.equal(stageBindings(shader.vertex).samplers,0);
  assert.equal(stageBindings(shader.fragment).samplers,4);
  assert.match(shader.vertex,/envTreeBend\(/);
  assert.match(shader.fragment,/crownDepthWeights\(/);
  assert.deepEqual(Array.from(impostors.mesh.geometry.getAttribute('aWindAnchor').array),Array.from(Float32Array.from(anchor)));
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
