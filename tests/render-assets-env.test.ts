import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { DataUtils, Euler, Matrix4, Mesh, Quaternion, SkinnedMesh, Triangle, Vector3, type BufferGeometry,
  type CompressedTexture, type WebGLRenderer } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import * as MikkTSpace from 'three/addons/libs/mikktspace.module.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { build as viteBuild } from 'vite';
import { assetUrls } from '../src/render/assets/urls.generated.ts';
import { budgets, expandManifest, legacyHeroId, packedAsset, publish, urlTable, verifyFragments, verifyViewBudgets, type AssetEntry, type AssetManifest, type PackFragment } from '../scripts/assets/build.ts';
import { canonical, readJson, runTool, sha256 } from '../scripts/assets/canonical.ts';
import { seeded } from '../scripts/assets/kibale-botany.ts';
import { validateRecipes, fruitJob, meshAssets, type MeshInput } from '../scripts/assets/kibale-build.ts';
import { measureBoughHandoffs } from '../scripts/assets/geometry-quality.ts';
import { impostorJobs, octDirection } from '../scripts/assets/kibale-impostors.ts';
import { cachedMember, membersOf, selectedZipMembers, validateSourceInput, verifyMember, type SourceInput } from '../scripts/assets/kibale-intake.ts';
import { lightingBytes, radianceSH } from '../scripts/assets/kibale-lighting.ts';
import { fruitColors } from '../scripts/assets/kibale-props.ts';
import { surfaceJobs, textureRows, type SurfaceInput } from '../scripts/assets/kibale-surfaces.ts';
import { cross, dot, meshExtensions, meshoptEncoder, packCharacterGlb, readGlb, sub, type DrawRange, type Vec3 } from '../scripts/assets/pack-glb.ts';
import { decodeWebp, image, inspectKtx, mipChain, packTexture, packTextureFormat, textureGpuBytes, type TextureFormat } from '../scripts/assets/pack-textures.ts';
import { compareBitmap, qualityReport, transcodePixels, verifyTexture } from '../scripts/assets/texture-quality.ts';
import { checkTree, defaultCache, geometryLimit, pagesLimit, stagePagesBuild, toolchainHash, verifyDigest, verifyTools, walkFiles, withinBytes } from '../scripts/assets/verify.ts';

const inputs = 'scripts/assets/inputs';
const manifest = readJson<AssetManifest>('public/assets/manifest.json');
const receipts = readJson<{ toolchainHash: string; sources: { id: string; licenseId: string; archiveBytes: number; files: unknown[] }[] }>('sources.lock.json');
const sources = readJson<SourceInput>(join(inputs, 'kibale.sources.json'));
const surfaces = readJson<SurfaceInput>(join(inputs, 'kibale.surfaces.json'));
const recipes = readJson<MeshInput>(join(inputs, 'kibale.meshes.json'));
const entries = expandManifest(manifest);
const byId = new Map(entries.map(entry => [entry.id, entry]));
const data = (id: string) => readFileSync(join('public', byId.get(id)!.file));
const forest = entries.filter(entry => entry.group === 'forest');
const env = entries.filter(entry => entry.owner === 'env' && !forest.includes(entry));
const ktxEntries = env.filter(entry => entry.kind === 'ktx2');
const models = env.filter(entry => entry.kind === 'glb');
const qualified = (id: string) => `kibale/${id}`;
const code = (texture: (typeof ktxEntries)[number]) => texture.meta!.channels as string;

async function scratch<T>(task: (path: string) => T | Promise<T>): Promise<T> {
  const path = await mkdtemp(join(tmpdir(), 'chimpbench-kibale-test-'));
  try { return await task(path); }
  finally { await rm(path, { recursive: true, force: true }); }
}

test('CC0 source receipts pin publisher, members and byte totals', async () => {
  validateSourceInput(sources);
  validateRecipes(surfaces, recipes);
  assert.equal(receipts.toolchainHash, toolchainHash);
  assert.equal(receipts.sources.length, 56);
  assert.equal(receipts.sources.reduce((sum, row) => sum + row.files.length, 0), 67);
  assert.equal(receipts.sources.reduce((sum, row) => sum + row.archiveBytes, 0), 728574317);
  assert.ok(receipts.sources.every(row => row.licenseId === 'CC0-1.0'));
  const drift = structuredClone(sources);
  drift.downloads[0].url = 'https://mirror.example.com/Bark001_2K-PNG.zip';
  assert.throws(() => validateSourceInput(drift), /Unapproved URL/);
  const zip = sources.downloads.find(row => row.members)!;
  const original = readFileSync(join(defaultCache(), zip.sha256));
  const expected = membersOf(zip);
  const extracted = selectedZipMembers(original, expected);
  assert.equal(extracted.size, expected.length);
  const payload = Buffer.from(extracted.get(expected[0].path)!);
  verifyMember(payload, expected[0]);
  payload[payload.length - 1] ^= 1;
  assert.throws(() => verifyMember(payload, expected[0]), /Invalid payload/);
  const forged = Buffer.from(original);
  const directory = forged.readUInt32LE(forged.length - 22 + 16);
  forged.write('../', directory + 46, 'ascii');
  assert.throws(() => selectedZipMembers(forged, expected), /Unsafe ZIP entry/);
  await assert.rejects(cachedMember(defaultCache(), { ...expected[0], sha256: '0'.repeat(64) }), /Missing or corrupt/);
});

test('canonical seeds, byte receipts and fresh native geometry agree across scratch paths', async () => {
  const tools = verifyTools();
  await scratch(async first => scratch(async second => {
    assert.throws(() => verifyDigest(join(first, 'missing-encoder'), toolchainHash), /Missing pinned file/);
    const copies = await meshAssets(recipes, tools, first);
    const reverse = { ...recipes, groups: Object.fromEntries(Object.entries(recipes.groups).reverse()) };
    const reordered = await meshAssets(reverse, tools, second);
    for (const copy of copies) {
      assert.deepEqual(copy.data, data(copy.entry.id));
      assert.deepEqual(reordered.find(asset => asset.entry.id === copy.entry.id)?.data, copy.data);
    }
  }));
  const a = seeded('ficus-bough', 3, 'spine');
  const b = seeded('ficus-bough', 3, 'spine');
  const other = seeded('ficus-bough', 3, 'blade/1');
  const take = (rng: () => number) => Array.from({ length: 64 }, rng);
  const expected = take(a);
  take(other);
  assert.deepEqual(take(b), expected);
  const paths = ['public/assets/manifest.json', 'src/render/assets/urls.generated.ts', 'sources.lock.json'];
  for (const path of paths) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), /\/Users\/|\/tmp\/|\d{4}-\d\d-\d\dT\d\d:/);
  }
});

test('recipe receipt pins producers and resolves every dependency and route', () => {
  const recipe = readJson<{ version: number; seed: number; hash: string; producers: Record<string,string>;
    assets: { id: string; sourceIds: string[]; dependencies: string[] }[]; geometry: { id: string; group: string }[];
    routes: { id: string; keys: string[]; maxBytes: number }[] }>(join(inputs, 'kibale.recipes.json'));
  assert.equal(recipe.version, 1);
  assert.equal(recipe.seed, 48);
  const locked = readJson<{ recipeHashes: Record<string,string> }>('sources.lock.json');
  assert.equal(recipe.hash, locked.recipeHashes.kibale);
  for (const [path,digest] of Object.entries(recipe.producers)) verifyDigest(`scripts/assets/${path}.ts`,digest);
  const hash = sha256(canonical({ inputs: [sources,surfaces,recipes], toolchainHash,
    hashes: Object.entries(recipe.producers), notices: sha256(data(qualified('decoder-notices'))) }));
  assert.equal(recipe.hash, hash);
  assert.equal(recipe.geometry.length, 258);
  const ids = recipe.assets.map(asset => asset.id);
  assert.deepEqual(ids, ids.slice().sort());
  assert.equal(new Set(ids).size, ids.length);
  const edges = new Map(recipe.assets.map(asset => [asset.id,asset.dependencies]));
  const idsInLock = new Set(receipts.sources.map(source => source.id));
  for (const asset of recipe.assets) assert.ok(asset.sourceIds.every(id => idsInLock.has(id)), asset.id);
  for (const route of recipe.routes) {
    const seen = new Set<string>();
    const walk = (id: string, path = new Set<string>()) => {
      assert.ok(!path.has(id) && edges.has(id) && byId.has(id), `${route.id}/${id}`);
      if (seen.has(id)) return;
      for (const dependency of edges.get(id)!) walk(dependency,new Set([...path,id]));
      seen.add(id);
    };
    route.keys.forEach(key => walk(key));
    const digests = new Map([...seen].map(id => [byId.get(id)!.sha256,byId.get(id)!.bytes]));
    withinBytes(route.id,[...digests.values()].reduce((sum,bytes)=>sum+bytes,0),route.maxBytes);
  }
  const astc = recipe.routes.find(route => route.id === 'cold-astc-only')!.keys;
  assert.ok(astc.every(id => byId.get(id)!.meta?.codec !== 'etc1s'));
  assert.ok(!astc.some(id => id.startsWith('kibale/crown_') || id === 'kibale/fruit_16_ac'));
  assert.ok(astc.includes(qualified('kibale-materials')));
});

