// Runtime art asset manager: reads the manifest, then fetches, decodes and uploads what the renderer asks for, a
// little per frame.
//
// Rules it keeps:
//  - Nothing is fetched before init(), and init() is called after the first frame is on screen. The first frame is
//    drawn with procedural art only.
//  - Work is staged. Up to four files download at once; one is decoded at a time (one transcoder worker); pump() hands
//    at most one decoded asset to the GPU per frame, after reserving its bytes in the ledger.
//  - A result is used only if the request that started it is still the current one. A released asset, a disposed
//    manager or a swapped renderer turns late results into counted drops.
//  - A failed load is tried once more, then its fallback is tried, then the asset is `failed`. Nothing is logged.
//  - Deferred tier 2 lists (sub-manifests) are fetched once, when something asks for a group or an id they hold.
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { GpuLedger } from '../webgpu/ledger';
import type {
  ArtAssetManager, AssetEntry, AssetHandle, AssetKind, AssetManifest, AssetState, AssetStats, AssetSubManifest, Compression, Tier,
} from './types';

/** Largest upload handed to the GPU in one frame. A single asset over this size still goes, alone. */
export const UPLOAD_SLICE_BYTES = 4 * 1024 * 1024;
const MAX_DOWNLOADS = 4;

/** Everything the manager does outside its own bookkeeping, so tests can stand in for the network, decoders and GPU. */
export interface AssetIO {
  load(url: string): Promise<ArrayBuffer>;
  now(): number;
  decode(kind: AssetKind, bytes: ArrayBuffer, entry: AssetEntry): Promise<unknown>;
  /** GPU bytes the decoded value will occupy once uploaded. */
  gpuBytes(kind: AssetKind, value: unknown): number;
  /** Hands a value to the GPU now. Geometry uploads on its first draw instead. */
  upload(kind: AssetKind, value: unknown): void;
  discard(kind: AssetKind, value: unknown): void;
}

export interface AssetManagerOptions {
  io?: AssetIO;
  /** Used when init() is given no URL, or the manifest cannot be read. */
  builtin?: AssetManifest;
  /** Site root that entry files are relative to. Default: two path segments above the manifest (…/assets/manifest.json). */
  root?: string;
}

const IMAGE = /\.(webp|png|jpe?g|avif)$/i;
function kindOfFile(file: string): AssetKind {
  return file.endsWith('.ktx2') ? 'ktx2' : file.endsWith('.glb') ? 'glb' : IMAGE.test(file) ? 'image' : 'bin';
}
export function isSubManifest(entry: AssetEntry): boolean {
  return entry.kind === 'bin' && entry.meta?.submanifest === 1;
}
function subGroups(entry: AssetEntry): readonly string[] {
  const g = entry.meta?.groups;
  return typeof g === 'string' ? g.split(',').filter(Boolean) : [];
}

/**
 * The file to load for an entry on this device. A KTX2 file is replaced by its fallback when the device has no block
 * compression at all, and when it is ASTC-only and the file is ETC1S: three's transcoder expands ETC1S to RGBA32
 * there, four times the memory of the WebP sibling's source and no smaller on the GPU. UASTC transcodes to ASTC
 * directly and stays.
 */
export function pickSource(entry: AssetEntry, c: Compression, lookup: (id: string) => AssetEntry | undefined): { file: string; kind: AssetKind; fallback: boolean } {
  if (entry.kind === 'ktx2' && entry.fallback) {
    const none = !c.bc && !c.etc2 && !c.astc, astcOnly = c.astc && !c.etc2 && !c.bc;
    if (none || (astcOnly && entry.meta?.codec === 'etc1s')) return fallbackSource(entry, lookup)!;
  }
  return { file: entry.file, kind: entry.kind, fallback: false };
}
function fallbackSource(entry: AssetEntry, lookup: (id: string) => AssetEntry | undefined) {
  if (!entry.fallback) return null;
  const other = lookup(entry.fallback);
  return other ? { file: other.file, kind: other.kind, fallback: true } : { file: entry.fallback, kind: kindOfFile(entry.fallback), fallback: true };
}

