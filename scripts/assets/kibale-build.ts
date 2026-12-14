import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMode, packedAsset, publish, type PackFragment, type PackedAsset } from './build.ts';
import { canonical, directRun, invariant, jsonBytes, option, readJson, sha256 } from './canonical.ts';
import { Shape, botany, type MeshRecipe } from './kibale-botany.ts';
import { impostorJobs } from './kibale-impostors.ts';
import { membersOf, sourceKey, validateSourceInput, type SourceInput } from './kibale-intake.ts';
import { bakeLighting } from './kibale-lighting.ts';
import { fruitColors, prop } from './kibale-props.ts';
import { surfaceJobs, type SurfaceInput, type TextureJob } from './kibale-surfaces.ts';
import { meshExtensions, meshoptEncoder, packGlb } from './pack-glb.ts';
import { blockGpuBytes, image, isColor, mipChain, packTexture, type TextureRecipe } from './pack-textures.ts';
import { defaultCache, geometryLimit, pagesLimit, toolchainHash, verifyTools, withinBytes, type Tools } from './verify.ts';

export interface MeshInput {
  schemaVersion: 1;
  pack: 'kibale';
  stride: 32;
  seed: 48;
  groups: Record<string, number>;
  rows: MeshRecipe[];
}

const environment = { owner: 'env' } as const;
const directories = ['models/kibale', 'textures/kibale', 'lighting/kibale'];
const name = (stem: string) => `kibale/${stem}`;

export function validateRecipes(surfaces: SurfaceInput, meshes: MeshInput): void {
  invariant(surfaces.schemaVersion === 1 && surfaces.pack === 'kibale' && surfaces.seed === 48 &&
    surfaces.ground.length === 7 && surfaces.woodStone.length === 4 && surfaces.atlasCells.length === 8 &&
    surfaces.cold.reduce((bytes, [, limit]) => bytes + limit, 0) === 4_440_000 &&
    surfaces.coldMaxBytes === 7_980_000 && surfaces.extendedMaxBytes === 10_430_000 &&
    surfaces.pagesFileMaxBytes === pagesLimit, 'Unexpected surface contract');
  invariant(meshes.schemaVersion === 1 && meshes.pack === 'kibale' && meshes.stride === 32 && meshes.seed === 48 &&
    Object.values(meshes.groups).reduce((a, b) => a + b, 0) === 650_000 &&
    new Set(meshes.rows.map(([id]) => id)).size === 20 &&
    meshes.rows.every(([, group, count, a, b, c]) => Object.hasOwn(meshes.groups, group) && count > 0 && a >= b && b >= c && c > 0),
  'Unexpected mesh contract');
  const totals = [0, 3, 4, 5].map(index => meshes.rows.reduce((n, row) => n + row[2] * (index ? Number(row[index]) : 1), 0));
  invariant(totals.join(',') === '86,43536,11370,2572', 'Unexpected variant counts or triangle ceilings');
}

export async function meshAssets(input: MeshInput, tools: Tools, scratch: string) {
  const encode = meshoptEncoder(tools, scratch);
  const output: PackedAsset[] = [];
  let decodedBytes = 0;
  for (const [group, cap] of Object.entries(input.groups)) {
    const ranges = [];
    for (const [id, family, variants, tri0, tri1, tri2, material] of input.rows) {
      if (family !== group) continue;
      const slot = material === 'fruit' ? 12 : Number(material.split('.')[1]) + (material.startsWith('wood.') ? 8 : 0);
      for (let variant = 0; variant < variants; variant++) for (let lod = 0; lod < 3; lod++) {
        const key = `${id}-v${String(variant).padStart(2, '0')}-l${lod}`;
        const shape = new Shape();
        const [scale, wind] = group === 'crown' || group === 'understory' ?
          botany(shape, id, variant, lod, slot) : prop(shape, id, variant, lod, slot);
        const range = shape.finish(key, slot, scale, wind);
        invariant(range.indices.length / 3 <= [tri0, tri1, tri2][lod],
          `Triangle cap: ${key} has ${range.indices.length / 3} triangles`);
        ranges.push(range);
      }
    }
    const stem = `kibale-${group}`;
    const mesh = await packGlb(stem, ranges, encode);
    withinBytes(stem, mesh.glb.length, cap);
    decodedBytes += mesh.decodedBytes;
    output.push(packedAsset({ ...environment, id: name(stem), kind: 'glb', tier: 1, group: name(group),
      filename: `${stem}.glb`, directory: directories[0], bounds: mesh.bounds,
      gpuBytesByFormat: { mesh: mesh.decodedBytes },
      mesh: { vertices: mesh.vertices, triangles: mesh.triangles, requiredExtensions: meshExtensions,
        decodedBytes: mesh.decodedBytes, rigHash: null },
      meta: {
        decodedBytes: mesh.decodedBytes, vertices: mesh.vertices, triangles: mesh.triangles, ranges: mesh.ranges.length,
      },
    }, mesh.glb));
  }
  withinBytes('decoded factory geometry', decodedBytes, geometryLimit);
  return output;
}