test('KTX2 DFD, physical mips, progressive layers and WebP coverage agree', async () => {
  const tools = verifyTools();
  const jobs = new Map(textureRows(surfaces).map(({ row }) => [row[0], row]));
  assert.equal(ktxEntries.length, 29);
  for (const entry of ktxEntries) {
    const stem = basename(entry.id);
    const descriptor = inspectKtx(data(entry.id));
    const format = code(entry);
    const row = jobs.get(stem);
    if (row) {
      assert.deepEqual([descriptor.layers, descriptor.width, descriptor.levels], [row[1], row[2], row[3]], stem);
      withinBytes(stem, entry.bytes, row[6]);
    }
    assert.equal(descriptor.height, descriptor.width);
    assert.equal(descriptor.orientation, 'rd');
    const color = format === 'AH' || format === 'AC';
    assert.equal(descriptor.transfer, color ? 2 : 1);
    assert.equal(descriptor.primaries, color ? 1 : 0);
    assert.equal(descriptor.flags, 0);
    assert.equal(descriptor.model, entry.meta!.codec === 'etc1s' ? 163 : 166);
    assert.equal(descriptor.compression, entry.meta!.codec === 'etc1s' ? 1 : 2);
    for (let mip = 1; mip < descriptor.levels; mip++) {
      const [offset, length] = descriptor.levelIndex[mip];
      assert.ok(offset + length <= descriptor.levelIndex[mip - 1][0], `${stem} mip ${mip}`);
    }
    for (const value of descriptor.keys.values()) assert.doesNotMatch(value, /Users\/|\/tmp\/|\.png/);
    const siblings = env.filter(item => item.array?.name === entry.id);
    assert.equal(siblings.length, entry.tier === 1 && stem !== 'fruit_16_ac' ? descriptor.layers : 0);
    assert.equal(entry.fallback, siblings[0]?.id);
    for (const [index, sibling] of siblings.entries()) {
      assert.equal(sibling.array!.layer, index);
      assert.match(sibling.file, /\.webp$/);
    }
  }
  await scratch(async directory => {
    const red = image(16), green = image(16);
    for (let i = 0; i < red.pixels.length; i += 4) {
      red.pixels.set([227, 9, 7, i < 16 * 16 * 2 ? 255 : 35], i);
      green.pixels.set([7, 195, 10, i > 16 * 16 * 2 ? 255 : 32], i);
    }
    const encoded = await packTexture(['sentinels', 2, 16, 5, 'AC', 'C', 2000],
      [mipChain(red, 'AC', 5), mipChain(green, 'AC', 5)], surfaces.codecs.C, tools, directory);
    const reference = join(directory, 'sentinels.ktx2'), expanded = join(directory, 'decoded.ktx2');
    await writeFile(reference, encoded.ktx);
    runTool(tools.ktx, ['transcode', '--testrun', '--target', 'rgba8', reference, expanded]);
    const decoded = await readFile(expanded);
    const [base] = inspectKtx(decoded).levelIndex[0];
    assert.ok(decoded[base] > 190 && decoded[base + 1] < 30 && decoded[base + 3] > 235);
    assert.ok(decoded[base + 16 * 16 * 4 + 1] > 160 && decoded[base + 16 * 16 * 4 + 3] < 48);
    assert.ok(decoded[base + 16 * 15 * 4 + 3] < 48);
    for (const [index, original] of [red, green].entries()) {
      const expected = mipChain(original, 'AC', 2)[1];
      assert.deepEqual(decodeWebp(encoded.webp[index], 8, 8, tools.ffmpeg), Buffer.from(expected.pixels));
    }
    const leaf = await transcode(qualified('leaf_1k_ac'), directory, tools.ktx);
    const leafWebp = decodeWebp(data(qualified('leaf_1k_ac.l00')), 512, 512, tools.ffmpeg);
    const [start] = leaf.levelIndex[1];
    for (let cell = 0; cell < 8; cell++) {
      let expected = 0, actual = 0;
      const x0 = (cell % 4) * 128, y0 = (cell >> 2) * 256;
      for (let y = y0; y < y0 + 256; y++) for (let x = x0; x < x0 + 128; x++) {
        const offset = (y * 512 + x) * 4 + 3;
        expected += Number(leafWebp[offset] >= 128);
        actual += Number(leaf.bytes[start + offset] >= 128);
      }
      assert.ok(expected >= 64 && Math.abs(actual - expected) / expected <= 0.05, `leaf cell ${cell} coverage`);
    }
  });
});

async function transcode(id: string, directory: string, ktx: string) {
  const entry = byId.get(id)!;
  const path = join(directory, `${basename(id)}-rgba.ktx2`);
  runTool(ktx, ['transcode', '--testrun', '--target', 'rgba8', join('public', entry.file), path]);
  const bytes = await readFile(path);
  return { bytes, ...inspectKtx(bytes) };
}

test('every shipped texture matches its authored layer and mip after decoding', async () => {
  const tools = verifyTools();
  const material = await surfaceJobs(surfaces, sources, tools, defaultCache());
  const jobs = [...material.jobs, fruitJob(), ...impostorJobs(surfaces).jobs];
  await scratch(async directory => {
    const totals = new Map<string, ReturnType<typeof qualityReport>>();
    for (const { row, pyramid, litter, masks, grade } of jobs) {
      const id = qualified(row[0]);
      const result = await verifyTexture(join('public', byId.get(id)!.file), join(directory, `${row[0]}-decoded.ktx2`),
        row, pyramid, tools, { litter, masks, grade });
      const key = row[0].startsWith('crown_') ? `${row[0].split('_')[1]}-${row[4]}` : row[4];
      const max = totals.get(key) ?? qualityReport();
      for (const field of Object.keys(max) as Array<keyof typeof max>) max[field] = Math.max(max[field],result[field]);
      for (const entry of env.filter(entry => entry.array?.name === id)) {
        const layer = entry.array!.layer, reference = pyramid[layer][1];
        const decoded = decodeWebp(data(entry.id), reference.width, reference.height, tools.ffmpeg);
        compareBitmap(`${entry.id} layer ${layer} WebP base`, row, reference, decoded, max,
          { litter: litter === layer, grade: grade?.[layer] });
      }
      totals.set(key,max);
    }
    const atlas = await transcodePixels(join('public',byId.get(qualified('leaf_2k_ac'))!.file),join(directory,'hulls.ktx2'),tools);
    const bitmap = atlas.layer(0,0);
    const meta = JSON.parse(data(qualified('kibale-materials')).toString('utf8'));
    for (const [i, cell] of meta.atlas.entries() as Iterable<[number,{hull:number[][]}]>) {
      assert.ok(cell.hull.length >= 3 && cell.hull.length <= 16);
      let covered = 0;
      for (let y = 0; y < 1024; y++) for (let x = 0; x < 512; x++) {
        const offset = (((i>>2)*1024+y)*2048+(i%4)*512+x)*4+3;
        if (bitmap[offset] < 128) continue;
        covered++;
        const px = (x+.5)/512, py=(y+.5)/1024;
        for (let e=0;e<cell.hull.length;e++) {
          const [ax,ay]=cell.hull[e], [bx,by]=cell.hull[(e+1)%cell.hull.length];
          assert.ok((bx-ax)*(py-ay)-(by-ay)*(px-ax)>=-1e-8, `Leaf hull ${i} misses ${x}/${y}`);
        }
      }
      assert.ok(covered>0);
    }
    console.log('Decoded texture maxima', canonical(Object.fromEntries(totals)));
  });
});

const diffuseFormat: TextureFormat = { stem: 'diffusion', width: 128, height: 64, layers: 1, mipCount: 1,
  channels: 'AC', pixelFormat: 'rgba', colorSpace: 'linear', profile: 'U', fallbackPolicy: 'same-size',
  webpEncoding: 'lossless' };

async function diffusion(directory: string) {
  const bitmap = image(diffuseFormat.width, diffuseFormat.height);
  for (let i = 0; i < bitmap.pixels.length; i += 4) {
    bitmap.pixels.set([31 + (i / 4) % 128, 80 + (i / 512 | 0), 125, 255], i);
  }
  return { bitmap, ...await packTextureFormat(diffuseFormat, [[bitmap]], ['--zstd','18'], verifyTools(), directory) };
}

test('rectangular diffusion accepts a one-level same-size fallback', async () => {
  await scratch(async directory => {
    const { ktx, webp, bitmap } = await diffusion(directory);
    const { width, height, levels, transfer } = inspectKtx(ktx);
    assert.deepEqual([width, height, levels, transfer], [128, 64, 1, 1]);
    assert.equal(webp.length, 1);
    assert.deepEqual(decodeWebp(webp[0], 128, 64, verifyTools().ffmpeg), Buffer.from(bitmap.pixels));
    assert.equal(ktx.readUInt32LE(12),37);
    assert.equal(inspectKtx(ktx).compression,2);
    assert.ok(Object.values(textureGpuBytes(diffuseFormat,'rgba8')).every(bytes=>bytes===32_768));
    const loader = new KTX2Loader().detectSupport({extensions:{has:()=>false}} as unknown as WebGLRenderer);
    const raw=await new Promise<CompressedTexture>((resolve,reject) => loader.parse(Uint8Array.from(ktx).buffer,resolve,reject));
    assert.equal(raw.mipmaps[0].data.byteLength,32_768);
  });
});

test('character RGB and data use separate WebP encoding policies', async () => {
  await scratch(async directory=>{
    const tools=verifyTools(), color=image(32,16), data=image(32,16);
    for(let i=0;i<color.pixels.length;i+=4) {
      const x=i/4%32, y=i/128|0;
      color.pixels.set([60+3*x,100+4*y,125+(x+y)%9,255],i);
      data.pixels.set([61+x,127+y,65+x+y,30+(7*x+y)%211],i);
    }
    const format={...diffuseFormat,width:32,height:16};
    const [lossy,alpha,lossless]=await Promise.all([
      packTextureFormat({...format,stem:'c-color',profile:'C',pixelFormat:'rgb',colorSpace:'srgb',
        webpEncoding:'lossy-rgb'},[[color]],surfaces.codecs.C,tools,directory),
      packTextureFormat({...format,stem:'c-alpha',profile:'C',webpEncoding:'lossy-rgb-lossless-alpha'},
        [[data]],surfaces.codecs.C,tools,directory),
      packTextureFormat({...format,stem:'h-data',profile:'H',channels:'NR',webpEncoding:'lossless'},
        [[data]],surfaces.codecs.H,tools,directory),
    ]);
    assert.equal(inspectKtx(lossy.ktx).model,163);
    assert.equal(inspectKtx(lossless.ktx).model,166);
    assert.notDeepEqual(decodeWebp(lossy.webp[0],32,16,tools.ffmpeg),Buffer.from(color.pixels));
    const alphaDecoded=decodeWebp(alpha.webp[0],32,16,tools.ffmpeg);
    for(let i=3;i<alphaDecoded.length;i+=4) assert.equal(alphaDecoded[i],data.pixels[i]);
    assert.deepEqual(decodeWebp(lossless.webp[0],32,16,tools.ffmpeg),Buffer.from(data.pixels));
  });
});

interface BasisReply {
  id: number;
  type: string;
  error?: string;
  data: { format: number; hasAlpha: boolean; faces: { mipmaps: { data: Uint8Array }[] }[] };
}

function basisCpu(config: Record<string, boolean>) {
  const require = createRequire(import.meta.url);
  const base = join(dirname(dirname(require.resolve('three'))), 'examples/jsm/libs/basis');
  const worker = KTX2Loader as unknown as Record<string, unknown>;
  const fn = String(worker.BasisWorker);
  const program = ['EngineFormat', 'EngineType', 'TranscoderFormat', 'BasisFormat']
    .map(name => `let _${name} = ${JSON.stringify(worker[name])};`).join('\n') +
    '\n' + readFileSync(join(base, 'basis_transcoder.js'), 'utf8') + '\n' + fn.slice(fn.indexOf('{') + 1, fn.lastIndexOf('}'));
  let receive!: (event: { data: Record<string, unknown> }) => void;
  let id = 0;
  const pending = new Map<number, (reply: BasisReply) => void>();
  runInNewContext(program, {
    console, WebAssembly, TextDecoder, TextEncoder, setTimeout, clearTimeout,
    self: {
      location: { href: 'http://localhost/' },
      addEventListener: (_event: string, callback: typeof receive) => { receive = callback; },
      postMessage: (reply: BasisReply) => {
        pending.get(reply.id)!(reply);
        pending.delete(reply.id);
      },
    },
  });
  receive({ data: { type: 'init', config, transcoderBinary: Uint8Array.from(readFileSync(join(base, 'basis_transcoder.wasm'))).buffer } });
  return (buffer: Buffer) => new Promise<BasisReply['data']>((resolve, reject) => {
    const request = ++id;
    pending.set(request, reply => reply.type === 'error' ? reject(new Error(reply.error)) : resolve(reply.data));
    receive({ data: { type: 'transcode', id: request, buffer: Uint8Array.from(buffer).buffer } });
  });
}

