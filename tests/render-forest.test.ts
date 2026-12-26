// The scanned forest pack in the WebGPU renderer: which textures are drawn with and when the older set steps in, where
// plants grow, the shapes made in code, and what the shaders declare. The picture itself is judged in the browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import * as T from 'three/webgpu';
import { Owner, createSharedUniforms, patchMaterial } from '../src/render/env/shared';
import type { AssetState } from '../src/render/assets';
import { skipLevels } from '../src/render/assets/manager';
import { FLOOR, readPlants, scatterCell, type FloorTerrain, type FloorVariant } from '../src/render/webgpu/forest-floor';
import { FOREST_TEXTURES, createForestMaterials, fallenTrunk, roundToe, sprayClump } from '../src/render/webgpu/forest-materials';
import type { KibaleMaterialSet } from '../src/render/webgpu/kibale-materials';
import { EnvHistory, surfaceMaterial } from '../src/render/webgpu/tsl-env';
import { createShaderBuilder, interStage, stageBindings } from './helpers/wgsl-build';

const LAYERS = [7, 7, 4, 4, 8, 8];
function pack() {
  const handles = new Map<string, { value: T.DataArrayTexture | null; state: AssetState }>();
  let asked = 0;
  const old: KibaleMaterialSet = { generation: 1, ground: { ah: new T.DataArrayTexture(), nr: new T.DataArrayTexture() } };
  const read = createForestMaterials(id => { const h = { value: null, state: 'loading' as AssetState }; handles.set(id, h); return h; }, () => { asked++; return () => old; });
  const arrive = (id: string) => Object.assign(handles.get(id)!, { value: new T.DataArrayTexture(null, 1, 1, LAYERS[FOREST_TEXTURES.indexOf(id)]), state: 'ready' });
  return { read, handles, arrive, old, asked: () => asked };
}

test('a surface changes to its scan only when colour and data are both in, and keeps one identity after that', () => {
  const { read, handles, arrive, asked } = pack();
  assert.deepEqual([...handles.keys()], FOREST_TEXTURES);
  const empty = read();
  arrive('forest/ground_2k_c');
  assert.equal(read(), empty);
  arrive('forest/ground_1k_nhr');
  const ground = read();
  assert.equal(ground.ground?.scan, true);
  assert.equal(ground.ground!.ah.wrapS, T.RepeatWrapping);
  assert.equal(read(), ground);
  arrive('forest/foliage_2k_c'); arrive('forest/foliage_1k_nta');
  assert.equal(read().leaves?.scan, true);
  assert.equal(read().ground, ground.ground);
  // Another tier's detail is on its way: the surface has nothing to draw with until it lands.
  Object.assign(handles.get('forest/foliage_1k_nta')!, { value: null, state: 'queued' });
  assert.equal(read().leaves, undefined);
  assert.equal(asked(), 0);
});

test('the older set is asked for once a scan cannot be had, and stands in for that surface alone', () => {
  const { read, handles, arrive, old, asked } = pack();
  arrive('forest/wood_2k_c'); arrive('forest/wood_1k_nhr');
  handles.get('forest/ground_2k_c')!.state = 'failed';
  const set = read();
  assert.equal(set.ground, old.ground);
  assert.equal(set.wood?.scan, true);
  read();
  assert.equal(asked(), 1);
});

test('leaving out the largest levels keeps the rest and the stated size', () => {
  const levels = [8, 4, 2].map(side => ({ data: new Uint8Array(side * side), width: side, height: side }));
  const map = new T.CompressedArrayTexture(levels as unknown as T.CompressedTextureMipmap[], 8, 8, 3, T.RGBA_BPTC_Format);
  skipLevels(map, 1);
  assert.deepEqual([map.image.width, map.image.height, map.image.depth, map.mipmaps!.length], [4, 4, 3, 2]);
  skipLevels(map, 9);
  assert.deepEqual([map.image.width, map.mipmaps!.length], [2, 1]);
});

const VARIANTS: FloorVariant[] = Array.from({ length: 6 }, (_, k) => ({ mesh: k, species: k, radius: 0.3, height: 0.4 }));
const STRIDE = 14;
const rows = (d: Float32Array) => Array.from({ length: d.length / STRIDE }, (_, i) => d.subarray(i * STRIDE, (i + 1) * STRIDE));
function land(patch: Partial<FloorTerrain> = {}): FloorTerrain {
  return { height: (x, z) => 5 + 0.05 * x + 0.02 * z, riverDistance: () => 60, trailAt: () => 0, coverAt: () => 0.8, poolDistance: () => 50, river: { width: 3 }, ...patch } as FloorTerrain;
}

test('a cell grows the same plants on every visit, inside its own bounds and on the ground', () => {
  const terrain = land(), a = scatterCell(terrain, 48, 3, -2, VARIANTS, 6);
  assert.deepEqual(a, scatterCell(terrain, 48, 3, -2, VARIANTS, 6));
  assert.notDeepEqual(a, scatterCell(terrain, 49, 3, -2, VARIANTS, 6));
  const plants = rows(a);
  assert.ok(plants.length > 60, `${plants.length} things on 64 square metres`);
  for (const p of plants) {
    assert.ok(p.every(Number.isFinite));
    assert.ok(p[0] >= 3 * FLOOR.cell && p[0] <= 4 * FLOOR.cell && p[2] >= -2 * FLOOR.cell && p[2] <= -FLOOR.cell);
    assert.ok(Math.abs(p[1] - terrain.height(p[0], p[2])) < 0.12);
    assert.ok(Math.abs(Math.hypot(p[4], p[5], p[6], p[7]) - 1) < 1e-5);
  }
});

