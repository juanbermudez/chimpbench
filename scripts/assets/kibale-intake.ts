import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { inflateRawSync } from 'node:zlib';
import { directRun, invariant, option, readJson, sha256 } from './canonical.ts';

export interface SourceMember {
  path: string;
  role: string;
  bytes: number;
  sha256: string;
}

interface Download {
  provider: 'ph' | 'acg';
  id: string;
  author: string;
  role: string;
  bytes: number;
  sha256: string;
  url: string;
  md5?: string;
  members?: SourceMember[];
}

interface Provider { catalog: string; licenseUrl: string; api: string }

export interface SourceInput {
  schemaVersion: 1;
  pack: 'kibale';
  retrievedOn: string;
  licenseId: 'CC0-1.0';
  providers: Record<Download['provider'], Provider>;
  downloads: Download[];
}

const MiB = 1024 ** 2;
const memberCap = 32 * MiB;
const archiveCap = 96 * MiB;
const digest = /^[a-f0-9]{64}$/;
const memberName = /^[A-Za-z0-9_-]+\.(?:png|exr|jpg|txt|url)$/i;
const endpoints = {
  ph: { api: 'https://api.polyhaven.com/files/', catalog: 'https://polyhaven.com/a/', licenseUrl: 'https://polyhaven.com/license' },
  acg: { api: 'https://ambientcg.com/api/v3/assets?include=downloads&id=', catalog: 'https://ambientcg.com/view?id=', licenseUrl: 'https://docs.ambientcg.com/license/' },
};
const downloadHosts = {
  ph: ['dl.polyhaven.org'],
  acg: ['ambientcg.com', 'acg-download.struffelproductions.com'],
};

export function membersOf(download: Download): SourceMember[] {
  return download.members ?? [{
    path: basename(new URL(download.url).pathname), role: download.role,
    bytes: download.bytes, sha256: download.sha256,
  }];
}

export const sourceKey = (download: Download) => `${download.provider}.${download.id}.${download.role}`;

function allowedUrl(raw: string, hosts: readonly string[]): URL {
  const url = new URL(raw);
  invariant(url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    !url.hash && hosts.includes(url.hostname), `Unapproved URL: ${raw}`);
  return url;
}

export function validateSourceInput(input: SourceInput): void {
  invariant(input.schemaVersion === 1 && input.pack === 'kibale' && input.retrievedOn === '2026-12-13' &&
    input.licenseId === 'CC0-1.0', 'Unexpected source lock');
  for (const provider of ['ph', 'acg'] as const) {
    for (const field of ['api', 'catalog', 'licenseUrl'] as const) {
      invariant(input.providers[provider][field] === endpoints[provider][field], `Unpinned ${provider} ${field}`);
    }
  }
  const ids = new Set<string>();
  const urls = new Set<string>();
  for (const row of input.downloads) {
    const key = sourceKey(row);
    invariant(row.provider === 'ph' || row.provider === 'acg', `Unknown provider for ${key}`);
    const url = allowedUrl(row.url, downloadHosts[row.provider].slice(0, 1));
    invariant(/^[A-Za-z0-9_-]+$/.test(row.id) && row.author.length > 0 && digest.test(row.sha256) &&
      Number.isSafeInteger(row.bytes) && row.bytes > 0 && row.bytes <= archiveCap &&
      !ids.has(key) && !urls.has(row.url), `Invalid or duplicate receipt ${key}`);
    if (row.provider === 'ph') {
      invariant(!row.members && /^(AO|Diffuse|Displacement|Rough|nor_gl|Alpha|hdri)$/.test(row.role) &&
        /^[a-f0-9]{32}$/.test(row.md5 ?? '') && !url.search &&
        (row.role === 'hdri' ? url.pathname.endsWith('.exr') : url.pathname.endsWith('.png')), `Invalid map ${key}`);
    } else {
      invariant(row.role === 'zip' && row.members?.length &&
        row.url === `https://ambientcg.com/get?file=${row.id}_2K-PNG.zip`, `Invalid archive ${key}`);
    }
    const files = membersOf(row);
    const paths = new Set<string>();
    const roles = new Set<string>();
    for (const file of files) {
      invariant(memberName.test(file.path) && digest.test(file.sha256) && !paths.has(file.path) &&
        !roles.has(file.role) && Number.isSafeInteger(file.bytes) && file.bytes > 0 &&
        file.bytes <= memberCap, `Invalid member ${key}/${file.path}`);
      if (row.provider === 'acg') {
        invariant(/^(Color|Displacement|NormalGL|Roughness|AmbientOcclusion)$/.test(file.role) &&
          file.path === `${row.id}_2K-PNG_${file.role}.png`, `Unapproved member ${file.path}`);
      }
      paths.add(file.path);
      roles.add(file.role);
    }
    invariant(files.reduce((total, file) => total + file.bytes, 0) <= archiveCap, `Selected expansion cap: ${key}`);
    ids.add(key);
    urls.add(row.url);
  }
  invariant(ids.size === 56 && new Set(input.downloads.map(row => row.id)).size === 15 &&
    input.downloads.reduce((total, row) => total + row.bytes, 0) === 728574317 &&
    input.downloads.reduce((total, row) => total + membersOf(row).length, 0) === 67, 'Unexpected receipt totals');
}