test('Three Basis CPU matrix matches declared per-target residency', async () => {
  const matrix = {
    bc: { bptcSupported: true, dxtSupported: true },
    etc2: { etc2Supported: true },
    'astc-etc2': { astcSupported: true, etc2Supported: true },
    'astc-only': { astcSupported: true },
  };
  const producers = readJson<{ assets: { id: string; gpuBytesByFormat: Record<string, number> }[] }>(join(inputs, 'kibale.recipes.json'));
  const scans = readJson<typeof producers>(join(inputs, 'forest.sources.json'));
  const declared = new Map([...producers.assets, ...scans.assets].map(asset => [asset.id, asset.gpuBytesByFormat]));
  const totals: Record<string, number> = {};
  for (const format of Object.keys(matrix) as (keyof typeof matrix)[]) {
    // Opaque colour goes through a transcoder without BC7 where there is no ETC2 (manager.ts, opaque()).
    const transcode = basisCpu(matrix[format]), opaque = format === 'bc' ? basisCpu({ dxtSupported: true }) : transcode;
    for (const entry of [...ktxEntries, ...forest.filter(item => item.kind === 'ktx2')]) {
      const decoded = await (entry.meta?.channels === 'C' ? opaque : transcode)(data(entry.id));
      const size = decoded.faces.flatMap(face => face.mipmaps).reduce((n, mip) => n + mip.data.byteLength, 0);
      assert.equal(size, declared.get(entry.id)?.[format], `${entry.id} ${format}`);
      if (entry.tier !== 1) continue;
      const fallback = format === 'astc-only' && entry.meta?.codec === 'etc1s';
      totals[format] = (totals[format] ?? 0) + (fallback ? declared.get(entry.id)!.webp : size);
    }
  }
  console.log('Mapped cold texture residency', canonical(totals));
});

async function skinnedFixture(directory: string) {
  const vertices = Buffer.alloc(72), morph = Buffer.alloc(36), extra = Buffer.alloc(96);
  const inverseBind = Buffer.alloc(64);
  for (let i = 0; i < 16; i += 5) inverseBind.writeFloatLE(1,i*4);
  inverseBind.writeFloatLE(-.0625,12*4);
  vertices.writeFloatLE(1, 24);
  vertices.writeFloatLE(1, 48 + 4);
  morph.writeFloatLE(.125, 20);
  for (let i = 0; i < 3; i++) {
    vertices[i * 24 + 16] = 255;
    vertices.copy(extra, i * 32, i * 24, i * 24 + 24);
  }
  const weights = { byteOffset: 16, normalized: true, componentType: 5121, type: 'VEC4', count: 3 };
  const joints = { byteOffset: 12, componentType: 5121, type: 'VEC4', count: 3 };
  const position = { componentType: 5126, type: 'VEC3', count: 3, min: [0,0,0], max: [1,1,0] };
  const rigHash = sha256('test rig');
  const glb = await packCharacterGlb({
    accessors: [
      { ...position, bufferView: 0 }, { ...joints, bufferView: 0 }, { ...weights, bufferView: 0 },
      { ...position, min: [0,0,0], max: [0,0,.125], bufferView: 1 },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      { ...position, bufferView: 3 }, { ...joints, bufferView: 3 }, { ...weights, bufferView: 3 },
      { bufferView: 4, componentType: 5126, count: 1, type: 'MAT4' },
    ],
    meshes: [{ weights: [.5], primitives: [
      { attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 }, indices: 4, targets: [{ POSITION: 3 }] },
      { attributes: { POSITION: 5, JOINTS_0: 6, WEIGHTS_0: 7 }, indices: 4, targets: [{ POSITION: 3 }] },
    ] }],
    nodes: [{ mesh: 0, skin: 0 }, { name: 'joint' }], skins: [{ joints: [1], inverseBindMatrices: 8 }], scenes: [{ nodes: [0,1] }],
  }, [
    { data: vertices, stride: 24, target: 34962 }, { data: morph, stride: 12 },
    { data: Buffer.from([0,0,1,0,2,0]), stride: 2, target: 34963 }, { data: extra, stride: 32, target: 34962 },
    { data: inverseBind },
  ], rigHash, meshoptEncoder(verifyTools(), directory));
  return { glb, rigHash };
}

test('character GLB preserves two primitives, skin and morph data', async () => {
  await scratch(async directory => {
    const { glb, rigHash } = await skinnedFixture(directory);
    assert.equal((readGlb(glb).json as { extras: { rigHash: string } }).extras.rigHash, rigHash);
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    const loaded = await loader.parseAsync(Uint8Array.from(glb).buffer, '');
    let count = 0;
    loaded.scene.traverse(object => {
      if (!(object instanceof Mesh)) return;
      assert.ok(object instanceof SkinnedMesh);
      assert.equal(object.skeleton.boneInverses[0].elements[12], -.0625);
      assert.deepEqual(object.morphTargetInfluences, [.5]);
      assert.equal(object.geometry.getAttribute('position').getX(1), 1);
      assert.equal(object.geometry.getAttribute('skinIndex').getX(1), 0);
      assert.equal(object.geometry.getAttribute('skinWeight').getX(2), 1);
      assert.equal(object.geometry.morphAttributes.position[0].getZ(1), .125);
      count++;
    });
    assert.equal(count, 2);
  });
});

function fragment(id: string, assets: PackFragment['assets']): PackFragment {
  return { id, assets, views: [], sources: [], schemaVersion: 1, recipeHash: sha256(id), toolchainHash,
    directories: [...new Set(assets.map(asset => dirname(asset.entry.file)))].sort() };
}

function envFixture(): PackFragment {
  const assets = entries.filter(entry => !forest.includes(entry) && (entry.owner === 'env' || entry.id === qualified('decoder-notices')) &&
    entry.meta?.submanifest !== 1).map(entry => {
    const primary = entry.array ? byId.get(entry.array.name) : entry;
    const descriptor = primary?.kind === 'ktx2' ? inspectKtx(data(primary.id)) : undefined;
    const channels = primary?.meta?.channels as string;
    const texture = descriptor ? { slot: entry.group, channels,
      width: descriptor.width >> Number(entry.kind === 'image'), height: descriptor.height >> Number(entry.kind === 'image'),
      layers: entry.kind === 'image' ? 1 : descriptor.layers, mipCount: descriptor.levels - Number(entry.kind === 'image'),
      colorSpace: descriptor.transfer === 2 ? 'srgb' as const : 'linear' as const,
      orientation: 'rd' as const, alphaMode: channels === 'AC' ? 'coverage' as const : 'data' as const } : undefined;
    return { entry, data: data(entry.id), texture, fallbackOf: entry.array?.name, formatVersion: 1 as const,
      bounds: null, variant: 'default', lod: 'all' as const, dependencies: [], sourceIds: [], gpuBytesByFormat: {} };
  });
  return fragment('kibale', assets);
}

async function characterFixture(directory: string): Promise<PackFragment> {
  const [lut, { glb, rigHash }] = await Promise.all([diffusion(directory), skinnedFixture(directory)]);
  const bitmap=lut.bitmap;
  const tools=verifyTools();
  const format={...diffuseFormat,mipCount:2,fallbackPolicy:'half-size' as const};
  const [color,detail,normal]=await Promise.all([
    packTextureFormat({...format,stem:'char-color',pixelFormat:'rgb',colorSpace:'srgb',profile:'C',webpEncoding:'lossy-rgb'},
      [mipChain(bitmap,'AC',2)],surfaces.codecs.C,tools,directory),
    packTextureFormat({...format,stem:'char-material',profile:'C',webpEncoding:'lossy-rgb-lossless-alpha'},
      [mipChain(bitmap,'NR',2)],surfaces.codecs.C,tools,directory),
    packTextureFormat({...format,stem:'char-normal',profile:'H'},[mipChain(bitmap,'NR',2)],surfaces.codecs.H,tools,directory),
  ]);
  const assets: PackFragment['assets'] = [];
  const shared = ['body-color', 'ocular-oral-color', 'body-normal', 'body-material', 'ocular-oral-detail',
    'face-detail', 'body-flow', 'groom', 'diffusion'];
  const slots: [string, number][] = [['albedo',0],['albedo',1],['normal',0],['material',0],['material',1],
    ['material',2],['flow',0],['flow',1]];
  for (const [i, name] of shared.entries()) {
    const id = `chimp/shared/${name}`;
    const tier = name === 'face-detail' ? 2 : 1;
    const group = tier === 1 ? 'chimp/shared' : 'chimp/detail';
    const array = slots[i] && { name: `chimp-${slots[i][0]}`, layer: slots[i][1] };
    const fallback = tier === 1 ? id + '.l00' : undefined;
    const isColor=i<2, isLut=name==='diffusion', isEtc=isColor||i>=3&&i<=5;
    const payload=isLut?lut:isColor?color:isEtc?detail:normal;
    const texture = { slot: name, channels: isColor?'AC':'NR', width: 128, height: 64, layers: 1, mipCount: isLut?1:2,
      colorSpace: isColor?'srgb' as const:'linear' as const, orientation: 'rd' as const, alphaMode: 'data' as const };
    assets.push(packedAsset({ id, directory: 'textures/chimp', filename: name+'.ktx2', kind: 'ktx2',
      tier, owner: 'char', group, ...(array ? { array } : {}), ...(fallback ? { fallback } : {}),
      texture, meta: { codec: isLut ? 'rgba8' : isEtc ? 'etc1s' : 'uastc' } }, payload.ktx));
    if (fallback) assets.push(packedAsset({ id: fallback, directory: 'textures/chimp', filename: name+'.l00.webp',
      kind: 'image', tier, owner: 'char', group: group+'-webp', ...(array ? { array } : {}), fallbackOf: id,
      texture: {...texture,width:isLut?128:64,height:isLut?64:32,mipCount:1} }, payload.webp[0]));
  }
  for (const family of ['adult-male', 'adult-female', 'juvenile', 'infant']) for (const lod of [0,3]) {
    assets.push(packedAsset({ id: `chimp/${family}/lod${lod}`, directory: 'models/chimp',
      filename: `chimp-${family}-lod${lod}.glb`, kind: 'glb', tier: lod === 0 ? 1 : 2, owner: 'char',
      group: lod === 0 ? 'chimp/lod0' : `chimp/${family}`, meta: { rigHash, vertices: 6, triangles: 2, decodedBytes: 210 },
      mesh: { vertices: 6, triangles: 2, decodedBytes: 210, requiredExtensions: meshExtensions, rigHash } }, glb));
  }
  assets.push({ ...assets.at(-1)!, entry: byId.get(legacyHeroId)!, data: data(legacyHeroId) });
  return fragment('chimp', assets);
}

async function publisherRoot(directory: string, name: string) {
  const root = join(directory, name);
  await mkdir(join(root, 'public/models'), { recursive: true });
  await writeFile(join(root, 'public/models/chimp-hero-adult.glb'), data(legacyHeroId));
  return root;
}

