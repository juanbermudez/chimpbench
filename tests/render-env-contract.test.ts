import assert from 'node:assert/strict';
import { getHeapStatistics } from 'node:v8';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import * as T from 'three';
import { createWorld } from '../src/simulation';
import { createCuller, sortByCell } from '../src/render/env/cells';
import { createOccluderTable } from '../src/render/env/occluders';
import { Owner, createSharedUniforms, biomeEffects } from '../src/render/env/shared';
import { createRockGeometry, brokenLogGeometry, createTerrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures } from '../src/render/env/vegetation';

import type { ContactSurface, DynamicsQueries, FruitEvents, GroundQueries, KineticSnapshot, LimbInfo, SupportLoads, VineAnchors, WoodQueries } from '../src/render/env/env-contract';
import { MAX_ACTORS, MAX_WAKES, MAX_WATER, MAX_BURSTS, MAX_VINES, MAX_FRUIT_DROPS, EVENT_FLOATS } from '../src/render/env/env-contract';
import { sweepDescriptor, woodRadius } from '../src/render/env/vegetation';
import type { EnvWindow } from '../src/render/env/field-env';
import { createWater } from '../src/render/env/water';
import { GpuInventory, textureBytes } from '../src/render/env/gpu-resources';
import { createEnvUniforms, createEnvPasses, type EnvLedger, type EnvPasses } from '../src/render/webgpu/env-passes';
import { shadowTargetTotalBytes } from '../src/render/webgpu/shadows-csm';
import { gtaoBytes } from '../src/render/webgpu/gtao-compute';
import { shBytes } from '../src/render/webgpu/gi-probes';
import { froxelBytes } from '../src/render/webgpu/froxel-fog';
import { EnvHistory } from '../src/render/webgpu/tsl-env';
import { probeDue } from '../src/render/webgpu/webgpu-sky';

function fixture() {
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
  return { owner, world, u, terrain, vegetation, occ, culler };
}

test('seed 48 source placements are unchanged from 5a8ece89', t => {
  const { owner, vegetation, culler } = fixture();
  t.after(() => owner.dispose());
  const hash = createHash('sha256').update(vegetation.trunkList).update(vegetation.lobes);
  for (const k of culler.kinds) hash.update(k.name).update(k.matrices);
  assert.equal(hash.digest('hex'), '0fa1f124a3cf5c57f89488ec8e6857734b3424e6b1312a203496d1414c6da39a');
});

test('E/1.1 capacities, default wood, explicit biome controls and history clock', () => {
  assert.deepEqual([MAX_ACTORS,MAX_WAKES,MAX_WATER,MAX_BURSTS,MAX_VINES,MAX_FRUIT_DROPS,EVENT_FLOATS],[160,64,32,16,32,64,8]);
  const create: (...args: Parameters<typeof createEnvPasses>) => EnvPasses = createEnvPasses;
  assert.equal(typeof create,'function');
  const poses: KineticSnapshot = {serial:9,count:0,rows:[],wakes:{count:0,data:new Float32Array(64*8)},
    water:{count:0,data:new Float32Array(32*8)},bursts:{count:0,data:new Float32Array(16*8)}};
  const loads: SupportLoads = {serial:poses.serial,count:0,ids:new Int32Array(MAX_ACTORS*4),values:new Float32Array(MAX_ACTORS*8)};
  assert.equal(loads.values.byteLength,5120);
  const tex = new T.Texture(), u = createEnvUniforms(tex,tex,'?other');
  assert.deepEqual(u.uBiome.effects,biomeEffects('?biome=all'));
  assert.equal(createEnvUniforms(tex,tex,'?biome=b2').uBiome.effects.wood,false);
  const history = new EnvHistory(), vp = new T.Matrix4();
  u.uTime.value=5; u.uFeed.value[0].set(1,2,3,4); history.upload(u,vp,true);
  u.uTime.value=6; u.uFeed.value[0].w=8; history.upload(u,vp,false);
  assert.equal(history.data[256+163],5); assert.equal(history.data[256+99],4);
  history.advance(); assert.equal(history.data[256+99],8);
  history.dispose(); tex.dispose();
  const sun = new T.Vector3(1,0,0), moved = new T.Vector3(Math.cos(.02),Math.sin(.02),0);
  assert.equal(probeDue(sun,sun,0,0,1,0,false),false);
  assert.equal(probeDue(sun,moved,0,0,.49,0,false),false);
  assert.equal(probeDue(sun,moved,0,0,.5,0,false),true);
  assert.equal(probeDue(sun,sun,.08,0,.5,0,false),true);
  assert.equal(probeDue(sun,sun,0,0,.1,0,true),false);
  assert.equal(probeDue(sun,sun,0,0,9,0,true),false);
  assert.equal(probeDue(sun,sun,0,0,0,-Infinity,false),true);
  assert.equal(probeDue(sun,moved,0,0,.1,0,true),true);
  assert.equal(probeDue(sun,sun,0,0,.1,0,true,true),true);
});