/** Checks the shape the reader depends on. Returns what is wrong, or null. */
export function manifestProblem(m: unknown, root: boolean): string | null {
  const o = m as Partial<AssetManifest> | null;
  if (!o || typeof o !== 'object') return 'not an object';
  if (o.version !== 1) return `version ${String(o.version)} is not 1`;
  if (!Array.isArray(o.entries)) return 'no entries';
  if (root && (!o.budgets || typeof o.budgets !== 'object')) return 'no budgets';
  const seen = new Set<string>();
  for (const e of o.entries as Partial<AssetEntry>[]) {
    if (!e || typeof e.id !== 'string' || !e.id) return 'an entry has no id';
    if (seen.has(e.id)) return `entry ${e.id} is listed twice`;
    seen.add(e.id);
    if (e.kind !== 'glb' && e.kind !== 'ktx2' && e.kind !== 'image' && e.kind !== 'bin') return `entry ${e.id}: kind ${String(e.kind)}`;
    if (e.tier !== 1 && e.tier !== 2) return `entry ${e.id}: tier ${String(e.tier)}`;
    if (typeof e.file !== 'string' || !e.file) return `entry ${e.id}: no file`;
    if (!Number.isSafeInteger(e.bytes) || e.bytes! < 0) return `entry ${e.id}: bytes ${String(e.bytes)}`;
    if (typeof e.group !== 'string') return `entry ${e.id}: no group`;
    if (e.owner !== 'char' && e.owner !== 'env' && e.owner !== 'common') return `entry ${e.id}: owner ${String(e.owner)}`;
  }
  return null;
}

interface Rec extends AssetHandle<unknown> {
  state: AssetState; value: unknown; generation: number;
  entry: AssetEntry | null;
  wanted: boolean; priority: number;
  /** Changes whenever the current request ends (release, failure, a new source): a job holding an old token is stale. */
  token: number;
  tries: number; onFallback: boolean;
  kind: AssetKind; gpuBytes: number;
  buffer: ArrayBuffer | null;
  ready: Set<(value: unknown) => void>; failed: Set<(reason: string) => void>;
  reason: string;
}
interface Decoded {
  rec: Rec; token: number; kind: AssetKind; value: unknown; bytes: number;
  /** Ledger use and cap when its reservation last failed (-1: not tried). It is tried again only once either has moved. */
  heldUsed: number; heldCap: number;
}
interface Sub { entry: AssetEntry; groups: readonly string[]; state: 'idle' | 'loading' | 'ready' | 'failed' }
type ArrayTexture = THREE.CompressedArrayTexture | THREE.DataArrayTexture;
interface ArrayRec extends AssetHandle<ArrayTexture> { state: AssetState; value: ArrayTexture | null; generation: number; wanted: boolean; bytes: number }

