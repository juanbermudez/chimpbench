import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createCuller, createGrid } from '../src/render/env/cells';
import { POINT, type PoseSnapshot } from '../src/render/env/camera-rules';
import { createOccluderTable } from '../src/render/env/occluders';
import { createOverviewCanopy } from '../src/render/env/overview';
import { Owner, biomeEffects, createSharedUniforms, patchMaterial } from '../src/render/env/shared';
import { createGroundMaterial, createCanopyMaterial, type Terrain } from '../src/render/env/terrain';
import { filterNormals } from '../src/render/env/textures';
import { createVegetation, kneeRings, shadowLobe, shadowRings, vegetationFromTextures, woodRadius } from '../src/render/env/vegetation';
import { createWater } from '../src/render/env/water';
import type { Tree, World } from '../src/types';

function patched(m: THREE.Material) {
  const lib = m instanceof THREE.MeshDepthMaterial ? THREE.ShaderLib.depth : THREE.ShaderLib.standard;
  const shader = { uniforms: {} as Record<string, THREE.IUniform>, defines: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
  Reflect.apply(m.onBeforeCompile, m, [shader, null]);
  return shader;
}
function fixture() {
  const owner = new Owner(), t = owner.own(new THREE.Texture());
  const u = createSharedUniforms(t, t, biomeEffects('?biome=all'));
  const kit = vegetationFromTextures(48,u,owner,false,{ atlas: t, leafDetail: t, bark: t, barkNormal: t });
  const ground = createGroundMaterial(u,owner,{ albedo: t, normal: t, mean: new THREE.Vector4() },t);
  return { owner, t, u, kit, ground };
}

test('the lighter outer shadow casters require a B1 opt-in', () => {
  assert.equal(biomeEffects('').proxies,false);
  assert.equal(biomeEffects('?biome=b4,b7').proxies,false);
  assert.equal(biomeEffects('?biome=b1').proxies,true);
  assert.equal(biomeEffects('?biome=all').proxies,true);
});

test('typed scene settings control shader weights and overview geometry together', () => {
  const owner = new Owner(), t = owner.own(new THREE.Texture());
  const u = createSharedUniforms(t,t,{ transmission: true, contact: true, water: false, pcss: true, specularAA: true, relief: true });
  assert.deepEqual(u.uBiome.value.toArray(),[1,1,0]);
  assert.equal(u.uPcssWeight.value,1);
  assert.equal(u.uSpecularAA.value,1);
  assert.equal(createOverviewCanopy(owner,u,{ value: new THREE.Vector3() },{ value: 1 },false).vertexColors,true);
  owner.dispose();
});

test('undefined overrides inherit URL flags and explicit false still disables them', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,'location');
  const t = new THREE.Texture();
  try {
    Object.defineProperty(globalThis,'location',{ configurable: true, value: { search: '?biome=b2,b4,b7,b9,b10' } });
    const u = createSharedUniforms(t,t,{ transmission: undefined, wood: undefined, contact: false, water: undefined,
      pcss: undefined, specularAA: undefined, relief: true });
    assert.deepEqual(u.uBiome.effects,biomeEffects('?biome=b2,b4,b9,b10,b12'));
    assert.deepEqual(u.uBiome.value.toArray(),[1,0,0]);
    assert.equal(u.uPcssWeight.value,1);
    assert.equal(u.uSpecularAA.value,1);
  } finally {
    if (previous) Object.defineProperty(globalThis,'location',previous);
    else Reflect.deleteProperty(globalThis,'location');
    t.dispose();
  }
});

