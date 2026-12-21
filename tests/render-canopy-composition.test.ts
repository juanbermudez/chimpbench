import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { createWorld } from '../src/simulation';
import { createCanopyComposition, treeCrown } from '../src/render/env/canopy-composition';
import { buildFieldRiver } from '../src/render/env/terrain';
import { canopyComposition, prepareCanopy } from '../src/render/env/overview';
import { createSharedUniforms, Owner } from '../src/render/env/shared';
import { textureBytes } from '../src/render/env/gpu-resources';
import { canopyNodes } from '../src/render/webgpu/tsl-overview';

const world = createWorld(48,{ profile:'field' });
const { river } = buildFieldRiver(world);

test('seed 48 preserves tree positions, height, species profile and yaw through crop changes', () => {
  const fig = world.trees.find(t => t.species === 'Ficus mucuso')!;
  const narrow = world.trees.find(t => t.species.startsWith('Uvariopsis'))!;
  const a = treeCrown(world.seed,fig), b = treeCrown(world.seed,narrow);
  assert.deepEqual([a.x,a.z,a.height,a.radius,a.tint,a.layer],
    [fig.position[0],fig.position[2],fig.height,fig.canopy*1.35,0x8dbb62,0]);
  assert.equal(b.layer,2);
  assert.equal(b.radius,Math.max(1.8,narrow.canopy*.8));
  assert.deepEqual(treeCrown(world.seed,{ ...fig, fruit:0 }),{ ...a, tree:{ ...fig, fruit:0 } });
  assert.notEqual(treeCrown(world.seed+1,fig).yaw,a.yaw);
});

function textures(node: T.Node) {
  const maps = new Set<T.Texture>();
  node.traverse(n => {
    if ('value' in n && n.value instanceof T.Texture) maps.add(n.value);
  });
  return maps;
}

test('the moving ring, cap and overview read one absolute field with clearings and exposed stream banks', t => {
  const owner = new Owner(), placeholder = owner.own(new T.Texture());
  const u = createSharedUniforms(placeholder,placeholder);
  prepareCanopy(u,owner,world,river);
  const ring = canopyNodes(u,{ ring:true });
  const { texture, size } = canopyComposition(u)!;
  assert.ok(textures(ring.color).has(texture));
  u.uOrigin.value.set(-720,-248);
  const overview = { hole:{ value:new T.Vector3(-720,-248,1300) }, weight:{ value:.5 }, half:size/2 };
  for (const c of [canopyNodes(u,{ring:true}),canopyNodes(u,{overview}),
    canopyNodes(u,{overview:{...overview,hole:{value:new T.Vector3()}}})]) {
    assert.ok(textures(c.color).has(texture));
    assert.ok(textures(c.normal).has(texture));
  }
  assert.ok(textureBytes(texture) < 2.2e6);
  const { data, width } = texture.image;
  assert.ok(data);
  const cell = (x: number) => Math.floor((x/size + .5)*width);
  let riverCells = 0, openRiver = 0;
  for (const { x, z } of river.points) {
    if (Math.max(Math.abs(x),Math.abs(z)) >= size/2) continue;
    const k = 4*(cell(z)*width+cell(x));
    riverCells++;
    if (data[k+3] > 192 && data[k+1] < 64) openRiver++;
  }
  assert.ok(riverCells > 5000 && openRiver > riverCells*.95);
  for (const span of [500,2000,8000]) {
    let open = 0, dense = 0, cells = 0;
    for (let j = cell(-span/2); j < cell(span/2); j++) for (let i = cell(-span/2); i < cell(span/2); i++) {
      const k = 4 * (j*width+i);
      if (data[k+1] < 38) open++;
      if (data[k+1] > 190) dense++;
      cells++;
    }
    assert.ok(open > cells*.03 && dense > cells*.35 && dense < cells*.85);
    t.diagnostic(JSON.stringify({span, cells, open, dense, openRiver, riverCells, bytes:textureBytes(texture)}));
  }
  let releases = 0;
  texture.addEventListener('dispose',() => releases++);
  owner.dispose();
  assert.equal(releases,1);
  assert.equal(canopyComposition(u),undefined);
});

test('the field varies by seed and leaves the compressed ring procedural without a survey texture', () => {
  const stand = {size:256,seed:48,trees:[]};
  const empty = {points:[],halfWidth:[],width:0};
  const bake = (seed: number) => createCanopyComposition({...stand,seed},empty).texture.image.data;
  assert.deepEqual(bake(48),bake(48));
  assert.notDeepEqual(bake(48),bake(49));
  const noise = new T.Texture(), u = createSharedUniforms(noise,new T.Texture());
  const fallback = canopyNodes(u,{ring:false});
  assert.deepEqual([...textures(fallback.color)],[noise]);
  assert.deepEqual([...textures(fallback.normal)],[noise]);
});