export function createArtAssetManager(renderer: unknown, urls: Readonly<Record<string, string>>, compression: Compression,
  ledger: GpuLedger | null, options: AssetManagerOptions = {}): ArtAssetManager {
  const loading = new THREE.LoadingManager();
  // The transcoder is two files with fixed names. A build that fingerprints them lists both in the URL table.
  loading.setURLModifier(url => {
    const name = url.slice(url.lastIndexOf('/') + 1);
    return name.startsWith('basis_transcoder.') && urls[name] ? urls[name] : url;
  });
  const ktx2 = new KTX2Loader(loading).setWorkerLimit(1);
  const io = options.io ?? browserIO(renderer, ktx2, () => root);
  const entries = new Map<string, AssetEntry>(), recs = new Map<string, Rec>(), arrays = new Map<string, ArrayRec>();
  const subs: Sub[] = [], groupWants: { group: string; tier: Tier; priority: number }[] = [];
  const fetched: Rec[] = [], decoded: Decoded[] = [], retired: ArrayTexture[] = [];
  const manifestWaiters = new Set<() => void>();
  const stats = { loadedBytes: 0, residentBytes: 0, pending: 0, failed: 0, dropped: 0 };
  let manifest: 'none' | 'loading' | 'ready' = 'none', root = options.root ?? '', epoch = 0;
  let downloads = 0, decoding = false, uploaded = false, disposed = false;

  const lookup = (id: string) => entries.get(id);
  const urlOf = (file: string) => urls[file] ?? root + file;
  const ledgerName = (id: string) => `asset:${id}`;

  function rec(id: string): Rec {
    let r = recs.get(id);
    if (!r) {
      r = { id, state: 'idle', value: null, generation: 0, entry: entries.get(id) ?? null, wanted: false, priority: 0, token: 0,
        tries: 0, onFallback: false, kind: 'bin', gpuBytes: 0, buffer: null, ready: new Set(), failed: new Set(), reason: '' };
      recs.set(id, r);
    }
    return r;
  }
  function fail(r: Rec, reason: string) {
    r.token++; r.buffer = null;
    if (r.tries < 1) { r.tries++; r.state = 'queued'; return; }
    // One retry is spent. The fallback, when the entry has one and it is not what just failed, gets its own two tries.
    if (!r.onFallback && r.entry && fallbackSource(r.entry, lookup)) { r.onFallback = true; r.tries = 0; r.state = 'queued'; return; }
    r.state = 'failed'; r.reason = reason; stats.failed++;
    for (const fn of r.failed) fn(reason);
  }
  /** True when the result of a job started with (`token`, `at`) may still be used. */
  const current = (r: Rec, token: number, at: number) => !disposed && at === epoch && r.token === token && r.wanted;

  function startDownload(r: Rec) {
    const entry = r.entry!, token = ++r.token, at = epoch;
    const source = r.onFallback ? fallbackSource(entry, lookup)! : pickSource(entry, compression, lookup);
    r.state = 'loading'; r.kind = source.kind;
    if (source.fallback) r.onFallback = true;
    downloads++;
    io.load(urlOf(source.file)).then(bytes => {
      downloads--;
      stats.loadedBytes += bytes.byteLength;
      if (!current(r, token, at)) { stats.dropped++; return; }
      // The manifest states the size of the primary file: a different length is a stale or cut-off response.
      if (!source.fallback && bytes.byteLength !== entry.bytes) { fail(r, `${bytes.byteLength} bytes, manifest says ${entry.bytes}`); return; }
      r.buffer = bytes;
      fetched.push(r);
    }, error => {
      downloads--;
      if (!current(r, token, at)) { stats.dropped++; return; }
      fail(r, error instanceof Error ? error.message : String(error));
    });
  }
  function startDecode(r: Rec) {
    const token = r.token, at = epoch, kind = r.kind, bytes = r.buffer!;
    r.buffer = null;
    decoding = true;
    io.decode(kind, bytes, r.entry!).then(value => {
      decoding = false;
      if (!current(r, token, at)) { stats.dropped++; io.discard(kind, value); return; }
      decoded.push({ rec: r, token, kind, value, bytes: io.gpuBytes(kind, value), heldUsed: -1, heldCap: 0 });
    }, error => {
      decoding = false;
      if (!current(r, token, at)) { stats.dropped++; return; }
      fail(r, error instanceof Error ? error.message : String(error));
    });
  }
  const ownerOf = (e: AssetEntry) => e.owner === 'env' ? 'env' as const : e.owner === 'char' ? 'char' as const : 'core' as const;
  function settle(d: Decoded) {
    const r = d.rec;
    r.value = d.value; r.gpuBytes = d.bytes; r.state = 'ready'; r.generation++; r.tries = 0;
    const layer = r.entry!.array;
    if (layer) assemble(layer.name);
    else { stats.residentBytes += d.bytes; io.upload(d.kind, d.value); }
    for (const fn of r.ready) fn(r.value);
  }

  // --- texture arrays: one GPU texture per name, rebuilt when a layer arrives or leaves. Its ledger row is named by
  // generation, so the old texture stays counted until the frames that used it have finished.
  function arrayRec(name: string): ArrayRec {
    let a = arrays.get(name);
    if (!a) { a = { id: name, state: 'idle', value: null, generation: 0, wanted: false, bytes: 0 }; arrays.set(name, a); }
    return a;
  }
  const arrayRow = (name: string, generation: number) => `asset-array:${name}#${generation}`;
  function layerCount(name: string) {
    let layers = 0;
    for (const e of entries.values()) if (e.array?.name === name) layers = Math.max(layers, e.array.layer + 1);
    return layers;
  }
  /** Reserves the next generation of an array at `bytes`. False when it does not fit: the array is left as it is. */
  function reserveArray(name: string, bytes: number, entry: AssetEntry) {
    return !ledger || ledger.reserve(arrayRow(name, arrayRec(name).generation + 1), bytes, ownerOf(entry));
  }
  function assemble(name: string) {
    const a = arrayRec(name), layers = layerCount(name);
    let first: THREE.Texture | null = null, pending = false;
    const byLayer: (THREE.Texture | null)[] = [];
    for (const e of entries.values()) {
      if (e.array?.name !== name) continue;
      const r = recs.get(e.id);
      if (r?.state === 'ready') { byLayer[e.array.layer] = r.value as THREE.Texture; first ??= r.value as THREE.Texture; }
      else if (r?.wanted && r.state !== 'failed') pending = true;
    }
    const built = first ? buildArrayTexture(first, byLayer, layers) : null;
    if (a.value) { retired.push(a.value); ledger?.release(arrayRow(name, a.generation)); }
    stats.residentBytes -= a.bytes;
    a.bytes = built ? gpuBytesOf('ktx2', built) : 0;
    stats.residentBytes += a.bytes;
    a.value = built; a.generation++;
    a.state = built ? 'ready' : !first ? (pending ? 'loading' : 'idle') : 'failed';
    if (built) io.upload('ktx2', built);
    else ledger?.release(arrayRow(name, a.generation));
  }

  // --- manifests
  function adopt(m: AssetManifest | AssetSubManifest) {
    for (const e of m.entries) {
      if (entries.has(e.id)) continue;
      entries.set(e.id, e);
      if (isSubManifest(e)) subs.push({ entry: e, groups: subGroups(e), state: 'idle' });
    }
    resolveWaiting();
  }
  /** Binds requests made before their entry was known, and applies group requests to entries that have just arrived. */
  function resolveWaiting() {
    for (const w of groupWants) applyGroup(w.group, w.tier, w.priority);
    for (const r of recs.values()) {
      if (!r.wanted || r.entry || r.state === 'failed') continue;
      const e = entries.get(r.id);
      if (e) { r.entry = e; continue; }
      if (manifest !== 'ready') continue;
      // Unknown so far. A deferred list may hold it: lists that name a group the id sits under go first.
      const open = subs.filter(s => s.state === 'idle' || s.state === 'loading');
      if (!open.length) { r.tries = 1; r.onFallback = true; fail(r, 'not in the manifest'); continue; }
      if (open.some(s => s.state === 'loading')) continue;
      loadSub(open.find(s => s.groups.some(g => r.id === g || r.id.startsWith(`${g}/`))) ?? open[0]);
    }
  }
  function applyGroup(group: string, tier: Tier, priority: number) {
    for (const e of entries.values()) {
      if (e.group === group && e.tier <= tier && !isSubManifest(e)) want(rec(e.id), priority);
    }
    if (tier >= 2) for (const s of subs) if (s.state === 'idle' && s.groups.includes(group)) loadSub(s);
  }
  function loadSub(s: Sub) {
    if (s.state !== 'idle') return;
    s.state = 'loading';
    const at = epoch;
    io.load(urlOf(s.entry.file)).then(bytes => {
      stats.loadedBytes += bytes.byteLength;
      if (disposed || at !== epoch) { stats.dropped++; return; }
      const parsed = parseJson(bytes), problem = manifestProblem(parsed, false);
      if (problem) { s.state = 'failed'; stats.failed++; }
      else { s.state = 'ready'; adopt(parsed as AssetSubManifest); return; }
      resolveWaiting();
    }, () => {
      if (disposed || at !== epoch) { stats.dropped++; return; }
      s.state = 'failed'; stats.failed++;
      resolveWaiting();
    });
  }
  function manifestKnown(m: AssetManifest | null) {
    manifest = 'ready';
    if (m) adopt(m); else resolveWaiting();
    for (const fn of manifestWaiters) fn();
    manifestWaiters.clear();
  }
  function want(r: Rec, priority: number) {
    r.wanted = true;
    if (priority > r.priority) r.priority = priority;
    if (r.state === 'idle') r.state = 'queued';
  }

  return {
    ktx2, meshopt: MeshoptDecoder,
    get uploaded() { return uploaded; },
    init(manifestUrl) {
      if (manifest !== 'none' || disposed) return;
      if (!manifestUrl) { manifestKnown(options.builtin ?? null); return; }
      manifest = 'loading';
      if (options.root === undefined) root = manifestUrl.slice(0, manifestUrl.lastIndexOf('/', manifestUrl.lastIndexOf('/') - 1) + 1);
      const at = epoch;
      io.load(manifestUrl).then(bytes => {
        if (disposed || at !== epoch) { stats.dropped++; return; }
        stats.loadedBytes += bytes.byteLength;
        const parsed = parseJson(bytes);
        manifestKnown(manifestProblem(parsed, true) ? options.builtin ?? null : parsed as AssetManifest);
      }, () => { if (!disposed && at === epoch) manifestKnown(options.builtin ?? null); });
    },
    request<T>(id: string, priority: number) {
      const r = rec(id);
      if (!disposed) { want(r, priority); if (manifest === 'ready' && !r.entry) resolveWaiting(); }
      return r as AssetHandle<T>;
    },
    requestGroup(group, tier, priority) {
      if (disposed) return;
      const old = groupWants.find(w => w.group === group);
      if (old) { old.tier = Math.max(old.tier, tier) as Tier; old.priority = Math.max(old.priority, priority); }
      else groupWants.push({ group, tier, priority });
      applyGroup(group, tier, priority);
    },
    onReady(id, fn) {
      const r = rec(id);
      r.ready.add(fn);
      if (r.state === 'ready') fn(r.value);
      return () => { r.ready.delete(fn); };
    },
    onFailed(id, fn) {
      const r = rec(id);
      r.failed.add(fn);
      if (r.state === 'failed') fn(r.reason);
      return () => { r.failed.delete(fn); };
    },
    array(name) {
      const a = arrayRec(name);
      a.wanted = true;
      return a;
    },
    pump(budgetMs) {
      uploaded = false;
      if (disposed || manifest !== 'ready') return;
      const t0 = io.now();
      for (const t of retired) t.dispose();
      retired.length = 0;
      // Downloads: the most wanted queued entries, up to the limit.
      while (downloads < MAX_DOWNLOADS) {
        let best: Rec | null = null;
        for (const r of recs.values()) if (r.state === 'queued' && r.entry && r.wanted && (!best || r.priority > best.priority)) best = r;
        if (!best) break;
        startDownload(best);
      }
      // One decode at a time, the most wanted first.
      if (!decoding && fetched.length) {
        let at = 0;
        for (let i = 1; i < fetched.length; i++) if (fetched[i].priority > fetched[at].priority) at = i;
        const r = fetched.splice(at, 1)[0];
        if (r.buffer && r.wanted && r.state === 'loading') startDecode(r);
      }
      // One upload slice: assets in arrival order until the slice is full or the time is spent. An asset larger than
      // a slice goes alone. Each reserves its bytes first; one that does not fit waits and lets the next one through.
      let slice = 0;
      for (let i = 0; i < decoded.length && io.now() - t0 < budgetMs; i++) {
        const d = decoded[i], entry = d.rec.entry!;
        if (d.rec.token !== d.token || !d.rec.wanted) { decoded.splice(i--, 1); stats.dropped++; io.discard(d.kind, d.value); continue; }
        if (slice > 0 && slice + d.bytes > UPLOAD_SLICE_BYTES) break;
        if (ledger && d.heldUsed >= 0 && ledger.used() >= d.heldUsed && ledger.capBytes === d.heldCap) continue;
        const fits = entry.array ? reserveArray(entry.array.name, d.bytes * layerCount(entry.array.name), entry)
          : !ledger || ledger.reserve(ledgerName(d.rec.id), d.bytes, ownerOf(entry));
        if (!fits) { d.heldUsed = ledger!.used(); d.heldCap = ledger!.capBytes; continue; }
        decoded.splice(i--, 1);
        settle(d);
        slice += d.bytes;
        uploaded = true;
      }
    },
    release(id) {
      const r = recs.get(id);
      if (!r || !r.wanted) return;
      r.wanted = false; r.token++; r.priority = 0; r.tries = 0; r.onFallback = false; r.buffer = null;
      if (r.state === 'ready') {
        const value = r.value, layer = r.entry?.array;
        r.value = null; r.generation++; r.state = 'idle';
        if (layer) {
          // The array is rebuilt without this layer when the smaller one fits; otherwise it keeps the old texture.
          if (reserveArray(layer.name, r.gpuBytes * layerCount(layer.name), r.entry!)) assemble(layer.name);
        } else { stats.residentBytes -= r.gpuBytes; ledger?.release(ledgerName(id)); }
        r.gpuBytes = 0;
        io.discard(r.kind, value);
      }
      if (r.state === 'failed') stats.failed--;
      r.state = 'idle'; r.reason = '';
    },
    stats(): AssetStats {
      let pending = 0;
      for (const r of recs.values()) if (r.state === 'queued' || r.state === 'loading') pending++;
      stats.pending = pending;
      return stats;
    },
    entry(id) { return entries.get(id) ?? (manifest === 'ready' ? null : undefined); },
    find(match) {
      const out: AssetEntry[] = [];
      for (const e of entries.values()) if (match.test(e.id)) out.push(e);
      return out;
    },
    onManifest(fn) {
      if (manifest === 'ready') { fn(); return () => {}; }
      manifestWaiters.add(fn);
      return () => { manifestWaiters.delete(fn); };
    },
    dispose() {
      if (disposed) return;
      disposed = true; epoch++;
      for (const d of decoded) io.discard(d.kind, d.value);
      decoded.length = fetched.length = 0;
      for (const r of recs.values()) {
        if (r.state === 'ready') { if (!r.entry?.array) ledger?.release(ledgerName(r.id)); io.discard(r.kind, r.value); }
        r.value = null; r.state = 'idle'; r.wanted = false; r.ready.clear(); r.failed.clear();
      }
      for (const [name, a] of arrays) { if (a.value) { a.value.dispose(); ledger?.release(arrayRow(name, a.generation)); } a.value = null; a.state = 'idle'; a.bytes = 0; }
      for (const t of retired) t.dispose();
      retired.length = 0;
      stats.residentBytes = 0;
      manifestWaiters.clear();
      ktx2.dispose();
    },
  };
}

