import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical, compare, directRun, invariant, jsonBytes, option, sha256 } from './canonical.ts';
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
  meta?: Record<string, number | string>;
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
  mesh?: PackedAsset['mesh'];
}

export function packedAsset(input: AssetInput, data: Buffer): PackedAsset {
  const { directory, filename, dependencies = [], sourceIds = [], bounds = null, gpuBytesByFormat = {},
    variant = 'default', lod = 'all', mesh, texture, ...metadata } = input;
  invariant(/^(models|textures|lighting)\/[a-z0-9-]+$/.test(directory) && /^[a-z0-9_.-]+$/.test(filename),
    `Invalid asset output: ${directory}/${filename}`);
  const ext = extname(filename);
  invariant(ext, `Expected asset extension: ${filename}`);
  const hash = sha256(data);
  const file = `${directory}/${filename.slice(0, -ext.length)}.${hash.slice(0, 16)}${ext}`;
  return {
    entry: { ...metadata, file, sha256: hash, bytes: data.length },
    formatVersion: 1, variant, lod, dependencies, sourceIds, bounds, gpuBytesByFormat, data,
    ...(mesh ? { mesh } : {}), ...(texture ? { texture } : {}),
  };
}

function notices(sources: SourceReceipt[]): string {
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
  ].join('\n');
}

export function urlTable(entries: AssetEntry[]): Buffer {
  const paths = [['manifest', 'assets/manifest.json'], ...entries.map(entry => [entry.id, entry.file])];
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
      invariant(/^[a-z0-9][a-z0-9._/-]*$/.test(entry.id) && entry.id !== 'manifest' &&
        !assets.has(entry.id) && !paths.has(entry.file) && asset.formatVersion === 1 &&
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
    const { entry, dependencies } = asset;
    if (entry.fallback) {
      const fallback = assets.get(entry.fallback)?.entry;
      invariant(fallback && fallback.owner === entry.owner && fallback.tier === entry.tier &&
        fallback.id !== key && !fallback.fallback, `Invalid fallback: ${key}`);
      if (fallback.array) {
        const siblings = Array.from(assets.values(), item => item.entry)
          .filter(item => item.array?.name === fallback.array!.name)
          .sort((a, b) => a.array!.layer - b.array!.layer);
        invariant(fallback.array.layer === 0 && fallback.id === siblings[0].id &&
          siblings.length === entry.meta?.layers &&
          siblings.every((item, i) => item.array!.layer === i && item.group === fallback.group &&
            item.owner === entry.owner && item.tier === entry.tier && !item.fallback),
        `Incomplete fallback array: ${key}`);
      }
    }
    stack.add(key);
    for (const dependency of dependencies) closure(dependency, stack, entries);
    stack.delete(key);
    entries.set(key, entry);
  }

  for (const asset of assets.values()) {
    invariant(asset.sourceIds.every(source => sources.has(source)), `Missing receipt: ${asset.entry.id}`);
    closure(asset.entry.id, new Set(), new Map());
  }
  for (const fragment of fragments) for (const view of fragment.views) {
    const entries = new Map<string, AssetEntry>();
    for (const key of view.keys) closure(key, new Set(), entries);
    const unique = new Map(Array.from(entries.values(), entry => [entry.sha256, entry.bytes]));
    const bytes = Array.from(unique.values()).reduce((sum, size) => sum + size, 0);
    const key = `${fragment.id}/${view.id}`;
    invariant(!Object.hasOwn(views, key), `Duplicate view: ${key}`);
    withinBytes(key, bytes, view.maxBytes);
    views[key] = bytes;
  }
  return { assets, sources: Array.from(sources.values()).sort((a, b) => compare(a.id, b.id)), views };
}

export function publish(fragments: PackFragment[], mode: 'write' | 'check', root = process.cwd()): boolean {
  const { assets, sources, views } = verifyFragments(fragments);
  const files = new Map(Array.from(assets.values(), asset => [`public/${asset.entry.file}`, asset.data]));
  const entries = Array.from(assets.values(), asset => asset.entry);
  const file = 'models/chimp-hero-adult.glb';
  const hero = readFileSync(join(root, 'public', file));
  withinBytes(file, hero.length, budgets.charColdBytes);
  entries.push({ id: 'chimp-hero-adult', kind: 'glb', owner: 'char', group: 'chimp/legacy', tier: 1, file,
    bytes: hero.length, sha256: sha256(hero), meta: { version: 1, usage: 'fallback' } });
  entries.sort((a, b) => compare(a.id, b.id));
  const manifest: AssetManifest = { version: 1, budgets, entries };
  const manifestBytes = jsonBytes(manifest);
  withinBytes(manifestFile, manifestBytes.length, 20_000);
  for (const [name, size] of Object.entries(views)) {
    if (name.endsWith('/cold') || name.endsWith('/cold-webp')) {
      const selected = name.startsWith('kibale/') ? hero.length : budgets.envColdBytes;
      withinBytes(`Cold view ${name} including shared reservation`, size + selected + budgets.commonBytes, budgets.coldBytes);
    }
  }
  const supportFiles = new Map([
    ['src/render/assets/urls.generated.ts', urlTable(entries)],
    ['sources.lock.json', jsonBytes({ schemaVersion: 1, sources, toolchainHash, imageDecoder }, 2)],
    ['THIRD_PARTY_LICENSES.md', Buffer.from(notices(sources))],
    [manifestFile, manifestBytes],
  ]);
  const expected = new Map([...files, ...supportFiles]);
  const stale = fragments.flatMap(fragment => fragment.directories.flatMap(directory =>
    walkFiles(join(root, 'public', directory)).map(path => relative(root, path)))).filter(path => !expected.has(path));
  if (mode === 'check') {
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
      invariant(!existsSync(full) || readFileSync(full).equals(bytes), `Content-address collision: ${path}`);
    }
    for (const path of stale) invariant(/\.[a-f0-9]{16}\.[a-z0-9]+$/.test(path), `Unknown file inside pack: ${path}`);
    for (const [path, bytes] of expected) atomicWrite(resolve(root, path), bytes);
    for (const path of stale) rmSync(resolve(root, path));
  }
  for (const path of walkFiles(join(root, 'public'))) withinBytes(relative(root, path), readFileSync(path).length, pagesLimit);
  console.log(`${mode === 'check' ? 'Matched' : 'Published'} ${expected.size} files. ${canonical(views)}`);
  return true;
}

export function buildMode(args: string[]): 'check' | 'write' {
  invariant(args.includes('--check') !== args.includes('--write'), 'Specify exactly one of --check and --write');
  return args.includes('--check') ? 'check' : 'write';
}

directRun(import.meta.url, async () => {
  const args = process.argv.slice(2);
  const pack = option(args, '--pack');
  invariant(pack === 'kibale', `Unknown pack: ${pack}`);
  const { runKibale } = await import('./kibale-build.ts');
  await runKibale(args);
});