test('WebGPU inventory counts shared buffers once and reserves full culled capacity', () => {
  const tex = new T.DataTexture(new Uint8Array(8*4*4),8,4);
  tex.generateMipmaps = true;
  assert.equal(textureBytes(tex),4*(32+8+2+1));
  assert.equal(textureBytes(tex,true),128);
  const grid = new T.DataTexture(new Uint16Array(441*441),441,441,T.RedFormat,T.HalfFloatType);
  assert.equal(textureBytes(grid),441*441*2);
  const g = new T.BufferGeometry();
  const data = new T.InterleavedBuffer(new Float32Array(15),5);
  g.setAttribute('position',new T.InterleavedBufferAttribute(data,3,0));
  g.setAttribute('uv',new T.InterleavedBufferAttribute(data,2,3));
  g.setIndex([0,1,2]);
  const shared = new GpuInventory();
  shared.geometry(g); shared.texture(tex);
  assert.equal(shared.bytes,15*4+3*4+172); // r186 widens the Uint16 index.
  const mat = new T.MeshBasicMaterial({map:tex});
  const mesh = new T.InstancedMesh(g,mat,20);
  mesh.setColorAt(0,new T.Color()); mesh.count=0;
  const local = new GpuInventory(shared);
  local.tree(mesh); local.tree(mesh);
  assert.equal(local.bytes,20*(16+3)*4);
  mesh.dispose(); mat.dispose(); tex.dispose(); grid.dispose(); g.dispose();
});

test('compressed preparation reserves before binding and releases abandoned GPU windows', () => {
  const { owner,world,u,terrain,vegetation,occ,culler } = fixture();
  const water = createWater(terrain,u,owner);
  const win: EnvWindow = { owner,occ,culler,terrain,vegetation,water,origin:[0,0] };
  const rows = new Map<string,number>();
  let denyWindow = true;
  const ledger: EnvLedger = {
    reserve(name,bytes,kind) {
      assert.equal(kind,'env');
      if (name.startsWith('env:win:') && denyWindow) return false;
      rows.set(name,bytes);
      return true;
    },
    release(name) { assert.ok(rows.delete(name),name); },
  };
  const bridge = createEnvPasses({scene:new T.Scene(),uniforms:u,world,ledger});
  try {
    const before = water.mesh.material, size = bridge.windowGpuBytes(win);
    const knees = vegetation.group.getObjectByName('knees') as T.Mesh;
    const tex = sweepDescriptor(knees.geometry)!.texture;
    const bytes = textureBytes(tex);
    assert.throws(()=>bridge.prepare(win),/refused env:win:/);
    assert.equal(water.mesh.material,before);
    assert.equal(tex.type,T.FloatType);
    denyWindow=false;
    const partial = bridge.prepareSteps(win);
    assert.equal(partial.next().done,false);
    assert.equal(water.mesh.material,before);
    assert.equal(tex.type,T.FloatType);
    const index = water.mesh.geometry.index!, generation = index.version;
    bridge.prepare(win);
    assert.equal(partial.next().done,true);
    assert.equal(bridge.prepareSteps(win).next().done,true);
    assert.equal(index.version,generation+1);
    const after = water.mesh.material;
    bridge.prepare(win);
    assert.notEqual(after,before);
    assert.equal(water.mesh.material,after);
    assert.equal(textureBytes(tex),bytes/2);
    assert.equal(rows.get('env:win:1'),size);
    assert.equal(bridge.windowGpuBytes(win),size);
    owner.dispose();
    assert.deepEqual([...rows.keys()].sort(),['env:shadow-map','env:shared']);
  } finally {
    owner.dispose();
    bridge.dispose();
  }
  assert.equal(rows.size,0);
});

