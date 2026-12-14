// The runtime art asset manager (src/render/assets): manifest reading, staged loading, ledger-bounded uploads, stale
// results, fallbacks, deferred tier 2 lists, texture arrays and the choice of close-up model. The network, the
// decoders and the GPU are stood in for by a scripted AssetIO, so every stage is stepped by hand.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import {
  ASSET_BUDGETS, BUILTIN_MANIFEST, LEGACY_HERO_FILE, LEGACY_HERO_ID, MANIFEST_URL, MAX_FILE_BYTES, UPLOAD_SLICE_BYTES,
  buildArrayTexture, createArtAssetManager, defaultAssetUrls, heroV2Entry, manifestProblem, pickSource, requestHero,
  type AssetEntry, type AssetIO, type AssetKind, type AssetManifest, type Compression,
} from '../src/render/assets';
import { createGpuLedger } from '../src/render/webgpu/ledger';

const MiB = 1024 * 1024;
const ALL: Compression = { bc: true, etc2: true, astc: true };
const entry = (id: string, patch: Partial<AssetEntry> = {}): AssetEntry => ({
  id, kind: 'ktx2', tier: 1, bytes: 100, sha256: '0'.repeat(64), file: `assets/${id}.ktx2`, owner: 'char', group: 'g', ...patch,
});
const manifest = (entries: AssetEntry[]): AssetManifest => ({ version: 1, budgets: ASSET_BUDGETS, entries });
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

interface Job<T> { resolve(value: T): void; reject(error: Error): void }
function scriptedIO() {
  const loads: (Job<ArrayBuffer> & { url: string })[] = [], decodes: (Job<unknown> & { kind: AssetKind; entry: AssetEntry })[] = [];
  const uploads: unknown[] = [], discards: unknown[] = [];
  const state = { clock: 0 };
  const io: AssetIO = {
    load: url => new Promise((resolve, reject) => { loads.push({ url, resolve, reject }); }),
    now: () => state.clock,
    decode: (kind, _bytes, e) => new Promise((resolve, reject) => { decodes.push({ kind, entry: e, resolve, reject }); }),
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
function setup(entries: AssetEntry[], opts: { compression?: Compression; cap?: number; start?: boolean } = {}) {
  const s = scriptedIO(), ledger = opts.cap ? createGpuLedger(opts.cap) : null;
  const assets = createArtAssetManager(null, {}, opts.compression ?? ALL, ledger, { io: s.io, builtin: manifest(entries), root: '/' });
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
  // Until the factory publishes a manifest there is no URL to fetch, and the shipped table names the model's URL.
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
  assert.deepEqual(pickSource(etc1s, astcOnly, lookup), { file: 'assets/a.webp', kind: 'image', fallback: true }, 'a fallback named by entry id');
  assert.deepEqual(pickSource(uastc, astcOnly, lookup), { file: 'assets/n.ktx2', kind: 'ktx2', fallback: false }, 'UASTC transcodes to ASTC');
  for (const c of [{ bc: true, etc2: false, astc: false }, { bc: false, etc2: true, astc: false }, { bc: true, etc2: false, astc: true }, { bc: false, etc2: true, astc: true }, ALL]) {
    assert.equal(pickSource(etc1s, c, lookup).kind, 'ktx2', JSON.stringify(c));
  }
  assert.deepEqual(pickSource(etc1s, none, lookup), { file: 'assets/a.webp', kind: 'image', fallback: true });
  assert.deepEqual(pickSource(uastc, none, lookup), { file: 'assets/n.webp', kind: 'image', fallback: true }, 'a fallback named by file');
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

test('a texture array is assembled from its layers and rebuilt when a later layer arrives', async () => {
  const layers = [0, 1].map(i => entry(`albedo-${i}`, { array: { name: 'chimp-albedo', layer: i } }));
  const detail = entry('albedo-2', { tier: 2, group: 'detail', array: { name: 'chimp-albedo', layer: 2 } });
  const s = setup([...layers, detail], { cap: 10 * MiB });
  const array = s.assets.array('chimp-albedo');
  assert.equal(array.state, 'idle');
  s.assets.requestGroup('g', 1, 1);
  await land(s, 'albedo-0.ktx2', layerTexture(7));
  assert.equal(array.state, 'ready', 'usable as soon as one layer is in');
  const first = array.value as THREE.CompressedArrayTexture;
  assert.ok(first.isCompressedArrayTexture);
  assert.equal(first.image.depth, 3, 'every layer the manifest names, tier 2 included');
  assert.deepEqual([...(first.mipmaps[0].data as Uint8Array).subarray(0, 48)], [...Array(48).fill(7)], 'a missing layer shows the first one');
  assert.equal(s.ledger!.rows().get('asset-array:chimp-albedo#1'), 72, '3 layers of 24 bytes, reserved before the texture exists');
  s.assets.pump(1); await s.serve('albedo-1.ktx2');
  s.assets.pump(1); await s.decoded(layerTexture(9));
  s.assets.pump(1);
  const second = array.value as THREE.CompressedArrayTexture;
  assert.equal(array.generation, 2);
  assert.notEqual(second, first);
  assert.deepEqual([...(second.mipmaps[0].data as Uint8Array)], [...Array(16).fill(7), ...Array(16).fill(9), ...Array(16).fill(7)]);
  assert.deepEqual([...(second.mipmaps[1].data as Uint8Array)], [...Array(8).fill(7), ...Array(8).fill(9), ...Array(8).fill(7)]);
  assert.equal(second.format, THREE.RGBA_BPTC_Format);
  assert.deepEqual(s.uploads.slice(-1), [second], 'the array is what goes to the GPU, not the single layers');
  assert.equal(s.assets.stats().residentBytes, 72);
  assert.deepEqual([...s.ledger!.rows().keys()], ['asset-array:chimp-albedo#2'], 'one row per array; the old generation is released');
  // The tier 2 layer.
  s.assets.request('albedo-2', 1);
  await land(s, 'albedo-2.ktx2', layerTexture(3));
  assert.equal(array.generation, 3);
  assert.deepEqual([...((array.value as THREE.CompressedArrayTexture).mipmaps[0].data as Uint8Array).subarray(32)], Array(16).fill(3));
  // Layers that disagree cannot share a texture.
  assert.equal(buildArrayTexture(layerTexture(1), [layerTexture(1), layerTexture(2, 32)], 2), null);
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

test('one transcoder worker, and the shared decoders are exposed', () => {
  const assets = createArtAssetManager(null, {}, ALL, null);
  assert.equal((assets.ktx2 as unknown as { workerPool: { pool: number } }).workerPool.pool, 1);
  assert.equal(typeof assets.meshopt.decodeGltfBuffer, 'function');
  assets.dispose();
});