function fruitJob(): TextureJob {
  const row: TextureRecipe = ['fruit_16_ac', 9, 16, 5, 'AC', 'C', 15_000];
  const pyramid = fruitColors.map(hex => {
    const bitmap = image(16);
    const color = Buffer.from(hex.slice(1), 'hex');
    for (let i = 0; i < bitmap.pixels.length; i += 4) bitmap.pixels.set([...color, 255], i);
    return mipChain(bitmap, 'AC', 5);
  });
  return { row, pyramid, tier: 1, group: 'leaf' };
}

function textureSources(input: SurfaceInput, source: SourceInput, job: TextureJob): string[] {
  const group = job.group;
  const assets = group.startsWith('ground-') ? input.hotPairs[group.slice(7)].map(i => input.ground[i]) :
    group === 'ground' ? input.ground : group === 'woodstone' ? input.woodStone :
      group.startsWith('wood-') ? input.woodStone.filter(([id]) => id === group.slice(5)) : [];
  const ids = assets.flatMap(([, primary, secondary]) => secondary ? [primary, secondary] : [primary]);
  if (group.startsWith('leaf') && !job.row[0].startsWith('fruit')) ids.push('fern_02');
  return source.downloads.filter(row => ids.includes(row.id)).map(sourceKey).sort();
}

async function textures(jobs: TextureJob[], surfaces: SurfaceInput, sources: SourceInput, tools: Tools, scratch: string) {
  const results: PackedAsset[][] = [];
  let cursor = 0;
  const failures: unknown[] = [];
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (cursor < jobs.length) {
      const index = cursor++;
      const job = jobs[index];
      const [stem, layers, width, levels, channels, profile, cap] = job.row;
      try {
        const group = name(job.group);
        const id = name(stem);
        const sourceIds = textureSources(surfaces, sources, job);
        const encoded = await packTexture(job.row, job.pyramid, surfaces.codecs[profile], tools, scratch, job.tier === 1 && stem !== 'fruit_16_ac');
        withinBytes(stem, encoded.ktx.length, cap);
        withinBytes(`${stem} WebP alternative`, encoded.webp.reduce((sum, data) => sum + data.length, 0), cap);
        const fallbacks = encoded.webp.map((data, layer) => {
          const key = `${stem}.l${String(layer).padStart(2, '0')}`;
          return packedAsset({ ...environment, id: name(key), tier: job.tier, kind: 'image', filename: `${key}.webp`,
            directory: directories[1], group: `${group}-webp`, array: { name: id, layer }, sourceIds,
            gpuBytesByFormat: { rgba8: Array.from({ length: levels - 1 }, (_, i) => 4 * Math.max(1, width >> (i + 1)) ** 2)
              .reduce((sum, bytes) => sum + bytes, 0) },
          }, data);
        });
        if (process.env.CHIMPBENCH_ASSET_PROGRESS === '1') console.log(`${stem} ${encoded.ktx.length} B KTX2, ${encoded.webp.reduce((sum, data) => sum + data.length, 0)} B WebP`);
        const gpuBytes = blockGpuBytes(width, levels, layers);
        results[index] = [packedAsset({ ...environment, id, tier: job.tier, kind: 'ktx2', filename: `${stem}.ktx2`,
          directory: directories[1], group, sourceIds, ...(fallbacks.length ? { fallback: fallbacks[0].entry.id } : {}),
          meta: { channels, layers, codec: profile, ...(fallbacks.length ? { fallbackGroup: `${group}-webp` } : {}) },
          texture: { slot: job.group, channels, width, height: width, layers, mipCount: levels,
            colorSpace: isColor(channels) ? 'srgb' : 'linear', alphaMode: channels === 'AC' ? 'coverage' : 'data',
            orientation: 'rd' },
          gpuBytesByFormat: { bc7: gpuBytes, etc2: gpuBytes, astc4x4: gpuBytes },
        }, encoded.ktx), ...fallbacks];
      } catch (error) { failures.push(error); }
    }
  }));
  invariant(failures.length === 0, failures.map(error => error instanceof Error ? error.message : String(error)).join('\n'));
  return results.flat();
}

