// The runtime art asset manager (src/render/assets): manifest reading, staged loading, ledger-bounded uploads, stale
// results, fallbacks, deferred tier 2 lists, texture arrays and the choice of close-up model. The network, the
// decoders and the GPU are stood in for by a scripted AssetIO, so every stage is stepped by hand.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import {
  ASSET_BUDGETS, BUILTIN_MANIFEST, LAYERED_REASON, LEGACY_HERO_FILE, LEGACY_HERO_ID, MANIFEST_URL, MAX_FILE_BYTES, UPLOAD_SLICE_BYTES,
  arrayTextureBytes, buildArrayTexture, createArtAssetManager, createDefaultAssets, defaultAssetUrls, gpuBytesOf, heroV2Entry, imageColorSpace,
  isSubManifest, layeredFallback, manifestProblem, pickSource, requestArray, requestHero, requestSingleLayerTexture, startAssets,
  type AssetEntry, type AssetIO, type AssetKind, type AssetManifest, type Compression,
} from '../src/render/assets';
import { assetUrls } from '../src/render/assets/urls.generated';
import { createGpuLedger } from '../src/render/webgpu/ledger';

const MiB = 1024 * 1024;
test('WebGPU forecasts widened GLB indices once, even when two meshes share them', () => {
  const scene = new THREE.Scene(), geometry = new THREE.BufferGeometry();
  geometry.setIndex([0,1,2,2,3,0]);
  scene.add(new THREE.Mesh(geometry), new THREE.Mesh(geometry));
  assert.equal(gpuBytesOf('glb',{scene}),12);
  assert.equal(gpuBytesOf('glb',{scene},true),24);
  geometry.setIndex(new THREE.Uint32BufferAttribute([0,1,2,2,3,0],1));
  assert.equal(gpuBytesOf('glb',{scene},true),24);
});
const ALL: Compression = { bc: true, etc2: true, astc: true };
const ASTC_ONLY: Compression = { bc: false, etc2: false, astc: true }, NONE: Compression = { bc: false, etc2: false, astc: false };
const entry = (id: string, patch: Partial<AssetEntry> = {}): AssetEntry => ({
  id, kind: 'ktx2', tier: 1, bytes: 100, sha256: '0'.repeat(64), file: `assets/${id}.ktx2`, owner: 'char', group: 'g', ...patch,
});
const manifest = (entries: AssetEntry[]): AssetManifest => ({ version: 1, budgets: ASSET_BUDGETS, entries });
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

interface Job<T> { resolve(value: T): void; reject(error: Error): void }
function scriptedIO() {
  const loads: (Job<ArrayBuffer> & { url: string })[] = [], decodes: (Job<unknown> & { kind: AssetKind; entry: AssetEntry; colorSpace: string })[] = [];
  const uploads: unknown[] = [], discards: unknown[] = [];
  const state = { clock: 0 };
  const io: AssetIO = {
    load: url => new Promise((resolve, reject) => { loads.push({ url, resolve, reject }); }),
    now: () => state.clock,
    decode: (kind, _bytes, e, colorSpace) => new Promise((resolve, reject) => { decodes.push({ kind, entry: e, colorSpace, resolve, reject }); }),
    gpuBytes: (_kind, value) => (value as { gpu?: number }).gpu ?? 0,
    upload: (_kind, value) => { uploads.push(value); },
    discard: (_kind, value) => { discards.push(value); },
  };
  /** Answers the pending load of `file` with `bytes` bytes (or the given buffer). */
  async function serve(file: string, bytes: number | ArrayBuffer = 100) {
    const at = loads.findIndex(l => l.url.endsWith(file));
    assert.ok(at >= 0, `no pending load of ${file}; pending: ${loads.map(l => l.url).join(', ')}`);
    loads.splice(at, 1)[0].resolve(typeof bytes === 'number' ? new ArrayBuffer(bytes) : bytes);
    await tick();
  }
  async function refuse(file: string, reason = 'HTTP 404') {
    const at = loads.findIndex(l => l.url.endsWith(file));
    assert.ok(at >= 0, `no pending load of ${file}`);
    loads.splice(at, 1)[0].reject(new Error(reason));
    await tick();
  }
  async function decoded(value: unknown) {
    assert.ok(decodes.length, 'no decode is running');
    decodes.shift()!.resolve(value);
    await tick();
  }
  return { io, loads, decodes, uploads, discards, state, serve, refuse, decoded };
}
function setup(entries: AssetEntry[], opts: { compression?: Compression; cap?: number; start?: boolean; urls?: Record<string, string> } = {}) {
  const s = scriptedIO(), ledger = opts.cap ? createGpuLedger(opts.cap) : null;
  const assets = createArtAssetManager(null, opts.urls ?? {}, opts.compression ?? ALL, ledger, { io: s.io, builtin: manifest(entries), root: '/' });
  if (opts.start !== false) assets.init('');
  return { ...s, assets, ledger };
}
/** Runs one asset through download, decode and upload. */
async function land(s: ReturnType<typeof setup>, file: string, value: unknown, bytes: number | ArrayBuffer = 100) {
  s.assets.pump(1);
  await s.serve(file, bytes);
  s.assets.pump(1);
  await s.decoded(value);
  s.assets.pump(1);
}

test('the built-in manifest is one entry: the version 1 hero, as it is on disk', () => {
  assert.equal(manifestProblem(BUILTIN_MANIFEST, true), null);
  assert.deepEqual(BUILTIN_MANIFEST.budgets, { coldBytes: 7980000, extendedBytes: 10430000, charColdBytes: 2860000, envColdBytes: 4440000, commonBytes: 680000 });
  assert.equal(BUILTIN_MANIFEST.budgets.coldBytes, BUILTIN_MANIFEST.budgets.commonBytes + BUILTIN_MANIFEST.budgets.envColdBytes + BUILTIN_MANIFEST.budgets.charColdBytes);
  assert.equal(BUILTIN_MANIFEST.entries.length, 1);
  const hero = BUILTIN_MANIFEST.entries[0], file = readFileSync(new URL(`../public/${hero.file}`, import.meta.url));
  assert.deepEqual({ id: hero.id, kind: hero.kind, tier: hero.tier, group: hero.group, owner: hero.owner, file: hero.file },
    { id: 'chimp/legacy/hero-v1', kind: 'glb', tier: 2, group: 'chimp/legacy', owner: 'char', file: LEGACY_HERO_FILE });
  assert.equal(hero.id, LEGACY_HERO_ID);
  assert.equal(hero.bytes, file.byteLength);
  assert.equal(hero.sha256, createHash('sha256').update(file).digest('hex'));
  assert.ok(hero.bytes <= MAX_FILE_BYTES);
  // The shipped table has no manifest URL of its own (the published table names one, below), and it names the
  // model's URL.
  assert.equal(MANIFEST_URL, '');
  assert.equal(defaultAssetUrls()[LEGACY_HERO_FILE], '/models/chimp-hero-adult.glb');
});

test('manifestProblem names what is wrong with a manifest', () => {
  const good = manifest([entry('a')]);
  assert.equal(manifestProblem(good, true), null);
  assert.equal(manifestProblem({ version: 1, entries: [] }, false), null, 'a deferred list needs no budgets');
  assert.match(manifestProblem(null, true)!, /not an object/);
  assert.match(manifestProblem({ ...good, version: 2 }, true)!, /version 2/);
  assert.match(manifestProblem({ version: 1, entries: [] }, true)!, /budgets/);
  assert.match(manifestProblem(manifest([entry('a'), entry('a')]), true)!, /listed twice/);
  assert.match(manifestProblem(manifest([entry('a', { kind: 'mp3' as AssetKind })]), true)!, /kind mp3/);
  assert.match(manifestProblem(manifest([entry('a', { tier: 3 as 1 })]), true)!, /tier 3/);
  assert.match(manifestProblem(manifest([entry('a', { bytes: -1 })]), true)!, /bytes -1/);
  assert.match(manifestProblem(manifest([entry('a', { file: '' })]), true)!, /no file/);
});

test('nothing is fetched before init: the first frame never waits on art', async () => {
  const s = setup([entry('a')], { start: false });
  const handle = s.assets.request('a', 1);
  assert.equal(handle.state, 'queued', 'the request returns at once');
  assert.equal(handle.value, null);
  assert.equal(s.assets.entry('a'), undefined, 'the manifest is not known yet');
  for (let i = 0; i < 10; i++) s.assets.pump(1);
  await tick();
  assert.equal(s.loads.length, 0, 'ten frames without init start no download');
  assert.equal(s.assets.stats().loadedBytes, 0);
  s.assets.init('');
  assert.equal(s.loads.length, 0, 'init with the built-in manifest fetches nothing by itself');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/a.ktx2']);
  assert.equal(s.assets.request('a', 1), handle, 'the same handle every time');
});

