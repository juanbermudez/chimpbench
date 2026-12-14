import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SkinnedMesh } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { expandManifest, legacyHeroId, verifyViewBudgets, type AssetManifest } from '../scripts/assets/build.ts';
import { canonical, readJson, runTool, sha256 } from '../scripts/assets/canonical.ts';
import { mapRecipes } from '../scripts/assets/chimp-bakes.ts';
import { faceTargets } from '../scripts/assets/chimp-facs.ts';
import { families, morphHash, referenceMorph, rigHash } from '../scripts/assets/chimp-rig.ts';
import { inspectKtx, webpDimensions } from '../scripts/assets/pack-textures.ts';
import { readGlb } from '../scripts/assets/pack-glb.ts';
import { transcodePixels } from '../scripts/assets/texture-quality.ts';
import { checkTree, verifyTools } from '../scripts/assets/verify.ts';
import { manifestProblem, pickSource } from '../src/render/assets/manager.ts';
import { assetUrls } from '../src/render/assets/urls.generated.ts';
import { B, BONES, FACS_NAMES, PARENT, joint } from '../src/render/creatures/rig.ts';

const manifestFile = 'public/assets/manifest.json';
const manifest = readJson<AssetManifest>(manifestFile);
const entries = expandManifest(manifest);
const byId = new Map(entries.map(entry => [entry.id, entry]));
const data = (id: string) => readFileSync(join('public', byId.get(id)!.file));

// P3 binds these exact IDs. Fallback WebPs are resolved through entry.fallback.
const lodIds = families.flatMap(family => [`chimp/${family.name}/lod0`, `chimp/${family.name}/lod3`]);
const portraitId = 'chimp/portrait-bust';
const mapIds = mapRecipes.map(recipe => `chimp/shared/${recipe.id}`);
const webpIds = ['cw/0', 'cw/1', 'cw/2', 'cw/3', 'cw/4', 'cw/5', 'cw/6', 'cw/7', 'cw/8'];

test('character manifest IDs, maintained legacy identity and all device cold routes', () => {
  assert.equal(manifestProblem(manifest, true), null);
  const char = entries.filter(entry => entry.owner === 'char');
  assert.deepEqual(char.map(entry => entry.id).sort(), [...lodIds, portraitId, legacyHeroId, ...mapIds, ...webpIds].sort());
  assert.equal(byId.get(legacyHeroId)?.sha256, '37b8842443c6f66f16b9471280ce415a51580ebd3d02933c6bb5337431c03d52');
  const manifestBytes = statSync(manifestFile).size;
  assert.ok(manifestBytes <= 20_000);
  const kibale = manifest.entries.filter(entry => entry.owner !== 'char');
  assert.equal(sha256(canonical(kibale)), '8d8845174743a8fa7a5da3fdb4df0de6838e0e8740d338949ad48d190c098068');
  assert.equal(readFileSync(manifestFile, 'utf8'), canonical(manifest) + '\n');
  verifyViewBudgets(entries, manifestBytes);
  for (const entry of char) {
    assert.equal(data(entry.id).length, entry.bytes);
    assert.equal(sha256(data(entry.id)), entry.sha256);
    assert.ok(new URL(assetUrls[entry.id]).pathname.endsWith(`/public/${entry.file}`));
    if (entry.id !== legacyHeroId) assert.ok(entry.file.includes('.' + entry.sha256.slice(0, 16) + '.'));
  }
  const maxHero = Math.max(...lodIds.filter(id => id.endsWith('lod3')).map(id => byId.get(id)!.bytes));
  const cold = char.filter(entry => entry.tier === 1 && entry.kind !== 'image');
  for (const [route, c] of [
    ['KTX2', { bc: true, etc2: false, astc: false }],
    ['WebP', { bc: false, etc2: false, astc: false }],
    ['ASTC-only', { bc: false, etc2: false, astc: true }],
  ] as const) {
    const fetched = cold.map(entry => pickSource(entry, c, id => byId.get(id)));
    const bytes = new Set(fetched.map(entry => entry.id!));
    const total = [...bytes].reduce((sum, id) => sum + byId.get(id)!.bytes, maxHero);
    assert.ok(total <= 2_860_000, `${route}: ${total}`);
    console.log(`Character ${route} cold ${total} B`);
  }
  checkTree('public');
});