test('nothing takes root in the river, on a beaten trail, in a pool or on a rock', () => {
  const grown = (patch: Partial<FloorTerrain>) => rows(scatterCell(land(patch), 48, 0, 0, VARIANTS, 6)).filter(p => p[11] < 6).length;
  assert.ok(grown({}) > 20);
  assert.equal(grown({ riverDistance: () => 2 }), 0);
  assert.equal(grown({ trailAt: () => 1 }), 0);
  assert.equal(grown({ poolDistance: () => 0 }), 0);
  assert.equal(grown({ contactSurface: (_x, _z, out) => { out.kind = 2; out.y = 6; out.ny = 1; return true; } }), 0);
});

test('a fallen trunk carries small plants on its top and none on its flanks', () => {
  const on = (ny: number) => rows(scatterCell(land({ contactSurface: (_x, _z, out) => { out.kind = 3; out.y = 9; out.ny = ny; return true; } }), 48, 0, 0, VARIANTS, 6));
  const top = on(1);
  assert.ok(top.length > 20);
  for (const p of top) assert.ok(p[1] < 9 && p[1] > 8.92 && p[11] <= 2, `${p[11]} at ${p[1]}`);
  assert.equal(on(0.5).length, 0);
});

test('every shipped plant loads with three levels, each no heavier than the nearer one', () => {
  const dir = new URL('../public/models/forest/', import.meta.url), name = readdirSync(dir).find(f => f.startsWith('plants.'))!;
  const bytes = readFileSync(new URL(name, dir)), plants = readPlants(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer);
  assert.equal(new Set(plants.map(p => p.row.species)).size, 6);
  for (const { row, geometries } of plants) {
    assert.equal(geometries.length, 3);
    const triangles = geometries.map(g => g.index!.count / 3);
    assert.ok(triangles[2] > 0 && triangles[0] >= triangles[1] && triangles[1] >= triangles[2], `${row.name}: ${triangles}`);
    for (const g of geometries) {
      const count = g.getAttribute('position').count;
      assert.ok((g.index!.array as Uint16Array).every(i => i < count), row.name);
    }
  }
});

test('the shapes made in code are finite, whole and shaded outward', () => {
  for (const [name, g] of [['spray', sprayClump(0, 7)], ['toe', roundToe()], ['trunk', fallenTrunk()]] as const) {
    const position = g.getAttribute('position'), normal = g.getAttribute('normal');
    assert.ok((position.array as Float32Array).every(Number.isFinite), name);
    assert.ok(Array.from(g.index!.array).every(i => i < position.count), name);
    for (let i = 0; i < normal.count; i++) assert.ok(Math.abs(Math.hypot(normal.getX(i), normal.getY(i), normal.getZ(i)) - 1) < 1e-3, `${name} normal ${i}`);
  }
  const g = fallenTrunk(), p = g.getAttribute('position'), n = g.getAttribute('normal');
  let barrel = 0;
  for (let i = 0; i < p.count; i++) {
    const r = Math.hypot(p.getY(i), p.getZ(i));
    assert.ok(Math.abs(p.getX(i)) <= 0.5 + 1e-6);
    // Animals walk on the older, smoother trunk. The bark stays within a hand of it; only the stubs reach out.
    assert.ok(r < 2.1);
    if (r > 0.85 && r < 1.15 && Math.abs(p.getX(i)) < 0.43) { barrel++; assert.ok(n.getY(i) * p.getY(i) + n.getZ(i) * p.getZ(i) > -0.35 * r, `vertex ${i} faces in`); }
  }
  assert.ok(barrel > 600);
});

test('a scanned trunk mixes bark and moss from the two arrays within the device limits', t => {
  const owner = new Owner(), history = owner.own(new EnvHistory()), map = () => owner.own(new T.DataTexture(new Uint8Array(4), 1, 1));
  t.after(() => owner.dispose());
  const u = createSharedUniforms(map(), map()), builder = owner.own(createShaderBuilder());
  const src = owner.own(new T.MeshStandardMaterial({ vertexColors: true, map: map(), normalMap: map() }));
  patchMaterial(src, u, { log: true, moss: 0.55, wet: 1, fade: 'wood', cloud: true, forestAO: true });
  const geometry = owner.own(fallenTrunk());
  geometry.setAttribute('aObj', new T.InstancedBufferAttribute(new Float32Array(1), 1));
  const mesh = new T.InstancedMesh(geometry, src, 1);
  mesh.setColorAt(0, new T.Color());
  const array = () => owner.own(new T.CompressedArrayTexture([], 512, 512, 4, T.RGBA_BPTC_Format));
  const wood = { ah: array(), nr: array(), scan: true };
  const { fragment } = builder.build(mesh, new T.Scene(), new T.PerspectiveCamera(), surfaceMaterial(mesh, src, u, history, owner, undefined, { generation: 1, wood }));
  assert.ok(stageBindings(fragment).textures <= 16 && interStage(fragment) <= 16);
  // Three planes of colour and data for each of the two layers: fissured bark (1) and mossy wood (2).
  for (const layer of [1, 2]) assert.equal(fragment.split('\n').filter(s => s.includes('textureSampleGrad(') && s.includes(`, ${layer}, `)).length, 6);
});