test('sliced crown registration retains stable cell order and aligned color, transform and caster streams', () => {
  const n=4099, culler=createCuller();
  const g=new T.PlaneGeometry(1,1), material=new T.MeshStandardMaterial();
  const tree=new T.InstancedMesh(g,material,n);
  const x=new Float32Array(n), z=new Float32Array(n), crown=new Float32Array(n*4);
  const matrix=new T.Matrix4(), rgb=new T.Color();
  for (let i=0;i<n;i++) {
    x[i]=i*29%157-78; z[i]=i*53%139-69;
    tree.setMatrixAt(i,matrix.makeTranslation(x[i],i,z[i]));
    tree.setColorAt(i,rgb.setRGB(i/n,1,0));
    crown.set([x[i],i,z[i],2],4*i);
  }
  g.setAttribute('aCrown',new T.InstancedBufferAttribute(crown,4));
  tree.castShadow=true;
  const {order,start}=sortByCell(culler.grid,x,z,n);
  const steps=culler.addSteps(tree,{pad:1.56});
  let step=steps.next(), slices=0;
  while (!step.done) {
    assert.equal(culler.kinds.length,0);
    slices++;
    step=steps.next();
  }
  assert.ok(slices>n/512);
  const kind=step.value;
  assert.equal(culler.kinds.length,1);
  assert.equal(kind.colour,tree);
  assert.equal(kind.total,n);
  assert.deepEqual(kind.start,start);
  assert.ok(kind.shadow);
  const [matrices,colors,centres]=kind.streams;
  assert.equal(centres.shadow,kind.shadow.geometry.getAttribute('aCrown'));
  for (let i=0;i<n;i++) {
    assert.equal(matrices.src[16*i+13],order[i]);
    assert.equal(colors.src[3*i],Math.fround(order[i]/n));
    assert.equal(centres.src[4*i+1],order[i]);
  }
  culler.dispose(); tree.dispose(); material.dispose(); g.dispose();
});

test('all 18 camera fixtures have a locked schema, timing and camera path', () => {
  const dir = 'tests/fixtures/shots/';
  const names = readdirSync(dir).filter(f=>f.endsWith('.json')).sort();
  const ids = 'canopy-low chase close-floor-noon crown-follow field-swap ford-noon hero-orbit night-moon nurse-log overview-8km pair-groom rts-mid rts-wide shafts storm-close stream-overcast-high trunk-2m understory-dawn'.split(' ');
  assert.deepEqual(names,ids.map(id=>id+'.json'));
  for (const file of names) {
    const f = JSON.parse(readFileSync(dir+file,'utf8'));
    assert.equal(f.id+'.json',file);
    assert.equal(f.version,1);
    assert.deepEqual([f.seed,f.dayOfYear,f.dpr,f.verticalFov,f.clockStart,f.warmFrames],[48,271,2,42,20,120]);
    assert.deepEqual(f.css,[1440,900]); assert.deepEqual(f.dt,[1,60]);
    assert.deepEqual(f.nearFar,[.4,9000]);
    assert.equal(f.frames,f.motion==='rain-stop'?4200:600);
    assert.ok(Number.isInteger(f.minute) && f.minute>=0 && f.minute<1440);
    assert.equal(f.profile,['field-swap','overview-8km'].includes(f.id)?'field':'compressed');
    assert.ok(['close','cinematic','rts'].includes(f.view));
    for (const a of [f.eye,f.look]) assert.ok(a.length===3 && a.every(Number.isFinite),file);
    assert.equal(f.frameHeight>0,f.view==='rts');
    assert.deepEqual(f.weatherOrder,['rain','cloud','wind','humidity','wet']);
    assert.ok(f.weather.length===5 && f.weather.every((k:number)=>k>=0 && k<=1));
    assert.ok((f.id==='overview-8km' ? f.pillars==='0' : /^[1-4]+$/.test(f.pillars)) && f.motion.length);
    if (f.id==='pair-groom') {
      assert.deepEqual(f.eye,[2.1,.1,0]); assert.deepEqual(f.look,[0,0,0]);
      assert.deepEqual(f.pair,{roles:['adult-male','adult-female'],z:[-.36,.36],yaw:0,seed:.7,
        clock:123.4,orbitYaw:.28,heroHints:[0,1],minHeightPx:600});
    }
  }
});

