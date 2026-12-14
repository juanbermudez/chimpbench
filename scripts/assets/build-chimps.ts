import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMode, expandManifest, legacyHeroId, publish, verifyFragments, type AssetManifest, type PackFragment } from './build.ts';
import { canonical, directRun, invariant, option, readJson, sha256 } from './canonical.ts';
import { bakeMaps } from './chimp-bakes.ts';
import { combine, eyes, groom, landmarks, lod0Ranges, makeSurface, oral, shell, type Part } from './chimp-geometry.ts';
import { packFamily } from './chimp-glb.ts';
import { families, referenceMorph, referenceVertex } from './chimp-rig.ts';
import { tangents } from './chimp-uv.ts';
import { meshoptEncoder } from './pack-glb.ts';
import { checkTree, defaultCache, toolchainHash, verifyTools, walkFiles, type Tools } from './verify.ts';

const paths = ['models/chimp', 'textures/chimp'];
const rootManifest = 'public/assets/manifest.json';
const tableFile = 'src/render/assets/urls.generated.ts';
const basisNames = ['basis_transcoder.js', 'basis_transcoder.wasm'];

export async function buildChimps(_input: string, _cache: string, scratch: string, tools: Tools, _check: boolean): Promise<PackFragment> {
  const source = await makeSurface();
  const encode = meshoptEncoder(tools, scratch);
  const assets: PackFragment['assets'] = [];
  for (const family of families) {
    const morph = referenceMorph(family);
    const points = landmarks(source.field, family);
    const [body, face] = shell(source, family, 3);
    const [lowBody, lowFace] = shell(source, family, 0);
    const lod3: Part[] = [];
    for (const part of [body, face, eyes(3), oral(family, points, 3)]) {
      lod3.push({ name: part.name, ...await tangents(part.vertices, part.indices) });
    }
    lod3.push(groom(body, face, family.cards));
    const { mesh, bust, ranges } = lod0Ranges(combine([lowBody, lowFace, eyes(0), oral(family, points, 0)]));
    const referenceSpace = (parts: Part[]) => parts.map(part => ({
      ...part, vertices: part.vertices.map(vertex => referenceVertex(vertex, morph)),
    }));
    assets.push(await packFamily(family, morph, 3, referenceSpace(lod3), points, {}, encode));
    assets.push(await packFamily(family, morph, 0, referenceSpace([mesh]), points, ranges, encode));
    if (family.id === 0) assets.push(await packFamily(family, morph, 0, referenceSpace([bust]), points,
      { bust: { firstIndex: 0, indexCount: bust.indices.length, vertexCount: bust.vertices.length } }, encode, true));
  }
  assets.push(...await bakeMaps(tools, scratch));
  const scripts = ['build-chimps', 'chimp-bakes', 'chimp-detail', 'chimp-facs', 'chimp-geometry', 'chimp-glb', 'chimp-rig', 'chimp-uv'];
  const recipeHash = sha256(canonical(scripts.map(script => sha256(readFileSync(new URL(`${script}.ts`, import.meta.url))))));
  const fragment: PackFragment = { id: 'chimp', schemaVersion: 1, recipeHash, toolchainHash, assets,
    directories: paths, views: [], sources: [] };
  verifyFragments([fragment]);
  return fragment;
}

function stageFile(path: string, root: string) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(path, target);
}

function addBasisUrls(table: string) {
  invariant(table.endsWith('};\n'), 'Unexpected generated URL table');
  const basis = basisNames.map(name =>
    `  '${name}': new URL('../../../public/basis/${name}', import.meta.url).href,\n`).join('');
  return Buffer.from(table.slice(0, -3) + basis + '};\n');
}

function compareProduct(path: string, expected: Buffer) {
  const current = existsSync(path) ? readFileSync(path) : undefined;
  if (current?.equals(expected)) return true;
  let first = 0;
  if (current) while (first < Math.min(current.length, expected.length) && current[first] === expected[first]) first++;
  console.error(`Product drift: ${path} byte ${first}, expected ${expected.length} B, got ${current?.length ?? 'missing'}`);
  return false;
}