export function verifyMember(bytes: Buffer, member: SourceMember): void {
  const magic = member.path.endsWith('.exr') ? '762f3101' : '89504e470d0a1a0a';
  invariant(bytes.subarray(0, magic.length / 2).toString('hex') === magic &&
    bytes.length === member.bytes && sha256(bytes) === member.sha256, `Invalid payload: ${member.path}`);
}

// Read only approved payloads. Inspect the central directory even for discarded sidecars.
export function selectedZipMembers(bytes: Buffer, expected: SourceMember[]): Map<string, Buffer> {
  const end = bytes.length - 22;
  invariant(end >= 0 && bytes.readUInt32LE(0) === 0x04034b50 && bytes.readUInt32LE(end) === 0x06054b50 &&
    bytes.readUInt32LE(end + 4) === 0 && bytes.readUInt16LE(end + 20) === 0, 'Unsupported ZIP footer');
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  invariant(count > 0 && count <= 128 && bytes.readUInt16LE(end + 8) === count &&
    start + bytes.readUInt32LE(end + 12) === end, 'Invalid ZIP directory');
  const wanted = new Map(expected.map(file => [file.path, file]));
  const seen = new Set<string>();
  const result = new Map<string, Buffer>();
  let offset = start;
  for (let i = 0; i < count; i++) {
    invariant(offset + 46 <= end && bytes.readUInt32LE(offset) === 0x02014b50, 'Invalid ZIP directory entry');
    const size = bytes.readUInt32LE(offset + 24);
    const packedSize = bytes.readUInt32LE(offset + 20);
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const mode = bytes.readUInt32LE(offset + 38) >>> 16;
    const local = bytes.readUInt32LE(offset + 42);
    const length = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString('latin1', offset + 46, offset + 46 + length);
    offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    invariant(offset <= end && /^[A-Za-z0-9_.-]+$/.test(name) && name !== '.' && name !== '..' &&
      !seen.has(name.toLowerCase()) && ((mode & 0xf000) === 0 || (mode & 0xf000) === 0x8000) &&
      (flags & ~0x80e) === 0 && (method === 0 || method === 8), `Unsafe ZIP entry: ${name}`);
    seen.add(name.toLowerCase());
    invariant(local + 30 <= start && bytes.readUInt32LE(local) === 0x04034b50 &&
      bytes.readUInt16LE(local + 6) === flags && bytes.readUInt16LE(local + 8) === method &&
      bytes.readUInt16LE(local + 26) === length &&
      bytes.toString('latin1', local + 30, local + 30 + length) === name, `Invalid ZIP header: ${name}`);
    const begin = local + 30 + length + bytes.readUInt16LE(local + 28);
    invariant(begin + packedSize <= start, `ZIP data outside archive: ${name}`);
    const member = wanted.get(name);
    if (!member) continue;
    invariant(size === member.bytes && size <= memberCap, `Unexpected expanded size: ${name}`);
    const compressed = bytes.subarray(begin, begin + packedSize);
    const data = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: size });
    verifyMember(data, member);
    result.set(name, data);
  }
  invariant(offset === end && result.size === wanted.size, 'Incomplete ZIP selection');
  return result;
}

async function checkedCache(path: string, size: number, hash: string): Promise<Buffer | undefined> {
  const status = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!status) return;
  invariant(status.isFile() && !status.isSymbolicLink(), `Unsafe cache entry ${hash}`);
  if (status.size !== size) return;
  const bytes = await readFile(path);
  if (sha256(bytes) === hash) return bytes;
}

export async function cachedMember(cache: string, file: SourceMember): Promise<Buffer> {
  const bytes = await checkedCache(join(cache, file.sha256), file.bytes, file.sha256);
  invariant(bytes, `Missing or corrupt cached member ${file.path}. Run kibale-intake.ts --verify.`);
  verifyMember(bytes, file);
  return bytes;
}

