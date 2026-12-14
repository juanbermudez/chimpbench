import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMode, packedAsset, publish, type PackFragment, type PackedAsset } from './build.ts';
import { canonical, compare, directRun, invariant, jsonBytes, option, readJson, sha256 } from './canonical.ts';
import { Shape, botany, type MeshRecipe } from './kibale-botany.ts';
import { impostorJobs } from './kibale-impostors.ts';
import { membersOf, sourceKey, validateSourceInput, type SourceInput } from './kibale-intake.ts';
import { bakeLighting } from './kibale-lighting.ts';
import { fruitColors, prop } from './kibale-props.ts';
import { surfaceJobs, type SurfaceInput, type TextureJob } from './kibale-surfaces.ts';
import { meshExtensions, meshoptEncoder, packGlb, readGlb, vertexStride, type DrawRange, type Vec3 } from './pack-glb.ts';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { decodeWebp, image, isColor, kibaleTexture, mipChain, packTextureFormat, textureGpuBytes, type TextureRecipe } from './pack-textures.ts';
import { compareBitmap, qualityReport, verifyTexture } from './texture-quality.ts';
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
const metadataKey = 'kibale/kibale-materials';
const producerModules = [
  'build', 'canonical', 'kibale-botany', 'kibale-build', 'kibale-impostors', 'kibale-intake',
  'kibale-lighting', 'kibale-props', 'kibale-surfaces', 'pack-glb', 'pack-textures', 'texture-quality', 'verify',
];

async function decoderNotices(input: string): Promise<Buffer> {
  const dir = join(input, 'licenses');
  const entries = (await readdir(dir)).sort();
  const bodies = await Promise.all(entries.map(async file => `${file}\n\n${(await readFile(join(dir,file),'utf8')).trimEnd()}`));
  return Buffer.from('Basis Universal / KTX-Software, meshoptimizer, libwebp and libsharpyuv\n\n' +
    bodies.join('\n\n') + '\n');
}

async function recipeInventory(input: string, sources: SourceInput, surfaces: SurfaceInput, meshes: MeshInput,
  assets: PackedAsset[], jobs: TextureJob[], routes: PackFragment['views'], notices: Buffer) {
  const hashes = await Promise.all(producerModules.map(async module => [module,
    sha256(await readFile(new URL(`./${module}.ts`,import.meta.url)))]));
  const materials = new Map(jobs.map(({ row, group }) => [`kibale/${row[0]}`, { row, group }]));
  const ordered = assets.slice().sort((a,b) => compare(a.entry.id,b.entry.id));
  await MeshoptDecoder.ready;
  const geometry = ordered.filter(asset => asset.mesh).flatMap(asset => {
    const { json, bin } = readGlb(asset.data);
    const document = json as { meshes: { extras: { kibale: { ranges: DrawRange[] } } }[];
      bufferViews: { extensions: { EXT_meshopt_compression: { byteOffset: number; byteLength: number; count: number } } }[] };
    const [mesh] = document.meshes;
    const { byteOffset, byteLength, count } = document.bufferViews[0].extensions.EXT_meshopt_compression;
    const vertices = Buffer.alloc(count*vertexStride);
    MeshoptDecoder.decodeGltfBuffer(vertices,count,vertexStride,bin.subarray(byteOffset,byteOffset+byteLength),'ATTRIBUTES','NONE');
    return mesh.extras.kibale.ranges.map(range => {
      const family = range[0].replace(/-v\d+-l\d+$/, '');
      const row = meshes.rows.find(item=>item[0]===family);
      invariant(row, `Missing mesh recipe row: ${family}`);
      let nearest: Vec3 = [Infinity,Infinity,Infinity], farthest: Vec3 = [0,0,0];
      for (let v=range[1];v<range[1]+range[2];v++) {
        const position = [0,4,8].map(offset => vertices.readFloatLE(v*vertexStride+offset)) as Vec3;
        const distance = Math.hypot(...position);
        if (distance < Math.hypot(...nearest)) nearest = position;
        if (distance > Math.hypot(...farthest)) farthest = position;
      }
      return { id: range[0], group: asset.entry.id, material: row[6], pivot: row[7], sizeRule: row[8],
        anchors: { origin: [0,0,0], pivotVertex: nearest, distal: farthest }, range, bounds: range.slice(6,12),
        dimensions: [0,1,2].map(axis => (Number(range[9+axis])-Number(range[6+axis]))*Number(range[12+axis])), wind: range[15] };
    });
  });
  const records = ordered.map(asset => ({
    id: asset.entry.id, type: asset.entry.kind, group: asset.entry.group, dependencies: asset.dependencies,
    gpuBytesByFormat: asset.gpuBytesByFormat,
    sourceIds: asset.sourceIds, sourceRoles: [...new Set(sources.downloads.filter(source =>
      asset.sourceIds.includes(sourceKey(source))).flatMap(source => membersOf(source).map(member=>member.role)))].sort(),
    ...(asset.texture ? { texture: asset.texture } : {}), ...(asset.mesh ? { mesh: asset.mesh } : {}),
    ...(materials.has(asset.entry.id) ? { recipe: materials.get(asset.entry.id)!.row } : {}),
  }));
  const hash = sha256(canonical({ inputs: [sources,surfaces,meshes], toolchainHash, hashes, notices: sha256(notices) }));
  return { hash, bytes: jsonBytes({ version: 1, seed: meshes.seed, units: 'm', toolchainHash, hash,
    producers: Object.fromEntries(hashes), assets: records, geometry, routes }, 2) };
}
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
      filename: `${stem}.glb`, directory: directories[0], bounds: mesh.bounds, dependencies: [metadataKey],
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