test('limb queries match the original anchor, with no dormant offsets or stale dynamics', t => {
  const {world,vegetation:v,owner} = fixture();
  t.after(()=>owner.dispose());
  const plant: WoodQueries & DynamicsQueries = v;
  const top = new T.Vector3(), center = new T.Vector3(), axis = new T.Vector4();
  const limb = {} as LimbInfo;
  let count=0;
  for (const tree of world.trees.slice(0,100)) for (const seed of [-3.6,0,.7,1,13,24]) {
    const found = plant.branchAnchor(tree.id,seed,top,axis,center);
    assert.equal(plant.limbInfo(tree.id,seed,limb),found);
    if (!found) continue;
    count++;
    assert.equal(limb.u,.45+.4*(Math.abs(Math.sin(seed*39.3468+tree.id*11.135)*24634.6345)%1));
    const expected = new T.Vector3(limb.ax,limb.ay,limb.az).lerp(new T.Vector3(limb.bx,limb.by,limb.bz),limb.u);
    assert.ok(expected.distanceTo(center)<1e-10);
    assert.equal(axis.w,woodRadius(limb.radius,limb.u));
    assert.equal(limb.objSlot,v.objOfTree(tree.id));
    assert.ok(limb.lobeRadius>0 && limb.limbIndex>=0);
    assert.equal(plant.branchOffset(tree.id,seed,top,limb.u,true,center),false);
    assert.equal(top.lengthSq()+center.lengthSq(),0);
  }
  assert.ok(count>40);
  assert.equal(plant.limbInfo(-1,NaN,limb),false); assert.equal(limb.objSlot,-1);
  const vines: VineAnchors = {serial:-1,count:-1,ids:new Int32Array(32).fill(-1),ends:new Float32Array(256)};
  const fruit: FruitEvents = {count:-1,data:new Float32Array(512)};
  v.beginDynamics(7,0,0,1,false); v.vineAnchors(vines);
  const slots=vines.ids.slice();
  assert.equal(vines.serial,7);
  assert.equal(vines.count,vines.ids.filter(id=>id>=0).length);
  v.beginDynamics(8,0,0,1,false); v.vineAnchors(vines);
  assert.deepEqual(vines.ids,slots);
  v.beginDynamics(9,0,0,181,false); v.vineAnchors(vines); v.fruitDrops(fruit);
  assert.deepEqual([vines.serial,vines.count,fruit.count],[9,0,0]);
  assert.ok(vines.ids.every(id=>id===-1) && vines.ends.every(n=>n===0));
});

test('sweep source texels, seam normals and sparse caster indices survive a separate window', t => {
  const first = fixture(), second = fixture();
  t.after(()=>{first.owner.dispose();second.owner.dispose();});
  for (const name of ['boles','knees']) {
    const mesh = first.vegetation.group.getObjectByName(name) as T.InstancedMesh;
    const src = sweepDescriptor(mesh.geometry)!;
    assert.notEqual(src.texture,sweepDescriptor((second.vegetation.group.getObjectByName(name) as T.Mesh).geometry)!.texture);
    assert.equal(src.texture.image.width,2048); assert.equal(src.stride,name==='boles'?147:63);
    const data = src.texture.image.data as Float32Array;
    assert.equal(mesh.geometry.attributes.position.array.every(x=>x===0),true);
    for (const suffix of ['','-shadow','-shadow-inner']) {
      const draw=first.vegetation.group.getObjectByName(name+suffix) as T.InstancedMesh;
      assert.equal(sweepDescriptor(draw.geometry),src);
      const index=draw.geometry.index!;
      assert.ok(index.count>0 && index.array.every(k=>k<src.stride));
      if (suffix==='-shadow') assert.equal(index,src.reduced);
    }
    const m = new T.Matrix4(), p = new T.Vector3(), q = new T.Vector3();
    for (let i=0;i<Math.min(40,mesh.count);i++) {
      mesh.getMatrixAt(i,m);
      const offset=mesh.geometry.attributes.aCrown.getX(i);
      for (let ring=0;ring<7;ring++) {
        const k=offset+ring*(src.sides+1), start=k*8, end=(k+src.sides)*8;
        assert.ok(p.fromArray(data,start+4).distanceTo(q.fromArray(data,end+4))<.0001);
        p.fromArray(data,start).applyMatrix4(m); q.fromArray(data,start+8).applyMatrix4(m);
        assert.ok(p.distanceTo(q)>1e-5);
      }
    }
  }
});

