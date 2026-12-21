import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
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