test('an asset goes through download, one decode and a ledger-reserved upload', async () => {
  const s = setup([entry('a'), entry('b')], { cap: 10 * MiB });
  const seen: unknown[] = [];
  const a = s.assets.request('a', 1), b = s.assets.request('b', 5);
  s.assets.onReady('a', value => seen.push(value));
  s.assets.pump(1);
  assert.equal(s.loads.length, 2, 'both download at once');
  assert.equal(a.state, 'loading');
  await s.serve('a.ktx2'); await s.serve('b.ktx2');
  assert.equal(s.assets.stats().loadedBytes, 200);
  s.assets.pump(1);
  assert.deepEqual(s.decodes.map(d => d.entry.id), ['b'], 'one decode at a time, the higher priority first');
  s.assets.pump(1);
  assert.equal(s.decodes.length, 1, 'the second waits for the first to finish');
  const vb = { gpu: 1000 }, va = { gpu: 500 };
  await s.decoded(vb);
  assert.equal(b.state, 'loading', 'decoded is not ready: the upload has not happened');
  assert.equal(s.assets.uploaded, false);
  s.assets.pump(1);
  assert.equal(b.state, 'ready');
  assert.equal(b.value, vb);
  assert.equal(b.generation, 1);
  assert.ok(s.assets.uploaded, 'this frame carried an upload');
  assert.deepEqual(s.uploads, [vb]);
  assert.equal(s.ledger!.rows().get('asset:b'), 1000);
  assert.equal(s.ledger!.usedBy('char'), 1000);
  assert.deepEqual(s.decodes.map(d => d.entry.id), ['a'], 'the same pump started the next decode');
  await s.decoded(va);
  s.assets.pump(1);
  assert.deepEqual(seen, [va]);
  assert.deepEqual({ ...s.assets.stats() }, { loadedBytes: 200, residentBytes: 1500, pending: 0, failed: 0, dropped: 0 });
  s.assets.pump(1);
  assert.equal(s.assets.uploaded, false, 'a frame with nothing to upload says so');
  // A listener added after the fact hears the value at once.
  let late: unknown = null;
  s.assets.onReady('a', value => { late = value; });
  assert.equal(late, va);
});

test('an upload slice is at most 4 MiB, or one larger asset alone, and never past the time budget', async () => {
  assert.equal(UPLOAD_SLICE_BYTES, 4 * MiB);
  const ids = ['a', 'b', 'c', 'big'];
  const s = setup(ids.map(id => entry(id)));
  for (const id of ids) s.assets.request(id, id === 'big' ? 0 : 1);
  s.assets.pump(1);
  for (const id of ids) await s.serve(`${id}.ktx2`);
  // Decode them one per frame without letting any upload through (no time).
  s.state.clock = 0;
  const sizes: Record<string, number> = { a: 2 * MiB, b: 2 * MiB, c: 2 * MiB, big: 9 * MiB };
  for (let i = 0; i < ids.length; i++) {
    s.assets.pump(0);
    const id = s.decodes[0].entry.id;
    await s.decoded({ gpu: sizes[id], id });
  }
  assert.equal(s.uploads.length, 0, 'a zero budget uploads nothing');
  s.assets.pump(1);
  assert.deepEqual(s.uploads.map(u => (u as { id: string }).id), ['a', 'b'], 'two 2 MiB assets fill the slice');
  s.assets.pump(1);
  assert.deepEqual(s.uploads.map(u => (u as { id: string }).id), ['a', 'b', 'c'], 'the 9 MiB asset does not ride with another');
  s.assets.pump(1);
  assert.deepEqual(s.uploads.map(u => (u as { id: string }).id), ['a', 'b', 'c', 'big'], 'and then goes alone');
});

test('an asset that does not fit the ledger waits, and does not block the ones behind it', async () => {
  const s = setup([entry('a'), entry('b')], { cap: 1000 });
  const shortfalls: string[] = [];
  s.ledger!.onShortfall(name => shortfalls.push(name));
  const a = s.assets.request('a', 2), b = s.assets.request('b', 1);
  s.assets.pump(1);
  await s.serve('a.ktx2'); await s.serve('b.ktx2');
  s.assets.pump(1); await s.decoded({ gpu: 5000 });
  s.assets.pump(1); await s.decoded({ gpu: 400 });
  s.assets.pump(1);
  assert.equal(a.state, 'loading', 'too large for the cap: held on the CPU');
  assert.equal(b.state, 'ready');
  assert.deepEqual(shortfalls, ['asset:a']);
  assert.equal(s.ledger!.used(), 400);
  s.ledger!.setCap(10000);
  s.assets.pump(1);
  assert.equal(a.state, 'ready', 'it uploads once there is room');
  assert.equal(s.ledger!.used(), 5400);
});

test('late results of released or disposed requests are dropped and counted', async () => {
  const s = setup([entry('a'), entry('b'), entry('c')], { cap: 10 * MiB });
  const a = s.assets.request('a', 1);
  s.assets.request('b', 1); s.assets.request('c', 1);
  s.assets.pump(1);
  // Released while downloading.
  s.assets.release('a');
  assert.equal(a.state, 'idle');
  await s.serve('a.ktx2');
  assert.equal(s.assets.stats().dropped, 1);
  s.assets.pump(1);
  assert.equal(s.decodes.length, 0, 'a dropped download is never decoded');
  // Released while decoding: the decoded value is discarded.
  await s.serve('b.ktx2');
  s.assets.pump(1);
  s.assets.release('b');
  const vb = { gpu: 10 };
  await s.decoded(vb);
  assert.equal(s.assets.stats().dropped, 2);
  assert.deepEqual(s.discards, [vb]);
  // Asked for again: a fresh download, and the handle's generation tells the two values apart.
  s.assets.request('a', 1);
  await land(s, 'a.ktx2', { gpu: 10 });
  assert.equal(a.state, 'ready');
  assert.equal(a.generation, 1);
  s.assets.release('a');
  assert.equal(a.generation, 2, 'a release changes the generation: the old value must not be used');
  assert.equal(s.ledger!.rows().has('asset:a'), false);
  // Disposed while a download is in flight.
  s.assets.dispose();
  await s.serve('c.ktx2');
  assert.equal(s.assets.stats().dropped, 3);
  s.assets.pump(1);
  assert.equal(s.loads.length, 0, 'a disposed manager starts nothing');
});

test('a failed load is retried once, then its fallback, then it fails for good and says why', async () => {
  const s = setup([entry('a', { fallback: 'assets/a.webp' }), entry('b')]);
  const a = s.assets.request('a', 1), b = s.assets.request('b', 1);
  const reasons: string[] = [];
  s.assets.onFailed('b', reason => reasons.push(reason));
  s.assets.pump(1);
  await s.refuse('a.ktx2'); await s.refuse('b.ktx2', 'HTTP 500');
  assert.equal(a.state, 'queued');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url).sort(), ['/assets/a.ktx2', '/assets/b.ktx2'], 'one retry of each');
  await s.refuse('a.ktx2'); await s.refuse('b.ktx2', 'HTTP 500');
  assert.equal(b.state, 'failed', 'no fallback: failed after the retry');
  assert.deepEqual(reasons, ['HTTP 500']);
  assert.equal(s.assets.stats().failed, 1);
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/a.webp'], 'the fallback file is tried next');
  await s.serve('a.webp', 77);
  s.assets.pump(1);
  assert.equal(s.decodes[0].kind, 'image', 'and decoded as what it is');
  await s.decoded({ gpu: 1 });
  s.assets.pump(1);
  assert.equal(a.state, 'ready');
  // A response of the wrong length is a failure too (a stale or cut-off file).
  const t = setup([entry('x', { bytes: 100 })]);
  const x = t.assets.request('x', 1);
  t.assets.pump(1); await t.serve('x.ktx2', 99);
  t.assets.pump(1); await t.serve('x.ktx2', 99);
  assert.equal(x.state, 'failed');
  let why = '';
  t.assets.onFailed('x', reason => { why = reason; });
  assert.match(why, /99 bytes, manifest says 100/);
  // A decode error takes the same path.
  const u = setup([entry('y')]);
  const y = u.assets.request('y', 1);
  for (let i = 0; i < 2; i++) {
    u.assets.pump(1); await u.serve('y.ktx2');
    u.assets.pump(1);
    u.decodes.shift()!.reject(new Error('bad file'));
    await tick();
  }
  assert.equal(y.state, 'failed');
});

