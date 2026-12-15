import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { canonical, compare, directRun, invariant, jsonBytes, option, sha256 } from './canonical.ts';
import { inspectKtx, webpDimensions } from './pack-textures.ts';
import { imageDecoder, pagesLimit, toolchainHash, walkFiles, withinBytes } from './verify.ts';

export type AssetKind = 'glb' | 'ktx2' | 'image' | 'bin';
export type Owner = 'char' | 'env' | 'common';
export interface AssetEntry {
  id: string;
  kind: AssetKind;
  tier: 1 | 2;
  bytes: number;
  sha256: string;
  file: string;
  fallback?: string;
  owner: Owner;
  group: string;
  array?: { name: string; layer: number };
  meta?: Readonly<Record<string, number | string>>;
}

export const budgets = {
  coldBytes: 7980000, extendedBytes: 10430000, charColdBytes: 2860000, envColdBytes: 4440000, commonBytes: 680000,
} as const;

export interface AssetManifest { version: 1; budgets: typeof budgets; entries: AssetEntry[] }
export interface PackedAsset {
  entry: AssetEntry;
  formatVersion: 1;
  variant: string;
  lod: number | 'all';
  dependencies: string[];
  sourceIds: string[];
  bounds: number[] | null;
  gpuBytesByFormat: Record<string, number>;
  data: Buffer;
  texture?: {
    slot: string; channels: string; width: number; height: number; layers: number; mipCount: number;
    colorSpace: 'srgb' | 'linear'; alphaMode: 'coverage' | 'data'; orientation: 'rd';
  };
  fallbackOf?: string;
  mesh?: {
    vertices: number; triangles: number; requiredExtensions: readonly string[]; decodedBytes: number; rigHash: string | null;
  };
}

export interface SourceReceipt {
  id: string;
  assetId: string;
  originUrl: string;
  archiveUrl: string;
  author: string;
  licenseId: string;
  licenseUrl: string;
  retrievedOn: string;
  archiveBytes: number;
  sha256: string;
  files: { path: string; role: string; bytes: number; sha256: string }[];
}

export interface PackFragment {
  schemaVersion: 1;
  id: string;
  recipeHash: string;
  toolchainHash: string;
  assets: PackedAsset[];
  views: { id: string; keys: string[]; maxBytes: number }[];
  sources: SourceReceipt[];
  directories: string[];
  recipes?: Buffer;
  notices?: Buffer;
}

interface AssetInput extends Omit<AssetEntry, 'file' | 'bytes' | 'sha256'> {
  directory: string;
  filename: string;
  dependencies?: string[];
  sourceIds?: string[];
  bounds?: number[];
  gpuBytesByFormat?: Record<string, number>;
  variant?: string;
  lod?: number | 'all';
  texture?: PackedAsset['texture'];
  fallbackOf?: string;
  mesh?: PackedAsset['mesh'];
}

export function packedAsset(input: AssetInput, data: Buffer): PackedAsset {
  const { directory, filename, dependencies = [], sourceIds = [], bounds = null, gpuBytesByFormat = {},
    variant = 'default', lod = 'all', mesh, texture, fallbackOf, ...metadata } = input;
  invariant(/^(models|textures|lighting)\/[a-z0-9-]+$/.test(directory) && /^[a-z0-9_.-]+$/.test(filename),
    `Invalid asset output: ${directory}/${filename}`);
  const ext = extname(filename);
  invariant(ext, `Expected asset extension: ${filename}`);
  const hash = sha256(data);
  const file = `${directory}/${filename.slice(0, -ext.length)}.${hash.slice(0, 16)}${ext}`;
  return {
    entry: { ...metadata, file, sha256: hash, bytes: data.length },
    formatVersion: 1, variant, lod, dependencies, sourceIds, bounds, gpuBytesByFormat, data,
    ...(mesh ? { mesh } : {}), ...(texture ? { texture } : {}), ...(fallbackOf ? { fallbackOf } : {}),
  };
}

