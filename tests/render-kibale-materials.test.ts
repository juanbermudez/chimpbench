import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { mrt } from 'three/tsl';
import { createSharedUniforms, Owner, patchMaterial, surfaceOptions } from '../src/render/env/shared';
import { brokenLogGeometry, createGroundMaterial, createRockGeometry } from '../src/render/env/terrain';
import { runSteps } from '../src/render/env/field';
import type { EnvWindow } from '../src/render/env/field-env';
import { shadowLobe, vegetationFromTextures } from '../src/render/env/vegetation';
import { createKibaleMaterials, kibaleLeafLayout, type KibaleMaterialSet } from '../src/render/webgpu/kibale-materials';
import { EnvHistory, installSurfaces, surfaceMaterial, surfaceNormals } from '../src/render/webgpu/tsl-env';
import { prepassOutputs, sceneOutputs } from '../src/render/webgpu/webgpu-post';
import { createShaderBuilder, interStage, stageBindings } from './helpers/wgsl-build';

function source() {
  const arrays = new Map<string, { value: T.DataArrayTexture | null }>();
  const leaves = new Map<string, { value: T.Texture | null }>();
  const read = createKibaleMaterials(id => {
    const handle = { value: null };
    arrays.set(id,handle);
    return handle;
  }, id => {
    const handle = { value: null };
    leaves.set(id,handle);
    return handle;
  });
  return { read, arrays, leaves };
}

test('only a complete Kibale pair changes the frame snapshot', () => {
  const { read, arrays, leaves } = source();
  assert.deepEqual([...arrays.keys()], ['kibale/ground_512_ah','kibale/ground_256_nr','kibale/woodstone_512_ah','kibale/woodstone_256_nr']);
  assert.deepEqual([...leaves.keys()], ['kibale/leaf_1k_ac','kibale/leaf_512_nt']);
  const initial = read();
  const ah = arrays.get('kibale/ground_512_ah')!, nr = arrays.get('kibale/ground_256_nr')!;
  ah.value = new T.DataArrayTexture(null,1,1,7);
  nr.value = new T.DataArrayTexture(null,1,1,1);
  assert.equal(read(),initial);
  nr.value = new T.DataArrayTexture(null,1,1,7);
  const ground = read();
  assert.equal(ground.generation,initial.generation + 1);
  assert.equal(ground.ground?.ah,ah.value);
  assert.equal(ground.ground?.nr,nr.value);
  assert.equal(read(),ground);
  ah.value = new T.DataArrayTexture(null,1,1,7);
  const replacement = read();
  assert.equal(replacement.generation,ground.generation + 1);
  assert.notEqual(replacement.ground?.ah,ground.ground?.ah);
  nr.value = null;
  assert.equal(read().ground,undefined);
  assert.equal(read().generation,replacement.generation + 1);
});

function fixture() {
  const owner = new Owner(), history = owner.own(new EnvHistory());
  const map = () => owner.own(new T.DataTexture(new Uint8Array(4),1,1));
  const u = createSharedUniforms(map(),map());
  const kit = vegetationFromTextures(48,u,owner,false,{atlas:map(),leafDetail:map(),bark:map(),barkNormal:map()});
  const builder = owner.own(createShaderBuilder()), scene = new T.Scene(), camera = new T.PerspectiveCamera();
  function build(mesh: T.Mesh, src: T.MeshStandardMaterial, set?: KibaleMaterialSet) {
    const m = surfaceMaterial(mesh,src,u,history,owner,undefined,set);
    const shader = builder.build(mesh,scene,camera,m);
    assert.ok(stageBindings(shader.fragment).textures <= 16);
    assert.ok(interStage(shader.fragment) <= 16);
    return shader.fragment;
  }
  return { owner, kit, u, map, build, builder, scene, camera, history };
}

