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
//  - A texture array is whole or absent. It is built once every wanted layer has arrived, the layers are 0..n-1 and
//    they agree in size and format. One layer never stands for the array, and a missing one is never filled in.
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { textureBytes, type GpuLedger } from '../webgpu/ledger';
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
  /** `colorSpace` is how the RGB of an image file is stored (imageColorSpace); the other kinds say it themselves. */
  decode(kind: AssetKind, bytes: ArrayBuffer, entry: AssetEntry, colorSpace: THREE.ColorSpace): Promise<unknown>;
  /** GPU bytes the decoded value will occupy once uploaded. */
  gpuBytes(kind: AssetKind, value: unknown): number;
  /** Hands a value to the GPU now. Geometry uploads on its first draw instead. */
  upload(kind: AssetKind, value: unknown): void;
  discard(kind: AssetKind, value: unknown): void;
  dispose?(): void;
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

/** A file to load, and the entry that lists it (null when a fallback is given as a bare file path). */
export interface AssetSource { id: string | null; file: string; kind: AssetKind; fallback: boolean }
type Lookup = (id: string) => AssetEntry | undefined;

/**
 * The file to load for an entry on this device. A KTX2 file is replaced by its fallback when the device has no block
 * compression at all, and when it is ASTC-only and the file is ETC1S: three's transcoder expands ETC1S to RGBA32
 * there, four times the memory of the WebP sibling's source and no smaller on the GPU. UASTC transcodes to ASTC
 * directly and stays.
 */
export function pickSource(entry: AssetEntry, c: Compression, lookup: Lookup): AssetSource {
  if (entry.kind === 'ktx2' && entry.fallback) {
    const none = !c.bc && !c.etc2 && !c.astc, astcOnly = c.astc && !c.etc2 && !c.bc;
    if (none || (astcOnly && entry.meta?.codec === 'etc1s')) return fallbackSource(entry, lookup)!;
  }
  return { id: entry.id, file: entry.file, kind: entry.kind, fallback: false };
}
function fallbackSource(entry: AssetEntry, lookup: Lookup): AssetSource | null {
  if (!entry.fallback) return null;
  const other = lookup(entry.fallback);
  return other ? { id: other.id, file: other.file, kind: other.kind, fallback: true } : { id: null, file: entry.fallback, kind: kindOfFile(entry.fallback), fallback: true };
}
/**
 * True when the fallback of `entry` is one layer of an array named after it (a KTX2 array and its per-layer WebP
 * files). The layers replace such an entry together (requestArray): one of them alone is a 2D texture where the
 * shader declares an array.
 */
export function layeredFallback(entry: AssetEntry, lookup: Lookup): boolean {
  return !!entry.fallback && lookup(entry.fallback)?.array?.name === entry.id;
}
/** Why a request ends when only a single layer could answer it. */
export const LAYERED_REASON = 'one layer cannot stand for its array: ask with requestArray';

/**
 * How the RGB of an image entry is stored. An entry may say so itself (meta.colorSpace). A per-layer file has no meta
 * of its own, so the entry its array is named after answers for it: channels AH (albedo, height) and AC (albedo,
 * coverage) hold colour and are sRGB; NR, NT and ND hold vectors and are linear. Alpha is linear either way.
 */