test('publisher merges both fragment orders, preserves foreign hashes, and retains one previous generation', async () => {
  await scratch(async directory => {
    const env = envFixture();
    const char = await characterFixture(directory);
    const [a, b, solo] = await Promise.all(['first', 'other', 'solo'].map(name => publisherRoot(directory, name)));
    const path = 'public/assets/manifest.json';
    const hero = char.assets.at(-1)!;
    assert.throws(() => publish([{ ...char, assets: [...char.assets.slice(0,-1), {
      ...hero, entry: { ...hero.entry, tier: 1 },
    }] }], 'write', a), /Conflicting legacy hero/);
    assert.throws(() => publish([{ ...char, assets: [...char.assets.slice(0,-1), {
      ...hero, entry: { ...hero.entry, id: 'chimp/legacy/wrong' },
    }] }], 'write', a), /Conflicting legacy hero/);
    assert.equal(existsSync(join(a,path)),false);
    assert.ok(publish([env, char], 'write', a));
    assert.ok(publish([char, env], 'write', b));
    assert.ok(publish([env], 'write', solo));
    const combined = readFileSync(join(a, path)), soloBytes = readFileSync(join(solo, path));
    assert.deepEqual(combined, readFileSync(join(b, path)));
    assert.ok(combined.length <= 20_000);
    assert.ok(soloBytes.length <= 20_000);
    const original = readJson<AssetManifest>(join(a, path));
    assert.equal(original.entries.filter(entry => entry.id === legacyHeroId).length, 1);
    assert.equal(expandManifest(original, a).filter(entry => entry.owner === 'env' &&
      entry.tier === 2 && entry.meta?.submanifest !== 1).length, 22);
    assert.ok(publish([env], 'check', a));
    const first = env.assets.find(asset => asset.entry.id === qualified('ground_2k_floor_ah'))!;
    const version = (n: number) => {
      const { file: _, bytes: _size, sha256: _digest, ...entry } = first.entry;
      const replacement = packedAsset({ ...entry, directory: dirname(first.entry.file),
        filename: 'replacement.ktx2', texture: first.texture }, Buffer.concat([first.data, Buffer.from([n])]));
      return { ...env, assets: env.assets.map(asset => asset === first ? replacement : asset) };
    };
    const two = version(2);
    assert.ok(publish([two], 'write', a));
    const prior = 'scripts/assets/inputs/kibale.previous-manifest.json';
    assert.deepEqual(readJson<AssetManifest>(join(a, prior)), original);
    verifyDigest(join(a, 'public', first.entry.file), first.entry.sha256);
    for (const entry of expandManifest(original, a)) verifyDigest(join(a, 'public', entry.file), entry.sha256);
    assert.ok(publish([two], 'check', a));
    assert.ok(publish([version(3)], 'write', a));
    assert.equal(existsSync(join(a, 'public', first.entry.file)), false);
    for (const entry of original.entries.filter(entry => entry.owner === 'char')) {
      assert.deepEqual(readJson<AssetManifest>(join(a, path)).entries.find(item => entry.id === item.id), entry);
      verifyDigest(join(a, 'public', entry.file), entry.sha256);
    }
    // The forest pack comes from another bake: publishing this one neither drops its entries nor removes its files.
    const listed = readJson<AssetManifest>(join(solo, path)), pack = forest[0], packFile = join(solo, 'public', pack.file);
    await mkdir(dirname(packFile), { recursive: true });
    await writeFile(packFile, data(pack.id));
    await writeFile(join(solo, path), canonical({ ...listed, entries: [...listed.entries, pack].sort((x, y) => x.id < y.id ? -1 : 1) }) + '\n');
    assert.ok(publish([version(4)], 'write', solo));
    assert.deepEqual(readJson<AssetManifest>(join(solo, path)).entries.find(entry => entry.id === pack.id), pack);
    verifyDigest(packFile, pack.sha256);
    console.log('Root manifests (solo, merged)', soloBytes.length, combined.length);
  });
});

test('publisher rejects over-budget canonical views independently of supplied view labels', () => {
  const descriptor = (id: string, owner: AssetEntry['owner'], bytes: number, tier: 1 | 2 = 1): AssetEntry =>
    ({ id, owner, bytes, tier, kind: 'glb', sha256: sha256(id), file: id+'.glb', group: id });
  assert.throws(() => verifyViewBudgets([descriptor('env', 'env', budgets.envColdBytes + 1)]), /Environment cold.*4440001/);
  assert.throws(() => verifyViewBudgets([descriptor('char', 'char', budgets.charColdBytes + 1)]), /Character cold.*2860001/);
  assert.throws(() => verifyViewBudgets([descriptor('common', 'common', budgets.commonBytes + 1)]), /Common cold.*680001/);
  assert.throws(() => verifyViewBudgets([descriptor('chimp/a/lod3', 'char', 860_001, 2)]), /Focal LOD3.*860001/);
  const focal = ['a','b','c','d'].map((name, index) => descriptor(`chimp/${name}/lod3`,'char',
    index === 0 ? 760_001 : 750_000,2));
  assert.throws(() => verifyViewBudgets(focal), /All focal LOD3 files.*3010001/);
  const atCold = [descriptor('env', 'env', budgets.envColdBytes), descriptor('char', 'char', budgets.charColdBytes),
    descriptor('common', 'common', budgets.commonBytes)];
  assert.throws(() => verifyViewBudgets([...atCold, descriptor(legacyHeroId, 'char', 1, 2)]), /Combined cold.*7980001/);
  assert.throws(() => verifyViewBudgets([...atCold, descriptor('detail', 'char', 2_450_001, 2)]), /Combined extended cold.*10430001/);
  const lut = descriptor('chimp/shared/diffusion','char',20_000);
  const fallback = {...descriptor('chimp/shared/diffusion.l00','char',20_000),kind:'image' as const};
  const maps = (ktx: number, webp: number, flowKtx = 0, flowWebp = 0) => {
    const pair=(name:string,codec:string,ktx:number,webp:number)=>{
      const id='chimp/shared/'+name;
      return [{...descriptor(id,'char',ktx),kind:'ktx2' as const,fallback:id+'.l00',meta:{codec}},
        {...descriptor(id+'.l00','char',webp),kind:'image' as const}];
    };
    return [...pair('body-color','etc1s',ktx,webp),...pair('body-flow','uastc',flowKtx,flowWebp),
      {...lut,kind:'ktx2' as const,fallback:fallback.id,meta:{codec:'rgba8'}},fallback];
  };
  assert.throws(()=>verifyViewBudgets(maps(1_580_001,1)),/Character primary maps.*1600001/);
  assert.throws(()=>verifyViewBudgets(maps(1,1_580_001)),/Character fallback maps.*1600001/);
  const families=['adult-male','adult-female','juvenile','infant'];
  const lod0=families.map(family=>descriptor(`chimp/${family}/lod0`,'char',100_000));
  assert.throws(()=>verifyViewBudgets([{...lod0[0],bytes:100_001},...lod0.slice(1)]),/Character LOD0.*400001/);
  assert.throws(()=>verifyViewBudgets([descriptor('chimp/shared/face-detail','char',300_001,2)]),/Character face detail.*300001/);
  const heroes=families.map((family,i)=>descriptor(`chimp/${family}/lod3`,'char',i===1?860_000:600_000,2));
  assert.throws(()=>verifyViewBudgets([...lod0,...heroes,...maps(923_000,923_001,657_000,656_999)]),
    /Character cold-astc-only chimp\/adult-female\/lod3: 2860001/);
  assert.throws(()=>verifyViewBudgets([descriptor('common','common',680_000)],1),/Common cold.*680001/);
});

test('publisher rejects foreign fallback parents and mismatched lane contracts', () => {
  const source = envFixture();
  const primary = source.assets.find(asset => asset.entry.id === qualified('ground_512_ah'))!;
  const first = source.assets.find(asset => asset.entry.id === primary.entry.fallback)!;
  const testInvalid = (replace: Partial<typeof first>, error: RegExp) => {
    const assets = source.assets.map(asset => asset === first ? { ...asset, ...replace } : asset);
    assert.throws(() => verifyFragments([{ ...source, assets }]), error);
  };
  testInvalid({ fallbackOf: qualified('ground_256_nr') }, /Wrong logical fallback parent|Fallback dimensions or layers/);
  testInvalid({ entry: { ...first.entry, group: 'other-webp' } }, /Fallback format mismatch/);
  testInvalid({ entry: { ...first.entry, owner: 'char' } }, /Fallback format mismatch/);
  testInvalid({ entry: { ...first.entry, kind: 'bin' } }, /Fallback format mismatch/);
  testInvalid({ entry: { ...first.entry, tier: 2 } }, /Fallback format mismatch/);
  testInvalid({ texture: { ...first.texture!, height: 254 } }, /Fallback dimensions or layers/);
  testInvalid({ texture: { ...first.texture!, channels: 'NR' } }, /Fallback format mismatch/);
  testInvalid({ entry: { ...first.entry, array: { ...first.entry.array!, layer: 2 } } }, /Fallback dimensions or layers|Fallback array mismatch/);
});

test('calibration contains two finite sun-removed HDR fields and unconvolved SH', () => {
  const payload = data(qualified('kibale-ambient-v1'));
  assert.equal(payload.length, lightingBytes);
  assert.equal(payload.toString('ascii', 0, 4), 'KIB1');
  assert.deepEqual([payload.readUInt32LE(4), payload.readUInt32LE(8), payload.readUInt32LE(12)], [1, 128, 64]);
  const metadata = JSON.parse(data(qualified('kibale-lighting')).toString('utf8'));
  assert.equal(metadata.maxMix, 0.30);
  assert.equal(metadata.orientation, 'rd');
  const unit = new Float32Array(128 * 64 * 4).fill(1);
  const constant = radianceSH(unit, 128, 64);
  assert.ok(Math.abs(constant[0] - Math.sqrt(4 * Math.PI)) < 0.001);
  for (const value of constant.subarray(3)) assert.ok(Math.abs(value / constant[0]) <= 0.005);
  for (let field = 0; field < 2; field++) {
    const start = 16 + field * (28 * 4 + 128 * 64 * 8);
    const values = Array.from({ length: 28 }, (_, i) => payload.readFloatLE(start + i * 4));
    assert.ok(values.every(Number.isFinite));
    assert.ok(values[0] > 0 && values[1] > 0 && values[2] > 0 && values[27] > 0);
    const stats = metadata.fields[field];
    assert.equal(stats.sha256, sources.downloads.find(row => row.id === stats.id && row.role === 'hdri')!.sha256);
    assert.ok(stats.removed > 0 && stats.cap < stats.peakValue);
    let sum = 0, weights = 0, peak = 0;
    for (let y = 0; y < 64; y++) for (let x = 0; x < 128; x++) {
      const offset = start + 28 * 4 + (y * 128 + x) * 8;
      const rgb = [0, 2, 4].map(lane => DataUtils.fromHalfFloat(payload.readUInt16LE(offset + lane)));
      assert.ok(rgb.every(value => Number.isFinite(value) && value >= 0));
      assert.equal(payload.readUInt16LE(offset + 6), 0x3c00);
      const luminance = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
      if (y < 32) {
        const weight = Math.sin(Math.PI * (y + 0.5) / 64);
        sum += luminance * weight;
        weights += weight;
      }
      peak = Math.max(peak, luminance);
    }
    assert.ok(Math.abs(sum / weights - 1) < 0.005);
    assert.ok(peak > 1.7 && peak <= stats.cap / stats.originalScale + 0.04);
  }
});