function parseJson(bytes: ArrayBuffer): unknown {
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
}

type Mip = { data: Uint8Array; width: number; height: number };
/**
 * One array texture from per-layer textures of equal size and format. A layer that has not arrived shows the first
 * ready layer's data until it does (zero bytes are not a valid block in every format). Null when the layers disagree.
 */
export function buildArrayTexture(first: THREE.Texture, byLayer: readonly (THREE.Texture | null | undefined)[], layers: number): ArrayTexture | null {
  const compressed = (first as THREE.CompressedTexture).isCompressedTexture === true;
  const mipsOf = (t: THREE.Texture): Mip[] => compressed ? (t as THREE.CompressedTexture).mipmaps as unknown as Mip[]
    : [{ data: (t.image as { data: Uint8Array }).data, width: (t.image as { width: number }).width, height: (t.image as { height: number }).height }];
  const base = mipsOf(first);
  if (!base.length || !base[0].data) return null;
  for (const t of byLayer) {
    if (!t) continue;
    const m = mipsOf(t);
    if (t.format !== first.format || m.length !== base.length || m.some((level, i) => level.data.byteLength !== base[i].data.byteLength || level.width !== base[i].width)) return null;
  }
  const levels = base.map((level, i) => {
    const data = new Uint8Array(level.data.byteLength * layers);
    for (let l = 0; l < layers; l++) data.set(mipsOf(byLayer[l] ?? first)[i].data, l * level.data.byteLength);
    return { data, width: level.width, height: level.height };
  });
  let out: ArrayTexture;
  if (compressed) {
    out = new THREE.CompressedArrayTexture(levels as unknown as THREE.CompressedTextureMipmap[], base[0].width, base[0].height, layers, first.format as THREE.CompressedPixelFormat, first.type);
    out.minFilter = base.length === 1 ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
  } else {
    out = new THREE.DataArrayTexture(levels[0].data, base[0].width, base[0].height, layers);
    out.format = first.format as THREE.PixelFormat; out.type = first.type;
    out.generateMipmaps = true; out.minFilter = THREE.LinearMipmapLinearFilter;
  }
  out.magFilter = THREE.LinearFilter;
  out.wrapS = first.wrapS; out.wrapT = first.wrapT;
  out.colorSpace = first.colorSpace;
  out.needsUpdate = true;
  return out;
}