export function imageColorSpace(entry: AssetEntry, lookup: Lookup): THREE.ColorSpace {
  const own = entry.meta?.colorSpace;
  if (own !== undefined) return own === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  const channels = entry.meta?.channels ?? (entry.array ? lookup(entry.array.name)?.meta?.channels : undefined);
  return channels === 'AH' || channels === 'AC' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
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
  singleLayer?: Compression;
  wanted: boolean; priority: number;
  /** Largest stored levels left out (setDetail). */
  skip: number;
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
interface ArrayRec extends AssetHandle<ArrayTexture> {
  state: AssetState; value: ArrayTexture | null; generation: number; wanted: boolean; bytes: number;
  /** Its layers have changed since pump() last looked at it. */
  dirty: boolean;
  /** Ledger use and cap when its reservation last failed (-1: not tried), as for a single asset. */
  heldUsed: number; heldCap: number;
}

export function createArtAssetManager(renderer: unknown, urls: Readonly<Record<string, string>>, compression: Compression,
  ledger: GpuLedger | null, options: AssetManagerOptions = {}): ArtAssetManager {
  // Three resolves both Basis files relative to its module, including Vite's fingerprinted builds.
  const ktx2 = new KTX2Loader(new THREE.LoadingManager()).setWorkerLimit(1);
  const io = options.io ?? browserIO(renderer, ktx2);
  const entries = new Map<string, AssetEntry>(), recs = new Map<string, Rec>(), arrays = new Map<string, ArrayRec>();
  const subs: Sub[] = [], groupWants: { group: string; tier: Tier; priority: number }[] = [];
  const fetched: Rec[] = [], decoded: Decoded[] = [], retired: ArrayTexture[] = [];
  const manifestWaiters = new Set<() => void>();
  const stats = { loadedBytes: 0, residentBytes: 0, pending: 0, failed: 0, dropped: 0 };
  let manifest: 'none' | 'loading' | 'ready' = 'none', root = options.root ?? '', epoch = 0;
  let downloads = 0, decoding = false, uploaded = false, disposed = false;

  const lookup = (id: string) => entries.get(id);
  // A published table names URLs by entry id; the shipped one, and a local checkout, by file.
  const urlOf = (source: { id: string | null; file: string }) => (source.id !== null ? urls[source.id] : undefined) ?? urls[source.file] ?? root + source.file;
  const ledgerName = (id: string) => `asset:${id}`;

  function rec(id: string): Rec {
    let r = recs.get(id);
    if (!r) {
      r = { id, state: 'idle', value: null, generation: 0, entry: entries.get(id) ?? null, wanted: false, priority: 0, skip: 0, token: 0,
        tries: 0, onFallback: false, kind: 'bin', gpuBytes: 0, buffer: null, ready: new Set(), failed: new Set(), reason: '' };
      recs.set(id, r);
    }
    return r;
  }
  function failPermanently(r: Rec, reason: string) {
    r.state = 'failed'; r.reason = reason; stats.failed++;
    if (r.entry?.array) touch(r.entry.array.name);
    for (const fn of r.failed) fn(reason);
  }
  function fail(r: Rec, reason: string) {
    r.token++; r.buffer = null;
    if (r.tries < 1) { r.tries++; r.state = 'queued'; return; }
    // One retry is spent. The fallback, when the entry has one and it is not what just failed, gets its own two tries.
    if (!r.onFallback && r.entry?.fallback && (r.singleLayer || !layeredFallback(r.entry, lookup))) { r.onFallback = true; r.tries = 0; r.state = 'queued'; return; }
    failPermanently(r, reason);
  }
  /** True when the result of a job started with (`token`, `at`) may still be used. */
  const current = (r: Rec, token: number, at: number) => !disposed && at === epoch && r.token === token && r.wanted;

  function startDownload(r: Rec) {
    const entry = r.entry!;
    const source = r.onFallback ? fallbackSource(entry, lookup)! : pickSource(entry, r.singleLayer ?? compression, lookup);
    let expectedBytes = source.fallback ? undefined : entry.bytes;
    if (r.singleLayer) {
      if (entry.kind !== 'ktx2' || entry.meta?.layers !== 1 || entry.array) return failPermanently(r, 'expected a single-layer KTX2 texture');
      if (source.fallback) {
        // Use the named image's bytes, but decode and upload under the atlas entry so it stays 2D.
        const image = source.id && lookup(source.id);
        if (!image || image.kind !== 'image' || (image.array && (image.array.name !== entry.id || image.array.layer !== 0))) {
          return failPermanently(r, 'missing single-layer image');
        }
        expectedBytes = image.bytes;
      }
    } else if (source.fallback && layeredFallback(entry, lookup)) return failPermanently(r, LAYERED_REASON);
    const token = ++r.token, at = epoch;
    r.state = 'loading'; r.kind = source.kind;
    if (source.fallback) r.onFallback = true;
    downloads++;
    io.load(urlOf(source)).then(bytes => {
      downloads--;
      stats.loadedBytes += bytes.byteLength;
      if (!current(r, token, at)) { stats.dropped++; return; }
      if (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) { fail(r, `${bytes.byteLength} bytes, manifest says ${expectedBytes}`); return; }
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
    io.decode(kind, bytes, r.entry!, imageColorSpace(r.entry!, lookup)).then(value => {
      decoding = false;
      if (!current(r, token, at)) { stats.dropped++; io.discard(kind, value); return; }
      if (r.skip && kind === 'ktx2') skipLevels(value as THREE.CompressedTexture, r.skip);
      decoded.push({ rec: r, token, kind, value, bytes: io.gpuBytes(kind, value), heldUsed: -1, heldCap: 0 });
    }, error => {
      decoding = false;
      if (!current(r, token, at)) { stats.dropped++; return; }
      fail(r, error instanceof Error ? error.message : String(error));
    });
  }
  const ownerOf = (e: AssetEntry) => e.owner === 'env' ? 'env' as const : e.owner === 'char' ? 'char' as const : 'core' as const;
  /** Ties what the device will make for an asset to the asset's row: its texture, or its meshes' buffers. */
  function claim(row: string, entry: AssetEntry, kind: AssetKind, value: unknown) {
    if (!ledger || !value || kind === 'bin') return;
    const owner = ownerOf(entry);
    if (kind !== 'glb') { ledger.own(row, owner, value as object); return; }
    (value as GLTF).scene?.traverse(o => {
      const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (!g) return;
      for (const name of Object.keys(g.attributes)) {
        const a = g.attributes[name] as THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
        ledger.own(row, owner, (a as THREE.InterleavedBufferAttribute).data ?? a);
      }
      ledger.own(row, owner, g.index);
    });
  }
  function settle(d: Decoded) {
    const r = d.rec;
    r.value = d.value; r.state = 'ready'; r.generation++; r.tries = 0;
    const layer = r.entry!.array;
    // A layer stays on the CPU: the array it belongs to is what goes to the GPU, once, when all of it is here.
    if (layer) { r.gpuBytes = 0; touch(layer.name); }
    else { r.gpuBytes = d.bytes; stats.residentBytes += d.bytes; claim(ledgerName(r.id), r.entry!, d.kind, d.value); io.upload(d.kind, d.value); }
    for (const fn of r.ready) fn(r.value);
  }

  // --- texture arrays: one GPU texture per name, rebuilt when the set of wanted layers changes and is whole again.
  // Its ledger row is named by generation, so the old texture stays counted until the frames that used it have finished.
  function arrayRec(name: string): ArrayRec {
    let a = arrays.get(name);
    if (!a) { a = { id: name, state: 'idle', value: null, generation: 0, wanted: false, bytes: 0, dirty: false, heldUsed: -1, heldCap: 0 }; arrays.set(name, a); }
    return a;
  }
  const arrayRow = (name: string, generation: number) => `asset-array:${name}#${generation}`;
  /** A layer of `name` was asked for, arrived, failed or was let go. */
  function touch(name: string) {
    const a = arrayRec(name);
    a.dirty = true; a.heldUsed = -1;
    if (!a.value && a.state !== 'loading') a.state = 'loading';
  }
  const need: { pending: boolean; failed: boolean; count: number; layers: THREE.Texture[]; owner: AssetEntry | null } = { pending: false, failed: false, count: 0, layers: [], owner: null };
  /** Reads the wanted layers of `name` into `need`. True when they are a whole array: all here, layers 0..n-1, no layer twice. */
  function wantedLayers(name: string): boolean {
    need.pending = need.failed = false; need.count = 0; need.layers.length = 0; need.owner = null;
    let twice = false;
    for (const e of entries.values()) {
      if (e.array?.name !== name) continue;
      const r = recs.get(e.id);
      if (!r?.wanted) continue;
      need.count++; need.owner ??= e;
      if (r.state === 'failed') need.failed = true;
      else if (r.state !== 'ready') need.pending = true;
      else if (need.layers[e.array.layer]) twice = true;
      else need.layers[e.array.layer] = r.value as THREE.Texture;
    }
    if (need.pending || need.failed || twice || !need.count || need.layers.length !== need.count) return false;
    for (let i = 0; i < need.count; i++) if (!need.layers[i]) return false;
    // The entry the array is named after may state how many layers the shader will index.
    const stated = entries.get(name)?.meta?.layers;
    return typeof stated !== 'number' || stated === need.count;
  }
  /**
   * Brings a changed array in line with its wanted layers, inside this frame's upload slice (`room` bytes are left; a
   * texture larger than a whole slice goes alone). Returns the bytes handed to the GPU, or -1 when it has to wait for
   * room in the slice.
   */
  function refreshArray(name: string, a: ArrayRec, room: number): number {
    // Refused by the ledger and nothing has moved since (a change of its layers clears the mark): still no room.
    if (ledger && a.heldUsed >= 0 && ledger.used() >= a.heldUsed && ledger.capBytes === a.heldCap) return 0;
    const whole = wantedLayers(name);
    if (need.pending) { a.dirty = false; if (!a.value) a.state = 'loading'; return 0; }   // the last layer to land asks again
    if (!need.count) {
      // Nobody wants a layer any more: the texture goes.
      a.dirty = false;
      if (a.value) { retired.push(a.value); ledger?.release(arrayRow(name, a.generation)); a.value = null; a.generation++; }
      stats.residentBytes -= a.bytes; a.bytes = 0; a.state = 'idle';
      return 0;
    }
    const bytes = whole ? arrayTextureBytes(need.layers) : 0;
    if (!bytes) {
      // A layer failed, one is missing, or they disagree. What is on screen stays: the old texture, or the consumer's own.
      a.dirty = false; a.state = a.value ? 'ready' : 'failed';
      return 0;
    }
    if (bytes > room && room < UPLOAD_SLICE_BYTES) return -1;
    if (ledger && !ledger.reserve(arrayRow(name, a.generation + 1), bytes, ownerOf(need.owner!))) {
      a.heldUsed = ledger.used(); a.heldCap = ledger.capBytes;   // stays dirty: tried again once the ledger has moved
      return 0;
    }
    const built = buildArrayTexture(need.layers[0], need.layers, need.count)!;
    // The old generation's row is released here and stays counted until the GPU has finished the frames that read it.
    if (a.value) { retired.push(a.value); ledger?.release(arrayRow(name, a.generation)); }
    stats.residentBytes += bytes - a.bytes;
    a.value = built; a.bytes = bytes; a.generation++; a.state = 'ready'; a.dirty = false; a.heldUsed = -1;
    claim(arrayRow(name, a.generation), need.owner!, 'ktx2', built);
    io.upload('ktx2', built);
    return bytes;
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
      if (e) { r.entry = e; if (e.array) touch(e.array.name); continue; }
      if (manifest !== 'ready') continue;
      // Unknown so far. A deferred list may hold it: lists that name a group the id sits under go first.
      const open = subs.filter(s => s.state === 'idle' || s.state === 'loading');
      if (!open.length) { failPermanently(r, 'not in the manifest'); continue; }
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
    io.load(urlOf(s.entry)).then(bytes => {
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
    const fresh = !r.wanted;
    r.wanted = true;
    if (priority > r.priority) r.priority = priority;
    if (r.state === 'idle') r.state = 'queued';
    if (fresh && r.entry?.array) touch(r.entry.array.name);
  }
  function release(id: string) {
    const r = recs.get(id);
    if (!r || !r.wanted) return;
    r.wanted = false; r.token++; r.priority = 0; r.tries = 0; r.onFallback = false; r.buffer = null; r.singleLayer = undefined;
    const layer = r.entry?.array;
    if (r.state === 'ready') {
      const value = r.value;
      r.value = null; r.generation++; r.state = 'idle';
      if (!layer) { stats.residentBytes -= r.gpuBytes; ledger?.release(ledgerName(id)); }
      r.gpuBytes = 0;
      io.discard(r.kind, value);
    }
    if (r.state === 'failed') stats.failed--;
    r.state = 'idle'; r.reason = '';
    // The next pump rebuilds the array from the layers still wanted, if they are a whole array; else it keeps its texture.
    if (layer) touch(layer.name);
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
    request<T>(id: string, priority: number, options?: { singleLayer: Compression }) {
      const r = rec(id);
      if (!disposed) {
        if (options) r.singleLayer = options.singleLayer;
        want(r, priority);
        if (manifest === 'ready' && !r.entry) resolveWaiting();
      }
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
      // A layer of an array uploads nothing by itself and is taken at once.
      let slice = 0;
      for (let i = 0; i < decoded.length && io.now() - t0 < budgetMs; i++) {
        const d = decoded[i], entry = d.rec.entry!;
        if (d.rec.token !== d.token || !d.rec.wanted) { decoded.splice(i--, 1); stats.dropped++; io.discard(d.kind, d.value); continue; }
        if (entry.array) { decoded.splice(i--, 1); settle(d); continue; }
        if (slice > 0 && slice + d.bytes > UPLOAD_SLICE_BYTES) break;
        if (ledger && d.heldUsed >= 0 && ledger.used() >= d.heldUsed && ledger.capBytes === d.heldCap) continue;
        if (ledger && !ledger.reserve(ledgerName(d.rec.id), d.bytes, ownerOf(entry))) { d.heldUsed = ledger.used(); d.heldCap = ledger.capBytes; continue; }
        decoded.splice(i--, 1);
        settle(d);
        slice += d.bytes;
        uploaded = true;
      }
      // Arrays whose layers changed, in the room the slice has left. Each is built and uploaded once, whole.
      for (const [name, a] of arrays) {
        if (!a.dirty) continue;
        if (io.now() - t0 >= budgetMs) break;
        const sent = refreshArray(name, a, UPLOAD_SLICE_BYTES - slice);
        if (sent < 0) break;
        if (sent > 0) { slice += sent; uploaded = true; }
      }
    },
    release,
    setDetail(id, skip) {
      const r = rec(id);
      if (disposed || r.skip === skip) return;
      r.skip = skip;
      // Not decoded yet: the new detail applies when it is.
      if (!r.wanted || r.state === 'queued' || r.state === 'failed') return;
      const { priority, singleLayer } = r;
      release(id);
      r.singleLayer = singleLayer;
      want(r, priority);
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
      for (const [name, a] of arrays) { if (a.value) { a.value.dispose(); ledger?.release(arrayRow(name, a.generation)); } a.value = null; a.state = 'idle'; a.bytes = 0; a.dirty = false; }
      for (const t of retired) t.dispose();
      retired.length = 0;
      stats.residentBytes = 0;
      manifestWaiters.clear();
      ktx2.dispose();
      io.dispose?.();
    },
  };
}

function parseJson(bytes: ArrayBuffer): unknown {
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
}

type Mip = { data: Uint8Array; width: number; height: number };
/** Drops the `skip` largest levels of a compressed texture before it is uploaded. The smallest level always stays. */
export function skipLevels(t: THREE.CompressedTexture, skip: number) {
  const levels = t.mipmaps as unknown as Mip[];
  if (!isCompressed(t) || !levels?.length) return;
  levels.splice(0, Math.min(skip, levels.length - 1));
  Object.assign(t.image as { width: number; height: number }, { width: levels[0].width, height: levels[0].height });
}
type Layers = readonly (THREE.Texture | null | undefined)[];
const isCompressed = (t: THREE.Texture) => (t as THREE.CompressedTexture).isCompressedTexture === true;
/** The levels a layer brings: every stored level of a compressed texture, the one image of a plain one. */
function levelsOf(t: THREE.Texture): Mip[] {
  if (isCompressed(t)) return (t as THREE.CompressedTexture).mipmaps as unknown as Mip[];
  const image = t.image as { data: Uint8Array; width: number; height: number };
  return [{ data: image.data, width: image.width, height: image.height }];
}
/** Levels of a full chain down to 1x1, as three allocates for a texture whose levels it generates. */
const fullChain = (w: number, h: number) => Math.floor(Math.log2(Math.max(w, h, 1))) + 1;
/** The first `n` layers, when all are there and share one format, size and level count. Null otherwise. */
function agreeing(byLayer: Layers, n: number): Mip[] | null {
  const first = byLayer[0];
  if (!first || n < 1) return null;
  const base = levelsOf(first);
  if (!base.length || !base[0].data) return null;
  for (let l = 1; l < n; l++) {
    const t = byLayer[l];
    if (!t || t.format !== first.format || t.type !== first.type || isCompressed(t) !== isCompressed(first)) return null;
    const m = levelsOf(t);
    if (m.length !== base.length) return null;
    for (let i = 0; i < m.length; i++) {
      if (!m[i].data || m[i].data.byteLength !== base[i].data.byteLength || m[i].width !== base[i].width || m[i].height !== base[i].height) return null;
    }
  }
  return base;
}
/**
 * GPU bytes of the array texture buildArrayTexture makes of these layers, every level included. Compressed levels are
 * counted as stored (whole blocks). A plain array has its levels generated, so the chain runs down to 1x1. Zero when
 * the layers cannot share a texture.
 */
export function arrayTextureBytes(byLayer: Layers): number {
  const base = agreeing(byLayer, byLayer.length);
  if (!base) return 0;
  const n = byLayer.length, w = base[0].width, h = base[0].height;
  if (isCompressed(byLayer[0]!)) return base.reduce((sum, level) => sum + level.data.byteLength, 0) * n;
  return textureBytes(w, h, n, 1, 1, base[0].data.byteLength / (w * h), fullChain(w, h));
}
/**
 * One array texture from `layers` per-layer textures of equal size and format; `first` is layer 0. Null when a layer
 * is missing or the layers disagree: an array is whole or it is not built (a layer is never filled in with another's
 * data).
 */
export function buildArrayTexture(first: THREE.Texture, byLayer: Layers, layers: number): ArrayTexture | null {
  if (byLayer[0] !== first) return null;
  const base = agreeing(byLayer, layers);
  if (!base) return null;
  const compressed = isCompressed(first);
  const levels = base.map((level, i) => {
    const data = new Uint8Array(level.data.byteLength * layers);
    for (let l = 0; l < layers; l++) data.set(levelsOf(byLayer[l]!)[i].data, l * level.data.byteLength);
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

/**
 * GPU bytes of a decoded value: every level of a texture (stored levels as they are, generated ones down to 1x1), or
 * the vertex and index data of a model.
 */
export function gpuBytesOf(kind: AssetKind, value: unknown, webgpu = false): number {
  if (kind === 'bin' || !value) return 0;
  if (kind === 'glb') {
    const seen = new Set<ArrayBufferLike>();
    const indices = new Set<THREE.BufferAttribute>();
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
      // WebGPUAttributeUtils widens a narrow index before upload. Its CPU
      // backing store was counted above. Charge the extra bytes once per index.
      if (webgpu && g.index && !indices.has(g.index)) {
        indices.add(g.index);
        total += Math.max(0, 4 - g.index.array.BYTES_PER_ELEMENT) * g.index.array.length;
      }
    });
    return total;
  }
  const t = value as THREE.Texture;
  // Compressed levels cannot be generated: what is stored is what is allocated, in whole blocks.
  if (isCompressed(t)) return ((t as THREE.CompressedTexture).mipmaps as unknown as Mip[]).reduce((sum, m) => sum + m.data.byteLength, 0);
  const image = t.image as { width?: number; height?: number; depth?: number; data?: ArrayBufferView } | undefined;
  const w = image?.width ?? 0, h = image?.height ?? 0, layers = image?.depth ?? 1;
  if (!w || !h) return 0;
  // Raw pixels state their own size per texel; an uploaded bitmap is RGBA8. Generated levels run down to 1x1.
  const texel = image?.data ? image.data.byteLength / (w * h * layers) : 4;
  const levels = t.mipmaps?.length ? t.mipmaps.length : t.generateMipmaps ? fullChain(w, h) : 1;
  return textureBytes(w, h, layers, 1, 1, texel, levels);
}

type RendererLike = { isWebGPURenderer?: boolean; initTexture?(texture: THREE.Texture): void };
function browserIO(renderer: unknown, ktx2: KTX2Loader): AssetIO {
  let gltf: GLTFLoader | null = null, detected = false, half: KTX2Loader | null = null;
  function detect() {
    if (detected) return;
    detected = true;
    // Reads the renderer's compression support. A WebGPU renderer must have finished init() by now.
    ktx2.detectSupport(renderer as THREE.WebGLRenderer);
  }
  /**
   * The loader for opaque ETC1S colour. A desktop card has no ETC2, and three then unpacks ETC1S to BC7, twice the
   * memory for nothing the file has. A second transcoder without BC7 gives BC1, the same 4 bits per texel as ETC2.
   */
  function opaque(): KTX2Loader {
    const config = (ktx2 as unknown as { workerConfig: Record<string, boolean> }).workerConfig;
    // three asks WebGPU for a feature named s3tc, which it does not have: BC there is one feature with BC1 in it.
    if (!(renderer as RendererLike).isWebGPURenderer || config.etc2Supported || !config.bptcSupported) return ktx2;
    if (!half) {
      half = new KTX2Loader(new THREE.LoadingManager()).setWorkerLimit(1);
      Object.assign(half, { workerConfig: { ...config, bptcSupported: false, dxtSupported: true } });
    }
    return half;
  }
  return {
    now: () => performance.now(),
    dispose() { half?.dispose(); },
    async load(url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    },
    async decode(kind, bytes, entry, colorSpace) {
      if (kind === 'bin') return bytes;
      if (kind === 'glb') {
        if (!gltf) { detect(); gltf = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setKTX2Loader(ktx2); }
        const result = await gltf.parseAsync(bytes, '');
        (result as GLTF & { byteLength?: number }).byteLength = bytes.byteLength;
        return result;
      }
      if (kind === 'ktx2') {
        detect();
        const loader = entry.meta?.codec === 'etc1s' && entry.meta.channels === 'C' ? opaque() : ktx2;
        return new Promise((resolve, reject) => loader.parse(bytes, resolve, reject));
      }
      const bitmap = await createImageBitmap(new Blob([bytes]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (entry.array) {
        // A layer of an array has to be raw pixels: the array is assembled on the CPU.
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(bitmap, 0, 0);
        const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
        bitmap.close();
        const layer = new THREE.DataTexture(new Uint8Array(pixels.data.buffer), pixels.width, pixels.height, THREE.RGBAFormat, THREE.UnsignedByteType);
        layer.colorSpace = colorSpace;
        return layer;
      }
      const texture = new THREE.Texture(bitmap);
      texture.flipY = false;
      texture.colorSpace = colorSpace;
      texture.needsUpdate = true;
      return texture;
    },
    gpuBytes: (kind, value) => gpuBytesOf(kind, value, (renderer as RendererLike).isWebGPURenderer === true),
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