test('ETC1S goes to its fallback on ASTC-only devices and on devices with no compression; UASTC does not', () => {
  const webp = entry('a-webp', { kind: 'image', file: 'assets/a.webp' });
  const lookup = (id: string) => id === 'a-webp' ? webp : undefined;
  const etc1s = entry('a', { fallback: 'a-webp', meta: { codec: 'etc1s' } }), uastc = entry('n', { fallback: 'assets/n.webp', meta: { codec: 'uastc' } });
  const astcOnly = { bc: false, etc2: false, astc: true }, none = { bc: false, etc2: false, astc: false };
  assert.deepEqual(pickSource(etc1s, astcOnly, lookup), { id: 'a-webp', file: 'assets/a.webp', kind: 'image', fallback: true }, 'a fallback named by entry id keeps that id');
  assert.deepEqual(pickSource(uastc, astcOnly, lookup), { id: 'n', file: 'assets/n.ktx2', kind: 'ktx2', fallback: false }, 'UASTC transcodes to ASTC');
  for (const c of [{ bc: true, etc2: false, astc: false }, { bc: false, etc2: true, astc: false }, { bc: true, etc2: false, astc: true }, { bc: false, etc2: true, astc: true }, ALL]) {
    assert.equal(pickSource(etc1s, c, lookup).kind, 'ktx2', JSON.stringify(c));
  }
  assert.deepEqual(pickSource(etc1s, none, lookup), { id: 'a-webp', file: 'assets/a.webp', kind: 'image', fallback: true });
  assert.deepEqual(pickSource(uastc, none, lookup), { id: null, file: 'assets/n.webp', kind: 'image', fallback: true }, 'a fallback named by file has no entry');
  assert.equal(pickSource(entry('bare', { meta: { codec: 'etc1s' } }), astcOnly, lookup).kind, 'ktx2', 'no fallback to go to');
  assert.equal(pickSource(entry('m', { kind: 'glb', file: 'm.glb', fallback: 'x.glb' }), none, lookup).file, 'm.glb', 'only textures are routed');
});

test('the manager fetches the routed file, not the KTX2 one', async () => {
  const s = setup([entry('a', { fallback: 'assets/a.webp', meta: { codec: 'etc1s' } }), entry('n', { fallback: 'assets/n.webp', meta: { codec: 'uastc' } })],
    { compression: { bc: false, etc2: false, astc: true } });
  s.assets.request('a', 1); s.assets.request('n', 1);
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url).sort(), ['/assets/a.webp', '/assets/n.ktx2']);
});

const DETAIL = [entry('kibale/detail/bark', { tier: 2, group: 'kibale/detail' }), entry('kibale/detail/moss', { tier: 2, group: 'kibale/detail' })];
const pointer = entry('kibale/detail-manifest', { kind: 'bin', tier: 2, group: 'kibale', owner: 'env', file: 'assets/manifest.kibale-detail.0123456789abcdef.json',
  meta: { submanifest: 1, groups: 'kibale/detail,kibale/far' } });

test('a deferred tier 2 list is fetched once, when its group is asked for at tier 2', async () => {
  const s = setup([entry('kibale/ground', { group: 'kibale/detail', owner: 'env' }), pointer]);
  s.assets.requestGroup('kibale/detail', 1, 1);
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/kibale/ground.ktx2'], 'tier 1 does not touch the deferred list');
  s.assets.requestGroup('kibale/detail', 2, 1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/kibale/ground.ktx2', '/assets/manifest.kibale-detail.0123456789abcdef.json']);
  s.assets.requestGroup('kibale/detail', 2, 1);
  assert.equal(s.loads.length, 2, 'asking again does not fetch it again');
  assert.equal(s.assets.entry('kibale/detail/bark'), null, 'not known until the list arrives');
  const body = json({ version: 1, entries: DETAIL });
  await s.serve('manifest.kibale-detail.0123456789abcdef.json', body);
  assert.equal(s.assets.stats().loadedBytes, body.byteLength, 'the list counts as loaded bytes');
  assert.equal(s.assets.entry('kibale/detail/bark')?.tier, 2);
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url).sort(), ['/assets/kibale/detail/bark.ktx2', '/assets/kibale/detail/moss.ktx2', '/assets/kibale/ground.ktx2']);
  assert.equal(s.assets.request('kibale/detail-manifest', 1).state, 'queued', 'the pointer itself is an ordinary bin entry if someone asks for it');
  s.assets.requestGroup('kibale/detail', 2, 1);
  s.assets.pump(1);
  assert.ok(!s.loads.some(l => l.url.endsWith('.json') && l.url !== '/assets/manifest.kibale-detail.0123456789abcdef.json'));
});

test('a request by id finds its entry in a deferred list; an id in no list fails', async () => {
  const other = entry('char/detail-manifest', { kind: 'bin', tier: 2, group: 'chimp', file: 'assets/manifest.chimp-detail.json', meta: { submanifest: 1, groups: 'chimp/detail' } });
  const s = setup([other, pointer]);
  const moss = s.assets.request('kibale/detail/moss', 1);
  assert.equal(moss.state, 'queued');
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/manifest.kibale-detail.0123456789abcdef.json'], 'the list whose group the id sits under goes first');
  await s.serve('manifest.kibale-detail.0123456789abcdef.json', json({ version: 1, entries: DETAIL }));
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/kibale/detail/moss.ktx2']);
  // An id nobody lists: every deferred list is read, then the request fails.
  const ghost = s.assets.request('nowhere/thing', 1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/kibale/detail/moss.ktx2', '/assets/manifest.chimp-detail.json']);
  await s.serve('manifest.chimp-detail.json', json({ version: 1, entries: [] }));
  assert.equal(ghost.state, 'failed');
  let why = '';
  s.assets.onFailed('nowhere/thing', reason => { why = reason; });
  assert.equal(why, 'not in the manifest');
  // A list that cannot be read is counted and does not stall the requests waiting on it.
  const t = setup([pointer]);
  const lost = t.assets.request('kibale/detail/bark', 1);
  await t.refuse('manifest.kibale-detail.0123456789abcdef.json');
  assert.equal(lost.state, 'failed');
  assert.equal(t.assets.stats().failed, 2, 'the list and the request');
});

test('a deferred list pointer is scalar: submanifest 1 and comma-delimited groups', () => {
  const stale = entry('stale-manifest', { kind: 'bin', tier: 2, file: 'assets/manifest.stale.json', meta: { submanifest: 'true', groups: 'stale' } });
  const s = setup([pointer, stale]);
  s.assets.requestGroup('stale', 2, 1);
  assert.equal(s.loads.length, 0, 'only the number 1 marks a pointer');
  s.assets.requestGroup('kibale/far', 2, 1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/manifest.kibale-detail.0123456789abcdef.json'], 'any group of the comma-delimited list opens it');
});

test('a published manifest is read from its URL; an unreadable one falls back to the built-in', async () => {
  const s = scriptedIO();
  const assets = createArtAssetManager(null, { 'assets/a.ktx2': 'https://cdn.example/a.1234.ktx2' }, ALL, null, { io: s.io, builtin: manifest([entry('legacy')]) });
  let known = 0;
  assets.onManifest(() => known++);
  assets.init('/base/assets/manifest.json');
  assert.equal(known, 0);
  const body = json(manifest([entry('a'), entry('b')]));
  await s.serve('manifest.json', body);
  assert.equal(known, 1);
  assert.equal(assets.stats().loadedBytes, body.byteLength);
  assert.equal(assets.entry('legacy'), null, 'the published manifest replaces the built-in one');
  assets.request('a', 1); assets.request('b', 1);
  assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url).sort(), ['/base/assets/b.ktx2', 'https://cdn.example/a.1234.ktx2'], 'the URL table wins; other files sit under the site root');
  for (const bad of ['refused', 'garbage', 'wrong version'] as const) {
    const t = scriptedIO();
    const m = createArtAssetManager(null, {}, ALL, null, { io: t.io, builtin: manifest([entry('legacy')]) });
    m.init('/assets/manifest.json');
    if (bad === 'refused') await t.refuse('manifest.json');
    else await t.serve('manifest.json', bad === 'garbage' ? new TextEncoder().encode('<html>').buffer as ArrayBuffer : json({ version: 9, entries: [] }));
    assert.equal(m.entry('legacy')?.id, 'legacy', bad);
  }
});