test('shadow and colour coverage stay fixed to each card as the camera and shadow grid move', () => {
  const { owner,kit } = fixture();
  for (const material of [kit.leafDepth,kit.leafMaterial,kit.shrubMaterial]) {
    const { vertexShader,fragmentShader } = patched(material);
    const phase = vertexShader.slice(vertexShader.indexOf('float cardPhase'),vertexShader.indexOf('vCardPhase = fract(cardPhase);'));
    assert.match(phase,/dot\(normal,/);
    assert.match(phase,/instanceMatrix\[3\]\.xyz/);
    assert.doesNotMatch(phase,/cameraPosition|viewMatrix|uTime|gl_Position/);
    assert.doesNotMatch(fragmentShader,/gl_FragCoord/);
    assert.match(fragmentShader,/float jitter = vCardPhase;/);
  }
  owner.dispose();
});

test('outer lobes conserve estimated projected coverage on two perpendicular cards', () => {
  for (const [cell,cards,coverage] of [[0,5,0.24],[1,5,0.14],[1,4,0.1]]) {
    const geo = shadowLobe(cell,cards,coverage);
    assert.equal(geo.index!.count,12);
    const p = geo.attributes.position, uv = geo.attributes.uv, n = geo.attributes.normal;
    const normal = (i: number) => new THREE.Vector3().fromBufferAttribute(n,i);
    assert.ok(Math.abs(normal(0).dot(normal(4))) < 1e-6);
    for (let i = 0; i < uv.count; i++) {
      assert.ok(uv.getY(i) >= 0.5 && uv.getX(i) >= cell/2 && uv.getX(i) <= (cell+1)/2);
    }
    const width = new THREE.Vector3().fromBufferAttribute(p,0).distanceTo(new THREE.Vector3().fromBufferAttribute(p,1));
    const original = (3*1.31**2+(cards-3)*1.13**2)/cards * (1-(1-coverage)**cards);
    assert.ok(Math.abs(width*width*(1-(1-coverage)**2)-original) < 1e-6);
    geo.dispose();
  }
});

test('ring transitions conserve the light list, tag alignment and independent camera compaction', () => {
  const owner = new Owner(), culler = owner.own(createCuller(createGrid(96,16)));
  const root = new THREE.Group(), geo = owner.own(new THREE.PlaneGeometry());
  const mesh = new THREE.InstancedMesh(geo,owner.own(new THREE.MeshStandardMaterial()),6);
  const tags = new THREE.InstancedBufferAttribute(new Float32Array(24),4);
  const slots = new THREE.InstancedBufferAttribute(new Float32Array(6),1);
  geo.setAttribute('aCrown',tags); geo.setAttribute('aObj',slots);
  [56,-8,8,-56,9,57].forEach((x,i) => {
    mesh.setMatrixAt(i,new THREE.Matrix4().makeTranslation(x,0,1));
    tags.setXYZW(i,x,0,1,-1000-x); slots.setX(i,x+100);
  });
  mesh.castShadow = true;
  root.add(mesh);
  const kind = culler.add(mesh), split = shadowRings(kind,culler,shadowLobe(0,5,0.2),owner);
  const camera = new THREE.OrthographicCamera(-15,15,15,-15,0.1,100);
  const light = new THREE.DirectionalLight();
  light.position.set(0,40,0);
  Object.assign(light.shadow.camera,{left:-80,right:80,top:80,bottom:-80});
  light.shadow.camera.updateProjectionMatrix();
  const update = (x: number, perspective: boolean, refresh = true) => {
    camera.position.set(x,0,20);
    culler.update(camera,light,perspective,20,refresh);
    split.update(camera,perspective);
    const seen = new Set<number>();
    for (const batch of [mesh,split.near,split.far]) {
      const attr = batch.geometry.attributes.aCrown;
      for (let i = 0; i < batch.count; i++) {
        const pos = batch.instanceMatrix.array[i*16+12];
        assert.equal(attr.getX(i),pos);
        assert.equal(attr.getW(i),-1000-pos);
        if (batch === mesh) assert.equal(slots.getX(i),pos+100);
        else { assert.ok(!seen.has(pos)); seen.add(pos); }
      }
    }
    assert.equal(seen.size,kind.countS);
    return [mesh.count,split.near.count,split.far.count];
  };
  assert.deepEqual(update(0,true),[3,3,3]);
  const version = split.far.instanceMatrix.version;
  update(0,true,false);
  assert.equal(split.far.instanceMatrix.version,version);
  assert.deepEqual(update(56,true),[2,2,4]);
  assert.deepEqual(update(0,false),[3,0,6]);
  mesh.userData.keep = 0.5;
  assert.deepEqual(update(0,true),[2,2,2]);
  owner.dispose();
});

test('root fins decay by their own scales and the knee bridges 0.55r to 0.70r', () => {
  const fins = [{ angle: 0, amplitude: 0.3, height: 0.6 },{ angle: Math.PI/2, amplitude: 0.2, height: 0.5 }];
  assert.equal(woodRadius(1,0,0.7,fins,0,0),1.3);
  assert.equal(woodRadius(1,0,0.7,fins,0,Math.PI),1);
  const expected = 1+(0.3*Math.exp(-1)+0.2*Math.exp(-1.2))/16;
  assert.ok(Math.abs(woodRadius(1,0,0.7,fins,0.6,Math.PI/4)-expected)<1e-10);
  const r = kneeRings(new THREE.Vector3(), new THREE.Vector3(2,0,0),new THREE.Vector3(2,3,0),1);
  assert.deepEqual(r.slice(2,5).map(k => k.radius),[0.55,0.625,0.70]);
  assert.ok(r[3].centre.x < 2 && r[3].centre.y > 0);
});

test('actual swept rings agree with trunk and limb contacts, including UV seams and the five-argument perch', () => {
  const { owner, u, kit } = fixture(), culler = owner.own(createCuller());
  const tree: Tree = { id: 7, species: 'Ficus mucuso', common: 'fig', position: [0,0,0], height: 23, canopy: 5, fruit: 1, maxFruit: 1 };
  const climber = { id: 2, alive: true, action: 'climb', targetId: tree.id, position: [0,0.5,-0.4] };
  const world = { trees: [tree], seed: 48, chimps: [climber] } as unknown as World;
  const terrain = { height: () => 2, riverDistance: () => 0, river: { width: 4 }, trailAt: () => 0 } as unknown as Terrain;
  const veg = createVegetation(world,terrain,u,owner,createOccluderTable(),culler,{ kit });
  assert.ok(veg.group.getObjectByName('boles-shadow-inner'));
  const hit = new THREE.Vector4(), centre = new THREE.Vector3(), perch = new THREE.Vector3();
  for (const [name,sides] of [['boles',20],['knees',8]] as const) {
    const batch = culler.kinds.find(k => k.name === name)!;
    const color = patched(batch.colour.material as THREE.Material);
    const depth = patched(batch.shadow!.customDepthMaterial!);
    assert.equal(depth.uniforms.uSweep.value,color.uniforms.uSweep.value);
    const data = (color.uniforms.uSweep.value as THREE.DataTexture).image.data!;
    const offsets = batch.streams.find(s => s.name === 'aCrown')!.src;
    const point = (k: number) => new THREE.Vector3().fromArray(data,k);
    const m = new THREE.Matrix4();
    for (let j = 0; j < batch.total; j++) {
      m.fromArray(batch.matrices,j*16);
      for (let ring = 0; ring < 7; ring++) {
        const start = (offsets[j]+ring*(sides+1))*8;
        assert.ok(point(start+4).distanceTo(point(start+sides*8+4)) < 1e-6);
        centre.copy(point(start)).lerp(point(start+sides*4),0.5).applyMatrix4(m);
        for (let i = 0; i < sides; i++) {
          const k = start+i*8, v = point(k).applyMatrix4(m);
          assert.ok(Math.abs(point(k+4).length()-1) < 1e-5);
          if (name === 'boles') assert.ok(veg.trunkAt(tree.id,v.y,hit,i*2*Math.PI/sides));
          else assert.ok(veg.limbNear(tree.id,centre.x,centre.y,centre.z,hit));
          const actual = v.distanceTo(new THREE.Vector3(hit.x,hit.y,hit.z));
          assert.ok(Math.abs(actual-hit.w)<2e-5, `${name} ${j} ring ${ring}: ${actual} vs ${hit.w}`);
          if (name === 'boles' && ring < 6) {
            // Both face interiors on either side of the diagonal, including the UV seam.
            const next = k+(sides+1)*8;
            for (const corner of [k,next+8]) {
              const sample = point(next).add(point(k+8)).add(point(corner)).multiplyScalar(1/3).applyMatrix4(m);
              veg.trunkAt(tree.id,sample.y,hit,0);
              const dx = sample.x-hit.x, dz = sample.z-hit.z;
              veg.trunkAt(tree.id,sample.y,hit,Math.atan2(dz,dx));
              assert.ok(Math.abs(Math.sqrt(dx*dx+dz*dz)-hit.w)<2e-5,`face ${ring}/${i}`);
            }
          }
        }
      }
    }
  }
  const expected = new THREE.Vector4(), points = new Float64Array(27);
  veg.trunkAt(tree.id,2.35,expected,-Math.PI/2);
  assert.ok(veg.trunkAt(tree.id,2.35,hit));
  assert.deepEqual(hit,expected);
  veg.trunkAt(tree.id,2.35,expected,Math.PI/2);
  points.set([expected.x,expected.y,expected.z+expected.w],POINT.handL);
  const row = { id: 2, hostTree: tree.id, size: 1, ageS: 0, low: false, carried: false, points };
  veg.updateFeeding(world,{ getPosition: () => false, keptProxies: () => ({ serial: 1, count: 1, rows: [row] }) },
    new THREE.Vector3(),0,false);
  assert.ok(veg.trunkAt(tree.id,2.35,hit));
  assert.deepEqual(hit,expected);
  for (let seed = 0; seed < 20; seed++) {
    const axis = new THREE.Vector4();
    assert.ok(veg.branchAnchor(tree.id,seed,perch,axis,centre));
    assert.ok(veg.limbNear(tree.id,centre.x,centre.y,centre.z,hit));
    assert.ok(Math.abs(hit.w-axis.w) < 1e-8);
  }
  owner.dispose();
});

test('the pinned directional chunk gates leaf wrap and transmission with the key comparison and no second lookup', () => {
  const { owner, u, kit, ground } = fixture();
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  assert.equal(THREE.REVISION,'186');
  assert.equal(chunk.match(/getShadow\( directionalShadowMap\[ i \]/g)?.length,1);
  assert.ok(chunk.indexOf('getDirectionalLightInfo(') < chunk.indexOf('directionalLightShadow = directionalLightShadows[ i ]'));
  for (const m of [kit.leafMaterial,kit.shrubMaterial]) {
    const fs = patched(m).fragmentShader;
    assert.equal(fs.match(/getShadow\( directionalShadowMap/g)?.length,1);
    assert.match(fs,/envDirShadow = .*getShadow\( directionalShadowMap/);
    assert.ok(fs.includes('directLight.color *= envDirShadow;'));
    assert.match(fs,/#if UNROLLED_LOOP_INDEX == 0\s+envKeyShadow = envDirShadow;/);
    assert.ok(fs.includes('thin * envKeyShadow * envCs') && fs.includes('glow * envAo'));
    assert.ok(!fs.includes('envGroundShadow'));
  }
  const s = patched(ground);
  assert.equal(s.uniforms.uPcssWeight,u.uPcssWeight);
  assert.match(s.fragmentShader,/envGroundShadow\( directionalShadowMap/);
  assert.match(s.fragmentShader,/0\.00465 .*uCanopyHeight-vEnvWorld.y.*uShadowPitch/);
  assert.ok(s.fragmentShader.includes('vogelDiskSample(j,8,phi)') && s.fragmentShader.includes('smoothstep(reach,reach+0.75'));
  u.uPcssWeight.value = 0;
  assert.equal(patched(ground).fragmentShader,s.fragmentShader);
  owner.dispose();
});

test('thin wood keeps a relative bark tint and fallen sprays stay small and muted', () => {
  const { owner, u, kit } = fixture(), culler = owner.own(createCuller());
  const tree: Tree = { id: 7, species: 'Ficus mucuso', common: 'fig', position: [0,0,0], height: 23, canopy: 5, fruit: 1, maxFruit: 1 };
  const terrain = { height: () => 2, riverDistance: () => 0, river: { width: 4 }, trailAt: () => 0 } as unknown as Terrain;
  const veg = createVegetation({ trees: [tree], seed: 48 } as World,terrain,u,owner,createOccluderTable(),culler,{ kit, sweptWood: false });
  const limbs = culler.kinds.find(k => k.name === 'limbs')!;
  const tints = limbs.streams.find(s => s.name === 'instanceColor')!.src;
  assert.ok(tints.length > 0 && tints.every(c => c > 0.45 && c <= 1));
  assert.equal(kit.lianaMaterial.normalMap,null);
  assert.equal(kit.lianaMaterial.map,kit.barkMaterial.map);
  assert.doesNotMatch(patched(kit.lianaMaterial).vertexShader,/aBarkUv/);
  const litter = veg.group.getObjectByName('near-litter') as THREE.InstancedMesh;
  const m = new THREE.Matrix4(), color = new THREE.Color(), hsl = { h: 0, s: 0, l: 0 };
  for (let i = 0; i < litter.count; i++) {
    litter.getMatrixAt(i,m);
    litter.getColorAt(i,color);
    assert.ok(m.getMaxScaleOnAxis() <= 0.451);
    assert.ok(color.getHSL(hsl,THREE.SRGBColorSpace).s <= 0.401);
  }
  owner.dispose();
});

test('a tilted close camera stamps its subject 10.04 m ahead even with a planted animal near the lens', () => {
  const { owner, u, kit } = fixture(), culler = owner.own(createCuller());
  const world = { trees: [], chimps: [], seed: 48 } as unknown as World;
  const terrain = { height: () => 2, walkable: () => 2, riverDistance: () => 0, river: { width: 4 }, trailAt: () => 0 } as unknown as Terrain;
  const veg = createVegetation(world,terrain,u,owner,createOccluderTable(),culler,{ kit });
  const focus = new THREE.Vector3(-20.03,2.5,49.1), camera = new THREE.PerspectiveCamera();
  camera.position.copy(focus).add(new THREE.Vector3(10.04,4.47,0));
  camera.lookAt(focus);
  assert.ok(camera.getWorldDirection(new THREE.Vector3()).y < -0.4);
  const view = { camera, viewH: 900, on: false };
  const pose = (id: number, pos: THREE.Vector3) => {
    const points = new Float64Array(27);
    points.set([pos.x,2,pos.z],POINT.origin);
    points.set([pos.x-0.12,2.08,pos.z+0.19],POINT.footL);
    return { id, hostTree: -1, size: 1, ageS: 0, low: false, carried: false, points };
  };
  const rows = [pose(1,camera.position),pose(2,focus)];
  const source = { getPosition: () => false, keptProxies: () => ({ serial: 1, count: 2, rows }) };
  veg.update(world,'high',1,true,view);
  veg.updateFeeding(world,source,focus,0,false);
  const rect = u.uContactRect.value, data = kit.contacts.mesh.instanceMatrix.array;
  assert.equal(kit.contacts.mesh.count,1);
  assert.ok(Math.abs(rect.x-focus.x) <= 12/512 && Math.abs(rect.y-focus.z) <= 12/512);
  assert.ok(Math.abs(data[0]+rect.x-rows[1].points[POINT.footL]) < 1e-6);
  assert.ok(Math.abs(data[1]+rect.y-rows[1].points[POINT.footL+2]) < 1e-6);
  veg.update(world,'high',1,false,view);
  veg.updateFeeding(world,source,focus,0,false);
  assert.equal(kit.contacts.mesh.count,0);
  owner.dispose();
});

test('litter, contact and parallax share a snapped patch and the original floor derivatives', () => {
  const { owner,u,ground,kit } = fixture();
  const s = patched(ground), fs = s.fragmentShader;
  assert.ok(fs.includes('leaves = (gLN.a-uLitterMean.a)*fine'));
  assert.match(fs,/float gTrail = .*encroach/);
  assert.match(fs,/float gMud = .*encroach/);
  assert.ok(fs.indexOf('gDx = dFdx(vEnvWorld)') < fs.indexOf('dist < 4.0'));
  assert.equal(fs.match(/tileUv \+=/g)?.length,1);
  assert.ok(fs.includes('(gLN.a-0.5)*0.012') && fs.includes('tileUv, tileDx, tileDy'));
  for (const mat of [kit.litterMaterial,kit.nearMaterial,kit.plantMaterial]) {
    const p = patched(mat);
    assert.equal(p.uniforms.uContactRect,u.uContactRect);
    assert.equal(p.uniforms.uContactStamp,s.uniforms.uContactStamp);
    assert.match(p.vertexShader,/smoothstep\(0.05,\s*0.55,\s*envContact/);
  }
  const litter = patched(kit.litterMaterial);
  assert.ok(litter.vertexShader.includes('smoothstep(0.83,0.97,aSeed.w)'));
  assert.ok(litter.fragmentShader.includes('envContact(vEnvWorld.xz)'));
  owner.dispose();
});

test('variance roughens unresolved detail while preserving thickness, height and rectangular mip tails', () => {
  for (const kind of ['leaf','ground','bark'] as const) {
    const d = new Uint8Array(8*16*4);
    for (let i = 0; i < d.length; i += 4) d.set([i%32 < 8 ? 128 : i%8 ? 180 : 76,128,90,kind === 'ground' ? 63 : 255],i);
    const t = filterNormals(new THREE.DataTexture(d,8,16),kind);
    assert.equal(t.generateMipmaps,false);
    assert.deepEqual(t.mipmaps.map(m => [m.width,m.height]),[[8,16],[4,8],[2,4],[1,2],[1,1]]);
    const mip = t.mipmaps[1] as { data: Uint8Array };
    const c = kind === 'ground' ? 2 : 3;
    assert.equal(mip.data[c],255);
    assert.ok(mip.data[c+4]<255);
    if (kind === 'leaf') assert.equal(mip.data[6],90);
    if (kind === 'ground') assert.equal(mip.data[7],63);
    t.dispose();
  }
});

test('all biome materials fit the fragment sampler budget including IBL, DFG and the PCF key', () => {
  const { u, t, owner, kit, ground } = fixture();
  const terrain = { river: { points: [], lengths: [] }, fordArc: [], fordStones: [], origin: [0,0], waterSlopes: t, rainAtlas: t } as unknown as Terrain;
  const water = createWater(terrain,u,owner).mesh.material as THREE.MeshStandardMaterial;
  const overview = (cap: boolean) => createOverviewCanopy(owner,u,{ value: new THREE.Vector3() },{ value: 0 },cap);
  const log = patchMaterial(new THREE.MeshStandardMaterial({ map: t, normalMap: t }),u,{ log: true, moss: 0.55, cloud: true, forestAO: true });
  const stone = patchMaterial(new THREE.MeshStandardMaterial(),u,{ stone: true, moss: 0.3, cloud: true, forestAO: true });
  const variants = { ground, water, log, stone, compressed: createCanopyMaterial(u,owner), field: createCanopyMaterial(u,owner,true),
    overview: overview(false), cap: overview(true), crowns: kit.leafMaterial, shrubs: kit.shrubMaterial, blades: kit.plantMaterial,
    near: kit.nearMaterial, litter: kit.litterMaterial, bark: kit.barkMaterial, vine: kit.lianaMaterial, fruit: kit.fruitMaterial, fallen: kit.fallenMaterial };
  const samplers = (fs: string) => [...fs.matchAll(/uniform\s+(?:highp\s+)?sampler\w+\s+(\w+)/g)].map(match => match[1]);
  const builtIn = new Set(samplers(THREE.ShaderLib.standard.fragmentShader));
  for (const [name,m] of Object.entries(variants)) {
    const fs = patched(m).fragmentShader;
    // Conservative upper bound. Include even unused custom declarations,
    // plus Three's standard chunks for this scene's one shadow and IBL.
    const names = new Set(samplers(fs).filter(id => !builtIn.has(id)));
    const units = names.size + 3 + Number(!!m.map) + Number(!!m.normalMap);
    assert.ok(units <= 12,`${name} uses ${units}/16`);
    assert.equal(names.has('uContactStamp'),name === 'ground' || name === 'litter');
    if (name === 'ground') assert.equal(units,10);
  }
  for (const m of [kit.barkDepth,kit.leafDepth]) assert.ok(!patched(m).fragmentShader.includes('uContactStamp'));
  assert.doesNotMatch((kit.contacts.mesh.material as THREE.ShaderMaterial).fragmentShader,/sampler/);
  owner.dispose();
});

// Optional real link audit with the same external Playwright install as perf-probe.
// MGOGO_BIOME_WEBGL=1 pnpm exec tsx --test tests/render-biome-b.test.ts
if (process.env.MGOGO_BIOME_WEBGL === '1') test('warmed close, RTS and field programs link within 12 fragment units', async () => {
  const helper = '../scripts/lib/playwright.mjs';
  const [{ chromium }, { build }] = await Promise.all([import(helper),import('vite')]);
  const result = await build({ configFile: false, envFile: false, logLevel: 'error', build: {
    write: false, minify: false, lib: { entry: 'src/render/env/harness.ts', formats: ['iife'], name: 'Env' },
  } });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const code = bundle.output[0].code;
  const browser = await chromium.launch({ headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--use-angle=metal','--enable-gpu','--ignore-gpu-blocklist'] });
  try {
    // Expected crown shadow proxies per URL: an absent biome query takes the scene's full default set (src/scene.ts),
    // an explicit query only what it names (b1 and all include proxies).
    const cases: [string, boolean][] = [['view=close&advance=2&biome=all',true],['view=rts&biome=all',true],
      ['view=rts&profile=field&biome=all',true],['view=rts',true],['view=rts&biome=b1',true],['view=rts&biome=none',false]];
    for (const [params, expectProxies] of cases) {
      const page = await browser.newPage({ viewport: { width: 760, height: 475 } });
      await page.route('http://biome.test/**', (route: { fulfill(options: object): Promise<void> }) =>
        route.fulfill({ contentType: 'text/html', body: '<div id="view" style="position:absolute;inset:0"></div><div id="hud"></div>' }));
      await page.goto('http://biome.test/?quality=high&auto=0&pause=1&hour=13&seed=48&'+params);
      await page.addScriptTag({ content: code });
      await page.waitForFunction('window.__scene?.getDiagnostics().triangles > 0');
      const audit = await page.evaluate((point: typeof POINT) => {
        type Handle = {
          renderer: THREE.WebGLRenderer; scene: THREE.Scene; uniforms: ReturnType<typeof createSharedUniforms>;
          rig: { camera: THREE.Camera; target: THREE.Vector3; subjectIds: number[] };
          creatures: { keptProxies(): PoseSnapshot }; terrain: Terrain;
        };
        const h = (document.querySelector('canvas') as HTMLCanvasElement & { __env: Handle }).__env;
        const gl = h.renderer.getContext() as WebGL2RenderingContext;
        const types: number[] = [gl.SAMPLER_2D, gl.SAMPLER_CUBE, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_CUBE_SHADOW,
          gl.SAMPLER_2D_ARRAY, gl.SAMPLER_2D_ARRAY_SHADOW, gl.SAMPLER_3D, gl.INT_SAMPLER_2D, gl.UNSIGNED_INT_SAMPLER_2D];
        let max = 0, programs = 0;
        for (const entry of h.renderer.info.programs ?? []) {
          const { program, fragmentShader } = entry as unknown as { program: WebGLProgram; fragmentShader: WebGLShader };
          if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'link failure');
          const source = gl.getShaderSource(fragmentShader)!;
          let count = 0;
          for (let j = 0; j < gl.getProgramParameter(program,gl.ACTIVE_UNIFORMS); j++) {
            const u = gl.getActiveUniform(program,j)!;
            if (types.includes(u.type) && new RegExp('\\b'+u.name.split('[')[0]+'\\b').test(source)) count += u.size;
          }
          max = Math.max(max,count);
          programs++;
        }
        const rect = h.uniforms.uContactRect.value, target = h.rig.target, camera = h.rig.camera.position;
        const orbit = Math.sqrt((target.x-camera.x)**2 + (target.z-camera.z)**2);
        const offset = Math.max(Math.abs(target.x-rect.x),Math.abs(target.z-rect.y));
        let print = 0;
        if (rect.w) {
          const poses = h.creatures.keptProxies();
          const subject = poses.rows.slice(0,poses.count).find(row => row.id === h.rig.subjectIds[0]);
          if (!subject) throw new Error('Missing followed pose');
          const previous = h.renderer.getRenderTarget();
          const rt = h.uniforms.uContactStamp.value.renderTarget as THREE.WebGLRenderTarget;
          const rgba = new Uint8Array(4);
          h.renderer.setRenderTarget(rt);
          for (const k of [point.handL,point.handR,point.footL,point.footR,point.hips]) {
            const p = subject.points, x = p[k], z = p[k+2];
            const gap = (p[k+1]-h.terrain.walkable(x,z))/subject.size;
            const ix = Math.floor(((x-rect.x)*rect.z+0.5)*rt.width);
            const iz = Math.floor(((z-rect.y)*rect.z+0.5)*rt.height);
            if (gap < -0.04 || gap > 0.205 || ix < 0 || iz < 0 || ix >= rt.width || iz >= rt.height) continue;
            gl.readPixels(ix,iz,1,1,gl.RGBA,gl.UNSIGNED_BYTE,rgba);
            print = Math.max(print,rgba[0]);
          }
          h.renderer.setRenderTarget(previous);
        }
        const proxies = !!h.scene.getObjectByName('crowns-0-shadow-inner');
        return { max, programs, stamp: rect.w, orbit, offset, print, proxies, pitch: h.uniforms.uShadowPitch.value, error: gl.getError() };
      },POINT);
      console.log(params,audit);
      assert.ok(audit.programs > 0 && audit.max > 0 && audit.max <= 12);
      assert.equal(audit.error,0);
      assert.ok(audit.pitch > 0);
      assert.equal(audit.stamp,Number(params.startsWith('view=close')));
      if (params.startsWith('view=close')) {
        assert.ok(audit.orbit > 6.4 && audit.offset <= 12/512);
        assert.ok(audit.print > 0,'no stamp at the followed animal');
      }
      assert.equal(audit.proxies,expectProxies,params);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
