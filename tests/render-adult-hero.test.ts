import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Mesh, Raycaster, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { adultHeroGeometry } from '../src/render/creatures/body-hero';
import { EYE } from '../src/render/creatures/body';
import { packBody } from '../src/render/webgpu/tsl-chimp';
import { adultHeroParts, heroGeometryFromScene } from '../src/render/creatures/hero-gltf';

const bytes = readFileSync(new URL('../public/models/chimp/male-lod3.6db6770a1d6838ea.glb', import.meta.url));
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
async function adult() {
  return (await loader.parseAsync(new Uint8Array(bytes).buffer, '')).scene;
}

test('the recovered adult resolves all five named meshes, independent of traversal order', async () => {
  const scene = await adult();
  scene.children[0].children.reverse();
  const { parts } = adultHeroParts(scene, bytes.length);
  const triangles = (name: keyof typeof parts) => parts[name].geometry.index!.count / 3;
  assert.deepEqual([triangles('body'), triangles('face'), triangles('eye-pair'), triangles('oral'), triangles('groom')],
    [4662, 4004, 1096, 1056, 1536]);
  assert.equal(parts.groom.geometry.getAttribute('uv1').count, 2048);
  assert.equal(parts.face.morphTargetDictionary?.LID_blink_L, 17);
  assert.equal(parts.oral.morphTargetDictionary?.AU19_tongueProtrude, 0);
  assert.throws(() => heroGeometryFromScene(scene, bytes.length), /single mesh/);
});

test('partial, duplicate, mislabelled or incompatible adults cannot replace the current hero', async () => {
  for (const name of ['body', 'face', 'eye-pair', 'oral', 'groom']) {
    const scene = await adult();
    scene.getObjectByName(name)!.removeFromParent();
    assert.throws(() => adultHeroParts(scene), /parts/);
  }
  const scene = await adult();
  const root = scene.children[0], meta = root.userData.chimpbench;
  const groom = scene.getObjectByName('groom')!;
  groom.name = 'body';
  assert.throws(() => adultHeroParts(scene), /parts/);
  groom.name = 'groom';
  assert.throws(() => adultHeroParts(scene, 860001), /bytes/);
  for (const override of [{ rowAbi: 1 }, { facs: [...meta.facs].reverse() }, { family: { name: 'infant', id: 3 } },
    { lod: 0 }, { quant: { ...meta.quant, scale: NaN } }]) {
    root.userData.chimpbench = { ...meta, ...override };
    assert.throws(() => adultHeroParts(scene));
  }
  root.userData.chimpbench = meta;
  const { parts } = adultHeroParts(scene);
  parts.groom.geometry.deleteAttribute('uv1');
  assert.throws(() => adultHeroParts(scene), /uv1/);
});

test('adult geometry keeps the corneas in the sockets, both blink deltas and the weighted card roots after packing', async () => {
  const scene = await adult(), { parts } = adultHeroParts(scene);
  const { body, groom } = adultHeroGeometry(scene, bytes.length);
  assert.equal(body.index!.count / 3, 10818);
  assert.equal(groom.index!.count / 3, 1536);
  const cache = new WeakMap();
  for (const g of [body, groom]) packBody(g, cache);
  const a = body.attributes;
  const surfaces = new Set<number>();
  let left = 0, right = 0;
  for (let i = 0; i < a.position.count; i++) {
    const part = -a.aRegC.getW(i), x = a.position.getX(i);
    surfaces.add(part);
    if (part === 2 && a.aRegC.getY(i) < -0.002) {
      if (x > 0) left++; else right++;
    }
    if (part === 3) {
      const d = Math.hypot(Math.abs(x) - 0.0265, a.position.getY(i) - 1.1575, a.position.getZ(i) - 0.1115);
      assert.ok(d > 0.0123 && d < 0.0135);
    }
  }
  assert.deepEqual(surfaces, new Set([-0.5, 2, 3, 4, 5, 6, 7, 8]));
  assert.ok(left && right);
  const src = parts.groom.geometry.attributes;
  for (let i = 0; i < 2048; i++) {
    assert.equal(groom.attributes.uv1.getX(i), src.uv1.getX(i));
    assert.equal(groom.attributes.uv1.getY(i), src.uv1.getY(i));
    for (let j = 0; j < 4; j++) {
      assert.equal(groom.attributes.aSkinIndex.getComponent(i, j), src.skinIndex.getComponent(i, j));
      assert.equal(groom.attributes.aSkinWeight.getComponent(i, j), Math.fround(src.skinWeight.getComponent(i, j)));
    }
  }
});