async function fetchAllowed(location: string, hosts: readonly string[]): Promise<Response> {
  let url = allowedUrl(location, hosts);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await fetch(url, {
      redirect: 'manual', headers: { 'User-Agent': 'ChimpBench-AssetFactory/1.0' },
      signal: AbortSignal.timeout(180_000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const target = response.headers.get('location');
      invariant(target, 'Missing redirect location');
      url = allowedUrl(new URL(target, url).href, hosts);
      continue;
    }
    if (response.ok) return response;
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} from ${url.hostname}`);
  }
  throw new Error(`Too many redirects from ${location}`);
}

type CatalogFile = { size: number; url: string; md5?: string };

async function checkCatalog(rows: Download[]): Promise<void> {
  const [first] = rows;
  const { api } = endpoints[first.provider];
  const response = await fetchAllowed(api + encodeURIComponent(first.id), [new URL(api).hostname]);
  if (first.provider === 'ph') {
    const table = await response.json() as Record<string, Record<string, Record<string, CatalogFile>>>;
    for (const row of rows) {
      const map = table[row.role]?.['2k']?.[row.role === 'hdri' ? 'exr' : 'png'];
      invariant(map?.url === row.url && map.size === row.bytes && map.md5 === row.md5, `Catalog drift: ${sourceKey(row)}`);
    }
  } else {
    const { assets } = await response.json() as { assets: {
      id: string; downloads: (CatalogFile & { attributes: string; extension: string })[];
    }[] };
    const matches = assets.find(asset => asset.id === first.id)?.downloads
      .filter(file => file.attributes === '2K-PNG' && file.extension === 'zip');
    invariant(matches?.length === 1 && matches[0].url === first.url && matches[0].size === first.bytes,
      `Catalog drift: ${sourceKey(first)}`);
  }
}

async function download(row: Download, temp: string): Promise<Buffer> {
  const path = join(temp, row.sha256);
  const response = await fetchAllowed(row.url, downloadHosts[row.provider]);
  invariant(response.body, `Empty response: ${sourceKey(row)}`);
  const hash = createHash('sha256');
  const md5 = createHash('md5');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > row.bytes) return callback(new Error(`Download exceeds pinned size: ${sourceKey(row)}`));
      hash.update(chunk);
      md5.update(chunk);
      callback(null, chunk);
    },
  });
  const feed = Readable.from((async function* () {
    const reader = response.body!.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        yield chunk.value;
      }
    } finally { await reader.cancel(); }
  })());
  await pipeline(feed, meter, createWriteStream(path, { flags: 'wx' }));
  invariant(bytes === row.bytes && hash.digest('hex') === row.sha256 &&
    (!row.md5 || md5.digest('hex') === row.md5), `Download differs from receipt: ${sourceKey(row)}`);
  return readFile(path);
}

async function intake(input: SourceInput, cache: string): Promise<void> {
  validateSourceInput(input);
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, '.intake-'));
  let hits = 0;
  const pending: Download[] = [];
  const errors: string[] = [];
  try {
    for (const row of input.downloads) {
      const archive = await checkedCache(join(cache, row.sha256), row.bytes, row.sha256);
      if (!archive) {
        pending.push(row);
        continue;
      }
      const files = membersOf(row);
      if (row.members) {
        for (const file of files) await cachedMember(cache, file);
        selectedZipMembers(archive, files);
      } else verifyMember(archive, files[0]);
      hits++;
    }
    const catalog = new Map<string, Promise<void>>();
    let cursor = 0;
    await Promise.all(Array.from({ length: 5 }, async () => {
      while (cursor < pending.length) {
        const row = pending[cursor++];
        const key = `${row.provider}.${row.id}`;
        try {
          if (!catalog.has(key)) catalog.set(key, checkCatalog(input.downloads.filter(item =>
            item.provider === row.provider && item.id === row.id)));
          await catalog.get(key);
          const bytes = await download(row, temp);
          const files = membersOf(row);
          if (row.members) {
            for (const [name, payload] of selectedZipMembers(bytes, files)) {
              const member = files.find(file => file.path === name)!;
              const path = join(temp, member.sha256);
              await writeFile(path, payload, { flag: 'wx' });
              await rename(path, join(cache, member.sha256));
            }
          } else verifyMember(bytes, files[0]);
          await rename(join(temp, row.sha256), join(cache, row.sha256));
        } catch (error) {
          errors.push(`${sourceKey(row)}: ${error instanceof Error ? error.message : error}`);
        }
      }
    }));
    invariant(errors.length === 0, errors.sort().join('\n'));
    console.log(`Verified 56 downloads, 67 members, 728,574,317 B (${hits} cache hits)`);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

directRun(import.meta.url, async () => {
  const args = process.argv.slice(2);
  invariant(args.includes('--verify'), 'Use --lock <file> --cache <directory> --verify');
  await intake(readJson<SourceInput>(option(args, '--lock')), option(args, '--cache'));
});
