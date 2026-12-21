import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { createSharedUniforms, Owner } from '../src/render/env/shared';
import { createGroundMaterial } from '../src/render/env/terrain';
import { vegetationFromTextures } from '../src/render/env/vegetation';
import { createKibaleMaterials, type KibaleMaterialSet } from '../src/render/webgpu/kibale-materials';
import { EnvHistory, surfaceMaterial } from '../src/render/webgpu/tsl-env';
import { createShaderBuilder, stageBindings } from './helpers/wgsl-build';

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
    return shader.fragment;
  }
  return { owner, kit, u, map, build };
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
