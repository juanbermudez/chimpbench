import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { DataUtils, Euler, Matrix4, Mesh, Quaternion, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { build as viteBuild } from 'vite';
import { assetUrls } from '../src/render/assets/urls.generated.ts';
import { budgets, urlTable, type AssetManifest } from '../scripts/assets/build.ts';
import { canonical, readJson, runTool, sha256 } from '../scripts/assets/canonical.ts';
import { seeded } from '../scripts/assets/kibale-botany.ts';
import { validateRecipes, meshAssets, type MeshInput } from '../scripts/assets/kibale-build.ts';
import { octDirection } from '../scripts/assets/kibale-impostors.ts';
import { cachedMember, membersOf, selectedZipMembers, validateSourceInput, verifyMember, type SourceInput } from '../scripts/assets/kibale-intake.ts';
import { lightingBytes, radianceSH } from '../scripts/assets/kibale-lighting.ts';
import { fruitColors } from '../scripts/assets/kibale-props.ts';
import type { SurfaceInput } from '../scripts/assets/kibale-surfaces.ts';
import { cross, dot, meshExtensions, readGlb, sub, type DrawRange, type Vec3 } from '../scripts/assets/pack-glb.ts';
import { decodeWebp, image, inspectKtx, linear, mipChain, packTexture } from '../scripts/assets/pack-textures.ts';
import { checkTree, defaultCache, geometryLimit, pagesLimit, toolchainHash, verifyDigest, verifyTools, walkFiles, withinBytes } from '../scripts/assets/verify.ts';

const inputs = 'scripts/assets/inputs';
const manifest = readJson<AssetManifest>('public/assets/manifest.json');
const receipts = readJson<{ toolchainHash: string; sources: { id: string; licenseId: string; archiveBytes: number; files: unknown[] }[] }>('sources.lock.json');
const sources = readJson<SourceInput>(join(inputs, 'kibale.sources.json'));
const surfaces = readJson<SurfaceInput>(join(inputs, 'kibale.surfaces.json'));
const recipes = readJson<MeshInput>(join(inputs, 'kibale.meshes.json'));
const byId = new Map(manifest.entries.map(entry => [entry.id, entry]));
const data = (id: string) => readFileSync(join('public', byId.get(id)!.file));
const env = manifest.entries.filter(entry => entry.owner === 'env');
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

test('KTX2 DFD, physical mips, progressive layers and WebP coverage agree', async () => {
  const tools = verifyTools();
  const jobs = new Map(surfaces.textures.filter(row => !row[0].includes('{')).map(row => [row[0], row]));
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
    assert.equal(descriptor.model, entry.meta!.codec === 'C' ? 163 : 166);
    assert.equal(descriptor.compression, entry.meta!.codec === 'C' ? 1 : 2);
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

function reconstructedNormal(x: number, y: number): Vec3 {
  const a = x / 127.5 - 1, b = y / 127.5 - 1;
  const z = Math.sqrt(Math.max(0, 1 - a * a - b * b));
  const length = Math.hypot(a, b, z);
  return [a / length, b / length, z / length];
}

function median(values: number[]): number { return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]; }

test('decoded ground and wood match normal, data and linear-color tolerances', async () => {
  const tools = verifyTools();
  await scratch(async directory => {
    for (const [prefix, materials] of [['ground', surfaces.ground], ['woodstone', surfaces.woodStone]] as const) {
      const colorId = qualified(`${prefix}_512_ah`);
      const normalsId = qualified(`${prefix}_256_nr`);
      const albedo = await transcode(colorId, directory, tools.ktx);
      const normal = await transcode(normalsId, directory, tools.ktx);
      for (let layer = 0; layer < materials.length; layer++) {
        const [label, , , , , target] = materials[layer];
        const suffix = `.l${String(layer).padStart(2, '0')}`;
        const base = decodeWebp(data(colorId + suffix), 256, 256, tools.ffmpeg);
        const p = albedo.levelIndex[1][0] + layer * 256 * 256 * 4;
        const rgb = [0, 1, 2].map(c => Array.from({ length: 256 * 256 }, (_, i) => linear(albedo.bytes[p + i * 4 + c] / 255)));
        for (const [c, channel] of rgb.entries()) {
          assert.ok(Math.abs(median(channel) - target[c]) <= 0.025, `${label} grade channel ${c}`);
        }
        let heightError = 0;
        for (let i = 3; i < base.length; i += 4) heightError += Math.abs(base[i] - albedo.bytes[p + i]) / 255;
        assert.ok(heightError / (256 * 256) <= 0.04, `${label} height MAE`);
        const reference = decodeWebp(data(normalsId + suffix), 128, 128, tools.ffmpeg);
        const n = normal.levelIndex[1][0] + layer * reference.length;
        const angles = [];
        let rough = 0, ao = 0;
        for (let i = 0; i < reference.length; i += 4) {
          const a = reconstructedNormal(reference[i], reference[i + 1]);
          const b = reconstructedNormal(normal.bytes[n + i], normal.bytes[n + i + 1]);
          angles.push(Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * 180 / Math.PI);
          rough += Math.abs(reference[i + 2] - normal.bytes[n + i + 2]) / 255;
          ao += Math.abs(reference[i + 3] - normal.bytes[n + i + 3]) / 255;
        }
        angles.sort((a, b) => a - b);
        assert.ok(angles.reduce((sum, value) => sum + value, 0) / angles.length <= 5, `${label} mean normal`);
        assert.ok(angles[Math.floor(0.95 * angles.length)] <= 12, `${label} p95 normal`);
        assert.ok(rough / angles.length <= 0.04 && ao / angles.length <= 0.04, `${label} roughness / AO MAE`);
      }
    }
  });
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
  bufferViews: { byteStride?: number; extensions: { EXT_meshopt_compression: { byteOffset: number; filter: string } } }[];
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
        assert.equal(Math.min(...values), bounds[axis], name);
        assert.equal(Math.max(...values), bounds[axis + 3], name);
      });
      const edges = new Map<string, { count: number; direction: number }>();
      for (let i = from; i < from + indicesCount; i += 3) {
        const ids = [indices.getX(i), indices.getX(i + 1), indices.getX(i + 2)];
        assert.ok(ids.every(v => start <= v && v < start + length), name);
        const [a, b, c] = ids.map(v => [pos.getX(v), pos.getY(v), pos.getZ(v)] as Vec3);
        assert.ok(Math.hypot(...cross(sub(b, a), sub(c, a))) > 1e-10, `${name} degenerate triangle`);
        assert.equal(new Set(ids.map(v => bend.getW(v))).size, 1, `${name} per-face material`);
        for (let edge = 0; edge < 3; edge++) {
          const v = ids[edge], w = ids[(edge + 1) % 3];
          const key = v < w ? `${v}/${w}` : `${w}/${v}`;
          const seen = edges.get(key) ?? { count: 0, direction: 0 };
          seen.count++;
          seen.direction += v < w ? 1 : -1;
          edges.set(key, seen);
        }
      }
      const openSkin = group === 'crown' || group === 'understory' || name.startsWith('cast-leaf');
      for (const [key, { count, direction }] of edges) {
        assert.ok((count === 2 && direction === 0) || (openSkin && count === 1), `${name} edge ${key}`);
      }
      vertices += length;
      index += indicesCount;
    }
    count += ranges.length;
    assert.equal(vertices, pos.count);
    assert.equal(index, indices.count);
    assert.equal(entry.meta!.decodedBytes, vertices * 32 + index * 2);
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

test('decoded plants are curved and anchored, liana tops are rigid, and mineral envelopes differ', async () => {
  const groups = await loadedMeshes();
  const names = new Set<string>();
  for (const { geometry, ranges, group } of groups) {
    const position = geometry.getAttribute('position'), bend = geometry.getAttribute('_bend');
    for (const range of ranges) {
      names.add(range[0].slice(0, -3));
      if (group === 'crown' || group === 'understory') {
        let root = 0, bendable = 0;
        for (let i = range[1]; i < range[1] + range[2]; i++) {
          if (Math.hypot(position.getX(i), position.getY(i), position.getZ(i)) < 0.05) root++;
          if (bend.getY(i) > 0) bendable++;
        }
        assert.ok(root > 0 && bendable > 0, `${range[0]} lacks plant anchor or bend`);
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
        for (let tri = 0; tri < range[17]; tri++) {
          const p = [0, 1, 2].map(lane => {
            const index = indices.getX(range[3] + tri * 3 + lane);
            return new Vector3(pos.getX(index), pos.getY(index), pos.getZ(index)).applyMatrix4(placement);
          });
          const n = p[1].clone().sub(p[0]).cross(p[2].clone().sub(p[0])).normalize();
          assert.ok(n.y > 0.6, range[0]);
          if (lod === 2) p.forEach(v => v.add(new Vector3(4010.35, 0, -3948.9)));
          faces.push(p);
        }
        return faces;
      });
      const flat = patches[0].flat();
      const minX = Math.min(...flat.map(p => p.x)), maxX = Math.max(...flat.map(p => p.x));
      const minZ = Math.min(...flat.map(p => p.z)), maxZ = Math.max(...flat.map(p => p.z));
      for (let x = minX; x <= maxX; x += 0.020) for (let z = minZ; z <= maxZ; z += 0.020) {
        const y = heights(patches[0], x, z);
        if (!Number.isFinite(y)) continue;
        assert.ok(Math.abs(y - heights(patches[1], x, z)) <= 0.002, `${reference[0]} near support`);
        assert.ok(Math.abs(y - heights(patches[2], x, z)) <= 0.005, `${reference[0]} far support`);
        near++; far++;
      }
    }
  }
  assert.ok(near > 10000 && far > 10000);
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

test('manifest, local and nested URL delivery, layer ordering and budgets', async () => {
  assert.equal(manifest.version, 1);
  assert.deepEqual(manifest.budgets, budgets);
  assert.equal(readFileSync('public/assets/manifest.json', 'utf8'), canonical(manifest) + '\n');
  assert.deepEqual(manifest.entries.map(entry => entry.id), manifest.entries.map(entry => entry.id).sort());
  assert.equal(byId.size, manifest.entries.length);
  assert.deepEqual(readFileSync('src/render/assets/urls.generated.ts'), urlTable(manifest.entries));
  assert.equal(Object.keys(assetUrls).length, manifest.entries.length + 1);
  const sum = (items: typeof manifest.entries) => Array.from(new Map(items.map(entry => [entry.sha256, entry.bytes])).values())
    .reduce((a, b) => a + b, 0);
  for (const entry of manifest.entries) {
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
    withinBytes('manifest cold route with common reservation', sum(delivery) + byId.get('chimp-hero-adult')!.bytes +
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
