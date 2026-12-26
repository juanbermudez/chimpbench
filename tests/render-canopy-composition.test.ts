import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { createWorld } from '../src/simulation';
import { createCanopyComposition, requestCrown192, STREAM_DISTANCE_RANGE, treeCrown } from '../src/render/env/canopy-composition';
import { buildFieldRiver } from '../src/render/env/terrain';
import { canopyComposition, prepareCanopy } from '../src/render/env/overview';
import { createSharedUniforms, Owner } from '../src/render/env/shared';
import { textureBytes } from '../src/render/env/gpu-resources';
import { createArtAssetManager, gpuBytesOf } from '../src/render/assets/manager';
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
  // The tall fig and adjacent gap in the seed-48 river crop.
  const fig = world.trees.find(tree => tree.id === 121600)!;
  const crown = 4*(cell(fig.position[2])*width+cell(fig.position[0]));
  assert.ok(data[crown+1] > 190 && Math.abs(data[crown]*40/255-fig.height) < .1);
  assert.ok(data[4*(cell(-1818.75)*width+cell(-168.75))+1] < 38);
  let riverCells = 0, openRiver = 0;
  for (const { x, z } of river.points) {
    if (Math.max(Math.abs(x),Math.abs(z)) >= size/2) continue;
    const k = 4*(cell(z)*width+cell(x));
    riverCells++;
    if (data[k+3] > 192 && data[k+1] < 64) openRiver++;
  }
  assert.ok(riverCells > 5000 && openRiver > riverCells*.95);
  t.diagnostic(JSON.stringify({ openRiver, riverCells, bytes:textureBytes(texture) }));
  for (const span of [500,2000,8000]) {
    let open = 0, dense = 0, cells = 0;
    for (let j = cell(-span/2); j < cell(span/2); j++) for (let i = cell(-span/2); i < cell(span/2); i++) {
      const k = 4 * (j*width+i);
      if (data[k+1] < 38) open++;
      if (data[k+1] > 190) dense++;
      cells++;
    }
    assert.ok(open > cells*.03 && dense > cells*.35 && dense < cells*.85);
    t.diagnostic(JSON.stringify({ span, cells, open, dense }));
  }
  let releases = 0;
  texture.addEventListener('dispose',() => releases++);
  owner.dispose();
  assert.equal(releases,1);
  assert.equal(canopyComposition(u),undefined);
});

test('the channel keeps its sub-texel offset between two coarse cells', () => {
  const x = 1.25, width = 1.8;
  const points = Array.from({length:64},(_,i) => new T.Vector3(x,0,i-32));
  const tangents = points.map(() => new T.Vector3(0,0,1));
  const { texture, size } = createCanopyComposition({size:256, seed:48, trees:[]},
    {points,tangents,halfWidth:[],width});
  const { data, width:side } = texture.image;
  assert.ok(data);
  const k = 4 * (side/2*side + side/2);
  const left = (data[k-2]/255 - .5)*2*STREAM_DISTANCE_RANGE*width;
  const right = (data[k+2]/255 - .5)*2*STREAM_DISTANCE_RANGE*width;
  assert.ok(left > 0 && right < 0);
  const crossing = (left/(left-right) - .5)*size/side;
  assert.ok(Math.abs(crossing-x) < .1);
  texture.dispose();
});

test('the field varies by seed and leaves the compressed ring procedural without a survey texture', () => {
  const stand = {size:256,seed:48,trees:[]};
  const empty = {points:[],tangents:[],halfWidth:[],width:0};
  const bake = (seed: number) => createCanopyComposition({...stand,seed},empty).texture.image.data;
  assert.deepEqual(bake(48),bake(48));
  assert.notDeepEqual(bake(48),bake(49));
  const noise = new T.Texture(), u = createSharedUniforms(noise,new T.Texture());
  const fallback = canopyNodes(u,{ring:false});
  assert.deepEqual([...textures(fallback.color)],[noise]);
  assert.deepEqual([...textures(fallback.normal)],[noise]);
});

test('ASTC-only and uncompressed devices never request crown files', () => {
  const assets = { request() { throw Error('Unsupported crown request'); } };
  for (const astc of [true,false])
    assert.equal(requestCrown192(assets,{bc:false,etc2:false,astc},1)(),null);
});

test('the deferred 192 pair publishes atomically and requires matching mips and metadata', async () => {
  for (const variant of ['bc','etc2','missing mip','bad metadata','failed ND']) {
    const compression = { bc:variant === 'bc', etc2:variant !== 'bc', astc:false };
    const assets = createArtAssetManager({}, {}, compression,null,{ io:{
      now: () => 0,
      async load(file) {
        if (variant === 'failed ND' && file.includes('crown_192_nd')) throw Error('offline');
        return Uint8Array.from(readFileSync(new URL('../public/'+file,import.meta.url))).buffer;
      },
      async decode(kind,bytes,e,space) {
        if (kind === 'bin') return variant === 'bad metadata' ? new ArrayBuffer(1) : bytes;
        const levels = [192,96,48,24].map(width => ({ width, height:width, data:new Uint8Array(width*width*12) }));
        if (variant === 'missing mip' && e.id.endsWith('_nd')) levels.pop();
        const tex = new T.CompressedArrayTexture(levels,192,192,12,
          compression.bc ? T.RGBA_BPTC_Format : T.RGBA_ETC2_EAC_Format);
        tex.colorSpace = space;
        return tex;
      },
      gpuBytes:gpuBytesOf, upload() {}, discard() {},
    } });
    try {
      assets.init('assets/manifest.json');
      const ready = requestCrown192(assets,compression,1);
      assert.equal(ready(),null);
      for (let i=0; i<30 && assets.stats().pending; i++) {
        assets.pump(1);
        await new Promise<void>(resolve => setImmediate(resolve));
        if (assets.stats().pending) assert.equal(ready(),null);
      }
      assert.equal(assets.stats().pending,0);
      const pair = ready();
      if (variant === 'bc' || variant === 'etc2') {
        assert.ok(pair);
        assert.equal(pair.layers[0].id,'ficus-mucuso');
        assert.equal(pair.layers[11].id,'spread');
        assert.equal(assets.stats().residentBytes,1175040);
        assert.equal(ready(),pair);
        assets.release('kibale/crown_192_ac');
        assert.equal(ready(),null);
      } else assert.equal(pair,null);
    } finally {
      assets.dispose();
    }
  }
});