function notices(sources: SourceReceipt[], redistributable?: Buffer): string {
  const credits = new Map(sources.map(source => [source.originUrl, source]));
  return [
    '# Third-party asset licenses',
    '',
    'Kibale incorporates material and lighting scans from [Poly Haven](https://polyhaven.com/license) and',
    '[ambientCG](https://docs.ambientcg.com/license/) under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/).',
    '',
    ...Array.from(credits.values()).sort((a, b) => compare(a.originUrl, b.originUrl)).map(source =>
      `- [${source.assetId}](${source.originUrl}) by ${source.author} (${source.id.startsWith('ph.') ? 'Poly Haven' : 'ambientCG'}).`),
    '',
    '| Tool or decoder | License and copyright notice |',
    '|---|---|',
    '| KTX-Software 4.4.2 | [Apache-2.0, Khronos Group and contributors](https://github.com/KhronosGroup/KTX-Software/blob/v4.4.2/LICENSE.md) |',
    '| Basis Universal | [Apache-2.0, Binomial LLC](https://github.com/BinomialLLC/basis_universal/blob/master/LICENSE) |',
    '| meshoptimizer 0.24 | [MIT, Arseny Kapoulkine](https://github.com/zeux/meshoptimizer/blob/v0.24/LICENSE.md) |',
    '| libwebp and libsharpyuv | [BSD-3-Clause, Google Inc.](https://chromium.googlesource.com/webm/libwebp/+/refs/tags/v1.6.0/COPYING) |',
    '| FFmpeg | [FFmpeg licensing and notices](https://ffmpeg.org/legal.html) |',
    '',
    ...(redistributable ? ['## Redistributable notices', '', redistributable.toString('utf8')] : []),
  ].join('\n');
}

export const basisSupport = [
  ['basis_transcoder.js', 57_529],
  ['basis_transcoder.wasm', 527_333],
] as const;
export const basisBytes = basisSupport.reduce((size, [, bytes]) => size + bytes, 0);
const reservedIds = new Set<string>(['manifest', ...basisSupport.map(([name]) => name)]);

export function urlTable(entries: AssetEntry[]): Buffer {
  const paths = [['manifest', 'assets/manifest.json'], ...entries.map(entry => [entry.id, entry.file]),
    ...basisSupport.map(([name]) => [name, 'basis/' + name])];
  const lines = paths.map(([id, file]) => `  ${JSON.stringify(id)}: new URL(${JSON.stringify('../../../public/' + file)}, import.meta.url).href,`);
  return Buffer.from('// Generated by scripts/assets/build.ts.\nexport const assetUrls: Readonly<Record<string, string>> = {\n' +
    lines.join('\n') + '\n};\n');
}