interface FamilyExtras {
  format: string; version: number; boneCount: number; rowAbi: number; poseSize: number; rowTexels: number;
  rigHash: string; facs: string[]; lod: number; parts: string[];
  family: { id: number; refMorphHash: string };
  ranges: Record<string, { firstIndex: number; indexCount: number; vertexCount: number }>;
  landmarks: Record<string, number | number[]>;
}

interface FamilyDocument {
  nodes: { name: string; translation?: number[]; extras?: { chimpbench: FamilyExtras } }[];
  skins: { joints: number[] }[];
  meshes: { name: string; extras?: { targetNames: string[] } }[];
}

for (const family of families) test(`${family.name} GLBs decode on Skeleton v2 with ordered morphs and bounded parts`, async () => {
  for (const lod of family.id === 0 ? [0, 3, -1] : [0, 3]) {
    const id = lod === -1 ? portraitId : `chimp/${family.name}/lod${lod}`;
    const file = data(id);
    const document = readGlb(file).json as FamilyDocument;
    const meta = document.nodes[0].extras!.chimpbench;
    assert.deepEqual([meta.format, meta.version, meta.boneCount, meta.rowAbi, meta.poseSize, meta.rowTexels],
      ['chimpbench-chimp-family', 2, 33, 2, 136, 160]);
    assert.equal(meta.family.id, family.id);
    assert.equal(meta.family.refMorphHash, morphHash(referenceMorph(family)));
    assert.equal(meta.rigHash, rigHash);
    assert.deepEqual(meta.facs, [...FACS_NAMES]);
    assert.deepEqual(meta.parts, lod === 3 ? ['body', 'face', 'eye-pair', 'oral', 'groom'] : ['body']);
    assert.equal(meta.lod, Math.max(lod, 0));
    assert.equal(meta.landmarks.eyeRadius, .0124);
    const skin = document.skins[0];
    assert.equal(document.skins.length, 1);
    assert.deepEqual(skin.joints.map(index => document.nodes[index].name), [...BONES]);
    for (const [i, index] of skin.joints.entries()) {
      const parent = PARENT[i];
      const actual = document.nodes[index].translation!;
      const expected = joint(BONES[i]);
      const origin = parent < 0 ? [0, 0, 0] : joint(BONES[parent]);
      assert.ok(actual.every((n, axis) => Math.abs(n + origin[axis] - expected[axis]) <= 1e-6));
    }
    const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(Uint8Array.from(file).buffer, '');
    const items: SkinnedMesh[] = [];
    gltf.scene.traverse(node => { if (node instanceof SkinnedMesh) items.push(node); });
    assert.deepEqual(items.map(item => item.name), meta.parts);
    const seam: Set<string>[] = [];
    let vertices = 0, triangles = 0, morphs = 0;
    for (const mesh of items) {
      const g = mesh.geometry, pos = g.getAttribute('position'), normal = g.getAttribute('normal');
      const part = g.getAttribute('_part'), joints = g.getAttribute('skinIndex'), weights = g.getAttribute('skinWeight');
      const tangent = g.getAttribute('tangent'), uv = g.getAttribute('uv'), index = g.getIndex()!;
      assert.equal(mesh.skeleton.bones.length, 33);
      assert.equal(joints.count, pos.count);
      assert.equal(weights.count, pos.count);
      assert.equal(weights.normalized, true);
      assert.equal(weights.itemSize, 4);
      assert.equal(uv.count, pos.count);
      assert.equal(tangent?.count ?? 0, lod === 3 ? pos.count : 0);
      const ring = new Set<string>();
      const shell = lod === 3 && (mesh.name === 'body' || mesh.name === 'face');
      const positions = new Map<string, number>(), welded: number[] = [];
      const edges = new Map<string, number>();
      for (let v = 0; v < pos.count; v++) {
        if (shell) {
          const key = [pos.getX(v), pos.getY(v), pos.getZ(v)].join(',');
          if (!positions.has(key)) positions.set(key, positions.size);
          welded.push(positions.get(key)!);
        }
        const codes = [0, 1, 2, 3].map(k => joints.getComponent(v, k));
        const bytes = [0, 1, 2, 3].map(k => Math.round(weights.getComponent(v, k) * 255));
        assert.equal(bytes.reduce((a, b) => a + b, 0), 255);
        assert.ok(codes.every((code, k) => code >= 0 && code < 33 && (bytes[k] > 0 || code === 0)));
        assert.ok(uv.getX(v) >= 0 && uv.getX(v) <= 1 && uv.getY(v) >= 0 && uv.getY(v) <= 1);
        if (tangent && mesh.name !== 'groom') {
          const d = tangent.getX(v) * normal.getX(v) + tangent.getY(v) * normal.getY(v) + tangent.getZ(v) * normal.getZ(v);
          assert.ok(Math.abs(d) < .035, `${id}/${mesh.name}/${v} tangent dot ${d}`);
        }
        if (mesh.name === 'face') assert.ok(codes.every((code, k) => bytes[k] === 0 ||
          code === B.head || code === B.neck || code === B.jaw || code === B.brow));
        if (part.getX(v) & 0x200) {
          ring.add([pos.getX(v), pos.getY(v), pos.getZ(v), normal.getX(v), normal.getY(v), normal.getZ(v),
            ...codes, ...bytes].join(','));
          for (const target of g.morphAttributes.position ?? []) assert.deepEqual([target.getX(v), target.getY(v), target.getZ(v)], [0, 0, 0]);
        }
      }
      seam.push(ring);
      assert.ok(index.array.every(value => value < pos.count));
      for (let i = 0; i < index.count; i += 3) {
        const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
        assert.ok(a !== b && a !== c && b !== c, `${id}/${mesh.name} degenerate index`);
        if (shell) {
          const du = uv.getX(b) - uv.getX(a), dv = uv.getY(b) - uv.getY(a);
          assert.ok(Math.abs(du * (uv.getY(c) - uv.getY(a)) - dv * (uv.getX(c) - uv.getX(a))) > 1e-10,
            `${id}/${mesh.name} collapsed UV triangle ${i / 3}`);
          for (const [from, to] of [[a, b], [b, c], [c, a]]) {
            const x = welded[from], y = welded[to];
            const key = [Math.min(x, y), Math.max(x, y)].join('/');
            edges.set(key, (edges.get(key) ?? 0) + 1);
          }
        }
      }
      assert.ok([...edges.values()].every(uses => uses <= 2), `${id}/${mesh.name} non-manifold edge`);
      const names = document.meshes.find(part => part.name === mesh.name)?.extras?.targetNames ?? [];
      assert.deepEqual(names, lod !== 3 ? [] : mesh.name === 'face' ? faceTargets :
        mesh.name === 'oral' ? [FACS_NAMES[21]] : mesh.name === 'body' && family.id === 1 ? ['SWELL_MID', 'SWELL_PEAK'] : []);
      assert.equal((g.morphAttributes.position ?? []).length, names.length);
      for (const target of g.morphAttributes.position ?? []) assert.ok(Array.from({ length: target.count }, (_, i) => Math.hypot(target.getX(i), target.getY(i), target.getZ(i))).some(Boolean));
      if (lod === 0) {
        const { bust, ruff } = meta.ranges;
        assert.equal(bust.firstIndex, 0);
        assert.ok(index.array.slice(0, bust.indexCount).every(i => i < bust.vertexCount));
        assert.ok(ruff.firstIndex < bust.indexCount);
        assert.ok(ruff.firstIndex + ruff.indexCount <= index.count);
      }
      vertices += pos.count;
      triangles += index.count / 3;
      morphs += names.length;
    }
    if (lod === 3) {
      assert.ok(seam[0].size >= 60);
      assert.deepEqual(seam[0], seam[1]);
      assert.ok(vertices - items.at(-1)!.geometry.getAttribute('position').count <= 28_000);
      assert.ok(triangles - items.at(-1)!.geometry.getIndex()!.count / 3 <= 52_000);
      assert.equal(items.at(-1)!.geometry.getAttribute('position').count, family.cards * 8);
      assert.ok(file.length <= 860_000);
    } else if (lod === 0) assert.ok(file.length <= family.lod0Bytes);
    else assert.ok(vertices < 6000);
    console.log(`${id} ${file.length} B ${vertices} vertices ${triangles} triangles ${morphs} morphs`);
  }
});