/** GPU bytes of a decoded value: texture levels as stored, or the vertex and index data of a model. */
export function gpuBytesOf(kind: AssetKind, value: unknown): number {
  if (kind === 'bin' || !value) return 0;
  if (kind === 'glb') {
    const seen = new Set<ArrayBufferLike>();
    let total = 0;
    const count = (a: { array?: ArrayBufferView } | null | undefined) => {
      const view = a?.array;
      if (!view || seen.has(view.buffer)) return;
      seen.add(view.buffer); total += view.buffer.byteLength;
    };
    (value as GLTF).scene?.traverse(o => {
      const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (!g) return;
      for (const name of Object.keys(g.attributes)) {
        const a = g.attributes[name] as THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
        count((a as THREE.InterleavedBufferAttribute).data ?? a as THREE.BufferAttribute);
      }
      count(g.index);
    });
    return total;
  }
  const t = value as THREE.CompressedTexture;
  if (t.isCompressedTexture) return (t.mipmaps as unknown as Mip[]).reduce((sum, m) => sum + m.data.byteLength, 0);
  const image = (value as THREE.Texture).image as { width?: number; height?: number; data?: ArrayBufferView } | undefined;
  if (image?.data) return image.data.byteLength;
  // An uploaded bitmap is RGBA8 with a full mip chain.
  return Math.ceil((image?.width ?? 0) * (image?.height ?? 0) * 4 * 4 / 3);
}