function promote(path: string, bytes: Buffer) {
  if (existsSync(path) && readFileSync(path).equals(bytes)) return;
  mkdirSync(dirname(path), { recursive: true });
  const scratch = mkdtempSync(join(dirname(path), '.chimp-stage-'));
  try {
    const temporary = join(scratch, basename(path));
    writeFileSync(temporary, bytes, { flag: 'wx' });
    renameSync(temporary, path);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function publishChimps(fragment: PackFragment, scratch: string, mode: 'write' | 'check') {
  const old = readJson<AssetManifest>(rootManifest);
  const entries = expandManifest(old);
  for (const entry of entries) {
    if (entry.owner !== 'char' || entry.id === legacyHeroId) stageFile(`public/${entry.file}`, scratch);
  }
  const fixed = (manifest: AssetManifest) => manifest.entries.filter(e => e.owner !== 'char' || e.id === legacyHeroId);
  // Invoke the shared publisher in isolation. Promote the character files and
  // merged manifests only after its fallback, budget and preserved hash checks.
  const seeded = { ...old, entries: fixed(old) };
  writeFileSync(join(scratch, rootManifest), canonical(seeded) + '\n');
  stageFile('sources.lock.json', scratch);
  invariant(publish([fragment], 'write', scratch), 'Character merge failed');
  const merged = readJson<AssetManifest>(join(scratch, rootManifest));
  invariant(canonical(fixed(merged)) === canonical(fixed(old)), 'Existing manifest entries changed');
  const products = new Map(fragment.assets.map(asset => [`public/${asset.entry.file}`, asset.data]));
  for (const name of basisNames) {
    const source = fileURLToPath(import.meta.resolve(`three/addons/libs/basis/${name}`));
    products.set(`public/basis/${name}`, readFileSync(source));
  }
  products.set(tableFile, addBasisUrls(readFileSync(join(scratch, tableFile), 'utf8')));
  products.set(rootManifest, readFileSync(join(scratch, rootManifest)));
  const owners = paths.flatMap(path => walkFiles(join('public', path)));
  const stale = owners.filter(path => !products.has(path));
  if (mode === 'check') {
    for (const [path, bytes] of products) if (!compareProduct(path, bytes)) return false;
    if (stale.length) { console.error(`Stale character artifact: ${stale[0]}`); return false; }
  } else {
    for (const path of stale) invariant(/\.[a-f0-9]{16}\.(?:glb|ktx2|webp)$/.test(path), `Unknown character artifact: ${path}`);
    for (const [path, bytes] of products) promote(path, bytes);
    for (const path of stale) rmSync(path);
  }
  checkTree('public');
  console.log(`${mode === 'check' ? 'Matched' : 'Published'} ${products.size} products, character recipe SHA-256 ${fragment.recipeHash}`);
  return true;
}

directRun(import.meta.url, async () => {
  const args = process.argv.slice(2), mode = buildMode(args);
  const only = args.includes('--only') ? option(args, '--only') : undefined;
  invariant(!only || mode === 'check' && families.some(family => family.name === only), '--only expects a family and --check');
  const scratch = mkdtempSync(join(tmpdir(), 'chimpbench-character-'));
  try {
    const fragment = await buildChimps('scripts/assets/inputs', option(args, '--cache', defaultCache()), scratch, verifyTools(), mode === 'check');
    for (const { entry, mesh } of fragment.assets) {
      console.log(`${entry.id} ${entry.bytes} B${mesh ? ` ${mesh.vertices} vertices ${mesh.triangles} triangles` : ''}`);
    }
    if (only) {
      const familyAssets = fragment.assets.filter(asset => asset.entry.id.startsWith(`chimp/${only}/`));
      const entries = expandManifest(readJson(rootManifest));
      for (const { entry, data } of familyAssets) {
        if (canonical(entries.find(e => e.id === entry.id) ?? null) !== canonical(entry) ||
          !compareProduct(relative(process.cwd(), join(process.cwd(), 'public', entry.file)), data)) {
          process.exitCode = 1;
          return;
        }
      }
      console.log(`Matched ${familyAssets.length} products for ${only}`);
    } else if (!publishChimps(fragment, scratch, mode)) process.exitCode = 1;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