interface Document {
  meshes: { extras: { kibale: { ranges: DrawRange[]; stride: number; version: number } } }[];
  extensionsRequired: string[];
  bufferViews: { byteLength: number; byteStride?: number;
    extensions: { EXT_meshopt_compression: { byteOffset: number; filter: string } } }[];
}

async function loadedMeshes() {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  return Promise.all(models.map(async entry => {
    const glb = data(entry.id);
    const { json, bin } = readGlb(glb);
    const document = json as Document;
    const parsed = await loader.parseAsync(Uint8Array.from(glb).buffer, '');
    assert.equal(parsed.scene.children.length, 1);
    const mesh = parsed.scene.children[0] as Mesh;
    assert.ok(mesh.isMesh);
    assert.ok(mesh.matrix.equals(new Matrix4()));
    assert.equal(mesh.geometry.groups.length, 0);
    return { geometry: mesh.geometry, group: entry.group.split('/')[1], document, bin, entry,
      ranges: document.meshes[0].extras.kibale.ranges };
  }));
}

test('all 258 ranges round-trip through GLTFLoader with the packed interleaved layout', async () => {
  const groups = await loadedMeshes();
  let count = 0, decodedBytes = 0;
  for (const { geometry, group, document, bin, entry, ranges } of groups) {
    const expected = recipes.rows.filter(([, family]) => group === family).flatMap(([id, , variants, tri0, tri1, tri2]) =>
      Array.from({ length: variants }, (_, v) => [tri0, tri1, tri2].map((triangles, lod) =>
        ({ name: `${id}-v${String(v).padStart(2, '0')}-l${lod}`, triangles }))).flat());
    assert.deepEqual(ranges.map(range => range[0]), expected.map(range => range.name));
    assert.deepEqual(document.extensionsRequired, meshExtensions);
    const extras = document.meshes[0].extras.kibale;
    assert.equal(extras.stride, 32);
    assert.equal(extras.version, 1);
    assert.equal(document.bufferViews[0].byteStride, 32);
    assert.equal(document.bufferViews[1].byteStride, undefined);
    for (const [i, view] of document.bufferViews.entries()) {
      const stream = view.extensions.EXT_meshopt_compression;
      assert.equal(stream.filter, 'NONE');
      assert.equal(bin[stream.byteOffset], [0xa0, 0xe1][i]);
    }
    const offsets = [0, 12, 16, 20, 24, 28];
    const names = ['position', 'normal', 'uv', 'tangent', '_crown', '_bend'];
    assert.deepEqual(Object.keys(geometry.attributes).sort(), names.slice().sort());
    for (const [i, name] of names.entries()) {
      const attr = geometry.getAttribute(name);
      assert.ok('data' in attr, name);
      const stride = attr.array.BYTES_PER_ELEMENT;
      assert.equal(attr.data.stride * stride, 32);
      assert.equal(attr.offset * stride, offsets[i]);
      assert.equal(attr.normalized, i > 0);
    }
    const pos = geometry.getAttribute('position'), normal = geometry.getAttribute('normal');
    const uv = geometry.getAttribute('uv');
    const tangent = geometry.getAttribute('tangent'), crown = geometry.getAttribute('_crown'), bend = geometry.getAttribute('_bend');
    const indices = geometry.getIndex()!;
    assert.ok(indices.array instanceof Uint16Array);
    let vertices = 0, index = 0;
    for (const [rangeIndex, range] of ranges.entries()) {
      const [name, start, length, from, indicesCount, , ...bounds] = range;
      assert.equal(start, vertices, name);
      assert.equal(from, index, name);
      assert.ok(indicesCount / 3 <= expected[rangeIndex].triangles && indicesCount % 3 === 0);
      const values = [[], [], []] as number[][];
      for (let v = start; v < start + length; v++) {
        const p = [pos.getX(v), pos.getY(v), pos.getZ(v)];
        assert.ok(p.every(Number.isFinite));
        p.forEach((value, axis) => values[axis].push(value));
        const n: Vec3 = [normal.getX(v), normal.getY(v), normal.getZ(v)];
        const t: Vec3 = [tangent.getX(v), tangent.getY(v), tangent.getZ(v)];
        const c: Vec3 = [crown.getX(v), crown.getY(v), crown.getZ(v)];
        for (const unit of [n, t, c]) assert.ok(Math.abs(Math.hypot(...unit) - 1) <= 0.02, `${name} normalized vector`);
        assert.ok(Math.abs(dot(n, t)) <= 0.035, `${name} tangent`);
        assert.equal(Math.abs(tangent.getW(v)), 1);
        assert.ok(bend.getZ(v) >= 0.349 && Math.round(bend.getW(v) * 255) <= 12);
      }
      values.forEach((values, axis) => {
        const low = Math.min(...values) - bounds[axis], high = bounds[axis + 3] - Math.max(...values);
        assert.ok(low >= 0 && low < 1.1e-6 && high >= 0 && high < 1.1e-6, `${name} conservative bounds`);
      });
      const edges = new Map<string, { count: number; direction: number }>();
      const positions = new Float32Array(indicesCount*3), normals = new Float32Array(indicesCount*3);
      const coords = new Float32Array(indicesCount*2);
      const keyOf = (v: number) => `${pos.getX(v)}/${pos.getY(v)}/${pos.getZ(v)}`;
      for (let i = from; i < from + indicesCount; i += 3) {
        const ids = [indices.getX(i), indices.getX(i + 1), indices.getX(i + 2)];
        assert.ok(ids.every(v => start <= v && v < start + length), name);
        const [a, b, c] = ids.map(v => [pos.getX(v), pos.getY(v), pos.getZ(v)] as Vec3);
        assert.ok(Math.hypot(...cross(sub(b, a), sub(c, a))) > 1e-10, `${name} degenerate triangle`);
        assert.equal(new Set(ids.map(v => bend.getW(v))).size, 1, `${name} per-face material`);
        for (let c = 0; c < 3; c++) {
          const v = ids[c], offset = i-from+c;
          positions.set([pos.getX(v),pos.getY(v),pos.getZ(v)],offset*3);
          normals.set([normal.getX(v),normal.getY(v),normal.getZ(v)],offset*3);
          coords.set([uv.getX(v),uv.getY(v)],offset*2);
        }
        const [u,v,s,t,p,q] = coords.subarray((i-from)*2,(i-from)*2+6);
        assert.ok(Math.abs((s-u)*(q-v)-(t-v)*(p-u))>=1e-8, `${name} singular UV ${(i-from)/3}`);
        for (let edge = 0; edge < 3; edge++) {
          const v = keyOf(ids[edge]), w = keyOf(ids[(edge + 1) % 3]);
          const key = v < w ? `${v}/${w}` : `${w}/${v}`;
          const seen = edges.get(key) ?? { count: 0, direction: 0 };
          seen.count++;
          seen.direction += v < w ? 1 : -1;
          edges.set(key, seen);
        }
      }
      await MikkTSpace.ready;
      const reference = MikkTSpace.generateTangents(positions,normals,coords);
      for (let i=0; i<indicesCount; i++) {
        const v = indices.getX(i+from);
        const agreement = dot([tangent.getX(v),tangent.getY(v),tangent.getZ(v)], [reference[i*4],reference[i*4+1],reference[i*4+2]]);
        assert.ok(agreement > 0, `${name} tangent direction at corner ${i}: ${agreement}`);
        assert.equal(tangent.getW(v),-reference[i*4+3],`${name} tangent sign at corner ${i}`);
      }
      const openSkin = group === 'crown' || group === 'understory' || /^(cast-leaf|nest|pod)-/.test(name);
      for (const [key, { count, direction }] of edges) {
        assert.ok((count === 2 && direction === 0) || (openSkin && count === 1), `${name} edge ${key}`);
      }
      vertices += length;
      index += indicesCount;
    }
    count += ranges.length;
    assert.equal(vertices, pos.count);
    assert.equal(index, indices.count);
    assert.deepEqual(document.bufferViews.map(view => view.byteLength), [vertices*32,index*2]);
    decodedBytes += vertices * 32 + index * 2;
    withinBytes(group, entry.bytes, recipes.groups[group]);
  }
  assert.equal(models.length, 5);
  assert.equal(count, 258);
  withinBytes('resident packed geometry', decodedBytes, geometryLimit);
});

function projectedMask(faces: Vec3[][], yaw: number, pitch: number): Uint8Array {
  const side = 28;
  const right: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
  const up: Vec3 = [-Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), -Math.cos(yaw) * Math.sin(pitch)];
  const pixels = new Uint8Array(side ** 2);
  const edge = (ax: number, ay: number, bx: number, by: number, x: number, y: number) =>
    (x - ax) * (by - ay) - (y - ay) * (bx - ax);
  for (const triangle of faces) {
    const [a, b, c] = triangle.map(p => [(dot(p, right) / 2.6 + 0.5) * side, (dot(p, up) / 2.6 + 0.5) * side]);
    const area = edge(a[0], a[1], b[0], b[1], c[0], c[1]);
    if (Math.abs(area) < 1e-6) continue;
    const sign = Math.sign(area);
    const lowX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const lowY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const highX = Math.min(side - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const highY = Math.min(side - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let y = lowY; y <= highY; y++) for (let x = lowX; x <= highX; x++) {
      if (sign * edge(a[0], a[1], b[0], b[1], x + 0.5, y + 0.5) >= 0 &&
          sign * edge(b[0], b[1], c[0], c[1], x + 0.5, y + 0.5) >= 0 &&
          sign * edge(c[0], c[1], a[0], a[1], x + 0.5, y + 0.5) >= 0) pixels[y * side + x] = 1;
    }
  }
  return pixels;
}