function layerTexture(fill: number, bytes = 16) {
  const t = new THREE.CompressedTexture([{ data: new Uint8Array(bytes).fill(fill), width: 4, height: 4 }, { data: new Uint8Array(bytes / 2).fill(fill), width: 2, height: 2 }] as unknown as THREE.CompressedTextureMipmap[],
    4, 4, THREE.RGBA_BPTC_Format, THREE.UnsignedByteType);
  return Object.assign(t, { gpu: bytes * 1.5 });
}
/** A decoded WebP layer, as the browser hands it over: raw RGBA8 pixels, no levels of its own. */
function pixels(fill: number, size = 256, colorSpace: string = THREE.NoColorSpace) {
  const t = new THREE.DataTexture(new Uint8Array(size * size * 4).fill(fill), size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = colorSpace;
  return t;
}

test('a texture array is built whole, once, and rebuilt when the set of wanted layers changes', async () => {
  const layers = [0, 1].map(i => entry(`albedo-${i}`, { array: { name: 'chimp-albedo', layer: i } }));
  const detail = entry('albedo-2', { tier: 2, group: 'detail', array: { name: 'chimp-albedo', layer: 2 } });
  const s = setup([...layers, detail], { cap: 10 * MiB });
  const array = s.assets.array('chimp-albedo');
  assert.equal(array.state, 'idle');
  s.assets.requestGroup('g', 1, 1);
  assert.equal(array.state, 'loading');
  await land(s, 'albedo-0.ktx2', layerTexture(7));
  assert.equal(s.assets.request('albedo-0', 1).state, 'ready', 'the layer itself is in');
  assert.equal(array.state, 'loading', 'one of two wanted layers is not an array');
  assert.equal(array.value, null);
  assert.equal(array.generation, 0);
  assert.deepEqual(s.uploads, [], 'nothing went to the GPU');
  assert.equal(s.assets.uploaded, false, 'and the frame did not carry an upload');
  assert.equal(s.ledger!.used(), 0, 'nor a reservation');
  s.assets.pump(1); await s.serve('albedo-1.ktx2');
  s.assets.pump(1); await s.decoded(layerTexture(9));
  s.assets.pump(1);
  const first = s.assets.array('chimp-albedo').value as THREE.CompressedArrayTexture;
  assert.equal(array.state, 'ready');
  assert.equal(array.generation, 1);
  assert.ok(first.isCompressedArrayTexture, 'a compressed array');
  assert.equal(first.image.depth, 2, 'the layers that are wanted: nothing is filled in for one that is not');
  assert.deepEqual([...(first.mipmaps[0].data as Uint8Array)], [...Array(16).fill(7), ...Array(16).fill(9)]);
  assert.deepEqual([...(first.mipmaps[1].data as Uint8Array)], [...Array(8).fill(7), ...Array(8).fill(9)]);
  assert.equal(first.format, THREE.RGBA_BPTC_Format);
  assert.deepEqual(s.uploads, [first], 'one upload: the array, not the single layers');
  assert.ok(s.assets.uploaded, 'on the frame it was built');
  assert.equal(s.ledger!.rows().get('asset-array:chimp-albedo#1'), 48, '2 layers of 24 bytes, reserved before the texture exists');
  assert.equal(s.assets.stats().residentBytes, 48);
  // The tier 2 layer: the texture on screen stays until the larger one is whole.
  s.assets.request('albedo-2', 1);
  s.assets.pump(1);
  assert.equal(array.value, first, 'the old texture stays while the new layer loads');
  assert.equal(array.state, 'ready');
  await s.serve('albedo-2.ktx2');
  s.assets.pump(1); await s.decoded(layerTexture(3));
  s.assets.pump(1);
  const second = array.value as THREE.CompressedArrayTexture;
  assert.equal(array.generation, 2);
  assert.notEqual(second, first);
  assert.equal(second.image.depth, 3);
  assert.deepEqual([...(second.mipmaps[0].data as Uint8Array)], [...Array(16).fill(7), ...Array(16).fill(9), ...Array(16).fill(3)]);
  assert.deepEqual(s.uploads, [first, second]);
  assert.equal(s.assets.stats().residentBytes, 72);
  assert.deepEqual([...s.ledger!.rows()], [['asset-array:chimp-albedo#2', 72]], 'one row per array; the old generation is released');
  // Letting the top layer go leaves a whole, smaller array: rebuilt on the next pump.
  s.assets.release('albedo-2');
  assert.equal(array.value, second, 'not outside the frame\'s upload slice');
  s.assets.pump(1);
  assert.equal(array.generation, 3);
  assert.equal((array.value as THREE.CompressedArrayTexture).image.depth, 2);
  // Letting layer 0 go leaves layer 1 alone, which is no array: the texture stays as it is.
  const third = array.value;
  s.assets.release('albedo-0');
  s.assets.pump(1);
  assert.equal(array.value, third);
  assert.equal(array.generation, 3);
  // Nobody wants a layer any more: the texture and its row go.
  s.assets.release('albedo-1');
  s.assets.pump(1);
  assert.equal(array.value, null);
  assert.equal(array.state, 'idle');
  assert.equal(s.assets.stats().residentBytes, 0);
  assert.deepEqual([...s.ledger!.rows()], []);
  // Layers that disagree cannot share a texture, and a missing layer is never filled in with another's data.
  const one = layerTexture(1);
  assert.equal(buildArrayTexture(one, [one, layerTexture(2, 32)], 2), null);
  assert.equal(buildArrayTexture(one, [one, undefined], 2), null);
  assert.equal(buildArrayTexture(one, [one, pixels(1, 4)], 2), null, 'compressed and plain');
  assert.equal(arrayTextureBytes([one, layerTexture(2, 32)]), 0);
  assert.equal(arrayTextureBytes([one, undefined]), 0);
});

// The published Kibale shapes: a KTX2 array, and one WebP per layer named after it (no meta of their own).
const ground = (channels: string, codec: string, count: number, name = `kibale/ground_${channels.toLowerCase()}`) => [
  entry(name, { owner: 'env', group: 'kibale/ground', file: `textures/${name}.ktx2`, fallback: `${name}.l00`, meta: { channels, codec, layers: count } }),
  ...Array.from({ length: count }, (_, i) => entry(`${name}.l0${i}`, { kind: 'image', owner: 'env', group: 'kibale/ground-webp', file: `textures/${name}.l0${i}.webp`, array: { name, layer: i } })),
];

test('a URL is looked up by entry id, then by file, then under the site root', async () => {
  const entries = [
    entry('tex', { file: 'textures/tex.ktx2', fallback: 'tex-fallback', meta: { codec: 'etc1s' } }),
    entry('tex-fallback', { kind: 'image', file: 'textures/tex-fallback.webp' }),
    entry('by-file'), entry('both'), entry('plain'), pointer,
  ];
  const urls = {
    tex: 'https://cdn.example/tex.1111.ktx2', 'tex-fallback': 'https://cdn.example/tex-fallback.2222.webp',
    'assets/by-file.ktx2': 'https://cdn.example/by-file.3333.ktx2',
    both: 'https://cdn.example/by-id.ktx2', 'assets/both.ktx2': 'https://cdn.example/by-file.ktx2',
    'kibale/detail-manifest': 'https://cdn.example/manifest.kibale-detail.4444.json',
  };
  const lookup = (id: string) => entries.find(e => e.id === id);
  assert.deepEqual(pickSource(entries[0], ALL, lookup), { id: 'tex', file: 'textures/tex.ktx2', kind: 'ktx2', fallback: false });
  assert.deepEqual(pickSource(entries[0], ASTC_ONLY, lookup), { id: 'tex-fallback', file: 'textures/tex-fallback.webp', kind: 'image', fallback: true }, 'the fallback entry, by its own id');
  assert.equal(layeredFallback(entries[0], lookup), false, 'a whole-texture fallback, not a layer');
  let s = setup(entries, { urls });
  for (const id of ['tex', 'by-file', 'both', 'plain']) s.assets.request(id, 1);
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url).sort(), ['/assets/plain.ktx2', 'https://cdn.example/by-file.3333.ktx2', 'https://cdn.example/by-id.ktx2', 'https://cdn.example/tex.1111.ktx2'],
    'the id first, then the file, then the site root');
  s.assets.requestGroup('kibale/detail', 2, 1);
  assert.equal(s.loads.at(-1)!.url, 'https://cdn.example/manifest.kibale-detail.4444.json', 'a deferred list by its id');
  // A device that takes the fallback asks for the fallback entry's URL, not the KTX2 file's.
  s = setup(entries, { urls, compression: ASTC_ONLY });
  s.assets.request('tex', 1);
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['https://cdn.example/tex-fallback.2222.webp']);
  // So does a load that failed twice.
  s = setup(entries, { urls });
  s.assets.request('tex', 1);
  s.assets.pump(1); await s.refuse('tex.1111.ktx2');
  s.assets.pump(1); await s.refuse('tex.1111.ktx2');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['https://cdn.example/tex-fallback.2222.webp']);
});