function atomicWrite(path: string, bytes: Buffer): void {
  if (existsSync(path) && readFileSync(path).equals(bytes)) return;
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.asset-${randomUUID()}`);
  try {
    writeFileSync(temp, bytes, { flag: 'wx' });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

const manifestFile = 'public/assets/manifest.json';

export const legacyHeroId = 'chimp/legacy/hero-v1';
const heroFile = 'models/chimp-hero-adult.glb';
const legacyAliases = new Set([legacyHeroId, 'chimp-hero-adult']);
const previousFile = 'scripts/assets/inputs/kibale.previous-manifest.json';
const detailPattern = /^assets\/manifest\.kibale-detail\.[a-f0-9]{16}\.json$/;
const decoderNoticeId = 'kibale/decoder-notices';
const isKibaleDetail = (entry: AssetEntry) => entry.tier === 2 &&
  (entry.owner === 'env' || (entry.id === decoderNoticeId && entry.owner === 'common' && entry.kind === 'bin'));

function verifyFallback(asset: PackedAsset, assets: Map<string, PackedAsset>) {
  const { entry, texture } = asset;
  if (!entry.fallback) return;
  const fallback = assets.get(entry.fallback);
  invariant(entry.kind === 'ktx2' && texture && fallback?.texture && fallback.fallbackOf === entry.id,
    `Wrong logical fallback parent: ${entry.id}`);
  const header = inspectKtx(asset.data);
  invariant(header.width === texture.width && header.height === texture.height && header.layers === texture.layers &&
    header.levels === texture.mipCount && header.transfer === (texture.colorSpace === 'srgb' ? 2 : 1) &&
    header.orientation === texture.orientation, `Primary texture descriptor mismatch: ${entry.id}`);
  const parent = fallback.fallbackOf;
  const environment = entry.owner === 'env';
  const siblings = Array.from(assets.values()).filter(item => item.fallbackOf === parent)
    .sort((a, b) => (a.entry.array?.layer ?? 0) - (b.entry.array?.layer ?? 0));
  const expectedGroup = entry.meta?.fallbackGroup ?? `${entry.group}-webp`;
  const width = fallback.texture.width, height = fallback.texture.height;
  const sameSize = width === texture.width && height === texture.height;
  const halfSize = width === Math.max(1, texture.width >> 1) && height === Math.max(1, texture.height >> 1);
  const expectedSize = entry.id === 'chimp/shared/diffusion' ? sameSize : halfSize;
  invariant(expectedSize && siblings.length === (environment ? texture.layers : 1) &&
    siblings[0]?.entry.id === entry.fallback, `Fallback dimensions or layers: ${entry.id}`);
  if (entry.owner === 'char') {
    const codec = entry.meta?.codec;
    const payloadCodec = header.model === 163 ? 'etc1s' : header.model === 166 ? 'uastc' :
      asset.data.readUInt32LE(12) === 37 ? 'rgba8' : undefined;
    invariant(codec === payloadCodec, `Character codec mismatch: ${entry.id}`);
  }
  for (const [layer, sibling] of siblings.entries()) {
    const { entry: image, texture: actual } = sibling;
    invariant(image.kind === 'image' && image.owner === entry.owner && image.tier === entry.tier &&
      image.group === expectedGroup && !image.fallback && actual?.width === width && actual.height === height &&
      actual.channels === texture.channels && actual.colorSpace === texture.colorSpace && actual.alphaMode === texture.alphaMode,
    `Fallback format mismatch: ${entry.id}/${layer}`);
    const [imageWidth,imageHeight] = webpDimensions(sibling.data);
    invariant(imageWidth === width && imageHeight === height, `Fallback payload dimensions: ${entry.id}/${layer}`);
    const array = image.array;
    if (environment) invariant(array?.name === entry.id && array.layer === layer, `Fallback array mismatch: ${entry.id}/${layer}`);
    else if (entry.array) invariant(array?.name === entry.array.name && array.layer === entry.array.layer,
      `Character fallback array mismatch: ${entry.id}`);
    else invariant(!array || (array.name === entry.id && array.layer === 0), `Fallback array mismatch: ${entry.id}`);
  }
}

const wireBytes = (entries: AssetEntry[]) => Array.from(new Map(entries.map(entry => [entry.sha256, entry.bytes])).values())
  .reduce((sum, size) => sum + size, 0);
const isFocal = (entry: AssetEntry) => entry.owner === 'char' && /^chimp\/[^/]+\/lod3$/.test(entry.id);

export function verifyViewBudgets(entries: AssetEntry[], manifestBytes = 0) {
  const cold = entries.filter(entry => entry.tier === 1);
  const common = cold.filter(entry => entry.owner === 'common');
  const commonSupport = basisBytes + manifestBytes;
  withinBytes('Common cold', wireBytes(common) + commonSupport, budgets.commonBytes);
  const env = cold.filter(entry => entry.owner === 'env');
  const char = entries.filter(entry => entry.owner === 'char' && !legacyAliases.has(entry.id));
  const focal = char.filter(isFocal);
  const detailIndexes = entries.filter(entry => entry.owner === 'env' && entry.meta?.submanifest === 1);
  const byId = new Map(char.map(entry => [entry.id,entry]));
  const primaries = char.filter(entry => entry.tier === 1 && entry.kind === 'ktx2');
  const siblings = new Map(primaries.map(entry => {
    const sibling = entry.fallback ? byId.get(entry.fallback) : undefined;
    invariant(sibling?.kind === 'image' && sibling.tier === 1, `Missing cold character fallback: ${entry.id}`);
    invariant(entry.meta?.codec === 'etc1s' || entry.meta?.codec === 'uastc' || entry.meta?.codec === 'rgba8',
      `Unknown character texture codec: ${entry.id}`);
    return [entry.id,sibling];
  }));
  withinBytes('Character primary maps', wireBytes(primaries), 1_600_000);
  withinBytes('Character fallback maps', wireBytes([...siblings.values()]), 1_600_000);
  withinBytes('Character LOD0', wireBytes(char.filter(entry => /^chimp\/[^/]+\/lod0$/.test(entry.id))), 400_000);
  const faceDetail = char.filter(entry => entry.id === 'chimp/shared/face-detail');
  invariant(faceDetail.every(entry => !entry.fallback && entry.tier === 2), 'Face detail requires an opt-in primary without a fallback');
  withinBytes('Character face detail', wireBytes(faceDetail), 300_000);
  for (const subject of focal) withinBytes(`Focal LOD3 ${subject.id}`, subject.bytes, 860_000);
  withinBytes('All focal LOD3 files', wireBytes(focal), 3_010_000);
  const totals: Record<string, number> = {};
  for (const view of ['cold', 'cold-webp', 'cold-astc-only']) {
    const envView = env.filter(entry => {
      if (view === 'cold') return entry.kind !== 'image';
      if (view === 'cold-webp') return entry.kind !== 'ktx2';
      if (entry.kind === 'ktx2') return entry.meta?.codec !== 'etc1s';
      if (entry.kind === 'image') {
        const primary = env.find(item => item.id === entry.array?.name);
        return primary?.meta?.codec === 'etc1s';
      }
      return true;
    });
    const charCold = char.filter(entry => entry.tier === 1 && entry.kind !== 'image').map(entry => {
      if (entry.kind !== 'ktx2') return entry;
      const fallback = view === 'cold-webp' || (view === 'cold-astc-only' && entry.meta?.codec === 'etc1s');
      return fallback ? siblings.get(entry.id)! : entry;
    });
    const envBytes = wireBytes(envView);
    withinBytes(`Environment ${view}`, envBytes, budgets.envColdBytes);
    totals[view] = envBytes;
    if (focal.length === 0) {
      withinBytes(`Character ${view}`, wireBytes(charCold), budgets.charColdBytes);
      const hero = entries.find(entry => entry.id === legacyHeroId);
      withinBytes(`Combined ${view}`, wireBytes([...envView, ...charCold, ...common, ...(hero ? [hero] : [])]) + commonSupport,
        budgets.coldBytes);
    }
    for (const subject of focal) {
      withinBytes(`Character ${view} ${subject.id}`, wireBytes([...charCold, subject]), budgets.charColdBytes);
      withinBytes(`Combined ${view} ${subject.id}`, wireBytes([...envView, ...charCold, subject, ...common]) + commonSupport,
        budgets.coldBytes);
    }
    const detail = char.filter(entry => entry.tier === 2 && entry.kind !== 'image');
    withinBytes(`Combined extended ${view}`, wireBytes([...envView, ...charCold, ...detail, ...common, ...detailIndexes]) + commonSupport,
      budgets.extendedBytes);
  }
  return totals;
}

export function verifyFragments(fragments: PackFragment[]) {
  const assets = new Map<string, PackedAsset>();
  const sources = new Map<string, SourceReceipt>();
  const paths = new Set<string>();
  const views: Record<string, number> = {};
  for (const fragment of fragments) {
    invariant(fragment.schemaVersion === 1 && /^[a-f0-9]{64}$/.test(fragment.recipeHash) &&
      fragment.toolchainHash === toolchainHash, `Unversioned fragment: ${fragment.id}`);
    for (const source of fragment.sources) {
      const previous = sources.get(source.id);
      invariant(!previous || canonical(previous) === canonical(source), `Conflicting source: ${source.id}`);
      sources.set(source.id, source);
    }
    for (const asset of fragment.assets) {
      const { entry, data } = asset;
      invariant(!legacyAliases.has(entry.id) && entry.file !== heroFile, `Reserved hero identity: ${entry.id}`);
      invariant(/^[a-z0-9][a-z0-9._/-]*$/.test(entry.id) && !reservedIds.has(entry.id) &&
        !assets.has(entry.id) && !paths.has(entry.file) && asset.formatVersion === 1 &&
        /^(models|textures|lighting)\/[a-z0-9-]+\/[a-z0-9_.-]+$/.test(entry.file) &&
        fragment.directories.includes(dirname(entry.file)) && entry.bytes === data.length &&
        entry.sha256 === sha256(data) && entry.file.endsWith(`.${entry.sha256.slice(0, 16)}${extname(entry.file)}`),
      `Invalid or duplicate asset: ${entry.id}`);
      withinBytes(entry.file, entry.bytes);
      assets.set(entry.id, asset);
      paths.add(entry.file);
    }
  }

  function closure(key: string, stack: Set<string>, entries: Map<string, AssetEntry>): void {
    invariant(!stack.has(key), `Cyclic asset dependency: ${key}`);
    if (entries.has(key)) return;
    const asset = assets.get(key);
    invariant(asset, `Missing dependency: ${key}`);
    stack.add(key);
    for (const dependency of asset.dependencies) closure(dependency, stack, entries);
    stack.delete(key);
    entries.set(key, asset.entry);
  }

  for (const asset of assets.values()) {
    invariant(asset.sourceIds.every(source => sources.has(source)), `Missing receipt: ${asset.entry.id}`);
    if (asset.fallbackOf) invariant(assets.get(asset.fallbackOf)?.entry.fallback, `Orphan fallback: ${asset.entry.id}`);
    verifyFallback(asset, assets);
    closure(asset.entry.id, new Set(), new Map());
  }
  for (const fragment of fragments) for (const view of fragment.views) {
    const entries = new Map<string, AssetEntry>();
    for (const key of view.keys) closure(key, new Set(), entries);
    const bytes = wireBytes([...entries.values()]);
    const key = `${fragment.id}/${view.id}`;
    invariant(!Object.hasOwn(views, key), `Duplicate view: ${key}`);
    const limits = fragment.id === 'kibale' ? budgets.envColdBytes : budgets.charColdBytes;
    const cap = /^cold(?:-|$)/.test(view.id) ? Math.min(limits, view.maxBytes) : Math.min(budgets.extendedBytes, view.maxBytes);
    // Explicit environment inspection textures are independent opt-in responses with per-group limits.
    withinBytes(key, bytes, fragment.id === 'kibale' && !/^cold(?:-|$)/.test(view.id) ? view.maxBytes : cap);
    views[key] = bytes;
  }
  verifyViewBudgets(Array.from(assets.values(), item => item.entry));
  return { assets, sources: Array.from(sources.values()).sort((a, b) => compare(a.id, b.id)), views };
}

function legacyHero(root: string): AssetEntry {
  const data = readFileSync(join(root, 'public', heroFile));
  withinBytes(heroFile, data.length, budgets.charColdBytes);
  return { id: legacyHeroId, kind: 'glb', owner: 'char', group: 'chimp/legacy', tier: 2, file: heroFile,
    bytes: data.length, sha256: sha256(data) };
}

function readEntry(root: string, entry: AssetEntry): Buffer {
  invariant(/^(?:(?:models|textures|lighting)\/[a-z0-9-]+\/[a-z0-9_.-]+|assets\/manifest\.kibale-detail\.[a-f0-9]{16}\.json|models\/chimp-hero-adult\.glb)$/.test(entry.file),
    `Invalid committed file path: ${entry.file}`);
  const data = readFileSync(join(root, 'public', entry.file));
  invariant(data.length === entry.bytes && sha256(data) === entry.sha256, `Committed artifact drift: ${entry.id}`);
  withinBytes(entry.file, data.length);
  return data;
}

export function expandManifest(manifest: AssetManifest, root = process.cwd(), previousGeneration = false): AssetEntry[] {
  invariant(manifest.version === 1 && Array.isArray(manifest.entries), 'Invalid root manifest');
  return manifest.entries.flatMap(entry => {
    if (entry.id !== 'kibale/detail-manifest') return [entry];
    const marker: unknown = entry.meta?.submanifest;
    invariant((marker === 1 && typeof entry.meta?.groups === 'string' ||
      previousGeneration && marker === true) && detailPattern.test(entry.file) &&
      entry.kind === 'bin' && entry.owner === 'env' && entry.tier === 2, 'Invalid Kibale detail pointer');
    const detail = JSON.parse(readEntry(root, entry).toString('utf8')) as Pick<AssetManifest, 'version' | 'entries'>;
    invariant(detail.version === 1 && detail.entries.every(row => isKibaleDetail(row) &&
      row.id !== 'kibale/detail-manifest'), 'Invalid Kibale detail manifest');
    return [entry, ...detail.entries];
  }).sort((a, b) => compare(a.id, b.id));
}

function validateEntries(entries: AssetEntry[], hero: AssetEntry) {
  const ids = new Set<string>(), files = new Set<string>();
  for (const entry of entries) {
    invariant(Object.values(entry.meta ?? {}).every(value => typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))), `Non-scalar asset metadata: ${entry.id}`);
    invariant(!reservedIds.has(entry.id), `Reserved support key: ${entry.id}`);
    invariant(!ids.has(entry.id) && !files.has(entry.file), `Duplicate merged artifact: ${entry.id}`);
    ids.add(entry.id);
    files.add(entry.file);
  }
  invariant(entries.some(entry => entry.id === legacyHeroId && canonical(entry) === canonical(hero)), 'Missing or invalid legacy hero');
}

export function publish(fragments: PackFragment[], mode: 'write' | 'check', root = process.cwd()): boolean {
  const hero = legacyHero(root);
  // A fragment may echo the reserved fallback, but it must use the exact existing identity.
  const normal = fragments.map(fragment => ({ ...fragment, assets: fragment.assets.filter(({ entry, data }) => {
    if (!legacyAliases.has(entry.id) && entry.file !== heroFile) return true;
    invariant(entry.id === legacyHeroId && entry.file === heroFile && entry.owner === 'char' &&
      entry.tier === 2 && entry.kind === 'glb' && entry.group === hero.group && entry.sha256 === hero.sha256 &&
      entry.bytes === hero.bytes && sha256(data) === hero.sha256, 'Conflicting legacy hero');
    return false;
  }) }));
  const { assets, sources, views } = verifyFragments(normal);
  const owns = new Set(normal.flatMap(fragment => fragment.assets.map(({ entry }) => entry.owner))
    .filter(owner => owner !== 'common'));
  const oldBytes = existsSync(join(root, manifestFile)) ? readFileSync(join(root, manifestFile)) : undefined;
  const old = oldBytes ? JSON.parse(oldBytes.toString('utf8')) as AssetManifest : undefined;
  const preserve = old ? expandManifest(old, root, true).filter(entry => !legacyAliases.has(entry.id) &&
    entry.file !== heroFile && entry.id !== 'kibale/detail-manifest' && !assets.has(entry.id) &&
    (entry.owner === 'common' ? !normal.some(fragment => fragment.directories.includes(dirname(entry.file))) :
      !owns.has(entry.owner))) : [];
  for (const entry of preserve) readEntry(root, entry);
  const files = new Map(Array.from(assets.values(), ({ entry, data }) => [`public/${entry.file}`, data]));
  const compact = (entry: AssetEntry): AssetEntry => {
    if ((entry.kind === 'image' || entry.kind === 'glb') && entry.owner === 'env') {
      const { meta: _, ...rest } = entry;
      return rest;
    }
    if (entry.kind === 'ktx2' && entry.owner === 'env') {
      const { width: _w, height: _h, fallbackGroup: _group, ...meta } = entry.meta ?? {};
      return { ...entry, meta };
    }
    if (entry.kind === 'ktx2' && entry.owner === 'char' && entry.meta) {
      const { meta: { width: _w, height: _h, channels: _channels, ...meta }, ...rest } = entry;
      return { ...rest, ...(Object.keys(meta).length ? { meta } : {}) };
    }
    if (entry.kind === 'glb' && entry.owner === 'char' && entry.meta) {
      const { meta: { rigHash: _rig, decodedBytes: _bytes, vertices: _vertices, triangles: _triangles, ...meta }, ...rest } = entry;
      return { ...rest, ...(Object.keys(meta).length ? { meta } : {}) };
    }
    return entry;
  };
  const all = [...Array.from(assets.values(), asset => compact(asset.entry)), ...preserve, hero]
    .sort((a, b) => compare(a.id, b.id));
  validateEntries(all, hero);
  verifyViewBudgets(all);
  const detail = all.filter(isKibaleDetail);
  const rootEntries = all.filter(entry => !isKibaleDetail(entry));
  const pointers: AssetEntry[] = [];
  if (detail.length) {
    const data = jsonBytes({ version: 1, entries: detail });
    const digest = sha256(data);
    const file = `assets/manifest.kibale-detail.${digest.slice(0,16)}.json`;
    const groups = [...new Set(detail.filter(entry => entry.owner === 'env').map(entry => entry.group))].sort();
    pointers.push({ id: 'kibale/detail-manifest', kind: 'bin', owner: 'env', tier: 2, group: 'kibale/detail-manifest',
      file, bytes: data.length, sha256: digest, meta: { submanifest: 1, groups: groups.join(',') } });
    files.set(`public/${file}`, data);
    for (const group of groups) {
      const view = `kibale/${group.slice('kibale/'.length)}`;
      const bytes = wireBytes(detail.filter(entry => entry.group === group)) + data.length;
      const cap = group.startsWith('kibale/ground-') ? 15_200_000 : group.startsWith('kibale/wood-') ? 3_200_000 :
        group === 'kibale/leaf-hot' ? 7_600_000 : group === 'kibale/crown-high' ? 3_700_000 : 1_200_000;
      withinBytes(view, bytes, cap);
      views[view] = bytes;
    }
  }
  rootEntries.push(...pointers);
  rootEntries.sort((a,b) => compare(a.id,b.id));
  const manifest: AssetManifest = { version: 1, budgets, entries: rootEntries };
  const manifestBytes = jsonBytes(manifest);
  withinBytes(manifestFile, manifestBytes.length, 20_000);
  verifyViewBudgets([...all, ...pointers], manifestBytes.length);

  const oldSources = existsSync(join(root, 'sources.lock.json')) ?
    (JSON.parse(readFileSync(join(root, 'sources.lock.json'), 'utf8')).sources as SourceReceipt[]) : [];
  const receiptById = new Map(sources.map(source => [source.id, source]));
  if (preserve.length) for (const source of oldSources) if (!receiptById.has(source.id)) receiptById.set(source.id, source);
  const mergedSources = [...receiptById.values()].sort((a,b) => compare(a.id,b.id));
  const previousReceipts = existsSync(join(root, 'sources.lock.json')) ?
    JSON.parse(readFileSync(join(root, 'sources.lock.json'), 'utf8')).recipeHashes ?? {} : {};
  const recipeHashes = { ...previousReceipts, ...Object.fromEntries(normal.map(fragment => [fragment.id,fragment.recipeHash])) };
  const producer = normal.find(fragment => fragment.id === 'kibale');
  const redistributable = producer?.notices ?? (preserve.some(entry => entry.owner === 'env') ?
    preserve.find(entry => entry.id === decoderNoticeId) : undefined);
  const decoderText = Buffer.isBuffer(redistributable) ? redistributable :
    redistributable ? readEntry(root, redistributable) : undefined;
  const supportFiles = new Map([
    ['src/render/assets/urls.generated.ts', urlTable([...all, ...pointers].sort((a,b) => compare(a.id,b.id)))],
    ['sources.lock.json', jsonBytes({ schemaVersion: 1, sources: mergedSources, toolchainHash, imageDecoder, recipeHashes }, 2)],
    ['THIRD_PARTY_LICENSES.md', Buffer.from(notices(mergedSources, decoderText))],
  ]);
  for (const [name, length] of basisSupport) {
    const data = readFileSync(fileURLToPath(import.meta.resolve(`three/addons/libs/basis/${name}`)));
    invariant(data.length === length, `Installed Basis support size changed: ${name}`);
    withinBytes(name, data.length, pagesLimit);
    supportFiles.set(`public/basis/${name}`, data);
  }
  if (producer?.recipes) supportFiles.set('scripts/assets/inputs/kibale.recipes.json',producer.recipes);
  const expected = new Map([...files, ...supportFiles]);
  const priorPath = join(root, previousFile);
  const prior = mode === 'write' && old && !oldBytes!.equals(manifestBytes) ? old :
    existsSync(priorPath) ? JSON.parse(readFileSync(priorPath, 'utf8')) as AssetManifest : undefined;
  const retained = prior ? expandManifest(prior, root, true) : [];
  for (const entry of retained) readEntry(root, entry);
  const reachable = new Set([...all, ...pointers, ...retained].map(entry => `public/${entry.file}`));
  const ownedFiles = normal.flatMap(fragment => fragment.directories.flatMap(directory =>
    walkFiles(join(root, 'public', directory)).map(path => relative(root, path))));
  const detailFiles = walkFiles(join(root, 'public/assets')).map(path => relative(root, path))
    .filter(path => detailPattern.test(path.slice('public/'.length)));
  const stale = [...new Set([...ownedFiles, ...detailFiles])].filter(path => !reachable.has(path));

  for (const path of walkFiles(join(root, 'public'))) withinBytes(relative(root, path), readFileSync(path).length, pagesLimit);
  if (mode === 'check') {
    expected.set(manifestFile, manifestBytes);
    for (const [path, bytes] of expected) {
      const absolute = resolve(root, path);
      const actual = existsSync(absolute) ? readFileSync(absolute) : undefined;
      if (!actual?.equals(bytes)) {
        console.error(`Product drift: ${path} expected ${bytes.length} B ${sha256(bytes)}, received ${actual ? `${actual.length} B ${sha256(actual)}` : 'missing'}`);
        return false;
      }
    }
    if (stale.length) {
      console.error(`Stale product: ${stale[0]}`);
      return false;
    }
  } else {
    for (const [path, bytes] of files) {
      const full = resolve(root, path);
      withinBytes(path, bytes.length);
      invariant(!existsSync(full) || readFileSync(full).equals(bytes), `Content-address collision: ${path}`);
    }
    for (const path of stale) invariant(/\.[a-f0-9]{16}\.[a-z0-9]+$/.test(path), `Unknown file inside pack: ${path}`);
    for (const [path, bytes] of expected) {
      atomicWrite(resolve(root, path), bytes);
      invariant(readFileSync(resolve(root, path)).equals(bytes), `Staged dependency drift: ${path}`);
    }
    if (prior && old === prior) atomicWrite(priorPath, jsonBytes(prior));
    atomicWrite(join(root, manifestFile), manifestBytes);
    for (const path of stale) rmSync(resolve(root, path));
  }
  console.log(`${mode === 'check' ? 'Matched' : 'Published'} ${all.length + pointers.length} entries, root manifest ${manifestBytes.length} B. ${canonical(views)}`);
  return true;
}

export function buildMode(args: string[]): 'check' | 'write' {
  invariant(args.includes('--check') !== args.includes('--write'), 'Specify exactly one of --check and --write');
  return args.includes('--check') ? 'check' : 'write';
}

directRun(import.meta.url, async () => {
  const args = process.argv.slice(2);
  const pack = option(args, '--pack', 'all');
  invariant(pack === 'all' || pack === 'kibale' || pack === 'chimp', `Unknown pack: ${pack}`);
  const mode = buildMode(args);
  const { defaultCache, verifyTools } = await import('./verify.ts');
  const tools = verifyTools();
  const scratch = mkdtempSync(join(tmpdir(), 'chimpbench-factory-'));
  try {
    const input = option(args, '--input', 'scripts/assets/inputs');
    const cache = option(args, '--cache', defaultCache());
    const producers: Promise<PackFragment>[] = [];
    if (pack !== 'chimp') producers.push((async () => {
      const { buildKibale } = await import('./kibale-build.ts');
      return buildKibale(input, cache, mkdtempSync(join(scratch,'kibale-')), tools, mode === 'check');
    })());
    const character = resolve('scripts/assets/build-chimps.ts');
    if (pack !== 'kibale' && existsSync(character)) producers.push((async () => {
      const { buildChimps } = await import(pathToFileURL(character).href);
      invariant(typeof buildChimps === 'function', 'Character producer must export buildChimps');
      return buildChimps(input, cache, mkdtempSync(join(scratch,'chimp-')), tools, mode === 'check');
    })());
    const settled = await Promise.allSettled(producers);
    const fragments = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    invariant(fragments.length > 0, `No producer installed for ${pack}`);
    if (!publish(fragments, mode)) process.exitCode = 1;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
