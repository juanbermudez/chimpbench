import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { GCProfiler, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as T from 'three/webgpu';
import { float, mrt, pmremTexture } from 'three/tsl';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { createWorld } from '../src/simulation';
import { createArtAssetManager, type AssetIO } from '../src/render/assets';
import { createCreatures, type CreatureFrame } from '../src/render/creatures';
import { CHIMP_FAMILIES, CHIMP_SHARED_TEXTURE_IDS } from '../src/render/creatures/body-hero';
import { createCuller } from '../src/render/env/cells';
import { createFieldEnv, type EnvWindow } from '../src/render/env/field-env';
import { OBJ_TREE, addObject, createOccluderTable } from '../src/render/env/occluders';
import { Owner, createEnvState, createNoiseTexture, createSharedUniforms, biomeEffects, patchMaterial } from '../src/render/env/shared';
import { brokenLogGeometry, createGroundMaterial, createRockGeometry, createTerrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures } from '../src/render/env/vegetation';
import { createWater, waterInputs } from '../src/render/env/water';
import { createEnvPasses, type EnvFrame } from '../src/render/webgpu/env-passes';
import { createEmptyKinetics, createEmptyLoads, createEnvFrame } from '../src/render/webgpu/env-bridge-stub';
import { tapDevice } from '../src/render/webgpu/gpu-tap';
import { createGpuLedger, textureDescriptorBytes } from '../src/render/webgpu/ledger';
import { createBodyPacker } from '../src/render/webgpu/tsl-chimp';
import { bindWaterSteps } from '../src/render/webgpu/tsl-water';
import { createSceneMRT, sceneOutputs } from '../src/render/webgpu/webgpu-post';
import { PORTRAIT_BUST_LEDGER_ROW, PORTRAIT_LEDGER_ROW } from '../src/render/webgpu/c3-bust-host';
import { PORTRAIT_READBACK_BYTES } from '../src/render/webgpu/webgpu-portrait';
import {
  bindWave3Actors, createChimpMaterialPool, createSceneChimpMaterials, createWave3Canopy, createWave3Portrait, createWave3Water,
} from '../src/render/webgpu/w3-scene-wiring';
import { installDom, stubContainer } from './helpers/dom-stub';
import { createShaderBuilder, reservedNames, stageBindings } from './helpers/wgsl-build';

installDom();
if (!globalThis.Path2D) {
  Object.assign(globalThis,{ Path2D:class {
    moveTo() {} lineTo() {} quadraticCurveTo() {} bezierCurveTo() {} closePath() {} arc() {} ellipse() {} rect() {}
  } });
}
const createElement = document.createElement.bind(document);
document.createElement = ((tag: string) => {
  const element = createElement(tag);
  return tag !== 'canvas' ? element : Object.assign(element,{
    getContext: () => new Proxy({
      createRadialGradient() { return { addColorStop() {} }; },
      createLinearGradient() { return { addColorStop() {} }; },
      measureText() { return { width:8 }; },
      fillRect() {}, clearRect() {}, putImageData() {},
      createImageData(w: number,h: number) { return { data:new Uint8ClampedArray(w * h * 4), width:w, height:h }; },
      getImageData(_x: number,_y: number,w: number,h: number) { return { data:new Uint8ClampedArray(w * h * 4), width:w, height:h }; },
    },{
      get(target,key) { return key in target ? Reflect.get(target,key) : () => {}; },
    }),
  });
}) as typeof document.createElement;
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

function checkShader(t: TestContext, label: string, shader: { vertex: string; fragment: string }, cap: number) {
  assert.ok(stageBindings(shader.vertex).samplers <= 1,label);
  assert.ok(stageBindings(shader.fragment).samplers <= cap,label + ' fragment cap');
  assert.ok(stageBindings(shader.fragment).textures <= 16,label + ' fragment texture cap');
  assert.deepEqual(reservedNames(shader.vertex),[],label);
  assert.deepEqual(reservedNames(shader.fragment),[],label);
  assert.doesNotMatch(shader.vertex + shader.fragment,/\b(?:NaN|undefined|sampler_comparison|textureSampleCompare)\b/,label);
  const scopes: boolean[] = [];
  let conditional = false;
  const fragment = shader.fragment.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,'');
  for (const [token] of fragment.matchAll(/\b(?:if|else)\b|\b(?:dpdx|dpdy|fwidth)(?:Fine|Coarse)?\s*\(|[{}]/g)) {
    if (token === 'if' || token === 'else') conditional = true;
    else if (token === '{') { scopes.push(conditional); conditional = false; }
    else if (token === '}') scopes.pop();
    else assert.equal(conditional || scopes.some(Boolean),false,`${label}: ${token} inside a branch`);
  }
  const naga = process.env.W3_JOIN_NAGA;
  if (naga) {
    const dir = mkdtempSync(join(tmpdir(),'w3-join-wgsl-'));
    try {
      for (const stage of ['vertex','fragment'] as const) {
        const file = join(dir,`${label}-${stage}.wgsl`);
        writeFileSync(file,shader[stage]);
        try { execFileSync(naga,[file],{ timeout:15_000 }); }
        finally { unlinkSync(file); }
      }
    } finally { rmdirSync(dir); }
  }
  t.diagnostic(`${label} ${stageBindings(shader.vertex).samplers}v/${stageBindings(shader.fragment).samplers}f`);
}

type ShaderBinding = {
  texture?: T.Texture;
  textureNode?: T.TextureNode;
  nodeUniform?: { array?: unknown };
  update?(): unknown;
};
type ShaderBindingGroup = { bindings: ShaderBinding[] };

function buildForward(sb: ReturnType<typeof createShaderBuilder>, mesh: T.Mesh, scene: T.Scene, camera: T.Camera) {
  const builder = new T.WGSLNodeBuilder(mesh,sb.renderer) as unknown as {
    scene: T.Scene; camera: T.Camera; material: T.Material; context: { material: T.Material };
    lightsNode: T.LightsNode; environmentNode: T.Node | null; fogNode: T.Node | null;
    build(): void; vertexShader: string; fragmentShader: string;
    getBindings(): ShaderBindingGroup[];
    getAttributesArray(): unknown[];
  };
  builder.scene = scene;
  builder.camera = camera;
  builder.material = mesh.material as T.Material;
  builder.context.material = builder.material;
  const lights: T.Light[] = [];
  scene.traverse(o => { if (o instanceof T.Light) lights.push(o); });
  builder.lightsNode = new T.LightsNode().setLights(lights);
  builder.environmentNode = scene.environmentNode ?? null;
  builder.fogNode = scene.fogNode ?? null;
  builder.build();
  const textures = builder.getBindings().flatMap(group => group.bindings.flatMap(binding => binding.texture ?? []));
  const shAtlas = textures.find(texture => texture.name === 'sh-atlas');
  return { vertex:builder.vertexShader,fragment:builder.fragmentShader,shAtlas,textures,builder };
}

const publicPath = (path: string) => fileURLToPath(new URL('../public/' + path.replace(/^\//,''),import.meta.url));
function decodeKtx(data: ArrayBuffer, colorSpace: T.ColorSpace) {
  const v = new DataView(data);
  const w = v.getUint32(20,true), h = v.getUint32(24,true), count = v.getUint32(40,true);
  const mipmaps = Array.from({ length:count },(_,i) => {
    const at = 80 + i * 24;
    return { data:new Uint8Array(data,Number(v.getBigUint64(at,true)),Number(v.getBigUint64(at+8,true))),
      width:Math.max(1,w >> i), height:Math.max(1,h >> i) };
  });
  const vk = v.getUint32(12,true);
  const tex = vk === 145 || vk === 146
    ? new T.CompressedTexture(mipmaps,w,h,T.RGBA_BPTC_Format)
    : new T.DataTexture(mipmaps[0].data,w,h,T.RGBAFormat);
  tex.colorSpace = colorSpace;
  return tex;
}

async function loadCreatureAssets() {
  await MeshoptDecoder.ready;
  const gltf = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const compression = { bc:false,etc2:false,astc:false };
  const bc7 = new Set<string>();
  const io: AssetIO = {
    now: () => performance.now(),
    async load(url) { return Uint8Array.from(readFileSync(publicPath(url))).buffer; },
    async decode(kind, bytes, entry, colorSpace) {
      if (kind === 'glb') return { scene:(await gltf.parseAsync(bytes,'')).scene, byteLength:bytes.byteLength };
      assert.equal(kind,'ktx2','device capability routes P1 to KTX2');
      if (new DataView(bytes).getUint32(12,true) === 0) {
        const file = publicPath(entry.file);
        const result = execFileSync('ktx',['transcode','--target','bc7',file,'-'],{ maxBuffer:8 * 1024 * 1024 });
        bc7.add(entry.id);
        return decodeKtx(Uint8Array.from(result).buffer,colorSpace);
      }
      return decodeKtx(bytes,colorSpace);
    },
    gpuBytes: () => 0, upload() {},
    discard(_kind,value) {
      (value as { dispose?: () => void })?.dispose?.();
    },
  };
  const assets = createArtAssetManager(null,{},compression,null,{ root:'/',io });
  assets.init('/assets/manifest.json');
  const pump = async () => {
    for (let i = 0; i < 100; i++) {
      assets.pump(16);
      await new Promise(r => setTimeout(r,1));
    }
  };
  return { assets,compression,bc7,pump };
}

function configureCamera(camera: T.PerspectiveCamera | T.OrthographicCamera) {
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  Object.assign(camera,{ _reversedDepth:true });
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  return camera;
}

function environmentFixture(world: ReturnType<typeof createWorld>, ledger = createGpuLedger(512 * 1024 ** 2), wave3 = true) {
  const owner = new Owner(), scene = new T.Scene();
  const tex = () => {
    const map = owner.own(new T.DataTexture(new Uint8Array(8 * 8 * 4).fill(128),8,8));
    map.minFilter = map.magFilter = T.LinearFilter;
    map.needsUpdate = true;
    return map;
  };
  const noise = tex(), u = createSharedUniforms(noise,noise,biomeEffects('?biome=all'));
  const pmrem = owner.own(new T.RenderTarget(384,512,{ type:T.HalfFloatType,depthBuffer:false }));
  Object.assign(pmrem.texture,{ mapping:T.CubeUVReflectionMapping,isPMREMTexture:true });
  scene.environment = pmrem.texture;
  scene.environmentNode = pmremTexture(pmrem.texture);
  const passes = owner.own(createEnvPasses({ scene,uniforms:u,world,ledger,
    wave3:wave3 ? ledger : undefined, sceneOutputs:o => mrt({ motionDepth:sceneOutputs(o) }) }));
  function window(): EnvWindow {
    const winOwner = owner.own(new Owner()), culler = winOwner.own(createCuller()), occ = createOccluderTable();
    const rainAtlas = tex();
    const ground = createGroundMaterial(u,winOwner,{ albedo:tex(),normal:tex(),mean:new T.Vector4(.2,.18,.12,.5) },rainAtlas);
    const rockMaterial = winOwner.own(new T.MeshStandardMaterial());
    patchMaterial(rockMaterial,u,{ cloud:true,wet:1,moss:.22,forestAO:true,stone:true,fade:'wood' });
    const terrain = createTerrain(world,u,winOwner,occ,culler,{ kit:{
      groundMaterial:ground,farMaterial:winOwner.own(new T.MeshStandardMaterial()),rockMaterial,
      rockGeometry:winOwner.own(createRockGeometry(48)),logGeometry:winOwner.own(brokenLogGeometry(127)),
      logMaterial:winOwner.own(new T.MeshStandardMaterial()),rainAtlas,waterSlopes:tex(),
    } });
    const kit = vegetationFromTextures(48,u,winOwner,false,{ atlas:tex(),leafDetail:tex(),bark:tex(),barkNormal:tex() });
    const vegetation = createVegetation(world,terrain,u,winOwner,occ,culler,{ kit });
    return { owner:winOwner,terrain,vegetation,water:createWater(terrain,u,winOwner),culler,occ,origin:[0,0] };
  }
  return { owner,passes,scene,u,ledger,window };
}

test('scene BC7 capability reaches real four-family W3 assets and stable tier materials survive a dual-surface dissolve', async t => {
  const world = createWorld(42), f = environmentFixture(world), sb = createShaderBuilder();
  t.after(() => { f.owner.dispose(); sb.dispose(); });
  const { assets,compression,pump,bc7 } = await loadCreatureAssets();
  t.after(() => assets.dispose());
  const alive = world.chimps.filter(c => c.alive).slice(0,4);
  assert.equal(alive.length,4);
  world.chimps.splice(0,world.chimps.length,...alive);
  const palette = [18,16,7,2];
  for (let i = 0; i < 4; i++) {
    const c = alive[i];
    c.age = palette[i]; c.sex = i % 2 ? 'female' : 'male';
    c.stage = i === 3 ? 'infant' : i === 2 ? 'juvenile' : 'adult';
    c.position = [(i - 1.5) * .6,0,0]; c.heading = 0;
    c.action = 'forage'; c.targetId = c.motherId = -1; c.mood = 'calm';
  }
  const creatures = createCreatures({ scene:f.scene,world,container:stubContainer(),groundHeight:() => 0,
    treeAnchor:() => false,assets,compression }) as ReturnType<typeof createCreatures> & { debug: { lodFade: boolean } };
  t.after(() => creatures.dispose());
  // Mirrors negotiateDevice mutating the object already shared by the two owners.
  compression.bc = true;
  const sceneSource = readFileSync(new URL('../src/render/webgpu/scene-webgpu.ts',import.meta.url),'utf8');
  assert.match(sceneSource,/createDefaultAssets\(gpuRef, compression as Compression, ledger\)/);
  assert.match(sceneSource,/createCreatures\(\{\s*scene, world, container: host, assets, compression: compression as Compression/);
  assert.match(sceneSource,/Object\.assign\(compression, caps\.compression\)/);
  const group = f.scene.getObjectByName('creatures')!;
  const limit = performance.now() + 4000;
  while (!f.scene.getObjectByName('chimps-lod3') && performance.now() < limit) await new Promise(r => setTimeout(r,10));
  const camera = configureCamera(new T.PerspectiveCamera(45,16/9,.1,200));
  const look = creatures.gpu!;
  const materials = new Owner();
  const previous = look.rows.clone();
  t.after(() => { materials.dispose(); previous.dispose(); });
  const bridge = { ...f.passes.light, keyVisibility:f.passes.keyVisibilityFast, irradiance:f.passes.irradianceChimp };
  const pool = createSceneChimpMaterials(materials,creatures,look.rows,previous,bridge,look.look,look.xray);
  const packer = createBodyPacker(() => true,() => {});
  const bind = () => bindWave3Actors(group,pool,false,packer);
  let elapsed = 0;
  function step(i: number, dt = 1/60) {
    const id = alive[i].id;
    const frame: CreatureFrame = { dt,elapsed:elapsed += dt,selectedId:id,simRate:1,playbackRate:1,heroHint:id,
      camera,daylight:1,rain:0,closeView:true,viewW:1440,viewH:800,highlightTroopId:null,quality:'high',
      layers:{ labels:false,social:false,perception:false } };
    creatures.collectSupports(frame);
    creatures.update(frame);
    bind();
  }
  function aim(i: number) {
    const x = alive[i].position[0];
    camera.position.set(x,.55,[1.5,1.5,1.15,.85][i]); camera.lookAt(x,.45,0); camera.updateMatrixWorld();
  }
  const bodySets = new Set<T.NodeMaterial>();
  creatures.debug.lodFade = false;
  for (let i = 0; i < CHIMP_FAMILIES.length; i++) {
    const fam = CHIMP_FAMILIES[i];
    aim(i); step(i); await pump();
    for (let j = 0; j < 9; j++) step(i,.05);
    assert.equal(creatures.heroFamily?.(),fam);
    const bindings = creatures.heroBindings?.();
    assert.ok(bindings?.morphPos && bindings?.albedo && bindings?.normal && bindings?.material);
    const maps = { 'chimp-albedo':bindings.albedo, 'chimp-normal':bindings.normal, 'chimp-material':bindings.material } as const;
    for (const name of Object.keys(maps) as (keyof typeof maps)[]) {
      const map = maps[name];
      assert.ok((map as T.CompressedArrayTexture).isCompressedArrayTexture);
      assert.equal(map.image.depth,CHIMP_SHARED_TEXTURE_IDS[name].length,name);
    }
    const mesh = group.children.find(o => creatures.bindingsForMesh?.(o) === bindings) as T.InstancedMesh;
    assert.ok(mesh);
    assert.equal(mesh.material,pool.get(false,mesh).body);
    bodySets.add(mesh.material as T.NodeMaterial);
    for (const smooth of [false,true]) {
      assert.ok(f.passes.setTier(smooth));
      mesh.material = pool.get(smooth,mesh).body;
      checkShader(t,`hero-${fam}-${smooth}`,buildForward(sb,mesh,f.scene,camera),smooth ? 5 : 6);
    }
    assert.ok(f.passes.setTier(false));
  }
  assert.equal(bodySets.size,4);
  for (const name of Object.values(CHIMP_SHARED_TEXTURE_IDS).flat()) assert.ok(bc7.has(name),name);
  aim(1);
  const x = alive[1].position[0];
  camera.position.z = 1.15; camera.lookAt(x,.45,0); camera.updateMatrixWorld();
  for (let j = 0; j < 12; j++) step(1,.05);
  assert.equal(creatures.heroFamily?.(),'adult-female');
  creatures.debug.lodFade = true;
  // Keep the same selected animal in view while its preloaded family changes.
  alive[1].age = 7;
  alive[1].stage = 'juvenile';
  for (let j = 0; j < 50 && !creatures.outgoingHeroBindings?.(); j++) step(1);
  const live = creatures.heroBindings?.(), fading = creatures.outgoingHeroBindings?.();
  assert.ok(live?.morphPos && live.morphNrm && fading?.morphPos && fading.morphNrm);
  assert.notEqual(live.morphPos,fading.morphPos);
  assert.notEqual(live.morphNrm,fading.morphNrm);
  const incomingMesh = group.children.find(o => creatures.bindingsForMesh?.(o) === live) as T.InstancedMesh;
  const outgoingMesh = group.children.find(o => creatures.bindingsForMesh?.(o) === fading) as T.InstancedMesh;
  assert.ok(incomingMesh?.count > 0 && outgoingMesh?.count > 0,'both dissolve surfaces draw instances');
  assert.notEqual(incomingMesh.material,outgoingMesh.material);
  assert.equal(incomingMesh.material,pool.get(false,incomingMesh).body);
  assert.equal(outgoingMesh.material,pool.get(false,outgoingMesh).body);
  for (const [mesh,own,peer] of [[incomingMesh,live,fading],[outgoingMesh,fading,live]] as const) {
    const { textures } = buildForward(sb,mesh,f.scene,camera);
    assert.ok(textures.includes(own.morphPos!) && textures.includes(own.morphNrm!));
    assert.ok(!textures.includes(peer.morphPos!) && !textures.includes(peer.morphNrm!));
  }
  const base = group.children.find(o => o.name === 'chimps-lod0') as T.InstancedMesh;
  assert.equal(base.material,pool.get(false).body);
  for (let i = 0; i < 12_000; i++) bind();
  gc();
  const profiler = new GCProfiler();
  profiler.start();
  for (let i = 0; i < 10_000; i++) bind();
  assert.equal(profiler.stop()?.statistics.length,0,'steady-state actor binding GC');
  await verifyPortrait(t,f.scene,sb,look,bridge,creatures,alive[1].id,packer);
  let disposed = 0;
  for (const material of bodySets) material.addEventListener('dispose',() => { disposed++; });
  materials.dispose();
  assert.equal(disposed,4);
});

test('disposed chimp material pools reject cached and uninitialized tiers', () => {
  const owner = new Owner();
  const body = new T.MeshBasicNodeMaterial();
  let creations = 0, disposals = 0;
  body.addEventListener('dispose',() => { disposals++; });
  const pool = createChimpMaterialPool(owner,{},() => {
    creations++;
    return { body,shell:body,shadow:body,xrayFill:body,xrayLine:body,dispose:() => body.dispose() };
  });
  assert.equal(pool.get(false).body,body);
  owner.dispose();
  assert.equal(disposals,1);
  assert.throws(() => pool.get(false),new Error('ChimpMaterialPool disposed'));
  assert.throws(() => pool.get(true),new Error('ChimpMaterialPool disposed'));
  assert.equal(creations,1);
});

async function verifyPortrait(
  t: TestContext, scene: T.Scene, sb: ReturnType<typeof createShaderBuilder>,
  look: NonNullable<ReturnType<typeof createCreatures>['gpu']>,
  light: ReturnType<typeof createEnvPasses>['light'],
  creatures: ReturnType<typeof createCreatures>, id: number, packer: ReturnType<typeof createBodyPacker>,
) {
  const ledger = createGpuLedger(8 * 1024 ** 2);
  const fences: (() => void)[] = [];
  const queue = { onSubmittedWorkDone: () => new Promise<void>(r => fences.push(r)) };
  let allowed = true;
  let serial = 1;
  const pixels = new Uint16Array(PORTRAIT_READBACK_BYTES / 2);
  pixels.fill(T.DataUtils.toHalfFloat(.8));
  const gpu = sb.renderer;
  const priorMrt = gpu.getMRT();
  gpu.setMRT(null);
  let compiled: T.Mesh | undefined;
  gpu.compileAsync = async object => { assert.ok(object instanceof T.Mesh); compiled = object; };
  gpu.render = () => {};
  gpu.readRenderTargetPixelsAsync = async () => pixels;
  const host = createWave3Portrait({ renderer:gpu,scene,creatures,ledger,rows:look.rows,look:look.look,
    light,queue,serial:() => serial,allowBustBind:() => allowed,bindHeroMesh:mesh => packer.bind(mesh) });
  const { portrait } = host;
  const canvas = document.createElement('canvas');
  ledger.submit(serial);
  let disposed = false;
  host.host.deferDispose?.(() => { disposed = true; });
  assert.equal(ledger.pending(),0);
  assert.equal(disposed,false);
  assert.ok(fences.length > 0,'requestCompletion also runs with zero pending ledger bytes');
  for (const finish of fences.splice(0)) finish();
  await Promise.resolve();
  assert.equal(disposed,true);
  ledger.submit(++serial);
  assert.ok(portrait.request(id,canvas));
  portrait.render(creatures,200,true);
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(compiled && compiled.geometry.getAttribute('position').count < 6000);
  assert.equal(compiled.material,host.host.bustMaterial);
  assert.ok(ledger.rows().get(PORTRAIT_LEDGER_ROW));
  assert.ok(ledger.rows().get(PORTRAIT_BUST_LEDGER_ROW));
  const drawnTarget = gpu.getRenderTarget();
  gpu.setRenderTarget(portrait.target);
  const shader = buildForward(sb,compiled,scene,portrait.camera);
  checkShader(t,'portrait-bust',shader,5);
  assert.equal(stageBindings(shader.vertex).samplers,0);
  assert.doesNotMatch(shader.vertex,/morph(?:Delta|Bank|Meta)/i);
  gpu.setRenderTarget(drawnTarget);
  portrait.render(creatures,320,true);
  await Promise.resolve();
  assert.equal(portrait.usingBust,true);
  assert.equal(portrait.stats.bustDraws,1);
  allowed = false;
  ledger.submit(++serial);
  assert.ok(portrait.request(id,canvas));
  portrait.render(creatures,500,true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(compiled?.name,'chimp-portrait');
  assert.equal(ledger.rows().has(PORTRAIT_BUST_LEDGER_ROW),false);
  assert.equal(portrait.usingBust,false);
  portrait.render(creatures,620,true);
  await Promise.resolve();
  assert.equal(portrait.stats.heroFallbacks,1);
  const done = host.dispose();
  for (const finish of fences.splice(0)) finish();
  await done;
  assert.equal(host.host.pendingDisposals(),0);
  assert.equal(ledger.used(),0);
  assert.equal(ledger.pending(),0);
  gpu.setMRT(priorMrt);
}

test('mounted Wave 3 forward draw captures only opaque MRT data, restores the pass, and retires both window assemblies', t => {
  const world = createWorld(48), f = environmentFixture(world), sb = createShaderBuilder();
  const {scene,owner,passes,ledger,u} = f;
  t.after(() => { owner.dispose(); sb.dispose(); });
  const first = f.window();
  assert.equal(first.terrain.pools.length,0);
  const firstGround = first.terrain.group.getObjectByName('ground');
  assert.ok(firstGround instanceof T.Mesh);
  const groundSource = firstGround.material;
  const gpu = sb.renderer;
  const target = owner.own(new T.RenderTarget(64,40,{ count:2,type:T.HalfFloatType,depthBuffer:true }));
  const depth = new T.DepthTexture(64,40,T.FloatType);
  target.depthTexture = depth;
  target.textures[0].name = 'output'; target.textures[1].name = 'motionDepth';
  gpu.setRenderTarget(target);
  const sceneMRT = createSceneMRT();
  gpu.setMRT(sceneMRT);
  const perspective = configureCamera(new T.PerspectiveCamera(44,1.6,.35,900));
  const ortho = configureCamera(new T.OrthographicCamera(-50,50,40,-40,.35,900));
  perspective.position.set(0,16,85);
  perspective.lookAt(0,7,0); perspective.updateMatrixWorld();
  ortho.position.set(0,70,85);
  ortho.lookAt(0,0,0); ortho.updateMatrixWorld();
  const env = createEnvState();
  const frame = createEnvFrame(first,env,perspective);
  const loads = createEmptyLoads(), poses = createEmptyKinetics();
  let serial = 1, epoch = 1;
  const events: string[] = [];
  let active = first;
  let reuseDepth = false;
  const opticsShaders = new Set<string>();
  const record = (object: T.Object3D, camera: T.Camera) => {
    if (object === scene) {
      assert.equal(gpu.getRenderTarget(),target);
      assert.equal(gpu.getMRT(),sceneMRT);
      if (gpu.opaque && !gpu.transparent) {
        assert.equal(gpu.autoClearColor,true);
        assert.equal(gpu.autoClearDepth,!reuseDepth);
        events.push('opaque');
      }
      else if (!gpu.opaque && gpu.transparent) {
        assert.equal(gpu.autoClear,false);
        assert.equal(gpu.autoClearColor,false);
        assert.equal(gpu.autoClearDepth,false);
        events.push('transparent');
      } else events.push('forward');
      return;
    }
    assert.ok(object instanceof T.Mesh);
    assert.equal(gpu.getMRT(),null);
    assert.notEqual(gpu.getRenderTarget(),target);
    assert.equal(ledger.scope()?.name,`env:w3:water:${epoch}`);
    const name = (object.material as T.Material).name;
    if (!opticsShaders.has(name)) {
      checkShader(t,name,buildForward(sb,object,scene,camera),5);
      opticsShaders.add(name);
    }
    events.push(name);
  };
  gpu.render = record;
  passes.mount(active,epoch);
  function draw(camera: T.Camera, smooth: boolean, cut = false, shown = true, loadDepth = false) {
    assert.ok(passes.setTier(smooth));
    Object.assign(frame,{ serial:serial++,win:active,epoch,camera,smooth,cut,elapsed:serial/60,width:64,height:40,
      focusX:0,focusZ:0 });
    Object.assign(loads,{ serial:frame.serial });
    Object.assign(poses,{ serial:frame.serial });
    passes.begin(frame,loads);
    passes.compute(gpu,frame,poses);
    events.length = 0;
    // Match the caller's clear flags when the Slice 3 prepass populated scene depth.
    reuseDepth = loadDepth;
    gpu.autoClearDepth = !reuseDepth;
    assert.ok(passes.renderWave3(gpu,frame,target,shown));
    assert.equal(gpu.getRenderTarget(),target);
    assert.equal(gpu.getMRT(),sceneMRT);
    assert.equal(gpu.opaque,true);
    assert.equal(gpu.transparent,true);
    assert.equal(gpu.autoClear,true);
    assert.equal(gpu.autoClearDepth,!reuseDepth);
    gpu.autoClearDepth = true;
    assert.equal(gpu.getRenderObjectFunction(),null);
    ledger.submit(frame.serial);
    passes.finish(frame.serial);
    ledger.retire(frame.serial);
    return events.slice();
  }
  assert.deepEqual(draw(perspective,false,true),['forward']);
  const atlases: T.Texture[] = [];
  for (const smooth of [false,true]) {
    assert.deepEqual(draw(perspective,smooth,false,true,!smooth),
      smooth ? ['opaque','stream-opaque-snapshot','transparent'] : ['opaque','stream-opaque-snapshot','stream-ssr','transparent']);
    checkShader(t,`captured-water-${smooth}`,buildForward(sb,active.water.mesh,scene,perspective),smooth ? 5 : 6);
    for (const name of ['ground','rocks','crowns-0','shrubs','crown-impostors']) {
      const object = scene.getObjectByName(name);
      assert.ok(object instanceof T.Mesh,name);
      const shader = buildForward(sb,object,scene,perspective);
      checkShader(t,`${name}-${smooth}`,shader,smooth ? 5 : 6);
      if (name !== 'rocks') {
        assert.match(shader.fragment,/\bfn airFast\s*\(/,name);
        assert.equal([...shader.fragment.matchAll(/\btextureLoad\(\s*vol\s*,/g)].length,2,`${name} fog loads`);
        t.diagnostic(`${name}-${smooth} fog loads 2`);
      }
      if (name === 'crown-impostors') {
        assert.ok(shader.shAtlas,'crown shading reads the live tier atlas');
        atlases.push(shader.shAtlas);
        assert.ok((object.geometry as T.InstancedBufferGeometry).instanceCount > 0);
        assert.match(shader.vertex,/envTreeBend\(/);
        const attr = object.geometry.getAttribute('aWindAnchor');
        assert.ok(attr.getW(0) > 0,'crown instance uses an actual 3D trunk anchor');
      }
    }
  }
  assert.notEqual(atlases[0],atlases[1]);
  assert.notEqual(atlases[0].minFilter,atlases[1].minFilter);
  draw(perspective,false);
  const promoted = scene.getObjectByName('crown-impostors') as T.Mesh;
  const shader = buildForward(sb,promoted,scene,perspective);
  assert.ok(shader.shAtlas && shader.shAtlas !== atlases[0] && shader.shAtlas !== atlases[1]);
  assert.equal(shader.shAtlas.minFilter,atlases[0].minFilter);
  assert.deepEqual(draw(ortho,true),['forward']);
  assert.deepEqual(draw(perspective,true,false,false),['forward']);
  assert.deepEqual(draw(perspective,true,true),['forward']);
  assert.deepEqual(draw(perspective,true),['opaque','stream-opaque-snapshot','transparent']);
  const beforeSkip = ledger.rows().get('env:w3:water:1')!;
  passes.clearWave3Water();
  assert.ok(ledger.rows().get('env:w3:water:1')! < beforeSkip);
  assert.deepEqual(draw(perspective,true),['opaque','stream-opaque-snapshot','transparent']);
  const oldBatch = scene.getObjectByName('crown-impostors');
  assert.ok(oldBatch && ledger.rows().has('env:w3:crowns:1'));
  active = f.window();
  const nextGround = active.terrain.group.getObjectByName('ground');
  assert.ok(nextGround instanceof T.Mesh && firstGround.material instanceof T.MeshStandardNodeMaterial);
  nextGround.material = groundSource;
  const currentWetness = firstGround.material.colorNode;
  passes.prepare(active);
  assert.notEqual(nextGround.material,firstGround.material,'wet ground owns its window’s shore and ripple bindings');
  assert.equal(firstGround.material.colorNode,currentWetness,'preparing the next window preserves the visible wetness graph');
  passes.mount(active,++epoch);
  assert.equal(oldBatch.parent,null);
  assert.equal(ledger.rows().has('env:w3:crowns:1'),false);
  assert.equal(ledger.rows().has('env:w3:water:1'),false);
  first.owner.dispose();
  assert.deepEqual(draw(perspective,true,true),['forward']);
  assert.ok(ledger.rows().has('env:w3:crowns:2'));
  passes.releaseWave3Window(active);
  assert.equal(ledger.rows().has('env:w3:water:2'),false);
  assert.equal(ledger.rows().has('env:w3:crowns:2'),false);
  active.owner.dispose();
  assert.equal([...ledger.rows().keys()].filter(key => key.startsWith('env:w3:')).length,0);
  assert.ok(u.uWind.value >= 0);
});

type FieldRenderObject = {
  object: T.Mesh;
  getBindings(): ShaderBindingGroup[];
  getNodeBuilderState(): { vertexShader: string; fragmentShader: string };
};

async function fieldRenderCache(t: TestContext, renderer: T.WebGPURenderer, scene: T.Scene, camera: T.Camera) {
  const common = 'three/src/renderers/common/';
  const load = async (path: string) => (await import(common + path + '.js') as {
    default: new (...args: unknown[]) => unknown;
  }).default;
  const [NodeManager, Attributes, Geometries, Info, Bindings, RenderObjects, RenderContext, ClippingContext] =
    await Promise.all(['nodes/NodeManager','Attributes','Geometries','Info','Bindings','RenderObjects',
      'RenderContext','ClippingContext'].map(load));
  const flags = { GPUBufferUsage:{ COPY_SRC:4,COPY_DST:8,UNIFORM:64,STORAGE:128 },
    GPUShaderStage:{ VERTEX:1,FRAGMENT:2,COMPUTE:4 } };
  for (const [name,value] of Object.entries(flags)) {
    if (Reflect.has(globalThis,name)) continue;
    Reflect.set(globalThis,name,value);
    t.after(() => { Reflect.deleteProperty(globalThis,name); });
  }
  type Ubo = { size: number; destroy(): void };
  const live = new Set<Ubo>();
  const backend = renderer.backend as unknown as {
    device: object;
    get(object: object): { buffer?: Ubo; group?: object };
    createBindings(group: object): void;
    deleteBindGroupData(group: object): void;
  };
  Object.assign(backend.device,{
    createBuffer({size,usage}: GPUBufferDescriptor) {
      const buffer = { size, destroy() { live.delete(buffer); } };
      if (usage & flags.GPUBufferUsage.UNIFORM) live.add(buffer);
      return buffer;
    },
    createSampler: () => ({}),
    queue:{ writeBuffer() {} },
  });
  backend.createBindings = group => { backend.get(group).group = {}; };
  backend.deleteBindGroupData = group => { delete backend.get(group).group; };
  const textureData = new WeakMap<object,object>();
  const textures = {
    get(texture: object) {
      let data = textureData.get(texture);
      if (!data) textureData.set(texture,data = {});
      return data;
    },
    updateTexture() {},
    updateSampler() {},
  };
  const info = new Info(), attributes = new Attributes(backend,info);
  const nodes = new NodeManager(renderer,backend), pipelines = { delete() {} };
  const bindings = new Bindings(backend,nodes,textures,attributes,pipelines,info) as {
    getForRender(ro: FieldRenderObject): ShaderBindingGroup[];
  };
  const objects = new RenderObjects(renderer,nodes,new Geometries(attributes,info),pipelines,bindings,info) as {
    get(...args: unknown[]): FieldRenderObject;
    _renderObjects: Set<FieldRenderObject>;
    dispose(): void;
  };
  const renderContext = new RenderContext(), clipping = new ClippingContext();
  const lights = new T.LightsNode();
  t.after(() => objects.dispose());
  function register(mesh: T.Mesh) {
    const ro = objects.get(mesh,mesh.material,scene,camera,lights,renderContext,clipping);
    const initialTextures = new Map<ShaderBinding,T.Texture>();
    const ubos = new Set<Ubo>();
    for (const { bindings: group } of bindings.getForRender(ro)) {
      for (const binding of group) {
        if (binding.texture) initialTextures.set(binding,binding.texture);
        const buffer = backend.get(binding).buffer;
        if (buffer && live.has(buffer)) ubos.add(buffer);
      }
    }
    return { ro,initialTextures,ubos };
  }
  return { register, objects:objects._renderObjects, live };
}

test('Field wet ground keeps live bindings through the shared Three render cache', async t => {
  for (const smooth of [false,true]) {
    for (const wave3 of [false,true]) {
      await t.test((smooth ? 'Smooth' : 'High') + ' / Wave 3 ' + (wave3 ? 'on' : 'off'), async t => {
        const owner = new Owner(), world = createWorld(48), scene = new T.Scene(), sb = createShaderBuilder();
        const noise = owner.own(createNoiseTexture(48));
        const pmrem = owner.own(new T.RenderTarget(384,512,{ type:T.HalfFloatType,depthBuffer:false }));
        Object.assign(pmrem.texture,{ mapping:T.CubeUVReflectionMapping,isPMREMTexture:true });
        scene.environment = pmrem.texture;
        scene.environmentNode = pmremTexture(pmrem.texture);
        const u = createSharedUniforms(noise,noise,biomeEffects('?biome=all'));
        const field = createFieldEnv(world,u,owner), ledger = createGpuLedger(512 * 1024 ** 2);
        const passes = owner.own(createEnvPasses({ scene,world,uniforms:u,field,ledger,smooth,
          wave3:wave3 ? ledger : undefined, sceneOutputs:o => mrt({ motionDepth:sceneOutputs(o) }) }));
        const windows = new Set<EnvWindow>();
        t.after(() => {
          owner.dispose();
          for (const win of windows) field.dispose(win);
          sb.dispose();
        });
        function buildWindow(x: number, z: number) {
          const builder = field.build(x,z);
          let step = builder.next();
          while (!step.done) step = builder.next();
          windows.add(step.value);
          return step.value;
        }
        function retire(win: EnvWindow) {
          field.dispose(win);
          windows.delete(win);
        }
        function surface(win: EnvWindow, name: string) {
          const mesh = win.terrain.group.getObjectByName(name) ?? win.vegetation.group.getObjectByName(name);
          assert.ok(mesh instanceof T.Mesh && mesh.material instanceof T.MeshStandardNodeMaterial,name);
          return mesh;
        }
        const camera = configureCamera(new T.PerspectiveCamera(44,1.6,.35,900));
        camera.position.set(0,16,85);
        camera.lookAt(0,7,0); camera.updateMatrixWorld();
        const nodeFrame = new T.NodeFrame();
        Object.assign(nodeFrame,{ renderer:sb.renderer,scene,camera });
        const cache = await fieldRenderCache(t,sb.renderer,scene,camera);
        const names = ['ground','far-ground','far-canopy','lianas'];
        const registerWindow = (win: EnvWindow) => names.map(name => cache.register(surface(win,name)));
        const groundMaps = (win: EnvWindow): T.Texture[] => [win.terrain.groundTexture,win.terrain.heightTexture];
        const ripples = (win: EnvWindow) => {
          const array = waterInputs.get(win.water.mesh)?.ripples;
          assert.ok(array);
          return array;
        };

        const a = buildWindow(0,0), b = buildWindow(3850,0);
        const mapsA = groundMaps(a), mapsB = groundMaps(b), ripplesA = ripples(a), ripplesB = ripples(b);
        assert.notEqual(ripplesA,ripplesB);
        let forbiddenMaps = mapsA, forbiddenRipples = [ripplesA];
        passes.mount(a,1);
        const registeredA = registerWindow(a);
        const oldGround = surface(a,'ground').material as T.MeshStandardNodeMaterial;
        const visibleColor = oldGround.colorNode;
        function checkBindings(entry: ReturnType<typeof cache.register>, expectedMaps: T.Texture[],
                               expectedRipples: unknown, pooled: boolean, label: string) {
          let liveTerrain = 0;
          const arrays = new Set<unknown>();
          for (const { bindings } of entry.ro.getBindings()) {
            for (const binding of bindings) {
              if (binding.nodeUniform?.array) arrays.add(binding.nodeUniform.array);
              const baked = entry.initialTextures.get(binding);
              if (!baked || !binding.textureNode) continue;
              const image = baked.image as { width?: number; height?: number } | undefined;
              const seed = image?.width === 1 && image.height === 1;
              if (seed || expectedMaps.includes(baked) || forbiddenMaps.includes(baked)) {
                binding.textureNode.update(nodeFrame);
                binding.update?.();
              }
              const texture = binding.texture;
              assert.ok(texture && !forbiddenMaps.includes(texture), label + ' reads an unrelated terrain map');
              if (expectedMaps.includes(texture)) {
                liveTerrain++;
                if (pooled) assert.ok(seed,label + ' bakes only 1×1 terrain seeds');
              }
            }
          }
          assert.ok(liveTerrain > 0,label + ' reads live terrain');
          if (!pooled) {
            assert.ok(entry.ro.getBindings().some(group => group.bindings.some(binding => binding.texture === expectedMaps[0])),
              label + ' binds its own ground texture');
            assert.ok(arrays.has(expectedRipples),label + ' binds its own ripple array');
          } else {
            assert.ok(!arrays.has(ripplesB),label + ' has no window ripple array');
          }
          for (const array of forbiddenRipples) assert.ok(!arrays.has(array),label + ' retains a foreign ripple array');
        }
        passes.prepare(b);
        assert.equal(oldGround.colorNode,visibleColor,'preparation preserves the visible wetness graph');
        forbiddenMaps = mapsB; forbiddenRipples = [ripplesB];
        checkBindings(registeredA[0],mapsA,ripplesA,false,'A while B is prepared');
        forbiddenMaps = mapsA; forbiddenRipples = [ripplesA];
        assert.notEqual(surface(b,'ground').material,oldGround);
        for (const name of names.slice(1)) assert.equal(surface(a,name).material,surface(b,name).material,name);

        passes.mount(b,2);
        const registeredB = registerWindow(b);
        const expectedUbo = new Set(registeredB.flatMap(entry => [...entry.ubos]));
        const expectedBytes = [...expectedUbo].reduce((sum,buffer) => sum + buffer.size,0);
        assert.ok(expectedBytes > 0,'real Three bindings allocate uniform buffers');
        const checkB = (phase: string) =>
          registeredB.forEach((entry,i) => checkBindings(entry,mapsB,ripplesB,i > 0,phase + ' ' + names[i]));
        const assertOnlyB = () => {
          assert.deepEqual(cache.objects,new Set(registeredB.map(entry => entry.ro)));
          assert.equal([...cache.live].reduce((sum,buffer) => sum + buffer.size,0),expectedBytes);
          assert.equal(cache.live.size,expectedUbo.size);
          for (const buffer of expectedUbo) assert.ok(cache.live.has(buffer));
        };
        checkB('B at mount');
        retire(a);
        assertOnlyB();
        checkB('B after A retirement');

        const c = buildWindow(3850,3850);
        passes.prepare(c);
        const registeredC = registerWindow(c);
        assert.ok(registeredC.every(entry => cache.objects.has(entry.ro)) && cache.objects.size === 8);
        assert.ok(cache.live.size > expectedUbo.size,'cancelled warm-up has private uniform buffers to release');
        retire(c);
        forbiddenMaps = [...mapsA,...groundMaps(c)];
        forbiddenRipples = [ripplesA,ripples(c)];
        assertOnlyB();
        checkB('B after C cancellation');

        for (const [i,entry] of registeredB.entries()) {
          const state = entry.ro.getNodeBuilderState();
          checkShader(t,names[i],{ vertex:state.vertexShader,fragment:state.fragmentShader },smooth ? 5 : 6);
        }
        retire(b);
        owner.dispose();
        assert.equal(cache.objects.size,0);
        assert.equal(cache.live.size,0);
        assert.equal(ledger.used(),0);
        assert.equal(ledger.pending(),0);
        assert.equal(ledger.rows().size,0);
      });
    }
  }
});

test('capture reservation refusal draws analytic water and releases its ledger row', t => {
  const f = environmentFixture(createWorld(48),createGpuLedger(512 * 1024 ** 2),false);
  const sb = createShaderBuilder();
  t.after(() => { f.owner.dispose(); sb.dispose(); });
  const win = f.window();
  const ledger = createGpuLedger(700_000), water = createWave3Water(ledger);
  const scene = f.scene, gpu = sb.renderer;
  const target = f.owner.own(new T.RenderTarget(640,400,{ count:2,type:T.HalfFloatType,depthBuffer:true }));
  target.depthTexture = new T.DepthTexture(640,400,T.FloatType);
  gpu.setRenderTarget(target);
  const camera = configureCamera(new T.PerspectiveCamera());
  const frame: EnvFrame = createEnvFrame(win,createEnvState(),camera);
  win.water.perspective.value = 1;
  scene.add(win.water.mesh);
  const steps = bindWaterSteps(win.water,f.u,win.owner,undefined,false,{
    bridge:f.passes.light,cloud:() => float(1),smooth:() => false,shReady:float(1),
  });
  let step = steps.next();
  while (!step.done) step = steps.next();
  water.mount(win.water,step.value,1);
  let draws = 0;
  gpu.render = object => { assert.equal(object,scene); assert.ok(gpu.opaque && gpu.transparent); draws++; };
  water.render(gpu,scene,frame,target,true);
  assert.equal(draws,1);
  assert.equal((win.water.mesh.material as T.Material).name,'stream-optics');
  assert.ok(ledger.used() < ledger.capBytes);
  water.dispose();
  assert.equal(ledger.used(),0);
});

test('mounted C1 cache redraws when wood starts and stops bending, and reuses calm depth', t => {
  const f = environmentFixture(createWorld(48)), sb = createShaderBuilder();
  t.after(() => { f.owner.dispose(); sb.dispose(); });
  const win = f.window();
  const wood = win.vegetation.group.getObjectByName('boles-shadow');
  const rocks = win.terrain.group.getObjectByName('rocks-shadow');
  assert.ok(wood instanceof T.Mesh && rocks instanceof T.Mesh);
  f.passes.mount(win,1);
  const camera = configureCamera(new T.PerspectiveCamera(44,1.6,.35,900));
  camera.position.set(0,16,85);
  camera.lookAt(0,7,0); camera.updateMatrixWorld();
  const env = createEnvState(), frame = createEnvFrame(win,env,camera);
  const loads = createEmptyLoads(), poses = createEmptyKinetics(), gpu = sb.renderer;
  const draws: string[] = [];
  let serial = 0;
  gpu.clearDepth = () => {};
  gpu.copyTextureToTexture = (from,to) => { draws.push(`${from.name}->${to.name}`); };
  gpu.renderObject = object => { draws.push(`${gpu.getRenderTarget()?.depthTexture?.name}:${object.name}`); };
  const lights = new T.LightsNode();
  gpu.render = (scene,cam) => {
    const draw = gpu.getRenderObjectFunction();
    assert.ok(draw);
    for (const object of [wood,rocks]) {
      assert.ok(cam.layers.test(object.layers));
      draw(object,scene as T.Scene,cam,object.geometry,object.material as T.Material,null,lights,
        null as unknown as Parameters<typeof draw>[7]);
    }
  };
  function c1(wind: number) {
    env.wind = wind;
    Object.assign(frame,{ serial:++serial,epoch:1,width:1920,height:1200,cut:serial === 1,elapsed:serial/60 });
    Object.assign(loads,{ serial });
    Object.assign(poses,{ serial });
    f.passes.begin(frame,loads);
    f.passes.compute(gpu,frame,poses);
    draws.length = 0;
    f.passes.shadows(gpu,frame,() => {});
    f.passes.finish(serial);
    return draws.filter(entry => entry.startsWith('csm-cache-1') || entry.startsWith('csm-1:'));
  }
  const restore = 'csm-cache-1->csm-1', staticRocks = 'csm-cache-1:rocks-shadow';
  const staticWood = 'csm-cache-1:boles-shadow', movingWood = 'csm-1:boles-shadow';
  assert.deepEqual(c1(0),[staticWood,staticRocks,restore]);
  assert.deepEqual(c1(0),[restore]);
  assert.deepEqual(c1(.2),[staticRocks,restore,movingWood]);
  assert.deepEqual(c1(.3),[restore,movingWood]);
  assert.deepEqual(c1(0),[staticWood,staticRocks,restore]);
});

test('one crown rejects 393,351 B and fits exactly at 393,352 B through Three r186', async t => {
  const three = dirname(dirname(createRequire(import.meta.url).resolve('three')));
  async function loadRendererClass(name: string) {
    const module = await import(pathToFileURL(join(three,'src/renderers/common',name + '.js')).href) as {
      default: new (...args: unknown[]) => unknown;
    };
    return module.default;
  }
  const [RenderObjects,Geometries,Attributes] = await Promise.all(
    ['RenderObjects','Geometries','Attributes'].map(loadRendererClass),
  );
  // Supply WebGPU constants and device allocation only. The backend still uses WebGPUAttributeUtils.
  for (const [name,value] of Object.entries({
    GPUBufferUsage: { COPY_SRC:4,COPY_DST:8,INDEX:16,VERTEX:32 },
    GPUTextureUsage: { COPY_SRC:1,COPY_DST:2,TEXTURE_BINDING:4,STORAGE_BINDING:8,RENDER_ATTACHMENT:16 },
  })) {
    if (Reflect.has(globalThis,name)) continue;
    Reflect.set(globalThis,name,value);
    t.after(() => { Reflect.deleteProperty(globalThis,name); });
  }
  const f = environmentFixture(createWorld(48));
  const window = f.window(), camera = configureCamera(new T.PerspectiveCamera());
  camera.position.set(0,0,90);
  camera.updateMatrixWorld();
  const occ = createOccluderTable(1,1);
  const slot = addObject(occ,OBJ_TREE,1,2,3,1,16,3,1,[1,11,3,4]);
  const crownParent = new T.Group();
  const win: EnvWindow = { ...window,occ,vegetation:{ ...window.vegetation,canopy:crownParent,
    trunkObj:Int32Array.of(slot), windAnchor:() => [1,2,3,14] } };
  const frame = createEnvFrame(win,createEnvState(),camera);
  f.scene.add(crownParent);
  t.after(() => f.owner.dispose());

  const exactBytes = 393_352, row = 'env:w3:crowns:1';
  for (const cap of [exactBytes - 1,exactBytes]) {
    const ledger = createGpuLedger(cap), shortfalls: number[] = [];
    ledger.onShortfall((name,bytes) => { assert.equal(name,row); shortfalls.push(bytes); });
    const canopy = createWave3Canopy(ledger,f.passes.light,f.u,() => false);
    const sb = createShaderBuilder();
    const backend = sb.renderer.backend as T.WebGPUBackend & {
      createTexture(texture: T.DataArrayTexture, options: { width: number; height: number; depth: number }): void;
      destroyTexture(texture: T.DataArrayTexture): void;
    };
    const buffers: number[] = [], textures: number[] = [];
    let destroyedBuffers = 0, destroyedTextures = 0;
    const device = Object.assign({},Reflect.get(backend,'device'),{
      createBuffer({size}: GPUBufferDescriptor) {
        buffers.push(size);
        return { size,getMappedRange:() => new ArrayBuffer(size),unmap() {},destroy() { destroyedBuffers++; } };
      },
      createTexture(desc: GPUTextureDescriptor) {
        textures.push(textureDescriptorBytes(desc));
        return { destroy() { destroyedTextures++; } };
      },
    }) as GPUDevice;
    Object.assign(backend,{ device });
    const tap = tapDevice(device,ledger,backend);
    try {
      canopy.mount(win,1);
      canopy.update(frame,true);
      const mesh = crownParent.getObjectByName('crown-impostors');
      if (cap < exactBytes) {
        assert.equal(mesh,undefined);
        assert.deepEqual(shortfalls,[exactBytes]);
        assert.equal(ledger.rows().size,0);
        assert.equal(ledger.used(),0);
        assert.equal(ledger.live(),0);
        assert.deepEqual([buffers.length,textures.length],[0,0]);
        continue;
      }
      assert.ok(mesh instanceof T.Mesh && mesh.geometry instanceof T.InstancedBufferGeometry);
      assert.equal(mesh.geometry.instanceCount,1);
      assert.equal(ledger.rows().get(row),exactBytes);
      const index = mesh.geometry.getIndex();
      assert.ok(index?.array instanceof Uint16Array);
      const shader = buildForward(sb,mesh,f.scene,camera);
      const info = sb.renderer.info;
      const attrs = new Attributes(backend,info);
      const geometries = new Geometries(attrs,info) as { updateForRender(object: unknown): void };
      const nodes = {
        getCacheKey:() => 1, getForRender:() => ({ nodeAttributes:shader.builder.getAttributesArray() }),
        delete() {},
      };
      const renderObjects = new RenderObjects(sb.renderer,nodes,geometries,{ delete() {} },{ deleteForRender() {} },info) as {
        get(...args: unknown[]): unknown;
        dispose(): void;
      };
      try {
        const object = renderObjects.get(mesh,mesh.material,f.scene,camera,{}, { id:1 },null);
        geometries.updateForRender(object);
        const maps = [...new Set(shader.textures)].filter((texture): texture is T.DataArrayTexture =>
          texture instanceof T.DataArrayTexture && ledger.rowOf(texture)?.name === row);
        assert.equal(maps.length,2);
        for (const map of maps) {
          const { width,height,depth } = map.image;
          backend.createTexture(map,{ width,height,depth });
          map.addEventListener('dispose',() => backend.destroyTexture(map));
        }
        assert.ok(index.array instanceof Uint32Array);
        assert.deepEqual(buffers,[48,16,16,16,16,24]);
        assert.deepEqual(textures,[196_608,196_608]);
        assert.deepEqual(shortfalls,[]);
        assert.equal(ledger.used(),exactBytes);
        assert.equal(ledger.live(),exactBytes);
        ledger.submit(1);
        canopy.dispose();
        assert.equal(mesh.parent,null);
        assert.deepEqual([destroyedBuffers,destroyedTextures],[6,2]);
        assert.equal(ledger.pending(),exactBytes);
        ledger.retire(1);
        assert.equal(ledger.rows().size,0);
        assert.equal(ledger.used(),0);
        assert.equal(ledger.live(),0);
        assert.equal(ledger.pending(),0);
      } finally {
        canopy.dispose();
        renderObjects.dispose();
      }
    } finally {
      canopy.dispose();
      tap.dispose();
      sb.dispose();
    }
  }
});

test('ground rebuild after live frame update deduplicates shared and window-local terrain bindings within 16 fragment textures', async t => {
  const f = environmentFixture(createWorld(48)), sb = createShaderBuilder();
  t.after(() => { f.owner.dispose(); sb.dispose(); });
  const win = f.window();
  f.passes.mount(win,1);
  assert.equal(f.passes.setTier(false),true);
  const camera = configureCamera(new T.PerspectiveCamera(44,1.6,.35,900));
  camera.position.set(0,16,85);
  camera.lookAt(0,7,0); camera.updateMatrixWorld();

  const ground = win.terrain.group.getObjectByName('ground');
  const trunks = win.vegetation.group.getObjectByName('trunks');
  assert.ok(ground instanceof T.Mesh && trunks instanceof T.Mesh);

  for (const mesh of [trunks, ground]) {
    const built = buildForward(sb,mesh,f.scene,camera);
    const updateNodes = (built.builder as unknown as { updateNodes?: Array<{ update?(frame: unknown): void }> }).updateNodes ?? [];
    for (const node of updateNodes) node.update?.({ renderer:sb.renderer,scene:f.scene,camera,object:mesh,material:mesh.material });
  }

  const rebuilt = buildForward(sb,ground,f.scene,camera);
  checkShader(t,'ground-post-render-rebuild',{ vertex:rebuilt.vertex,fragment:rebuilt.fragment },6);
  const cache = await fieldRenderCache(t,sb.renderer,f.scene,camera);
  const entry = cache.register(ground);
  const nodeFrame = new T.NodeFrame();
  Object.assign(nodeFrame,{ renderer:sb.renderer,scene:f.scene,camera });
  let resolvedLiveGround = false;
  for (const { bindings } of entry.ro.getBindings()) {
    for (const binding of bindings) {
      const baked = entry.initialTextures.get(binding);
      if (!baked || !binding.textureNode) continue;
      const image = baked.image as { width?: number; height?: number } | undefined;
      if (image?.width === 1 && image?.height === 1) {
        binding.textureNode.update(nodeFrame);
        binding.update?.();
        if (binding.texture === win.terrain.groundTexture) resolvedLiveGround = true;
      }
    }
  }
  assert.equal(resolvedLiveGround,true,'ground binding resolves to live groundTexture after update');
});

test('v2 chimp WGSL separates isEyePart from isOralPart and gates eye roughness without bleeding sclera onto closed lids', async t => {
  const world = createWorld(48), f = environmentFixture(world), sb = createShaderBuilder();
  t.after(() => { f.owner.dispose(); sb.dispose(); });
  const { assets, compression, pump } = await loadCreatureAssets();
  t.after(() => assets.dispose());
  compression.bc = true;
  const male = world.chimps.find(c => c.alive && c.sex === 'male' && c.stage === 'adult')!;
  assert.ok(male);
  world.chimps.splice(0, world.chimps.length, male);
  male.position = [0, 0, 0];
  male.heading = 0;
  male.action = 'forage';
  const creatures = createCreatures({
    scene: f.scene, world, container: stubContainer(), groundHeight: () => 0,
    treeAnchor: () => false, assets, compression,
  }) as ReturnType<typeof createCreatures> & { debug: { lodFade: boolean } };
  t.after(() => creatures.dispose());
  creatures.debug.lodFade = false;
  const deadline = performance.now() + 4000;
  while (!f.scene.getObjectByName('chimps-lod3') && performance.now() < deadline) {
    await new Promise(r => setTimeout(r, 10));
  }
  const look = creatures.gpu!;
  const materials = new Owner();
  const previous = look.rows.clone();
  t.after(() => { materials.dispose(); previous.dispose(); });
  const bridge = { ...f.passes.light, keyVisibility: f.passes.keyVisibilityFast, irradiance: f.passes.irradianceChimp };
  const pool = createSceneChimpMaterials(materials, creatures, look.rows, previous, bridge, look.look, look.xray);
  const packer = createBodyPacker(() => true, () => {});
  const group = f.scene.getObjectByName('creatures')!;
  const camera = configureCamera(new T.PerspectiveCamera(45, 16 / 9, 0.1, 200));
  camera.position.set(0, 0.55, 1.5);
  camera.lookAt(0, 0.45, 0);
  camera.updateMatrixWorld();

  const step = () => {
    creatures.collectSupports({
      dt: 1 / 60, elapsed: 1 / 60, selectedId: male.id, simRate: 1, playbackRate: 1, heroHint: male.id,
      camera, daylight: 1, rain: 0, closeView: true, viewW: 1440, viewH: 800, highlightTroopId: null,
      quality: 'high', layers: { labels: false, social: false, perception: false },
    });
    creatures.update({
      dt: 1 / 60, elapsed: 2 / 60, selectedId: male.id, simRate: 1, playbackRate: 1, heroHint: male.id,
      camera, daylight: 1, rain: 0, closeView: true, viewW: 1440, viewH: 800, highlightTroopId: null,
      quality: 'high', layers: { labels: false, social: false, perception: false },
    });
    bindWave3Actors(group, pool, false, packer);
  };
  step();
  await pump();
  for (let i = 0; i < 6; i++) step();

  const bindings = creatures.heroBindings?.();
  assert.ok(bindings?.albedo && bindings.material, 'v2 detail bindings loaded');
  const mesh = group.children.find(o => creatures.bindingsForMesh?.(o) === bindings) as T.InstancedMesh;
  assert.ok(mesh);

  for (const smooth of [false, true]) {
    assert.ok(f.passes.setTier(smooth));
    mesh.material = pool.get(smooth, mesh).body;
    const shader = buildForward(sb, mesh, f.scene, camera);
    checkShader(t, `v2-eyelid-${smooth}`, shader, smooth ? 5 : 6);
    assert.match(shader.fragment, /\blet isEyePart\s*=\s*partId\s*==\s*3\s*\|\|\s*partId\s*==\s*4\s*;/);
    assert.match(shader.fragment, /\blet isOralPart\s*=\s*partId\s*>=\s*5\s*&&\s*partId\s*<=\s*8\s*;/);
    assert.match(shader.fragment, /\bif\s*\(\s*isOralPart\s*\)/);
    assert.match(shader.fragment, /\belse if\s*\(\s*!\s*isEyePart\s*\)/);
    assert.match(shader.fragment, /\blet matRoughK\s*=\s*select\(\s*0\.45\s*,\s*0\.45\s*\*\s*eye\s*,\s*isEyePart\s*\)\s*;/);
    const oralIdx = shader.fragment.indexOf('if ( isOralPart )') !== -1
      ? shader.fragment.indexOf('if ( isOralPart )')
      : shader.fragment.indexOf('if (isOralPart)');
    const eyeMixIdx = shader.fragment.indexOf('mix( col, eyeCol, eye )') !== -1
      ? shader.fragment.indexOf('mix( col, eyeCol, eye )')
      : shader.fragment.indexOf('mix(col, eyeCol, eye)');
    assert.ok(oralIdx >= 0 && eyeMixIdx > oralIdx, 'oral/eye albedo guard precedes open-eye blend');
  }
});