test('production ground and bark materials sample exactly two arrays with explicit layer and unwrapped gradients', t => {
  const { owner, kit, u, map, build } = fixture();
  t.after(() => owner.dispose());
  const { read, arrays } = source();
  const src = createGroundMaterial(u,owner,{albedo:map(),normal:map(),mean:new T.Vector4()},map());
  const plane = owner.own(new T.PlaneGeometry());
  plane.setAttribute('aGroundAO',new T.BufferAttribute(new Float32Array(4),1));
  const floor = new T.Mesh(plane,src);
  const trunk = new T.InstancedMesh(kit.trunkGeometry,kit.barkMaterial,1);
  trunk.setColorAt(0,new T.Color());
  trunk.geometry.setAttribute('aObj',new T.InstancedBufferAttribute(new Float32Array(1),1));
  trunk.geometry.setAttribute('aBarkUv',new T.InstancedBufferAttribute(new Float32Array([3,0]),2));
  assert.doesNotMatch(build(floor,src,read()),/texture_2d_array/);
  assert.doesNotMatch(build(trunk,kit.barkMaterial,read()),/texture_2d_array/);
  for (const [id,handle] of arrays) {
    handle.value = owner.own(new T.DataArrayTexture(null,1,1,id.includes('ground') ? 7 : 4));
    if (id.endsWith('_ah')) handle.value.colorSpace = T.SRGBColorSpace;
  }
  for (const [shader,layers] of [[build(floor,src,read()),7],[build(trunk,kit.barkMaterial,read()),2]] as const) {
    assert.equal(shader.match(/texture_2d_array<f32>/g)?.length,2);
    for (let i = 0; i < layers; i++) {
      assert.equal(shader.split('\n').filter(s => s.includes('textureSampleGrad(') && s.includes(', '+i+', ')).length,2);
    }
  }
});

test('a one-layer array cannot stand in for either 2D leaf texture', () => {
  const { read, leaves } = source();
  const ac = leaves.get('kibale/leaf_1k_ac')!, nt = leaves.get('kibale/leaf_512_nt')!;
  const empty = read();
  ac.value = new T.DataTexture();
  assert.equal(read(),empty);
  nt.value = new T.DataArrayTexture(null,1,1,1);
  assert.equal(read(),empty);
  nt.value = new T.DataTexture();
  const complete = read();
  assert.deepEqual(complete.leaves,{ ac: ac.value, nt: nt.value });
  assert.equal(read(),complete);
  ac.value = null;
  assert.equal(read().leaves,undefined);
});

test('the UV-less nurse log and rock use their own woodstone layers and recover on a window rebind', t => {
  const { owner, u, map, history, builder, scene, camera } = fixture();
  t.after(() => owner.dispose());
  const group = new T.Group();
  const win = { owner, terrain: { group }, vegetation: { group: new T.Group() } } as EnvWindow;
  for (const log of [true,false]) {
    const src = owner.own(new T.MeshStandardMaterial({vertexColors:log, map:log ? map() : null, normalMap:log ? map() : null}));
    patchMaterial(src,u,{log,stone:!log,moss:.3,wet:1,fade:'wood',cloud:true,forestAO:true});
    const geo = owner.own(log ? brokenLogGeometry(127) : createRockGeometry(48));
    geo.setAttribute('aObj',new T.InstancedBufferAttribute(new Float32Array(1),1));
    const mesh = new T.InstancedMesh(geo,src,1);
    mesh.setColorAt(0,new T.Color());
    group.add(mesh);
  }
  const array = () => owner.own(new T.CompressedArrayTexture([],512,512,4,T.RGBA_BPTC_Format));
  const wood = { ah:array(), nr:array() };
  wood.ah.colorSpace = T.SRGBColorSpace;
  for (const set of [{generation:0},{generation:1,wood},{generation:2}]) {
    runSteps(installSurfaces(win,u,history,undefined,set));
    for (const [i,obj] of group.children.entries()) {
      const mesh = obj as T.InstancedMesh;
      const {fragment,vertex} = builder.build(mesh,scene,camera);
      assert.doesNotMatch(vertex,/\buv\s*:/);
      assert.match(fragment,/discard/);
      const samples = fragment.split('\n').filter(s => s.includes('textureSampleGrad(') && s.includes(', '+(i+2)+', '));
      assert.equal(samples.length,set.wood ? 6 : 0);
    }
  }
});