function decodedBoughPhyllotaxis(geometry: BufferGeometry, range: DrawRange) {
  const pos=geometry.getAttribute('position'), uv=geometry.getAttribute('uv'), bend=geometry.getAttribute('_bend');
  const index=geometry.getIndex()!, adjacency=new Map<string,Set<string>>(), ids=new Map<string,number>();
  const point=(v:number):Vec3=>[pos.getX(v),pos.getY(v),pos.getZ(v)];
  const stem=Array.from({length:5},()=>new Map<string,Vec3>());
  for(let j=range[3];j<range[3]+range[4];j+=3){
    const face=[0,1,2].map(c=>index.getX(j+c));
    if(Math.round(bend.getW(face[0])*255)===9){
      for(const v of face){
        const p=point(v);
        stem[Math.round(p[1]*4)].set(p.join('/'),p);
      }
      continue;
    }
    const names=face.map(v=>[pos.getX(v),pos.getY(v),pos.getZ(v)].join('/'));
    for(let c=0;c<3;c++){
      const name=names[c], next=adjacency.get(name)??new Set();
      next.add(names[(c+1)%3]);next.add(names[(c+2)%3]);
      adjacency.set(name,next);ids.set(name,face[c]);
    }
  }
  const leaves=[], visited=new Set<string>();
  for(const start of adjacency.keys()){
    if(visited.has(start)) continue;
    const connected=[start];
    visited.add(start);
    for(const key of connected) for(const neighbor of adjacency.get(key)!) if(!visited.has(neighbor)){
      connected.push(neighbor);
      visited.add(neighbor);
    }
    const indices=connected.map(key=>ids.get(key)!);
    const root=indices.find(v=>uv.getY(v)===1),tip=indices.find(v=>uv.getY(v)===0);
    const ridge=indices.find(v=>uv.getY(v)>0&&uv.getY(v)<1&&Math.abs(uv.getX(v)-.5)<1/65535);
    assert.ok(root!==undefined&&tip!==undefined&&ridge!==undefined,range[0]);
    leaves.push({root:point(root),tip:point(tip),ridge:point(ridge)});
  }
  const centers=stem.map(ring=>{
    assert.ok(ring.size>=6,range[0]);
    return [0,1,2].map(axis=>[...ring.values()].reduce((sum,p)=>sum+p[axis],0)/ring.size) as Vec3;
  });
  const variant=Number(/-v(\d+)-l0$/.exec(range[0])![1]);
  const degrees=(v:Vec3)=>Math.atan2(v[2],v[0])*180/Math.PI;
  const yaw=degrees(sub(centers[4],centers[0]))-180*(variant%2);
  let last=0,minSpacing=Infinity,maxAttachment=0,maxRidge=0,maxTip=0;
  const circularError=(delta:number)=>Math.abs(delta-360*Math.round(delta/360));
  for(const [ordinal,{root,tip,ridge}] of leaves.sort((a,b)=>a.root[1]-b.root[1]).entries()){
    const station=root[1], interval=Math.floor(station*4);
    const center=centers[interval].map((v,axis)=>v+(centers[interval+1][axis]-v)*(station*4-interval)) as Vec3;
    const radial=sub(root,center),expected=yaw+ordinal*137.5;
    const attachment=circularError(degrees(radial)-expected);
    const emerging=circularError(degrees(sub(ridge,root))-expected);
    const delivered=circularError(degrees(sub(tip,root))-expected);
    assert.ok(station-last>.010,`${range[0]} leaf ${ordinal} station ${station} after ${last}`);
    assert.ok(Math.hypot(radial[0],radial[2])>=.002,`${range[0]} leaf ${ordinal} radial attachment`);
    assert.ok(Math.max(attachment,emerging,delivered)<=9.1,
      `${range[0]} leaf ${ordinal} phase errors ${attachment}/${emerging}/${delivered}`);
    minSpacing=Math.min(minSpacing,station-last);
    maxAttachment=Math.max(maxAttachment,attachment);
    maxRidge=Math.max(maxRidge,emerging);
    maxTip=Math.max(maxTip,delivered);
    last=station;
  }
  return { blades:leaves.length,minSpacing,maxAttachment,maxRidge,maxTip };
}

test('all decoded bough LODs stay within 10% coverage across 108 views', async () => {
  const crown = (await loadedMeshes()).find(group => group.group === 'crown')!;
  const sprays=crown.ranges.filter(range=>range[0].endsWith('-l0')).map(range=>decodedBoughPhyllotaxis(crown.geometry,range));
  assert.deepEqual(sprays.map(spray=>spray.blades),[16,18,20,22,18,20,22,24,14,16,18]);
  console.log('Decoded bough stations and max phyllotaxis errors',Math.min(...sprays.map(s=>s.minSpacing)),
    ...(['maxAttachment','maxRidge','maxTip'] as const).map(key=>Math.max(...sprays.map(s=>s[key]))));
  await scratch(async directory => {
    const atlas = await transcodePixels(join('public', byId.get(qualified('leaf_1k_ac'))!.file),
      join(directory, 'bough-leaf.ktx2'), verifyTools());
    const result = measureBoughHandoffs(crown.geometry, crown.ranges, { pixels: atlas.layer(0,0), width: 1024 });
    assert.equal(result.comparisons, 2376);
    assert.deepEqual(result.errors, []);
    console.log('Decoded bough area maxima', result.maxRaw, result.maxMasked);
  });
});

test('decoded plants are curved and anchored, liana tops are rigid, and mineral envelopes differ', async () => {
  const groups = await loadedMeshes();
  const names = new Set<string>();
  for (const { geometry, ranges, group } of groups) {
    const position = geometry.getAttribute('position'), bend = geometry.getAttribute('_bend'), uv = geometry.getAttribute('uv');
    const index = geometry.getIndex()!;
    const point = (i: number) => new Vector3(position.getX(i), position.getY(i), position.getZ(i));
    for (const range of ranges) {
      names.add(range[0].slice(0, -3));
      if (group === 'crown' || group === 'understory') {
        let root = 0, bendable = 0;
        const leaves = new Map<string, Vector3>(), stems: Triangle[] = [];
        for (let i = range[3]; i < range[3]+range[4]; i += 3) {
          const [a, b, c] = [index.getX(i),index.getX(i+1),index.getX(i+2)];
          if (Math.round(bend.getW(a)*255) === 9) stems.push(new Triangle(point(a),point(b),point(c)));
        }
        const closest = new Vector3();
        const pinnaTips: Vector3[] = [];
        for (let i = range[1]; i < range[1] + range[2]; i++) {
          if (Math.hypot(position.getX(i), position.getY(i), position.getZ(i)) < 0.05) root++;
          if (bend.getY(i) > 0) bendable++;
          if (bend.getW(i) < 8/255 && Math.abs(uv.getX(i)-.5) < 1/65535 && uv.getY(i) === 1) {
            const anchor = point(i);
            leaves.set(anchor.toArray().join('/'),anchor);
          }
          if (range[0].startsWith('fern-') && Math.round(bend.getW(i)*255) === 3 &&
              Math.abs(uv.getX(i)-.5) < 1/65535 && uv.getY(i) === 0) pinnaTips.push(point(i));
        }
        assert.ok(root > 0 && bendable > 0, `${range[0]} lacks plant anchor or bend`);
        assert.ok(leaves.size > 0, `${range[0]} missing blade roots`);
        if (range[0].startsWith('epiphyte') && range[0].endsWith('l0')) {
          assert.equal(leaves.size, range[0].includes('v00') ? 5 : 7);
        }
        for (const anchor of leaves.values()) {
          const attached = stems.length ? stems.some(stem => stem.closestPointToPoint(anchor,closest).distanceTo(anchor) <= .011) :
            anchor.length() < 1e-6;
          assert.ok(attached, `${range[0]} detached blade at ${anchor.toArray()}`);
        }
        for (const tip of pinnaTips) {
          assert.ok([...leaves.values()].some(anchor => tip.distanceTo(anchor) <= .160001), `${range[0]} pinna exceeds 0.16 m`);
        }
        const dimensions = [range[9] - range[6], range[10] - range[7], range[11] - range[8]];
        assert.ok(dimensions.every(value => value > 0.024), range[0]);
      }
      if (range[0].startsWith('liana')) {
        for (let i = range[1]; i < range[1] + range[2]; i++) {
          if (position.getY(i) > -0.010) {
            assert.equal(bend.getX(i), 0, range[0]);
            assert.equal(bend.getY(i), 0, range[0]);
          }
        }
      }
      if (/^(nest|fallen-fruit|twig|pod|cast-leaf|pebble)-/.test(range[0])) {
        for (let i = range[1]; i < range[1]+range[2]; i++) {
          assert.equal(bend.getX(i),0,range[0]);
          assert.equal(bend.getY(i),0,range[0]);
        }
      }
    }
  }
  assert.equal(names.size, 86);
  const stone = groups.find(group => group.group === 'stone')!;
  const minerals = stone.ranges.filter(range => /^boulder-.*-l0$/.test(range[0]));
  assert.equal(new Set(minerals.map(range => canonical(range.slice(6, 12).map(value => Math.round(Number(value) * 100))))).size, 6);
  const projectionHashes = [];
  for (const range of minerals) {
    const positions = stone.geometry.getAttribute('position');
    const index = stone.geometry.getIndex()!;
    const triangles: Vec3[][] = [];
    for (let i = range[1]; i < range[1]+range[2]; i++) {
      assert.ok(Math.hypot(positions.getX(i),positions.getZ(i)) <= 1.000001, `${range[0]} radial envelope`);
    }
    for (let i = range[3]; i < range[3] + range[4]; i += 3) {
      triangles.push([0, 1, 2].map(c => {
        const v = index.getX(i + c);
        return [positions.getX(v), positions.getY(v), positions.getZ(v)];
      }));
    }
    const views = [];
    for (let yaw = 0; yaw < 360; yaw += 10) for (const pitch of [-30, 0, 30]) {
      const mask = projectedMask(triangles, yaw * Math.PI / 180, pitch * Math.PI / 180);
      assert.ok(mask.reduce((a, b) => a + b, 0) >= 32, `${range[0]} obscured at ${yaw}/${pitch}`);
      views.push(Buffer.from(mask));
    }
    projectionHashes.push(sha256(Buffer.concat(views)));
  }
  assert.equal(new Set(projectionHashes).size, 6);
  const material = JSON.parse(data(qualified('kibale-materials')).toString('utf8'));
  assert.deepEqual(material.fruitColors, fruitColors);
  assert.deepEqual(material.atlas.map((cell: { id: string }) => cell.id), surfaces.atlasCells);
  assert.ok(material.atlas.every((cell: { hull: unknown[] }) => cell.hull.length <= 16));
});