test('ground and prop supports against independently raycast drawn triangles, 15 m split', t => {
  const {terrain,owner,culler} = fixture();
  t.after(()=>owner.dispose());
  const ground: GroundQueries = terrain, out = {} as ContactSurface;
  for (const x of [NaN,Infinity,-221,220.01]) {
    assert.equal(ground.contactSurface(x,0,out),false);
    assert.deepEqual(out,{nx:0,ny:1,nz:0,y:0,solidY:0,waterY:-Infinity,objectId:-1,kind:0});
  }
  assert.equal(ground.puddleDepth(0,0),0);
  const ray = new T.Raycaster(new T.Vector3(),new T.Vector3(0,-1,0));
  const mesh = terrain.group.getObjectByName('ground') as T.Mesh;
  const pos = mesh.geometry.attributes.position, index = mesh.geometry.index!;
  const a=new T.Vector3(), b=new T.Vector3(), c=new T.Vector3(), hit=new T.Vector3();
  const normal=new T.Matrix3(), worldN=new T.Vector3();
  const props: T.Mesh[]=[], probes: number[][]=[];
  for (const k of culler.kinds.filter(k=>k.name==='rocks' || k.name==='logs')) {
    for (let i=0;i<k.total;i++) {
      const probe = new T.Mesh(k.colour.geometry,k.colour.material);
      probe.matrixWorld.fromArray(k.matrices,16*i);
      props.push(probe);
      const [x,,z]=probe.matrixWorld.elements.slice(12);
      probes.push([x+.01,z-.005],[x-.08,z+.05]);
    }
  }
  for (let i=0;i<256;i++) {
    probes.push([Math.sin(i*31+.31)*9,Math.cos(i*9+.2)*9]);
    const p = terrain.river.points[Math.floor(i*terrain.river.points.length/256)];
    if (Math.max(Math.abs(p.x),Math.abs(p.z)) < 219) probes.push([p.x+.00003,p.z+.00002]);
  }
  const focus=[0,0];
  const errors=[0,0], samples=[0,0], kinds=[0,0,0,0,0];
  for (const [x,z] of probes) {
    ray.ray.origin.set(x,500,z);
    // Restrict only the floor ray to the indexed square below it. Its actual
    // index order, vertex Y and triangle intersection are independent of the query.
    const base=(Math.floor(z+220)*440+Math.floor(x+220))*6;
    let y=-Infinity;
    for(let j=base;j<base+6;j+=3) {
      a.fromBufferAttribute(pos,index.getX(j)); b.fromBufferAttribute(pos,index.getX(j+1)); c.fromBufferAttribute(pos,index.getX(j+2));
      if (ray.ray.intersectTriangle(a,b,c,false,hit)) y=Math.max(y,hit.y);
    }
    assert.ok(Number.isFinite(y),'ray missed floor '+[x,z,base]);
    const hits=ray.intersectObjects(props,false);
    for (const h of hits) {
      if (!h.face) continue;
      normal.getNormalMatrix(h.object.matrixWorld);
      if (worldN.copy(h.face.normal).applyNormalMatrix(normal).y>=.55) y=Math.max(y,h.point.y);
    }
    assert.ok(ground.contactSurface(x,z,out));
    assert.ok(Math.abs(Math.hypot(out.nx,out.ny,out.nz)-1)<1e-6);
    if (out.kind===4) {
      assert.equal(out.y,terrain.walkable(x,z)); assert.equal(out.ny,1); assert.ok(out.solidY<out.waterY);
    } else assert.equal(out.y,out.solidY);
    if (out.kind>=1 && out.kind<=3) assert.ok(out.objectId>=0 && out.ny>=.55);
    const band=+(Math.hypot(x-focus[0],z-focus[1])>15);
    const err=Math.abs(y-out.solidY)*1000;
    errors[band]=Math.max(errors[band],err);
    samples[band]++; kinds[out.kind]++;
    assert.ok(err<=(band?5:2),'contact '+[x,z,out.kind,y,out.solidY,err]);
  }
  assert.ok(kinds.every(k=>k>0),kinds.join(','));
  t.diagnostic('max mm near/far '+errors.join(' / ')+' n='+samples.join('/')+' kinds='+kinds.join('/'));
});