test('nine character sources and WebPs carry the agreed dimensions and color/data transfer', () => {
  for (const [i, recipe] of mapRecipes.entries()) {
    const primary = byId.get(mapIds[i])!;
    const info = inspectKtx(data(primary.id));
    const format = recipe.format;
    assert.deepEqual([info.width, info.height, info.levels, info.orientation, info.transfer],
      [format.width, format.height, format.mipCount, 'rd', format.colorSpace === 'srgb' ? 2 : 1]);
    assert.equal(primary.meta?.codec, recipe.codec);
    assert.deepEqual(primary.array, recipe.array);
    const fallback = byId.get(webpIds[i])!;
    assert.deepEqual(webpDimensions(data(fallback.id)), recipe.id === 'diffusion' ? [128, 64] : [format.width / 2, format.height / 2]);
    if (recipe.id !== 'face-detail') assert.deepEqual(primary.array, fallback.array);
    if (recipe.id === 'face-detail') assert.equal(primary.fallback, undefined);
    else assert.equal(primary.fallback, fallback.id);
  }
});

test('Basis block transcodes agree between layers of each character array', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'chimpbench-character-formats-'));
  try {
    const { ktx } = verifyTools();
    for (const name of ['bc7', 'etc-rgba', 'astc']) {
      const arrayFormats = new Map<string, number>();
      for (const recipe of mapRecipes) {
        if (!recipe.array) continue;
        const entry = byId.get(`chimp/shared/${recipe.id}`)!;
        const output = join(scratch, `${recipe.id}-${name}.ktx2`);
        runTool(ktx, ['transcode', '--testrun', '--target', name, join('public', entry.file), output]);
        const bytes = readFileSync(output), format = bytes.readUInt32LE(12);
        const info = inspectKtx(bytes);
        assert.equal(info.width, recipe.format.width);
        assert.equal(info.height, recipe.format.height);
        assert.equal(info.levels, recipe.format.mipCount);
        const previous = arrayFormats.get(recipe.array.name);
        if (previous !== undefined) assert.equal(format, previous, `${name} ${recipe.array.name}`);
        arrayFormats.set(recipe.array.name, format);
      }
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('decoded KTX2 groom retains comparable coverage per tile through usable mips', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'chimpbench-character-test-'));
  try {
    const entry = byId.get('chimp/shared/groom')!;
    const pixels = await transcodePixels(join('public', entry.file), join(scratch, 'groom.rgba.ktx2'), verifyTools());
    const coverage = (mip: number, tile: number) => {
      const level = pixels.layer(0, mip), w = 512 >> mip, h = 512 >> mip;
      let count = 0;
      for (let y = (tile >> 1) * h / 4; y < ((tile >> 1) + 1) * h / 4; y++) {
        for (let x = (tile % 2) * w / 2; x < ((tile % 2) + 1) * w / 2; x++) {
          count += Number(level[4 * (y * w + x) + 3] >= 128);
        }
      }
      return count / (w * h / 8);
    };
    for (let tile = 0; tile < 8; tile++) {
      const base = coverage(0, tile);
      assert.ok(base > .12 && base < .65, `groom tile ${tile} alpha ${base}`);
      for (let mip = 1; mip <= 4; mip++) {
        assert.ok(Math.abs(coverage(mip, tile) - base) <= .02, `groom tile ${tile} mip ${mip}`);
      }
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('Basis script and WASM URL entries match the installed three.js transcoder', () => {
  for (const name of ['basis_transcoder.js', 'basis_transcoder.wasm']) {
    const url = new URL(assetUrls[name]);
    assert.ok(url.pathname.endsWith(`/public/basis/${name}`));
    assert.deepEqual(readFileSync(url), readFileSync(new URL(import.meta.resolve(`three/addons/libs/basis/${name}`))));
  }
});
