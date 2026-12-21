import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three';
import { createCuller } from '../src/render/env/cells';
import { createOccluderTable } from '../src/render/env/occluders';
import { Owner, biomeEffects, createSharedUniforms } from '../src/render/env/shared';
import type { Terrain } from '../src/render/env/terrain';
import { createVegetation, sweepDescriptor, vegetationFromTextures } from '../src/render/env/vegetation';
import type { Tree, World } from '../src/types';

const fig: Tree = { id: 7, species: 'Ficus mucuso', common: 'fig', position: [12, 0, 4], height: 23, canopy: 5, fruit: 1, maxFruit: 1 };

function patch(tree = fig) {
  const owner = new Owner(), atlas = owner.own(new T.Texture());
  const u = createSharedUniforms(atlas, atlas, biomeEffects('?biome=all'));
  const kit = vegetationFromTextures(48, u, owner, false, { atlas, leafDetail: atlas, bark: atlas, barkNormal: atlas });
  const occ = createOccluderTable(), culler = owner.own(createCuller());
  const world = { trees: [tree], seed: 48, chimps: [] } as unknown as World;
  const terrain = { height: () => 2, riverDistance: () => 0, river: { width: 4 }, trailAt: () => 0 } as unknown as Terrain;
  const vegetation = createVegetation(world, terrain, u, owner, occ, culler, { kit });
  return { owner, kit, occ, culler, vegetation };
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