test('the adult lids expose the iris, close over it and taper into the cheek and brow', async () => {
  const { body } = adultHeroGeometry(await adult());
  const mesh = new Mesh(body), { position, aRegC } = body.attributes;
  const [x, y, z] = EYE.c;
  const front = (side: number, dx: number, dy: number) => {
    const ray = new Raycaster(new Vector3(side * (x + dx), y + dy, 0.2), new Vector3(0, 0, -1));
    const hit = ray.intersectObject(mesh)[0];
    return { part: -aRegC.getW(hit.face!.a), depth: hit.point.z - z };
  };
  const bind = position.clone();
  for (const blink of [0, 0.5, 1]) {
    for (let i = 0; i < position.count; i++) {
      if (aRegC.getW(i) !== -2) continue;
      for (let k = 0; k < 3; k++) position.setComponent(i, k, bind.getComponent(i, k) + blink * aRegC.getComponent(i, k));
    }
    for (const side of [-1, 1]) {
      for (const dy of [-0.013, 0.013]) {
        const outer = front(side, 0.014, dy);
        assert.ok(outer.part === 2 && outer.depth < EYE.r, 'outer lids must recede behind the cornea');
      }
      assert.equal(front(side, 0, 0.004).part, blink === 0 ? 3 : 2);
      for (const dx of [-0.006, 0, 0.006]) {
        assert.equal(front(side, dx, -0.001).part, blink === 1 ? 2 : 3);
      }
    }
  }
});

test('adult groom follows the coat and stays short on the scalp', async () => {
  const scene = await adult(), { parts } = adultHeroParts(scene);
  const { body, groom } = adultHeroGeometry(scene);
  const uv = parts.body.geometry.attributes.uv;
  const roots = new Map<string, number>();
  for (let i = 0; i < uv.count; i++) roots.set(`${uv.getX(i)},${uv.getY(i)}`, i);
  const { position, uv1, aRegA } = groom.attributes;
  const d = new Vector3(), root = new Vector3();
  let longest = 0;
  for (let i = 0; i < position.count; i++) {
    const k = roots.get(`${uv1.getX(i)},${uv1.getY(i)}`);
    if (k === undefined) {
      assert.equal(aRegA.getX(i), 1, 'no stray tufts on bare skin');
      continue;
    }
    assert.equal(aRegA.getY(i), body.attributes.aRegC.getY(k), 'card and coat lift together');
    root.fromBufferAttribute(body.attributes.position, k);
    const reach = d.fromBufferAttribute(position, i).distanceTo(root);
    if (root.y > 1.18) longest = Math.max(longest, reach);
    assert.ok(reach < 0.033, 'no long shoulder spikes');
  }
  assert.ok(longest > 0.01 && longest < 0.023, 'short scalp fibres remain above the hairline');
});

test('out-of-range indices, joints or unnormalised weights reject the whole asset', async () => {
  const scene = await adult();
  const { parts } = adultHeroParts(scene);
  const i = parts.oral.geometry.index!, first = i.getX(0);
  i.setX(0, 65535);
  assert.throws(() => adultHeroGeometry(scene), /oral invalid index/);
  i.setX(0, first);
  const a = parts.groom.geometry.attributes, joint = a.skinIndex.getX(0);
  a.skinIndex.setX(0, 33);
  assert.throws(() => adultHeroGeometry(scene), /groom invalid skin/);
  a.skinIndex.setX(0, joint);
  a.skinWeight.setXYZW(0, 0, 0, 0, 0);
  assert.throws(() => adultHeroGeometry(scene), /weight sum/);
});