test('decoded mineral cuts, log capsules, split toes and remodeled blades retain their geometry', async () => {
  let wedgeArea=Infinity, logRadius=0, toeGap=Infinity, fernPinnae=0, paddles=0;
  for(const {geometry,ranges} of await loadedMeshes()){
    const index=geometry.getIndex()!, positions=geometry.getAttribute('position');
    const bend=geometry.getAttribute('_bend'), uv=geometry.getAttribute('uv');
    const point=(i:number):Vec3=>[positions.getX(i),positions.getY(i),positions.getZ(i)];
    for(const range of ranges){
      const [name,start,count,first,length]=range;
      if(name.startsWith('boulder-v01-')){
        const radians=32*Math.PI/180, plane:Vec3=[Math.sin(radians),-Math.cos(radians),0];
        const level=name.endsWith('-l2')?.44:.423;
        let area=0;
        for(let i=first;i<first+length;i+=3){
          const p=[0,1,2].map(k=>point(index.getX(i+k)));
          if(p.every(q=>Math.abs(dot(q,plane)-level)<=2e-6)) area+=Math.hypot(...cross(sub(p[1],p[0]),sub(p[2],p[0])))/2;
        }
        assert.ok(area>.01,`${name} lacks a triangulated 32° face`);
        wedgeArea=Math.min(wedgeArea,area);
      }
      if(name.startsWith('nurse-log-')){
        for(let i=start;i<start+count;i++) {
          const [,y,z]=point(i);
          logRadius=Math.max(logRadius,Math.hypot(y,z));
        }
        assert.ok(logRadius<=1,name);
      }
      if(name.startsWith('plank-v01-')){
        const tips=new Set<number>();
        for(let i=start;i<start+count;i++) if(positions.getX(i)>.999999) tips.add(positions.getZ(i));
        const ordered=[...tips].sort((a,b)=>a-b);
        assert.equal(ordered.length,2,name);
        assert.ok(ordered[0]<-.05&&ordered[1]>.05,name);
        toeGap=Math.min(toeGap,ordered[1]-ordered[0]);
      }
      if(/^(fern|marantaceae|aframomum)-.*-l0$/.test(name)){
        let leafFaces=0;
        const roots=new Set<string>(), midribs=new Set<string>();
        for(let j=first;j<first+length;j+=3){
          const v=index.getX(j);
          if(Math.round(bend.getW(v)*255)===9) continue;
          leafFaces++;
          for(let k=0;k<3;k++){
            const v=index.getX(j+k);
            if(Math.abs(uv.getX(v)-.5)>1/65535) continue;
            if(uv.getY(v)===1) roots.add(point(v).join('/'));
            if(uv.getY(v)>0&&uv.getY(v)<1) midribs.add(point(v).join('/'));
          }
        }
        const fern=name.startsWith('fern');
        // Two fern pinnae leave opposite sides of each shared rachis station.
        assert.equal(leafFaces,roots.size*(fern?8:12),name);
        assert.equal(midribs.size,roots.size*(fern?2:3),name);
        if(fern) fernPinnae+=2*roots.size;
        else paddles+=roots.size;
      }
    }
  }
  assert.equal(fernPinnae,136);
  assert.equal(paddles,33);
  console.log('Decoded shape limits',canonical({wedgeMinArea:wedgeArea,logRadius,toeGap,fernPinnae,paddles}));
});

test('decoded nest arcs, twig junctions and open pod lips preserve their construction', async () => {
  const detail=(await loadedMeshes()).find(group=>group.group==='details')!;
  const positions=detail.geometry.getAttribute('position'), index=detail.geometry.getIndex()!;
  const point=(v:number):Vec3=>[positions.getX(v),positions.getY(v),positions.getZ(v)];
  let arcs=0, forks=0, pods=0;
  for(const range of detail.ranges.filter(range=>range[0].endsWith('-l0'))){
    const [id,,,offset,count]=range;
    const faces=Array.from({length:count/3},(_,i)=>[0,1,2].map(k=>point(index.getX(offset+i*3+k))));
    if(id.startsWith('nest-')){
      const links=new Map<string,number[]>();
      for(const [i,face] of faces.entries()) for(const p of face){
        const key=p.join('/');
        const connected=links.get(key)??[];
        connected.push(i);
        links.set(key,connected);
      }
      const seen=new Set<number>();
      const countByComponent=[];
      for(const [i] of faces.entries()){
        if(seen.has(i)) continue;
        const connected=[i];
        seen.add(i);
        for(const tri of connected) for(const p of faces[tri]) for(const adjacent of links.get(p.join('/'))!){
          if(seen.has(adjacent)) continue;
          connected.push(adjacent);
          seen.add(adjacent);
        }
        countByComponent.push(connected.length);
      }
      const woven=countByComponent.filter(count=>count===64).length;
      assert.equal(woven,6+Number(id.slice(6,8)),id);
      arcs+=woven;
    }
    if(id.startsWith('twig-')&&!id.includes('v00')){
      const variant=Number(id.slice(6,8));
      const joint:Vec3=[0,.018,variant*.003];
      assert.ok(faces.flat().some(p=>Math.hypot(...sub(p,joint))<1e-6),id);
      const direction:Vec3=[.095+.06*variant,0,variant*.006];
      const ring=[...new Map(faces.flat().filter(p=>Math.abs(dot(sub(p,joint),direction))<2e-7&&
        Math.abs(Math.hypot(...sub(p,joint))-.006)<1e-6).map(p=>[p.join('/'),p])).values()];
      assert.equal(ring.length,3,id);
      for(let c=0;c<3;c++) assert.ok(Math.abs(ring.reduce((sum,p)=>sum+p[c],0)/3-joint[c])<1e-6,id);
      forks++;
    }
    if(id.startsWith('pod-')){
      assert.ok(faces.some(face=>face.every(p=>p[2]>.002)),id);
      assert.ok(faces.some(face=>face.every(p=>p[2]<-.002)),id);
      for(const face of faces) assert.ok(face.every(p=>p[2]>=0)||face.every(p=>p[2]<=0),id);
      pods++;
    }
  }
  assert.deepEqual([arcs,forks,pods],[21,3,3]);
  console.log('Decoded woven arcs, joined twigs and open pods',arcs,forks,pods);
});

function heights(triangles: Vector3[][], x: number, z: number): number {
  let height = -Infinity;
  for (const [a, b, c] of triangles) {
    const det = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
    if (Math.abs(det) < 1e-11) continue;
    const s = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / det;
    const t = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / det;
    if (s >= -1e-8 && t >= -1e-8 && s + t <= 1 + 1e-8) height = Math.max(height, a.y * s + b.y * t + c.y * (1 - s - t));
  }
  return height;
}

test('walking strips keep matching decoded triangles within 2 mm and 5 mm across all LODs', async () => {
  const groups = await loadedMeshes();
  let near = 0, far = 0;
  let maxNear = 0, maxFar = 0;
  for (const { geometry, ranges } of groups) {
    const pos = geometry.getAttribute('position'), indices = geometry.getIndex()!;
    for (let i = 0; i < ranges.length; i += 3) {
      const reference = ranges[i];
      if (reference[17] === 0) continue;
      const [sx, sy, sz] = [reference[12], reference[13], reference[14]];
      const turn = new Quaternion().setFromEuler(new Euler(0, 1.8, 0.14));
      const patches = [0, 1, 2].map(lod => {
        const range = ranges[i + lod];
        assert.equal(range[16], 0);
        assert.equal(range[17], reference[17]);
        const placement = new Matrix4().compose(new Vector3(lod === 2 ? -4010 : 0.35, -0.2, lod === 2 ? 3950 : 1.1), turn,
          new Vector3(sx, sy, sz));
        const faces = [];
        for (let tri = 0; tri < range[4]/3; tri++) {
          const p = [0, 1, 2].map(lane => {
            const index = indices.getX(range[3] + tri * 3 + lane);
            return new Vector3(pos.getX(index), pos.getY(index), pos.getZ(index)).applyMatrix4(placement);
          });
          const n = p[1].clone().sub(p[0]).cross(p[2].clone().sub(p[0])).normalize();
          if (tri < range[17]) assert.ok(n.y > 0.6, range[0]);
          if (lod === 2) p.forEach(v => v.add(new Vector3(4010.35, 0, -3948.9)));
          faces.push(p);
        }
        return faces;
      });
      const referenceFaces = patches[0].slice(0,reference[17]);
      const flat = referenceFaces.flat();
      const minX = Math.min(...flat.map(p => p.x)), maxX = Math.max(...flat.map(p => p.x));
      const minZ = Math.min(...flat.map(p => p.z)), maxZ = Math.max(...flat.map(p => p.z));
      for (let x = minX; x <= maxX; x += 0.020) for (let z = minZ; z <= maxZ; z += 0.020) {
        const y = heights(referenceFaces, x, z);
        if (!Number.isFinite(y)) continue;
        const close = Math.max(Math.abs(y - heights(patches[0], x, z)),Math.abs(y - heights(patches[1], x, z)));
        const distance = Math.abs(y - heights(patches[2], x, z));
        assert.ok(close <= 0.002, `${reference[0]} near support ${close} m`);
        assert.ok(distance <= 0.005, `${reference[0]} far support ${distance} m`);
        maxNear = Math.max(maxNear,close); maxFar = Math.max(maxFar,distance);
        near++; far++;
      }
    }
  }
  assert.ok(near > 10000 && far > 10000);
  console.log('Decoded support samples (near/far) and deviations in mm', near, far, 1000*maxNear, 1000*maxFar);
});

test('the 54 decoded support ranges retain the pinned vertices and diagonals', async () => {
  const patches: Record<string, string[]> = {};
  for (const { geometry, ranges } of await loadedMeshes()) {
    const positions = geometry.getAttribute('position'), index = geometry.getIndex()!;
    for (const range of ranges.filter(range => range[17])) {
      patches[range[0]] = Array.from({length:range[17]},(_,triangle) => {
        const vertices = [0,1,2].map(c => {
          const v = index.getX(range[3]+3*triangle+c);
          return [positions.getX(v),positions.getY(v),positions.getZ(v)].join(',');
        });
        return vertices.map((_,i) => [...vertices.slice(i),...vertices.slice(0,i)].join(';')).sort()[0];
      }).sort();
    }
  }
  assert.equal(Object.keys(patches).length,54);
  assert.equal(sha256(canonical(patches)),'5c398b8fe22cbb900a93f4b6618a9c9aa9f818693e51c8b962e4427a44fd6a08');
});

test('crown atlas includes both hemispheres and preserves coverage across far tiers', async () => {
  const tools = verifyTools();
  await scratch(async directory => {
    const high = await transcode(qualified('crown_384_ac'), directory, tools.ktx);
    const smooth = await transcode(qualified('crown_192_ac'), directory, tools.ktx);
    const dataMap = await transcode(qualified('crown_192_nd'), directory, tools.ktx);
    const metadata = JSON.parse(data(qualified('kibale-materials')).toString('utf8')).crown;
    assert.equal(metadata.layers.length, 12);
    assert.equal(metadata.maxMip, 3);
    assert.ok(metadata.layers.every((layer: { radius: number }) => layer.radius > 0));
    function coverage(texture: typeof high, layer: number, tileX: number, tileY: number) {
      const side = texture.width / 8;
      const offset = texture.levelIndex[0][0] + layer * texture.width ** 2 * 4;
      let sum = 0;
      for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
        sum += texture.bytes[offset + ((tileY * side + y) * texture.width + tileX * side + x) * 4 + 3] / 255;
      }
      return sum / (side - side / 6) ** 2;
    }
    let below = 0;
    for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) {
      if (octDirection((u + 0.5) / 8, (v + 0.5) / 8)[1] < 0) below++;
      for (let layer = 0; layer < 12; layer++) {
        const a = coverage(high, layer, u, v);
        const b = coverage(smooth, layer, u, v);
        assert.ok(a > 0.04 && b > 0.04, `Empty oct capture ${layer} ${u} ${v}`);
      }
    }
    assert.equal(below, 24);
    const directions = Array.from({ length: 64 }, (_, i) => octDirection((i % 8 + 0.5) / 8, ((i >> 3) + 0.5) / 8));
    for (let layer = 0; layer < 12; layer++) {
      const reference = directions.map((_, i) => coverage(high, layer, i % 8, i >> 3));
      const fallback = directions.map((_, i) => coverage(smooth, layer, i % 8, i >> 3));
      for (let yaw = 0; yaw < 360; yaw += 10) for (const pitch of [-30, 0, 30]) {
        const a = yaw * Math.PI / 180, b = pitch * Math.PI / 180;
        const view: Vec3 = [Math.cos(b) * Math.cos(a), Math.sin(b), Math.cos(b) * Math.sin(a)];
        const nearest = directions.map((dir, index) => ({ index, distance: 1 - dot(dir, view) }))
          .sort((a, b) => a.distance - b.distance).slice(0, 3);
        const projectedArea = (areas: number[]) => nearest.reduce((sum, { index, distance }) =>
          sum + areas[index] / Math.max(0.002, distance), 0);
        const area = projectedArea(reference);
        assert.ok(Math.abs(area - projectedArea(fallback)) / area <= 0.10, `Crown ${layer} at ${yaw}/${pitch}`);
      }
    }
    assert.equal(dataMap.layers, 12);
    assert.equal(dataMap.transfer, 1);
  });
});

