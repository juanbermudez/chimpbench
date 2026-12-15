import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMode, expandManifest, publish, verifyFragments, type PackFragment } from './build.ts';
import { canonical, directRun, invariant, option, readJson, sha256 } from './canonical.ts';
import { bakeMaps } from './chimp-bakes.ts';
import { coarseShell,combine, eyes, groom, landmarks, lod0Ranges, makeSurface, oral, shell, type Part } from './chimp-geometry.ts';
import { packFamily } from './chimp-glb.ts';
import { families, referenceMorph, referenceVertex } from './chimp-rig.ts';
import { tangents } from './chimp-uv.ts';
import { surfaceMaster } from './chimp-surface-bake.ts';
import { meshoptEncoder } from './pack-glb.ts';
import { defaultCache, toolchainHash, verifyTools, type Tools } from './verify.ts';

const paths = ['models/chimp', 'textures/chimp'];
const rootManifest = 'public/assets/manifest.json';

export async function buildChimps(_input: string, _cache: string, scratch: string, tools: Tools, _check: boolean): Promise<PackFragment> {
  const source = await makeSurface();
  const encode = meshoptEncoder(tools, scratch);
  const assets: PackFragment['assets'] = [];
  let bakeShell: Part[] | undefined;
  for (const family of families) {
    const morph = referenceMorph(family);
    const points = landmarks(source.field, family);
    const [body, face] = shell(source,family);
    const lod3: Part[] = [];
    for (const part of [body, face, eyes(3), oral(family, points, 3)]) {
      lod3.push({ name: part.name, ...await tangents(part.vertices, part.indices) });
    }
    lod3.push(groom(body, face, family.cards));
    const [lowBody, lowFace] = coarseShell([body,face],family,lod3);
    if (family.id === 0) bakeShell = lod3.slice(0,2);
    const lowDetail = await Promise.all([eyes(0),oral(family,points,0)].map(async part=>
      ({name:part.name,...await tangents(part.vertices,part.indices)})));
    const { mesh, ranges } = lod0Ranges(combine([lowBody,lowFace,...lowDetail]),family);
    const referenceSpace = (parts: Part[]) => parts.map(part => ({
      ...part, vertices: part.vertices.map(vertex => referenceVertex(vertex, morph)),
    }));
    const hero=await packFamily(family, morph, 3, referenceSpace(lod3), points, {}, encode);
    assets.push(hero);
    assets.push(await packFamily(family, morph, 0, referenceSpace([mesh]), points, ranges, encode));
    if (hero.portraitFace) {
      const {mesh: detailedFace,lids}=hero.portraitFace;
      const {bust}=lod0Ranges(combine([lowBody,detailedFace,...lowDetail]));
      assets.push(await packFamily(family, morph, 0, referenceSpace([bust]), points,
        {bust:{firstIndex:0,indexCount:bust.indices.length,vertexCount:bust.vertices.length}},encode,lids));
    }
  }
  invariant(bakeShell, 'Missing reference chart for shared character maps');
  assets.push(...await bakeMaps(tools, scratch, surfaceMaster(bakeShell,source.field)));
  const scripts = ['build-chimps', 'chimp-bakes', 'chimp-charts', 'chimp-contact', 'chimp-detail', 'chimp-facs', 'chimp-geometry', 'chimp-glb', 'chimp-rig', 'chimp-surface-bake', 'chimp-uv', 'pack-glb'];
  const recipeHash = sha256(canonical(scripts.map(script => sha256(readFileSync(new URL(`${script}.ts`, import.meta.url))))));
  const fragment: PackFragment = { id: 'chimp', schemaVersion: 1, recipeHash, toolchainHash, assets,
    directories: paths, views: [], sources: [] };
  verifyFragments([fragment]);
  return fragment;
}

function compareProduct(path: string, expected: Buffer) {
  const current = existsSync(path) ? readFileSync(path) : undefined;
  if (current?.equals(expected)) return true;
  let first = 0;
  if (current) while (first < Math.min(current.length, expected.length) && current[first] === expected[first]) first++;
  console.error(`Product drift: ${path} byte ${first}, expected ${expected.length} B, got ${current?.length ?? 'missing'}`);
  return false;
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
          !compareProduct(join('public', entry.file), data)) {
          process.exitCode = 1;
          return;
        }
      }
      console.log(`Matched ${familyAssets.length} products for ${only}`);
    } else if (!publish([fragment], mode)) process.exitCode = 1;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
