import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three';
import { createWorld } from '../src/simulation';
import { createCuller } from '../src/render/env/cells';
import type { ContactSurface } from '../src/render/env/env-contract';
import { createOccluderTable } from '../src/render/env/occluders';
import { Owner, biomeEffects, createSharedUniforms } from '../src/render/env/shared';
import { brokenLogGeometry, createRockGeometry, createTerrain, type Terrain } from '../src/render/env/terrain';
import { createVegetation, sweepDescriptor, vegetationFromTextures } from '../src/render/env/vegetation';
import type { Tree, World } from '../src/types';

const fig: Tree = { id: 7, species: 'Ficus mucuso', common: 'fig', position: [12, 0, 4], height: 23, canopy: 5, fruit: 1, maxFruit: 1 };

function patch(full = false) {
  const owner = new Owner(), atlas = owner.own(new T.Texture());
  const u = createSharedUniforms(atlas, atlas, biomeEffects('?biome=all'));
  const kit = vegetationFromTextures(48, u, owner, false, { atlas, leafDetail: atlas, bark: atlas, barkNormal: atlas });
  const occ = createOccluderTable(), culler = owner.own(createCuller());
  const world = full ? createWorld(48) : { trees: [fig], seed: 48, chimps: [] } as unknown as World;
  const mat = owner.own(new T.MeshStandardMaterial());
  const terrain = full ? createTerrain(world, u, owner, occ, culler, { kit: {
    groundMaterial: mat, farMaterial: mat, rockGeometry: owner.own(createRockGeometry(48)), rockMaterial: mat,
    logGeometry: owner.own(brokenLogGeometry(127)), logMaterial: mat,
  } }) : { height: () => 2, riverDistance: () => 0, river: { width: 4 }, trailAt: () => 0 } as unknown as Terrain;
  const vegetation = createVegetation(world, terrain, u, owner, occ, culler, { kit });
  return { owner, kit, occ, culler, vegetation, terrain };
}

test('seed 48 fig has distinct buttresses at hand height and keeps its perch', t => {
  const { owner, vegetation, culler, occ } = patch();
  t.after(() => owner.dispose());
  const perch = new T.Vector3();
  assert.ok(vegetation.branchAnchor(fig.id, 48, perch));
  assert.ok(perch.distanceTo(new T.Vector3(14.081158, 22.325349, -0.222857)) < 1e-5);
  const roots = culler.kinds.find(k => k.name === 'buttresses')!;
  for (const slot of roots.streams.find(s => s.name === 'aObj')!.src) {
    assert.equal(occ.parent[slot], vegetation.trunkObj[0]);
  }

  const bole = culler.kinds.find(k => k.name === 'boles')!;
  const g = bole.colour.geometry, sweep = sweepDescriptor(g)!;
  const data = sweep.texture.image.data as Float32Array;
  const matrix = new T.Matrix4().fromArray(bole.matrices);
  const vertices = Array.from({ length: sweep.stride }, (_, i) =>
    new T.Vector3().fromArray(data, i * 8).applyMatrix4(matrix));
  const ray = new T.Ray(), hit = new T.Vector3(), grip = new T.Vector4();
  const radii = Array.from({ length: 80 }, (_, i) => {
    const angle = i * Math.PI / 40;
    assert.ok(vegetation.trunkAt(fig.id, 3, grip, angle));
    ray.origin.set(grip.x, grip.y, grip.z);
    ray.direction.set(Math.cos(angle), 0, Math.sin(angle));
    const indices = g.index!.array;
    for (let j = 0; j < indices.length; j += 3) {
      if (ray.intersectTriangle(vertices[indices[j]], vertices[indices[j+1]], vertices[indices[j+2]], false, hit)) {
        const radius = ray.origin.distanceTo(hit);
        assert.ok(Math.abs(radius - grip.w) < 0.002);
        return radius;
      }
    }
    assert.fail('grip missed the drawn trunk');
  });
  // Count ridges, not both corners of a single wide facet.
  const peaks = radii.filter((r, i) => r > 0.98 && r > radii.at(i - 4)! && r > radii[(i + 4) % radii.length]
    && r > radii.at(i - 1)! && r > radii[(i + 1) % radii.length]);
  assert.ok(peaks.length >= 3 && peaks.length <= 5, 'three to five main ribs');
  assert.ok(Math.max(...peaks) - Math.min(...peaks) > 0.05, 'unequal projections');
  assert.ok(Math.max(...radii) - Math.min(...radii) > 0.24, 'deep channels between roots');
});