test('an ETC1S array on an ASTC-only device is its layers, all of them, promoted once', async () => {
  const entries = ground('AH', 'etc1s', 3);
  const s = setup(entries, { compression: ASTC_ONLY, cap: 10 * MiB });
  const handle = requestArray(s.assets, ASTC_ONLY, 'kibale/ground_ah', 2);
  assert.equal(handle.state, 'loading');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/textures/kibale/ground_ah.l00.webp', '/textures/kibale/ground_ah.l01.webp', '/textures/kibale/ground_ah.l02.webp'],
    'every layer, in layer order; the KTX2 file is not fetched');
  for (let i = 0; i < 3; i++) await s.serve(`ground_ah.l0${i}.webp`);
  for (let i = 0; i < 2; i++) {
    s.assets.pump(1);
    assert.equal(s.decodes[0].kind, 'image');
    await s.decoded(pixels(10 + s.decodes[0].entry.array!.layer, 8, THREE.SRGBColorSpace));
    s.assets.pump(1);
    assert.equal(handle.value, null, `${i + 1} of 3 layers is not the texture`);
    assert.equal(handle.state, 'loading');
    assert.deepEqual(s.uploads, [], 'no single layer goes to the GPU');
    assert.equal(s.ledger!.used(), 0);
  }
  await s.decoded(pixels(10 + s.decodes[0].entry.array!.layer, 8, THREE.SRGBColorSpace));
  s.assets.pump(1);
  const texture = handle.value as THREE.DataArrayTexture;
  assert.equal(handle.state, 'ready');
  assert.equal(handle.generation, 1);
  assert.ok(texture.isDataArrayTexture, 'an array texture');
  assert.equal(texture.image.depth, 3);
  assert.equal(texture.colorSpace, THREE.SRGBColorSpace);
  assert.ok(texture.generateMipmaps);
  const data = texture.image.data as Uint8Array;
  assert.deepEqual([data[0], data[8 * 8 * 4], data[2 * 8 * 8 * 4]], [10, 11, 12], 'each layer in its own place');
  assert.deepEqual(s.uploads, [texture], 'one upload');
  assert.equal(s.assets.array('kibale/ground_ah').value, texture);
  // 8x8 RGBA8 with levels 8, 4, 2, 1: 85 pixels a layer.
  assert.deepEqual([...s.ledger!.rows()], [['asset-array:kibale/ground_ah#1', 85 * 4 * 3]]);
  assert.equal(s.ledger!.usedBy('env'), 1020);

  // Asked for directly, the KTX2 entry does not turn into its first layer.
  const t = setup(entries, { compression: ASTC_ONLY });
  const direct = t.assets.request('kibale/ground_ah', 1);
  let why = '';
  t.assets.onFailed('kibale/ground_ah', reason => { why = reason; });
  t.assets.pump(1);
  assert.equal(direct.state, 'failed');
  assert.equal(why, LAYERED_REASON);
  assert.deepEqual(t.loads, [], 'layer 0 alone is never fetched in its place');
  assert.ok(layeredFallback(entries[0], id => entries.find(e => e.id === id)));
});

test('the layers are also the route with no compression at all, and after a KTX2 file fails; a sampled file stays one file', async () => {
  // UASTC stays compressed on ASTC, and any KTX2 file does where the device samples it.
  for (const [codec, compression] of [['uastc', ASTC_ONLY], ['etc1s', ALL], ['etc1s', { bc: true, etc2: false, astc: false }]] as const) {
    const s = setup(ground('NR', codec, 2), { compression });
    const handle = requestArray(s.assets, compression, 'kibale/ground_nr', 1);
    s.assets.pump(1);
    assert.deepEqual(s.loads.map(l => l.url), ['/textures/kibale/ground_nr.ktx2'], `${codec} ${JSON.stringify(compression)}`);
    const whole = { gpu: 9 };
    await s.serve('ground_nr.ktx2'); s.assets.pump(1); await s.decoded(whole); s.assets.pump(1);
    assert.equal(handle.value, whole);
    assert.equal(handle.state, 'ready');
  }
  // No block compression: both codecs go to their layers.
  for (const codec of ['uastc', 'etc1s']) {
    const s = setup(ground('NR', codec, 2), { compression: NONE });
    requestArray(s.assets, NONE, 'kibale/ground_nr', 1);
    s.assets.pump(1);
    assert.deepEqual(s.loads.map(l => l.url), ['/textures/kibale/ground_nr.l00.webp', '/textures/kibale/ground_nr.l01.webp'], codec);
  }
  // A KTX2 file that cannot be loaded: its layers, never layer 0 alone.
  const s = setup(ground('NR', 'uastc', 2), { compression: ALL });
  const handle = requestArray(s.assets, ALL, 'kibale/ground_nr', 1);
  s.assets.pump(1); await s.refuse('ground_nr.ktx2');
  s.assets.pump(1); await s.refuse('ground_nr.ktx2');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/textures/kibale/ground_nr.l00.webp', '/textures/kibale/ground_nr.l01.webp']);
  assert.equal(handle.state, 'loading');
  for (let i = 0; i < 2; i++) { await s.serve(`ground_nr.l0${i}.webp`); s.assets.pump(1); await s.decoded(pixels(i, 4)); }
  s.assets.pump(1);
  assert.equal((handle.value as THREE.DataArrayTexture).image.depth, 2);
  assert.equal(handle.generation, 1);
});

test('an array with a failed, missing or mismatched layer is not promoted: what is drawn stays', async () => {
  // A layer that fails for good.
  let s = setup(ground('AH', 'etc1s', 3), { compression: ASTC_ONLY, cap: 10 * MiB });
  let handle = requestArray(s.assets, ASTC_ONLY, 'kibale/ground_ah', 1);
  s.assets.pump(1);
  await s.refuse('ground_ah.l01.webp');
  s.assets.pump(1);
  await s.refuse('ground_ah.l01.webp');
  for (const i of [0, 2]) { await s.serve(`ground_ah.l0${i}.webp`); s.assets.pump(1); await s.decoded(pixels(i, 4)); }
  for (let i = 0; i < 4; i++) s.assets.pump(1);
  assert.equal(handle.state, 'failed', 'the consumer keeps its own material');
  assert.equal(handle.value, null);
  assert.equal(handle.generation, 0);
  assert.deepEqual(s.uploads, []);
  assert.equal(s.ledger!.used(), 0);
  // The manifest states 3 layers and lists files for 2.
  s = setup(ground('AH', 'etc1s', 3).filter(e => e.id !== 'kibale/ground_ah.l02'), { compression: ASTC_ONLY });
  handle = requestArray(s.assets, ASTC_ONLY, 'kibale/ground_ah', 1);
  for (let i = 0; i < 2; i++) { s.assets.pump(1); await s.serve(`ground_ah.l0${i}.webp`); s.assets.pump(1); await s.decoded(pixels(i, 4)); }
  s.assets.pump(1);
  assert.equal(handle.state, 'failed', 'two of three is not the array the shader indexes');
  assert.deepEqual(s.uploads, []);
  // Layers of two sizes.
  s = setup(ground('AH', 'etc1s', 2), { compression: ASTC_ONLY });
  handle = requestArray(s.assets, ASTC_ONLY, 'kibale/ground_ah', 1);
  for (let i = 0; i < 2; i++) { s.assets.pump(1); await s.serve(`ground_ah.l0${i}.webp`); s.assets.pump(1); await s.decoded(pixels(i, i ? 8 : 4)); }
  s.assets.pump(1);
  assert.equal(handle.state, 'failed');
  assert.deepEqual(s.uploads, []);
  // A texture that was already on screen stays there when a later layer fails.
  const layers = [0, 1, 2].map(i => entry(`a-${i}`, { kind: 'image', file: `assets/a-${i}.webp`, tier: i === 2 ? 2 : 1, array: { name: 'a', layer: i } }));
  s = setup(layers);
  const array = s.assets.array('a');
  s.assets.requestGroup('g', 1, 1);
  for (let i = 0; i < 2; i++) { s.assets.pump(1); await s.serve(`a-${i}.webp`); s.assets.pump(1); await s.decoded(pixels(i, 4)); }
  s.assets.pump(1);
  const old = array.value;
  assert.equal(array.generation, 1);
  s.assets.request('a-2', 1);
  s.assets.pump(1); await s.refuse('a-2.webp');
  s.assets.pump(1); await s.refuse('a-2.webp');
  s.assets.pump(1);
  assert.equal(array.value, old);
  assert.equal(array.state, 'ready');
  assert.equal(array.generation, 1);
});

test('AH and AC layers decode as sRGB; NR, NT and ND stay linear', async () => {
  const all = [...ground('AH', 'etc1s', 1), ...ground('AC', 'etc1s', 1), ...ground('NR', 'uastc', 1), ...ground('NT', 'uastc', 1), ...ground('ND', 'uastc', 1)];
  const lookup = (id: string) => all.find(e => e.id === id);
  const space = (id: string) => imageColorSpace(lookup(id)!, lookup);
  assert.equal(lookup('kibale/ground_ah.l00')!.meta, undefined, 'a layer file says nothing itself');
  assert.equal(space('kibale/ground_ah.l00'), THREE.SRGBColorSpace);
  assert.equal(space('kibale/ground_ac.l00'), THREE.SRGBColorSpace);
  for (const linear of ['nr', 'nt', 'nd']) assert.equal(space(`kibale/ground_${linear}.l00`), THREE.NoColorSpace, linear);
  // What an entry says about itself comes first, and a layer of an array nobody describes is linear.
  assert.equal(imageColorSpace(entry('x', { kind: 'image', meta: { colorSpace: 'srgb' } }), lookup), THREE.SRGBColorSpace);
  assert.equal(imageColorSpace(entry('x', { kind: 'image', meta: { colorSpace: 'linear' }, array: { name: 'kibale/ground_ah', layer: 9 } }), lookup), THREE.NoColorSpace);
  assert.equal(imageColorSpace(entry('x', { kind: 'image', meta: { channels: 'AC' } }), lookup), THREE.SRGBColorSpace);
  assert.equal(imageColorSpace(entry('x', { kind: 'image', array: { name: 'nobody', layer: 0 } }), lookup), THREE.NoColorSpace);
  // The decoder is told, so the pixels are tagged before the array is built from them.
  const s = setup(all, { compression: NONE });
  for (const name of ['ah', 'nr']) requestArray(s.assets, NONE, `kibale/ground_${name}`, 1);
  s.assets.pump(1);
  const seen: Record<string, string> = {};
  for (const name of ['ah', 'nr']) {
    await s.serve(`ground_${name}.l00.webp`);
    s.assets.pump(1);
    seen[s.decodes[0].entry.id] = s.decodes[0].colorSpace;
    await s.decoded(pixels(1, 4, s.decodes[0].colorSpace));
  }
  s.assets.pump(1);
  assert.deepEqual(seen, { 'kibale/ground_ah.l00': THREE.SRGBColorSpace, 'kibale/ground_nr.l00': THREE.NoColorSpace });
  assert.equal(s.assets.array('kibale/ground_ah').value!.colorSpace, THREE.SRGBColorSpace);
  assert.equal(s.assets.array('kibale/ground_nr').value!.colorSpace, THREE.NoColorSpace);
});