test('decoded crown visibility preserves normals at every rendered mip', async () => {
  await scratch(async directory=>{
    const tools=verifyTools(), jobs=impostorJobs(surfaces).jobs;
    for(const width of [192,384]){
      const stem=`crown_${width}`;
      const job=jobs.find(({row})=>row[0]===stem+'_nd')!;
      const [ac,nd]=await Promise.all(['ac','nd'].map(channel=>transcodePixels(
        join('public',byId.get(qualified(`${stem}_${channel}`))!.file),join(directory,`${stem}-${channel}.ktx2`),tools)));
      const maxima=[];
      for(let m=0;m<4;m++){
        const report=qualityReport();
        for(let l=0;l<12;l++){
          const reference=job.pyramid[l][m];
          compareBitmap(`${stem} layer ${l} mip ${m} decoded visibility`,job.row,reference,nd.layer(l,m),report,
            {mask:{...reference,pixels:ac.layer(l,m)}});
        }
        maxima.push([report.normalMean,report.normalP95]);
      }
      console.log('Decoded visible crown ND by mip',width,canonical(maxima));
    }
  });
});

test('small crown mip cells keep the unscaled 2×2 alpha mean before encoding', async () => {
  const jobs=impostorJobs(surfaces).jobs;
  const high=jobs.find(job=>job.row[0]==='crown_384_ac')!;
  await scratch(async directory=>{
    const tools=verifyTools();
    let small=0, examples=0, drift=0;
    for(const width of [384,192]){
      const id=`crown_${width}_ac`, job=jobs.find(job=>job.row[0]===id)!;
      const decoded=await transcodePixels(join('public',byId.get(qualified(id))!.file),join(directory,id+'.ktx2'),tools);
      for(let layer=0;layer<12;layer++) for(let mip=(width===384?1:0);mip<4;mip++){
        const master=job.pyramid[layer][mip];
        const parent=mip===0?high.pyramid[layer][0]:job.pyramid[layer][mip-1];
        const candidate=job.correctedCoverage![layer][mip];
        const actual=decoded.layer(layer,mip);
        const tile=master.width/8;
        for(let row=0;row<8;row++) for(let col=0;col<8;col++){
          let before=0,covered=0,meanDelta=0;
          const expected=[];
          for(let y=row*tile;y<(row+1)*tile;y++) for(let x=col*tile;x<(col+1)*tile;x++){
            const at=((y*2)*parent.width+x*2)*4+3;
            const samples=[at,at+4,at+4*parent.width,at+4*parent.width+4].map(i=>parent.pixels[i]);
            before+=samples.filter(a=>a>=128).length;
            const offset=(y*master.width+x)*4+3;
            const analytic=Math.round(255*(samples.reduce((sum,a)=>sum+a/255,0)/4));
            covered+=Number(master.pixels[offset]>=128);
            expected.push({offset,analytic});
          }
          if(Math.round(before/4)>=64&&covered>=64) continue;
          for(const {offset,analytic} of expected){
            const label=`${id} layer ${layer} mip ${mip} tile (${col},${row})`;
            assert.equal(master.pixels[offset],analytic,label);
            assert.equal(candidate.pixels[offset],analytic,label+' candidate');
            meanDelta+=actual[offset]-analytic;
          }
          drift=Math.max(drift,Math.abs(meanDelta)/(255*tile*tile));
          small++;
          if(layer===1&&col===0&&row===4&&tile===12){
            assert.equal(before,91);
            assert.equal(covered,18);
            assert.equal(expected.reduce((sum,value)=>sum+value.analytic,0),4907);
            examples++;
          }
        }
      }
    }
    assert.equal(examples,2);
    assert.ok(small>3000);
    console.log('Analytic crown alpha cells and worst decoded mean drift',small,drift);
  });
});

test('manifest, local and nested URL delivery, layer ordering and budgets', async () => {
  type FableV1Entry = Omit<AssetEntry,'meta'> & {readonly meta?: Readonly<Record<string,number|string>>};
  const wireEntries: readonly FableV1Entry[] = [...manifest.entries,...entries];
  for(const entry of wireEntries) assert.ok(Object.values(entry.meta??{}).every(value=>
    typeof value==='string'||typeof value==='number'),entry.id);
  const pointer=manifest.entries.find(entry=>entry.id==='kibale/detail-manifest')!;
  assert.equal(pointer.meta?.submanifest,1);
  const groups=Array.from(new Set(env.filter(entry=>entry.tier===2&&entry!==byId.get(pointer.id)).map(entry=>entry.group))).sort();
  assert.deepEqual(String(pointer.meta?.groups).split(','),groups);
  assert.equal(manifest.version, 1);
  assert.deepEqual(manifest.budgets, budgets);
  assert.equal(readFileSync('public/assets/manifest.json', 'utf8'), canonical(manifest) + '\n');
  assert.deepEqual(manifest.entries.map(entry => entry.id), manifest.entries.map(entry => entry.id).sort());
  assert.equal(byId.size, entries.length);
  assert.deepEqual(readFileSync('src/render/assets/urls.generated.ts'), urlTable(entries));
  assert.equal(Object.keys(assetUrls).length, entries.length + 1);
  const sum = (items: typeof manifest.entries) => Array.from(new Map(items.map(entry => [entry.sha256, entry.bytes])).values())
    .reduce((a, b) => a + b, 0);
  for (const entry of entries) {
    const bytes = data(entry.id);
    assert.equal(sha256(bytes), entry.sha256);
    assert.equal(bytes.length, entry.bytes);
    const path = new URL(assetUrls[entry.id]);
    assert.ok(path.pathname.endsWith('/public/' + entry.file));
    if (entry.owner === 'env') assert.ok(entry.file.includes('.' + entry.sha256.substring(0, 16) + '.'));
    for (const base of ['https://example.test/', 'https://example.test/nested/app/']) {
      const target = new URL(entry.file, base);
      assert.ok(target.href.startsWith(base));
      assert.ok(target.pathname.endsWith('/' + entry.file));
    }
  }
  const cold = env.filter(entry => entry.tier === 1);
  for (const fallback of [false, true]) {
    const delivery = cold.filter(entry => entry.kind !== (fallback ? 'ktx2' : 'image'));
    withinBytes('environment cold route', sum(delivery), budgets.envColdBytes);
    withinBytes('manifest cold route with common reservation', sum(delivery) + byId.get(legacyHeroId)!.bytes +
      budgets.commonBytes, budgets.coldBytes);
  }
  withinBytes('Pages edge', 26_214_400, pagesLimit);
  assert.throws(() => withinBytes('Pages overflow', 26_214_401, pagesLimit), /26214401 B exceeds 26214400 B/);
  assert.ok(checkTree('public').files >= env.length + 1);
  for (const directory of ['dist', 'dist-static']) {
    assert.ok(checkTree(directory, { pagesStaging: true }).largest <= pagesLimit);
  }

  await scratch(async directory => {
    await mkdir(join(directory, 'assets'));
    const lookalike = await open(join(directory, 'assets', 'ort-wasm-lookalike.wasm'), 'wx');
    try { await lookalike.truncate(26_861_777); }
    finally { await lookalike.close(); }
    assert.throws(() => checkTree(directory, { pagesStaging: true }), /ort-wasm-lookalike\.wasm: 26861777 B exceeds/);
    const staged = join(directory, 'staged');
    assert.throws(() => stagePagesBuild(directory, staged, Date.now() - 2000), /Missing or stale build entrypoint/);
    await writeFile(join(directory,'index.html'), '<!doctype html>');
    assert.throws(() => stagePagesBuild(directory, staged, Date.now() + 5000), /Missing or stale build entrypoint/);
    assert.throws(() => stagePagesBuild(directory, staged, Date.now() - 2000), /ort-wasm-lookalike\.wasm/);
  });
});

test('delivery stages the pinned S3.2 exclusion physically and keeps all entrypoints', async () => {
  const require = createRequire(import.meta.url);
  const transformers = require.resolve('@huggingface/transformers');
  const ort = dirname(createRequire(transformers).resolve('onnxruntime-web'));
  const raw = readFileSync(join(ort, 'ort-wasm-simd-threaded.asyncify.wasm'));
  const path = 'assets/ort-wasm-simd-threaded.asyncify-CxOG5pUO.wasm';
  await scratch(async directory => {
    const input = join(directory,'built'), output = join(directory,'staged');
    const started = Date.now()-1000;
    await mkdir(join(input,'assets'),{ recursive: true });
    await writeFile(join(input,path),raw);
    await writeFile(join(input,'index.html'),'<!doctype html>');
    await writeFile(join(input,'about.html'),'<!doctype html>');
    const proof = stagePagesBuild(input,output,started,['index.html','about.html']);
    assert.deepEqual(proof.excluded,[{ file: path, bytes: 26_861_777 }]);
    assert.equal(existsSync(join(output,path)),false);
    assert.deepEqual(checkTree(output),{ files: 2, bytes: 30, largest: 15, excluded: [] });
  });
});

test('Vite emits the literal asset URL table with public copying disabled and relative base', async () => {
  await scratch(async temporary => {
    const outDir = join(temporary, 'nested', 'app');
    await viteBuild({
      configFile: false, publicDir: false, base: './', logLevel: 'silent',
      build: {
        outDir,
        rollupOptions: {
          input: resolve('src/render/assets/urls.generated.ts'),
          preserveEntrySignatures: 'strict',
          output: { entryFileNames: 'urls.mjs' },
        },
      },
    });
    checkTree(outDir);
    const emitted = await import(pathToFileURL(join(outDir, 'urls.mjs')).href) as { assetUrls: Record<string, string> };
    for (const [id, href] of Object.entries(emitted.assetUrls)) {
      const actual = href.startsWith('data:') ? Buffer.from(href.split(',')[1], 'base64') :
        await readFile(fileURLToPath(href));
      const expected = id === 'manifest' ? readFileSync('public/assets/manifest.json') : data(id);
      assert.equal(sha256(actual), sha256(expected), id);
    }
    assert.equal(Object.keys(emitted.assetUrls).length, Object.keys(assetUrls).length);
    assert.ok(walkFiles(outDir).length > 35);
  });
});

test.skip('renderer integration: seed-48 and 8 km placement, solidY, trunkAt and stance survive streamed mesh swaps');
test.skip('renderer integration: cold first frame, BC/ETC2/ASTC, WebGL2, response failure, stale uploads and device loss');
test.skip('renderer sign-off: G1–G5 and projected-area handoffs in the integrated locked shots');