test('reuses caller storage with a warmed mixed query mean ≤ 0.25 µs', t => {
  const { terrain, owner }=fixture();
  t.after(()=>owner.dispose());
  const out = Object.seal({y:0,nx:0,ny:1,nz:0,kind:0,solidY:0,waterY:0,objectId:-1}) as ContactSurface;
  // Preserve existing Number inputs across the call boundary. Loading values
  // from a TypedArray here would measure V8 boxing both test arguments.
  const pts: number[] = new Array(4096*2).fill(null);
  for(let j=0;j<pts.length;j+=2) {
    const k=j%8===0 ? j/8%Math.floor(terrain.fordStones.length/3) : -1;
    pts[j]=k>=0 ? terrain.fordStones[3*k] : Math.sin(j)*75;
    pts[j+1]=k>=0 ? terrain.fordStones[3*k+1] : Math.cos(j*3.1)*75;
  }
  const count=1<<18;
  function run() {
    let sum=0;
    for (let i=0;i<count;i++) {
      const j=(i&4095)*2;
      terrain.contactSurface(pts[j],pts[j+1],out);
      sum+=out.kind;
    }
    return sum;
  }
  const expected=run();
  const measurements: number[]=[], elapsed: number[]=[], heap: number[]=[];
  // Exclude time descheduled by concurrent test files. Report wall means too.
  run(); getHeapStatistics(); process.threadCpuUsage();
  for(let i=0;i<5;i++){
    const start=performance.now(), cpu=process.threadCpuUsage();
    const before=getHeapStatistics().used_heap_size;
    const sum=run();
    const delta=getHeapStatistics().used_heap_size-before;
    const cost=process.threadCpuUsage(cpu);
    elapsed.push((performance.now()-start)*1000/count);
    measurements.push((cost.user+cost.system)/count);
    if (delta>=0) heap.push(delta);
    assert.equal(sum,expected);
  }
  const mean=measurements.sort((a,b)=>a-b)[2];
  t.diagnostic('median of five warmed '+count+'-query means '+mean.toFixed(5)+' µs CPU, '+
    elapsed.sort((a,b)=>a-b)[2].toFixed(5)+' µs wall, minimum heap delta '+Math.min(...heap)+' B');
  // The V8 statistics call itself allocates a fixed-size result. Even one
  // allocated object per query would consume several MiB in this batch.
  assert.ok(Math.min(...heap)<8192,'heap growth '+heap.join(','));
  assert.ok(mean<=.25,measurements.join(','));
  // Caller storage and scratch vectors are outside the hot functions.
  const source=readFileSync('src/render/env/terrain.ts','utf8');
  const hot=[terrain.contactSurface,terrain.surfaceAt,terrain.walkable,terrain.riverDistance].join('\n')
    +source.slice(source.indexOf('  highest(x: number'));
  assert.doesNotMatch(hot,/\bnew\s+|\.(?:map|slice|filter|clone|subarray)\(/);
});

test('E2 lighting ledger reservations match High/Smooth budgets and release cleanly on retireHigh and dispose', () => {
  const { owner, world, u } = fixture();
  const rows = new Map<string, number>();
  const ledger: EnvLedger = {
    reserve(name, bytes, kind) {
      assert.equal(kind, 'env');
      rows.set(name, bytes);
      return true;
    },
    release(name) { assert.ok(rows.delete(name), name); },
  };
  const bridge = createEnvPasses({ scene: new T.Scene(), uniforms: u, world, ledger });
  try {
    assert.deepEqual([...rows.keys()].sort(), ['env:shadow-map', 'env:shared']);
    assert.equal(rows.get('env:shadow-map'), shadowTargetTotalBytes(true));

    assert.equal(bridge.setTier(false), true);
    assert.equal(rows.get('env:shadow-map'), shadowTargetTotalBytes(false));
    assert.equal(rows.get('env:gtao'), gtaoBytes(false));
    assert.equal(rows.get('env:sh-gi'), shBytes(false));
    assert.equal(rows.get('env:froxel-fog'), froxelBytes(false) / 3);

    bridge.retireHigh();
    assert.deepEqual([...rows.keys()].sort(), ['env:shared']);

    assert.equal(bridge.setTier(true), true);
    assert.equal(rows.get('env:shadow-map'), shadowTargetTotalBytes(true));
    assert.equal(rows.has('env:gtao'), false);
    assert.equal(gtaoBytes(true), 0);
    assert.equal(rows.get('env:sh-gi'), shBytes(true));
    assert.equal(rows.get('env:froxel-fog'), froxelBytes(true) / 3);
  } finally {
    owner.dispose();
    bridge.dispose();
  }
  assert.equal(rows.size, 0);
});