test('an array is charged its whole mip chain, and both generations until the GPU has let the old one go', async () => {
  // The three WebP families of the published manifest, base level against the chain three allocates.
  const seven = Array.from({ length: 7 }, (_, i) => pixels(i));
  assert.equal(7 * 256 * 256 * 4, 1_835_008, 'the base level alone');
  assert.equal(arrayTextureBytes(seven), 2_446_668, 'ground: 7 x 256x256 RGBA8, 9 levels');
  assert.equal(arrayTextureBytes(seven.slice(0, 4)), 1_398_096, 'wood and stone: 4 x 256x256');
  assert.equal(arrayTextureBytes([pixels(0, 512)]), 1_398_100, 'leaf: 1 x 512x512, 10 levels');
  const built = buildArrayTexture(seven[0], seven, 7)!;
  assert.equal(gpuBytesOf('ktx2', built), 2_446_668, 'the same count for the texture as built');
  assert.equal(gpuBytesOf('image', seven[0]), 262_144, 'raw pixels with no levels are one level');
  const bitmap = new THREE.Texture({ width: 512, height: 512 } as unknown as HTMLImageElement);
  assert.equal(gpuBytesOf('image', bitmap), 1_398_100, 'an uploaded bitmap has its levels generated');
  assert.equal(gpuBytesOf('ktx2', layerTexture(1)), 24, 'compressed levels as stored');

  const s = setup(ground('AH', 'etc1s', 7), { compression: ASTC_ONLY, cap: 8 * MiB });
  const handle = requestArray(s.assets, ASTC_ONLY, 'kibale/ground_ah', 1);
  for (let i = 0; i < 7; i++) { s.assets.pump(1); await s.serve(`ground_ah.l0${i}.webp`); s.assets.pump(1); await s.decoded(seven[i]); }
  s.assets.pump(1);
  assert.equal(handle.state, 'ready');
  assert.deepEqual([...s.ledger!.rows()], [['asset-array:kibale/ground_ah#1', 2_446_668]]);
  assert.equal(s.assets.stats().residentBytes, 2_446_668);

  // A rebuild while a submitted frame may still read the old texture: both are resident, both are counted.
  const layers = [0, 1, 2].map(i => entry(`a-${i}`, { kind: 'image', file: `assets/a-${i}.webp`, tier: i === 2 ? 2 : 1, array: { name: 'a', layer: i } }));
  const t = setup(layers, { cap: 8 * MiB });
  const array = t.assets.array('a');
  t.assets.requestGroup('g', 1, 1);
  for (let i = 0; i < 2; i++) { t.assets.pump(1); await t.serve(`a-${i}.webp`); t.assets.pump(1); await t.decoded(pixels(i)); }
  t.assets.pump(1);
  const two = 87381 * 4 * 2, three = 87381 * 4 * 3;
  assert.equal(t.ledger!.used(), two);
  t.ledger!.submit(1);
  t.assets.request('a-2', 1);
  t.assets.pump(1); await t.serve('a-2.webp'); t.assets.pump(1); await t.decoded(pixels(2));
  t.assets.pump(1);
  assert.equal(array.generation, 2);
  assert.equal(t.ledger!.used(), two + three, 'old and new');
  assert.equal(t.ledger!.pending(), two);
  assert.deepEqual([...t.ledger!.rows()], [['asset-array:a#2', three]]);
  t.ledger!.retire(1);
  assert.equal(t.ledger!.used(), three);
  // An array that does not fit is not built, and is tried again once there is room.
  const u = setup(layers.slice(0, 2), { cap: two - 1 });
  const small = u.assets.array('a');
  u.assets.requestGroup('g', 1, 1);
  for (let i = 0; i < 2; i++) { u.assets.pump(1); await u.serve(`a-${i}.webp`); u.assets.pump(1); await u.decoded(pixels(i)); }
  u.assets.pump(1);
  assert.equal(small.value, null, 'one byte short of the chain');
  assert.deepEqual(u.uploads, []);
  u.ledger!.setCap(two);
  u.assets.pump(1);
  assert.equal(small.state, 'ready');
  assert.equal(u.ledger!.used(), two);
});

const HERO_V2 = entry('chimp/male/lod3', { kind: 'glb', file: 'assets/chimp/male-lod3.glb', group: 'chimp/male' });
const LEGACY = entry(LEGACY_HERO_ID, { kind: 'glb', tier: 2, file: LEGACY_HERO_FILE, group: 'chimp/legacy' });