type RendererLike = { initTexture?(texture: THREE.Texture): void };
function browserIO(renderer: unknown, ktx2: KTX2Loader, root: () => string): AssetIO {
  let gltf: GLTFLoader | null = null, detected = false;
  function detect() {
    if (detected) return;
    detected = true;
    // Reads the renderer's compression support. A WebGPU renderer must have finished init() by now.
    ktx2.detectSupport(renderer as THREE.WebGLRenderer);
    if (!ktx2.transcoderPath) ktx2.setTranscoderPath(`${root()}basis/`);
  }
  return {
    now: () => performance.now(),
    async load(url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    },
    async decode(kind, bytes, entry) {
      if (kind === 'bin') return bytes;
      if (kind === 'glb') {
        if (!gltf) { detect(); gltf = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setKTX2Loader(ktx2); }
        const result = await gltf.parseAsync(bytes, '');
        (result as GLTF & { byteLength?: number }).byteLength = bytes.byteLength;
        return result;
      }
      if (kind === 'ktx2') {
        detect();
        return new Promise((resolve, reject) => ktx2.parse(bytes, resolve, reject));
      }
      const bitmap = await createImageBitmap(new Blob([bytes]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const srgb = entry.meta?.colorSpace === 'srgb';
      if (entry.array) {
        // A layer of an array has to be raw pixels: the array is assembled on the CPU.
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(bitmap, 0, 0);
        const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
        bitmap.close();
        const layer = new THREE.DataTexture(new Uint8Array(pixels.data.buffer), pixels.width, pixels.height, THREE.RGBAFormat, THREE.UnsignedByteType);
        layer.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        return layer;
      }
      const texture = new THREE.Texture(bitmap);
      texture.flipY = false;
      texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      texture.needsUpdate = true;
      return texture;
    },
    gpuBytes: gpuBytesOf,
    upload(kind, value) {
      if (kind === 'ktx2' || kind === 'image') (renderer as RendererLike).initTexture?.(value as THREE.Texture);
    },
    discard(kind, value) {
      if (!value) return;
      if (kind === 'ktx2' || kind === 'image') {
        const t = value as THREE.Texture;
        (t.image as ImageBitmap | undefined)?.close?.();
        t.dispose();
      } else if (kind === 'glb') {
        (value as GLTF).scene?.traverse(o => {
          const m = o as THREE.Mesh;
          m.geometry?.dispose();
          for (const mat of Array.isArray(m.material) ? m.material : m.material ? [m.material] : []) mat.dispose();
        });
      }
    },
  };
}