export async function buildKibale(input: string, cache: string, scratch: string, tools = verifyTools(), reverseJobs = false): Promise<PackFragment> {
  const sources = readJson<SourceInput>(join(input, 'kibale.sources.json'));
  const surfaces = readJson<SurfaceInput>(join(input, 'kibale.surfaces.json'));
  const meshes = readJson<MeshInput>(join(input, 'kibale.meshes.json'));
  validateSourceInput(sources);
  validateRecipes(surfaces, meshes);
  const assets = await meshAssets(meshes, tools, scratch);
  const lighting = await bakeLighting(sources, cache);
  const material = await surfaceJobs(surfaces, sources, tools, cache);
  const impostors = impostorJobs(surfaces);
  const jobs = [...material.jobs, fruitJob(), ...impostors.jobs];
  if (reverseJobs) jobs.reverse();
  const maps = await textures(jobs, surfaces, sources, tools, scratch);
  assets.push(...maps);
  const calibrationSources = sources.downloads.filter(row => row.role === 'hdri').map(sourceKey).sort();
  const metadata = [
    ['kibale-ambient-v1.bin', lighting.bytes, 300000, calibrationSources],
    ['kibale-lighting.json', jsonBytes(lighting.metadata), 40000, calibrationSources],
    ['kibale-materials.json', jsonBytes({ ...material.metadata, fruitColors, crown: impostors.metadata }), 20000,
      [...new Set(maps.flatMap(map => map.sourceIds))].sort()],
  ] as const;
  for (const [filename, data, cap, sourceIds] of metadata) {
    withinBytes(filename, data.length, cap);
    assets.push(packedAsset({ ...environment, id: name(filename.split('.')[0]), kind: 'bin', tier: 1,
      group: name(filename.includes('materials') ? 'materials' : 'lighting'),
      filename, directory: directories[2], sourceIds,
    }, data));
  }
  const cold = assets.filter(({ entry }) => entry.tier === 1 && entry.kind !== 'image');
  const common = cold.filter(({ entry }) => entry.kind !== 'ktx2');
  const coldWebp = [...common, ...assets.filter(({ entry }) => entry.tier === 1 && entry.kind === 'image')];
  const keys = (items: PackedAsset[]) => items.map(({ entry }) => entry.id).sort();
  const views = [
    { id: 'cold', keys: keys(cold), maxBytes: 4440000 },
    { id: 'cold-webp', keys: keys(coldWebp), maxBytes: 4440000 },
  ];
  const groupBudget = new Map<string, number>();
  for (const job of [...material.jobs, ...impostors.jobs]) if (job.tier === 2) {
    groupBudget.set(job.group, (groupBudget.get(job.group) ?? 0) + job.row[6]);
  }
  for (const [group, cap] of groupBudget) {
    views.push({ id: group, keys: keys(assets.filter(({ entry }) => entry.group === name(group))), maxBytes: cap });
  }
  return {
    schemaVersion: 1, id: 'kibale', recipeHash: sha256(canonical([sources, surfaces, meshes])), toolchainHash,
    assets, views, directories,
    sources: sources.downloads.map(row => ({
      id: sourceKey(row), assetId: row.id, originUrl: sources.providers[row.provider].catalog + row.id,
      archiveUrl: row.url, author: row.author, licenseId: sources.licenseId, licenseUrl: sources.providers[row.provider].licenseUrl,
      retrievedOn: sources.retrievedOn, archiveBytes: row.bytes, sha256: row.sha256, files: membersOf(row),
    })),
  };
}

export async function runKibale(args: string[]): Promise<void> {
  const mode = buildMode(args);
  const tools = verifyTools();
  const scratch = await mkdtemp(join(tmpdir(), 'chimpbench-kibale-'));
  try {
    const fragment = await buildKibale(option(args, '--input', 'scripts/assets/inputs'), option(args, '--cache', defaultCache()),
      scratch, tools, mode === 'check');
    if (!publish([fragment], mode)) process.exitCode = 1;
    const geometry = fragment.assets.filter(asset => asset.entry.kind === 'glb');
    console.log(`Geometry: ${geometry.reduce((sum, asset) => sum + asset.entry.bytes, 0)} B sent, ${geometry.reduce((sum, asset) =>
      sum + asset.gpuBytesByFormat.mesh, 0)} B decoded`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

directRun(import.meta.url, () => runKibale(process.argv.slice(2)));