test('the version 1 hero is requested only when no version 2 file can be drawn', async () => {
  // No version 2 entry: the version 1 file.
  let s = setup([LEGACY]);
  const got: string[] = [];
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`));
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/models/chimp-hero-adult.glb']);
  await s.serve('chimp-hero-adult.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, [LEGACY_HERO_ID]);

  // A version 2 entry that loads and is accepted: the version 1 file is never fetched.
  s = setup([LEGACY, HERO_V2, entry('chimp/female/lod3', { kind: 'glb', tier: 2, group: 'chimp/female' })]);
  assert.equal(heroV2Entry(s.assets)?.id, 'chimp/male/lod3', 'the cold (tier 1) family file');
  got.length = 0;
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`));
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/chimp/male-lod3.glb']);
  await s.serve('male-lod3.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  for (let i = 0; i < 5; i++) s.assets.pump(1);
  assert.deepEqual(got, ['chimp/male/lod3']);
  assert.equal(s.loads.length, 0, 'no request for the version 1 file');
  assert.equal(s.assets.request(LEGACY_HERO_ID, 0).state === 'ready', false);

  // A version 2 file that cannot be loaded: fall back.
  s = setup([LEGACY, HERO_V2]);
  got.length = 0;
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`));
  s.assets.pump(1); await s.refuse('male-lod3.glb');
  s.assets.pump(1); await s.refuse('male-lod3.glb');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/models/chimp-hero-adult.glb']);
  await s.serve('chimp-hero-adult.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, [LEGACY_HERO_ID]);

  // A version 2 file this build cannot draw: released, then fall back.
  s = setup([LEGACY, HERO_V2], { cap: 10 * MiB });
  got.length = 0;
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return id === LEGACY_HERO_ID; }, reason => got.push(`failed: ${reason}`));
  s.assets.pump(1); await s.serve('male-lod3.glb'); s.assets.pump(1); await s.decoded({ gpu: 900 }); s.assets.pump(1);
  assert.deepEqual(got, ['chimp/male/lod3']);
  assert.equal(s.ledger!.rows().has('asset:chimp/male/lod3'), false, 'the rejected model gives its memory back');
  s.assets.pump(1);
  await s.serve('chimp-hero-adult.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, ['chimp/male/lod3', LEGACY_HERO_ID]);

  // Nothing at all: one failure, with the reason.
  s = setup([LEGACY]);
  got.length = 0;
  requestHero(s.assets, 1, () => true, reason => got.push(`failed: ${reason}`));
  s.assets.pump(1); await s.refuse('chimp-hero-adult.glb');
  s.assets.pump(1); await s.refuse('chimp-hero-adult.glb');
  assert.deepEqual(got, ['failed: HTTP 404']);
});

test('a tier 2 close-up family file is found, by family when one is asked for; the version 1 file stays the fallback', async () => {
  const male = entry('chimp/male/lod3', { kind: 'glb', tier: 2, file: 'assets/chimp/male-lod3.glb', group: 'chimp/male' });
  const female = entry('chimp/female/lod3', { kind: 'glb', tier: 2, file: 'assets/chimp/female-lod3.glb', group: 'chimp/female' });
  let s = setup([LEGACY, male]);
  assert.equal(heroV2Entry(s.assets)?.id, 'chimp/male/lod3', 'a tier 2 file is a close-up file too');
  const got: string[] = [];
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`));
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/chimp/male-lod3.glb'], 'fetched on demand, and nothing else');
  await s.serve('male-lod3.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  for (let i = 0; i < 5; i++) s.assets.pump(1);
  assert.deepEqual(got, ['chimp/male/lod3']);
  assert.equal(s.loads.length, 0, 'the version 1 file is never requested');

  // Two families: the one asked for, by its exact id. Only that one is loaded.
  s = setup([LEGACY, male, female]);
  assert.equal(heroV2Entry(s.assets)?.id, 'chimp/male/lod3', 'no family named: the first one listed');
  assert.equal(heroV2Entry(s.assets, 'female')?.id, 'chimp/female/lod3');
  assert.equal(heroV2Entry(s.assets, 'infant'), null);
  got.length = 0;
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`), 'female');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/chimp/female-lod3.glb']);
  await s.serve('female-lod3.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, ['chimp/female/lod3']);

  // A family file that only a deferred list names is found by its id.
  const list = entry('chimp/detail-manifest', { kind: 'bin', tier: 2, group: 'chimp', file: 'assets/manifest.chimp-detail.json', meta: { submanifest: 1, groups: 'chimp/female' } });
  s = setup([LEGACY, list]);
  got.length = 0;
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`), 'female');
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/manifest.chimp-detail.json']);
  await s.serve('manifest.chimp-detail.json', json({ version: 1, entries: [female] }));
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/assets/chimp/female-lod3.glb']);
  await s.serve('female-lod3.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, ['chimp/female/lod3']);

  // A family the manifest does not have, and one this build cannot draw: the version 1 file.
  s = setup([LEGACY, male]);
  got.length = 0;
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`), 'infant');
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), ['/models/chimp-hero-adult.glb']);
  await s.serve('chimp-hero-adult.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, [LEGACY_HERO_ID]);
  s = setup([LEGACY, male], { cap: 10 * MiB });
  got.length = 0;
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return id === LEGACY_HERO_ID; }, reason => got.push(`failed: ${reason}`), 'male');
  s.assets.pump(1); await s.serve('male-lod3.glb'); s.assets.pump(1); await s.decoded({ gpu: 900 }); s.assets.pump(1);
  assert.equal(s.ledger!.rows().has('asset:chimp/male/lod3'), false, 'one close-up model at a time: the rejected one gives its memory back');
  s.assets.pump(1);
  await s.serve('chimp-hero-adult.glb'); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, ['chimp/male/lod3', LEGACY_HERO_ID]);
});

// The published table (urls.generated.ts) and the files the shared factory left in public/, read through the manager
// as the app creates and starts it. The network and the decoders are still scripted: what is served is the file on disk.
const onDisk = (url: string) => { const b = readFileSync(new URL(url)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; };
const PUBLISHED_MANIFEST = JSON.parse(readFileSync(new URL(assetUrls.manifest), 'utf8')) as AssetManifest;
/** The manager of createDefaultAssets, started, with the published manifest served to it. */
async function published(compression: Compression, cap?: number) {
  const s = scriptedIO(), ledger = cap ? createGpuLedger(cap) : null;
  const assets = createDefaultAssets(null, compression, ledger, { io: s.io });
  startAssets(assets);
  assert.deepEqual(s.loads.map(l => l.url), [assetUrls.manifest], 'the published manifest is asked for, and nothing else');
  await s.serve(assetUrls.manifest, onDisk(assetUrls.manifest));
  return { ...s, assets, ledger };
}
/** Pixel size of a WebP file, from its header: the extended form (VP8X) or the lossless one (VP8L). */
function webpSize(file: ArrayBuffer): [number, number] {
  const view = new DataView(file), form = String.fromCharCode(...new Uint8Array(file, 12, 4));
  if (form === 'VP8X') return [1 + (view.getUint32(24, true) & 0xffffff), 1 + (view.getUint32(27, true) & 0xffffff)];
  if (form === 'VP8L') { const bits = view.getUint32(21, true); return [1 + (bits & 0x3fff), 1 + (bits >>> 14 & 0x3fff)]; }
  throw new Error(`WebP form ${form} is not read here`);
}
/** Bytes of RGBA8 layers with every level down to 1x1: what three allocates for layers it generates the levels of. */
function chainBytes(size: number, layers: number) {
  let texels = 0;
  for (let side = size; side >= 1; side >>= 1) texels += side * side;
  return texels * 4 * layers;
}

test('the published table names the manifest and the file of every entry, and the app\'s manager reads that manifest', async () => {
  assert.equal(manifestProblem(PUBLISHED_MANIFEST, true), null);
  // The deferred lists the manifest points at are published with it, and their entries are in the table too.
  const lists = [PUBLISHED_MANIFEST.entries];
  for (const pointer of PUBLISHED_MANIFEST.entries.filter(isSubManifest)) {
    assert.ok(assetUrls[pointer.id], `${pointer.id} has no URL in the published table`);
    const list = JSON.parse(readFileSync(new URL(assetUrls[pointer.id]), 'utf8')) as AssetManifest;
    assert.equal(manifestProblem(list, false), null, pointer.id);
    lists.push(list.entries);
  }
  assert.ok(lists.length > 1, 'the published manifest points at a deferred list');
  for (const e of lists.flat()) {
    const url = assetUrls[e.id];
    assert.ok(url, `${e.id} has no URL in the published table`);
    assert.ok(url.endsWith(`/public/${e.file}`), `${e.id} is at ${url}, not at ${e.file}`);
    const file = readFileSync(new URL(url));
    assert.equal(file.byteLength, e.bytes, `${e.id}: bytes`);
    assert.equal(createHash('sha256').update(file).digest('hex'), e.sha256, `${e.id}: sha256`);
  }
  // Started as the app starts it, the manager reads that manifest in place of the built-in one.
  const s = await published(ALL);
  assert.equal(s.assets.stats().loadedBytes, readFileSync(new URL(assetUrls.manifest)).byteLength);
  assert.deepEqual(s.assets.find(/(?:)/).map(e => e.id), PUBLISHED_MANIFEST.entries.map(e => e.id));
  assert.deepEqual(s.assets.entry('kibale/ground_512_ah'), PUBLISHED_MANIFEST.entries.find(e => e.id === 'kibale/ground_512_ah'));
});

test('on an ASTC-only device the published Kibale AH arrays are their WebP layers, by the published URLs, charged their mip chains', async () => {
  const s = await published(ASTC_ONLY, 8 * MiB);
  const fetched: string[] = [];
  let loaded = readFileSync(new URL(assetUrls.manifest)).byteLength;
  for (const [name, count] of [['kibale/ground_512_ah', 7], ['kibale/woodstone_512_ah', 4]] as const) {
    const parent = s.assets.entry(name)!, layers = Array.from({ length: count }, (_, i) => `${name}.l0${i}`);
    assert.deepEqual([parent.meta?.codec, parent.meta?.layers, parent.fallback], ['etc1s', count, layers[0]], `${name} as published`);
    const before = s.uploads.length, asked: string[] = [];
    const note = () => { for (const l of s.loads) if (!asked.includes(l.url)) asked.push(l.url); };
    const handle = requestArray(s.assets, ASTC_ONLY, name, 1);
    assert.equal(handle.state, 'loading');
    let side = 0;
    // Four downloads at a time: each layer is served as its request comes up, and decoded to pixels of the file's size.
    for (let i = 0; i < count; i++) {
      s.assets.pump(1); note();
      const url = assetUrls[layers[i]], file = onDisk(url), [w, h] = webpSize(file);
      assert.ok(w === h && (side === 0 || side === w), `${layers[i]} is ${w}x${h}; its array is ${side} a side`);
      side = w;
      loaded += file.byteLength;
      await s.serve(url, file);
      s.assets.pump(1); note();
      assert.deepEqual([s.decodes[0].kind, s.decodes[0].entry.id, s.decodes[0].colorSpace], ['image', layers[i], THREE.SRGBColorSpace], 'an AH layer is decoded as sRGB');
      await s.decoded(pixels(i, side, THREE.SRGBColorSpace));
      s.assets.pump(1); note();
      if (i < count - 1) {
        assert.equal(handle.value, null, `${i + 1} of ${count} layers is not the texture`);
        assert.equal(s.uploads.length, before, 'no single layer goes to the GPU');
      }
    }
    assert.deepEqual(asked, layers.map(id => assetUrls[id]), 'every layer by its published URL, in layer order; the KTX2 file is not fetched');
    const texture = handle.value as THREE.DataArrayTexture;
    assert.equal(handle.state, 'ready');
    assert.equal(handle.generation, 1, 'promoted once');
    assert.ok(texture.isDataArrayTexture, 'an array texture');
    assert.deepEqual([texture.image.width, texture.image.height, texture.image.depth], [side, side, count]);
    assert.equal(texture.colorSpace, THREE.SRGBColorSpace);
    assert.ok(texture.generateMipmaps, 'its levels are generated');
    assert.deepEqual(s.uploads.slice(before), [texture], 'one upload');
    assert.equal(s.ledger!.rows().get(`asset-array:${name}#1`), chainBytes(side, count), `${count} layers of ${side}x${side} RGBA8 with their levels`);
    fetched.push(...asked);
  }
  assert.equal(fetched.some(url => url.endsWith('.ktx2')), false, 'no KTX2 file');
  // Ground 2,446,668 and wood and stone 1,398,096: what an ASTC-only device holds for the two AH arrays as published.
  assert.equal(s.ledger!.usedBy('env'), 3_844_764);
  assert.equal(s.ledger!.used(), 3_844_764);
  const stats = s.assets.stats();
  assert.deepEqual([stats.residentBytes, stats.loadedBytes, stats.pending, stats.failed, stats.dropped], [3_844_764, loaded, 0, 0, 0], 'the manifest and the eleven layers, and nothing failed');
});