test('clumped and near ferns have rooted, folded blades with different arches and curled tips', t => {
  const { owner, kit, vegetation } = patch();
  t.after(() => owner.dispose());
  const near = vegetation.group.children.find(m => m.name === 'near-understory'
    && (m as T.InstancedMesh).count === 4200) as T.InstancedMesh;
  const arches = [kit.frond, near.geometry].map(g => {
    const uv = g.getAttribute('uv'), p = g.getAttribute('position');
    const spine: T.Vector3[] = [];
    let folds = 0;
    for (let i = 0; i < p.count; i++) {
      if (uv.getX(i) !== 0.25) continue;
      const centre = new T.Vector3().fromBufferAttribute(p, i);
      spine.push(centre);
      const edges = [];
      for (let j = 0; j < p.count; j++) {
        if (i !== j && uv.getY(j) === uv.getY(i)) edges.push(p.getY(j));
      }
      if (edges.length === 2 && centre.y - (edges[0] + edges[1]) / 2 > 0.03) folds++;
    }
    assert.ok(folds >= 2, 'midrib rises above both wings');
    assert.ok(spine[0].y < 0 && spine[0].x === 0 && spine[0].z === 0, 'stem starts below the soil');
    const apex = Math.max(...spine.map(p => p.y)), tip = spine.at(-1)!;
    assert.ok(apex - tip.y > 0.15 && Math.abs(tip.x) > 0.06, 'drooping tip bends off axis');
    return apex;
  });
  assert.ok(Math.abs(arches[0] - arches[1]) > 0.1);
});

test('trunk-2m fig has exposed root toes with supports on the drawn wood', t => {
  const { owner, vegetation, culler, terrain, occ } = patch(true);
  t.after(() => owner.dispose());
  const roots = culler.kinds.find(k => k.name === 'buttresses')!;
  const slots = roots.streams.find(s => s.name === 'aObj')!.src;
  const tree = vegetation.objOfTree(100226);
  const probe = new T.Mesh(roots.colour.geometry, roots.colour.material);
  const ray = new T.Raycaster(new T.Vector3(), new T.Vector3(0, -1, 0));
  const ground = new T.Vector3(), contact = {} as ContactSurface;
  const planted = new Set<number>();
  for (let i = 0; i < roots.total; i++) {
    if (occ.parent[slots[i]] !== tree) continue;
    probe.matrixWorld.fromArray(roots.matrices, i * 16);
    for (const x of [0.46, 0.54, 0.62, 0.74, 0.83, 1]) for (const z of [-0.07, -0.04, 0, 0.04, 0.07]) {
      const origin = ray.ray.origin.set(x, 0, z).applyMatrix4(probe.matrixWorld);
      origin.y += 5;
      const hit = ray.intersectObject(probe, false)[0];
      assert.ok(terrain.surfaceAt!(origin.x, origin.z, ground));
      if (!hit || hit.point.y <= ground.x + 0.002) continue;
      assert.ok(x < 1, 'toe returns below ground');
      assert.ok(terrain.contactSurface(origin.x, origin.z, contact));
      assert.equal(contact.objectId, slots[i]);
      assert.ok(Math.abs(hit.point.y - contact.solidY) <= 0.002);
      assert.ok(contact.ny >= 0.55);
      if (x >= 0.54 && hit.point.y > ground.x + 0.035) planted.add(i);
    }
  }
  assert.ok(planted.size >= 3, 'at least three roots break the soil beyond the trunk');
});

test('a downhill grip on the smaller seed 48 fig follows the exposed lower trunk', t => {
  const { owner, vegetation, culler, terrain } = patch(true);
  t.after(() => owner.dispose());
  const tree = 100060; // Ficus natalensis on the bank.
  const bole = culler.kinds.find(k => k.name === 'boles')!;
  const i = bole.streams.find(s => s.name === 'aObj')!.src.indexOf(vegetation.objOfTree(tree));
  assert.ok(i >= 0);
  const sweep = sweepDescriptor(bole.colour.geometry)!;
  const data = sweep.texture.image.data as Float32Array;
  const start = bole.streams.find(s => s.name === 'aCrown')!.src[i];
  const matrix = new T.Matrix4().fromArray(bole.matrices, i * 16);
  const ground = new T.Vector3(), grip = new T.Vector4();
  let samples = 0;
  for (let j = 0; j < sweep.sides; j++) {
    const a = new T.Vector3().fromArray(data, (start + j) * 8);
    const b = new T.Vector3().fromArray(data, (start + j + sweep.sides + 1) * 8);
    const point = a.lerp(b, 0.6).applyMatrix4(matrix);
    assert.ok(terrain.surfaceAt!(point.x, point.z, ground));
    if (point.y < ground.x) continue;
    const angle = j * 2 * Math.PI / sweep.sides;
    assert.ok(vegetation.trunkAt(tree, point.y, grip, angle));
    const actual = new T.Vector3(grip.x + grip.w * Math.cos(angle), grip.y, grip.z + grip.w * Math.sin(angle));
    assert.ok(actual.distanceTo(point) <= 0.002, `grip error ${actual.distanceTo(point)} m`);
    samples++;
  }
  assert.ok(samples > 0);
});