export function fruitJob(): TextureJob {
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
        const format = kibaleTexture(job.row, job.tier === 1 && stem !== 'fruit_16_ac' ? 'half-size' : 'none');
        const codec = profile === 'C' ? 'etc1s' : 'uastc';
        const settings = stem === 'crown_384_ac' ? ['--encode', 'basis-lz', '--clevel', '4', '--qlevel', '255',
          '--no-endpoint-rdo', '--no-selector-rdo'] : surfaces.codecs[profile];
        const candidates = [{ settings, pyramid: job.pyramid }];
        if (job.correctedCoverage) candidates.push({settings,pyramid:job.correctedCoverage});
        if (job.grade && job.tier === 1) for (const quality of [192,206,220]) {
          candidates.push({settings:['--encode','basis-lz','--clevel','4','--qlevel',String(quality)],pyramid:job.pyramid});
        }
        let encoded: Awaited<ReturnType<typeof packTextureFormat>> | undefined;
        const messages: string[] = [];
        for (const candidate of candidates) {
          try {
            encoded = await packTextureFormat(format, candidate.pyramid, candidate.settings, tools, scratch, async path => {
              withinBytes(stem,(await stat(path)).size,cap);
              const result = await verifyTexture(path, join(scratch, stem, 'decoded.ktx2'), job.row, job.pyramid, tools, job);
              if (process.env.CHIMPBENCH_ASSET_PROGRESS === '1') console.log(`${stem} ${canonical(result)}`);
            });
            break;
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            messages.push(reason);
            if (process.env.CHIMPBENCH_ASSET_PROGRESS === '1') console.log(`${stem} rejected: ${reason}`);
          }
        }
        invariant(encoded,messages.join('\n'));
        withinBytes(`${stem} WebP alternative`, encoded.webp.reduce((sum, data) => sum + data.length, 0), cap);
        const fallbacks = encoded.webp.map((data, layer) => {
          const key = `${stem}.l${String(layer).padStart(2, '0')}`;
          const authored = job.pyramid[layer][1];
          compareBitmap(`${key} WebP layer ${layer} mip 1`, job.row, authored,
            decodeWebp(data, authored.width, authored.height, tools.ffmpeg), qualityReport(),
            { litter: job.litter === layer, grade: job.grade?.[layer] });
          return packedAsset({ ...environment, id: name(key), tier: job.tier, kind: 'image', filename: `${key}.webp`,
            directory: directories[1], group: `${group}-webp`, array: { name: id, layer }, fallbackOf: id, sourceIds,
            dependencies: [metadataKey],
            texture: { slot: job.group, channels, width: width >> 1, height: width >> 1, layers: 1, mipCount: levels - 1,
              colorSpace: format.colorSpace, alphaMode: channels === 'AC' ? 'coverage' : 'data', orientation: 'rd' },
            meta: { width: width >> 1, height: width >> 1, channels },
            gpuBytesByFormat: { rgba8: Array.from({ length: levels - 1 }, (_, i) => 4 * Math.max(1, width >> (i + 1)) ** 2)
              .reduce((sum, bytes) => sum + bytes, 0) },
          }, data);
        });
        if (process.env.CHIMPBENCH_ASSET_PROGRESS === '1') console.log(`${stem} ${encoded.ktx.length} B KTX2, ${encoded.webp.reduce((sum, data) => sum + data.length, 0)} B WebP`);
        const hasAlpha = job.pyramid.some(chain => chain.some(bitmap =>
          bitmap.pixels.some((value, i) => (i & 3) === 3 && value !== 255)));
        const gpu = textureGpuBytes({ ...format, pixelFormat: hasAlpha ? 'rgba' : 'rgb' }, codec);
        results[index] = [packedAsset({ ...environment, id, tier: job.tier, kind: 'ktx2', filename: `${stem}.ktx2`,
          directory: directories[1], group, sourceIds, dependencies: [metadataKey], ...(fallbacks.length ? { fallback: fallbacks[0].entry.id } : {}),
          meta: { channels, layers, codec, width, height: width, ...(fallbacks.length ? { fallbackGroup: `${group}-webp` } : {}) },
          texture: { slot: job.group, channels, width, height: width, layers, mipCount: levels,
            colorSpace: isColor(channels) ? 'srgb' : 'linear', alphaMode: channels === 'AC' ? 'coverage' : 'data',
            orientation: 'rd' },
          gpuBytesByFormat: gpu,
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
  const notices = await decoderNotices(input);
  assets.push(packedAsset({ owner: 'common', id: name('decoder-notices'), kind: 'bin', tier: 2,
    filename: 'kibale-decoder-notices.txt', directory: directories[2], group: name('notices') }, notices));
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
      dependencies: filename === 'kibale-lighting.json' ? [name('kibale-ambient-v1')] : [],
    }, data));
  }
  const cold = assets.filter(({ entry }) => entry.tier === 1 && entry.kind !== 'image');
  const common = cold.filter(({ entry }) => entry.kind !== 'ktx2');
  const coldWebp = [...common, ...assets.filter(({ entry }) => entry.tier === 1 && entry.kind === 'image')];
  const astcOnly = assets.filter(({ entry }) => {
    if (entry.tier !== 1) return false;
    if (entry.kind === 'ktx2') return entry.meta?.codec === 'uastc';
    if (entry.kind !== 'image') return true;
    return cold.some(({ entry: primary }) => primary.id === entry.array?.name && primary.meta?.codec === 'etc1s');
  });
  const keys = (items: PackedAsset[]) => items.map(({ entry }) => entry.id).sort();
  const views = [
    { id: 'cold', keys: keys(cold), maxBytes: 4440000 },
    { id: 'cold-webp', keys: keys(coldWebp), maxBytes: 4440000 },
    { id: 'cold-astc-only', keys: keys(astcOnly), maxBytes: 4440000 },
  ];
  const groupBudget = new Map<string, number>();
  for (const job of [...material.jobs, ...impostors.jobs]) if (job.tier === 2) {
    groupBudget.set(job.group, (groupBudget.get(job.group) ?? 0) + job.row[6]);
  }
  for (const [group, cap] of groupBudget) {
    views.push({ id: group, keys: keys(assets.filter(({ entry }) => entry.group === name(group))), maxBytes: cap });
  }
  const recipes = await recipeInventory(input, sources, surfaces, meshes, assets, jobs, views, notices);
  return {
    schemaVersion: 1, id: 'kibale', recipeHash: recipes.hash, toolchainHash,
    assets, views, directories, recipes: recipes.bytes, notices,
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