test('the published leaf pair stays 2D across compressed, ASTC-only and uncompressed routes', async () => {
  const ac = 'kibale/leaf_1k_ac', nt = 'kibale/leaf_512_nt';
  for (const [compression, acFile, ntFile] of [
    [ALL, ac, nt], [ASTC_ONLY, ac + '.l00', nt], [NONE, ac + '.l00', nt + '.l00'],
  ] as const) {
    const s = await published(compression, 8 * MiB);
    for (const [id, file, space] of [[ac, acFile, THREE.SRGBColorSpace], [nt, ntFile, THREE.NoColorSpace]] as const) {
      const handle = requestSingleLayerTexture(s.assets, compression, id, 2);
      s.assets.pump(1);
      assert.deepEqual(s.loads.map(l => l.url), [assetUrls[file]]);
      const bytes = onDisk(assetUrls[file]), compressed = file === id;
      if (compressed) assert.equal(new DataView(bytes).getUint32(32, true), 0, 'KTX2 has no array layers');
      else assert.deepEqual(webpSize(bytes), id === ac ? [512, 512] : [256, 256]);
      await s.serve(assetUrls[file], bytes);
      s.assets.pump(1);
      const decode = s.decodes[0];
      assert.equal(decode.kind, compressed ? 'ktx2' : 'image');
      assert.equal(decode.colorSpace, space);
      assert.equal(decode.entry.array, undefined, 'decode directly as a 2D texture');
      const texture = Object.assign(compressed ? new THREE.CompressedTexture() : new THREE.Texture(), { gpu: 128 });
      await s.decoded(texture);
      s.assets.pump(1);
      assert.equal(handle.value, texture);
      assert.equal(handle.generation, 1);
      assert.equal(s.uploads.at(-1), texture);
      assert.deepEqual([...s.ledger!.rows()], [[`asset:${id}`, 128]]);
      s.assets.release(id);
      assert.equal(handle.value, null);
      assert.equal(handle.generation, 2);
      assert.equal(s.ledger!.used(), 0);
    }
    assert.equal(s.uploads.length, 2);
    assert.equal(s.assets.stats().failed, 0);
    s.assets.dispose();
  }
});

test('a 2D request follows the manifest fallback by name and cancels with its parent id', async () => {
  const id = 'atlas', fallback = 'named-image';
  const entries = [
    entry(id, { fallback, meta: { layers: 1, codec: 'etc1s', channels: 'AC' } }),
    entry(fallback, { kind: 'image', file: 'color.webp', array: { name: id, layer: 0 } }),
  ];
  const s = setup([], { start: false });
  const cancelled = requestSingleLayerTexture(s.assets, ASTC_ONLY, 'cancelled', 1);
  const handle = requestSingleLayerTexture(s.assets, ASTC_ONLY, id, 1);
  assert.equal(handle.state, 'queued');
  s.assets.init('/assets/manifest.json');
  s.assets.release(cancelled.id);
  await s.serve('manifest.json', json(manifest(entries)));
  s.assets.pump(1);
  assert.equal(cancelled.state, 'idle');
  assert.deepEqual(s.loads.map(l => l.url), ['/color.webp']);
  await s.serve('color.webp');
  s.assets.pump(1);
  s.assets.release(id);
  const stale = new THREE.Texture();
  await s.decoded(stale);
  s.assets.pump(1);
  assert.deepEqual(s.discards, [stale]);
  assert.equal(handle.value, null);
  assert.equal(s.uploads.length, 0);
});

test('a failed leaf retries compressed then the named WebP, and only a complete failure is terminal', async () => {
  const id = 'kibale/leaf_1k_ac', fallback = assetUrls[id + '.l00'];
  const s = await published(ALL);
  const handle = requestSingleLayerTexture(s.assets, ALL, id, 1);
  const failures: string[] = [];
  s.assets.onFailed(id, reason => failures.push(reason));
  for (const url of [assetUrls[id], assetUrls[id], fallback, fallback]) {
    s.assets.pump(1);
    assert.equal(handle.value, null);
    assert.deepEqual(failures, []);
    await s.refuse(url);
  }
  assert.equal(handle.state, 'failed');
  assert.deepEqual(failures, ['HTTP 404']);
  s.assets.release(id);
  requestSingleLayerTexture(s.assets, ALL, id, 1);
  for (let i = 0; i < 2; i++) {
    s.assets.pump(1);
    await s.serve(assetUrls[id], onDisk(assetUrls[id]));
    s.assets.pump(1);
    s.decodes.shift()!.reject(new Error('transcode failed'));
    await tick();
  }
  const texture = new THREE.Texture();
  await land(s, fallback, texture, onDisk(fallback));
  assert.equal(handle.value, texture);
  assert.equal(handle.state, 'ready');
  assert.equal(s.assets.stats().failed, 0);
  s.assets.dispose();
  assert.equal(handle.value, null);
});

test('a multi-layer asset cannot supply a single-layer sampler', async () => {
  for (const compression of [ALL, NONE]) {
    const s = await published(compression);
    const handle = requestSingleLayerTexture(s.assets, compression, 'kibale/ground_512_ah', 1);
    s.assets.pump(1);
    assert.equal(handle.state, 'failed');
    assert.equal(handle.value, null);
    assert.deepEqual(s.loads, []);
  }
});

test('the published manifest has no close-up family file yet: the version 1 model is asked for, by its published URL', async () => {
  const s = await published(ALL);
  assert.equal(heroV2Entry(s.assets), null, 'no chimp/<family>/lod3 entry is published');
  const got: string[] = [];
  requestHero(s.assets, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`));
  s.assets.pump(1);
  assert.deepEqual(s.loads.map(l => l.url), [assetUrls[LEGACY_HERO_ID]], 'one request: no family file, and no deferred list is read for one');
  await s.serve(assetUrls[LEGACY_HERO_ID], onDisk(assetUrls[LEGACY_HERO_ID])); s.assets.pump(1); await s.decoded({ gpu: 1 }); s.assets.pump(1);
  assert.deepEqual(got, [LEGACY_HERO_ID]);
  assert.equal(s.assets.stats().loadedBytes, readFileSync(new URL(assetUrls.manifest)).byteLength + s.assets.entry(LEGACY_HERO_ID)!.bytes);

  // A published manifest that cannot be read leaves the built-in one: the same model, still by the published URL.
  const t = scriptedIO(), behind = createDefaultAssets(null, ALL, null, { io: t.io });
  startAssets(behind);
  await t.refuse(assetUrls.manifest);
  assert.deepEqual(behind.find(/(?:)/).map(e => e.id), [LEGACY_HERO_ID], 'the built-in manifest');
  got.length = 0;
  requestHero(behind, 1, (_value, id) => { got.push(id); return true; }, reason => got.push(`failed: ${reason}`));
  behind.pump(1);
  assert.deepEqual(t.loads.map(l => l.url), [assetUrls[LEGACY_HERO_ID]]);
  await t.serve(assetUrls[LEGACY_HERO_ID], onDisk(assetUrls[LEGACY_HERO_ID])); behind.pump(1); await t.decoded({ gpu: 1 }); behind.pump(1);
  assert.deepEqual(got, [LEGACY_HERO_ID]);
});

test('the first compressed download requests both Basis files from Three, independent of the manifest root', async t => {
  const id = 'kibale/ground_512_ah', decoderUrls: string[] = [];
  const renderer = { extensions: { has: (name: string) => name === 'EXT_texture_compression_bptc' } };
  const assets = createDefaultAssets(renderer, ALL, null, { builtin: PUBLISHED_MANIFEST, root: 'https://example.org/nested/' });
  t.after(() => assets.dispose());
  t.mock.method(globalThis, 'fetch', async (input: Request | string) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === assetUrls[id]) return new Response(onDisk(url));
    decoderUrls.push(url);
    return new Response(null, { status: 404 });
  });
  assets.init('');
  assets.request(id, 1);
  assets.pump(1);
  await tick();
  assets.pump(1);
  await tick();
  assert.deepEqual(decoderUrls.sort(), ['js', 'wasm'].map(ext => import.meta.resolve(`three/addons/libs/basis/basis_transcoder.${ext}`)));
});

test('one transcoder worker, and the shared decoders are exposed', () => {
  const assets = createArtAssetManager(null, {}, ALL, null);
  assert.equal((assets.ktx2 as unknown as { workerPool: { pool: number } }).workerPool.pool, 1);
  assert.equal(typeof assets.meshopt.decodeGltfBuffer, 'function');
  assets.dispose();
});