test('the production plant UVs reach the correct 4 by 2 cell including shared cell edges and cropped sprays', t => {
  const { owner, kit } = fixture();
  t.after(() => owner.dispose());
  const materials = [
    [kit.crownGeometries[0],kit.leafMaterial,0], [kit.crownGeometries[1],kit.leafMaterial,1],
    [owner.own(shadowLobe(0,5,.18)),kit.leafMaterial,0], [owner.own(shadowLobe(1,5,.18)),kit.leafMaterial,1],
    [kit.shrubGeometry,kit.shrubMaterial,2], [kit.frond,kit.plantMaterial,3], [kit.herb,kit.plantMaterial,4],
    [kit.litterGeo,kit.litterMaterial,7], [kit.rootLitterGeo,kit.rootLitterMaterial,7],
  ] as const;
  for (const [geo,material,cell] of materials) {
    const layout = kibaleLeafLayout(geo,surfaceOptions.get(material)!)!;
    assert.equal(layout.cell,cell);
    const uv = geo.getAttribute('uv');
    const bounds = new T.Box2();
    for (let i=0; i<uv.count; i++) {
      const mapped = new T.Vector2(uv.getX(i),uv.getY(i)).multiply(layout.scale).add(layout.offset);
      bounds.expandByPoint(mapped);
    }
    assert.ok(layout.scale.y < 0,'base at the bottom of the top-down file');
    assert.ok(bounds.min.distanceTo(new T.Vector2((cell%4)/4,Math.floor(cell/4)/2)) < 1e-6);
    assert.ok(bounds.max.distanceTo(new T.Vector2((cell%4+1)/4,(Math.floor(cell/4)+1)/2)) < 1e-6);
  }
  assert.equal(kibaleLeafLayout(kit.trunkGeometry,surfaceOptions.get(kit.barkMaterial)!),undefined);
});

test('the leaf pair reaches the understory in color, motion and depth at one cutoff, and crowns keep the painted atlas', t => {
  const { owner, kit, u, history, builder, scene, camera } = fixture();
  t.after(() => owner.dispose());
  const ac = owner.own(new T.DataTexture(null,1024,1024)), nt = owner.own(new T.DataTexture(null,512,512));
  ac.colorSpace = T.SRGBColorSpace;
  const set = { generation: 1, leaves: {ac,nt} };
  for (const [geo,src,shadow] of [
    [kit.crownGeometries[0],kit.leafMaterial,false], [owner.own(shadowLobe(1,5,.18)),kit.leafMaterial,true],
    [kit.frond,kit.plantMaterial,false], [kit.herb,kit.nearMaterial,false], [kit.litterGeo,kit.litterMaterial,false],
  ] as const) {
    const mesh = new T.InstancedMesh(geo,src,1);
    mesh.userData.shadowOnly = shadow;
    if (!shadow) mesh.setColorAt(0,new T.Color());
    geo.setAttribute('aCrown',new T.InstancedBufferAttribute(new Float32Array([0,0,0,1]),4));
    geo.setAttribute('aObj',new T.InstancedBufferAttribute(new Float32Array(1),1));
    geo.setAttribute('aSeed',new T.InstancedBufferAttribute(new Float32Array(4),4));
    const m = surfaceMaterial(mesh,src,u,history,owner,o => mrt({motionDepth:sceneOutputs(o)}),set);
    assert.equal(m.alphaTest,.5);
    // Crown clumps are cut whole by their phase. Everything else keeps the plain cutoff.
    assert.equal(!!m.alphaTestNode,surfaceOptions.get(src)!.wind === 'crown' && surfaceOptions.get(src)!.fade === 'crown');
    const { fragment } = builder.build(mesh,scene,camera,m);
    assert.ok(interStage(fragment) <= 16);
    assert.ok(stageBindings(fragment).textures <= 16);
    assert.match(fragment,/discard/);
    // A crown card carries a whole shoot, which only the painted atlas has.
    const crown = surfaceOptions.get(src)!.wind === 'crown';
    assert.equal(fragment.match(/textureSampleGrad\(/g)?.length ?? 0,crown ? 0 : 2);
    assert.doesNotMatch(fragment,/texture_2d_array/);
    if (shadow) continue;
    assert.match(fragment,/0\.55/);
    const depth = owner.own(new T.MeshBasicNodeMaterial({alphaTest:m.alphaTest,side:m.side}));
    depth.colorNode = m.colorNode;
    depth.positionNode = m.positionNode;
    depth.mrtNode = mrt({motionDepth:prepassOutputs({normalWorld:surfaceNormals.get(m)!,roughness:m.roughnessNode as T.Node<'float'>})});
    const pre = builder.build(mesh,scene,camera,depth).fragment;
    assert.match(pre,/discard/);
    assert.equal(pre.match(/textureSampleGrad\(/g)?.length ?? 0,crown ? 0 : 2);
  }
});
