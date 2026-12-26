// Runtime art assets, shipped URLs and texture and model requests.
import type * as THREE from 'three';
import type { GpuLedger } from '../webgpu/ledger';
import { BUILTIN_MANIFEST, LEGACY_HERO_ID, defaultAssetUrls } from './default-urls';
import { createArtAssetManager, layeredFallback, pickSource, type AssetManagerOptions } from './manager';
import type { ArtAssetManager, AssetEntry, AssetHandle, Compression } from './types';

// The published asset table: where the manifest is, and a URL for each entry id. The shared factory writes it
// (urls.generated.ts, by scripts/assets/build.ts). The built-in manifest stays behind it: the manager reads that one
// when the published manifest cannot be fetched or does not pass its checks.
import { assetUrls } from './urls.generated';
const PUBLISHED: Published = { manifest: assetUrls.manifest, urls: assetUrls };
interface Published { readonly manifest: string; readonly urls: Readonly<Record<string, string>> }

export * from './types';
export {
  createArtAssetManager, pickSource, layeredFallback, imageColorSpace, manifestProblem, buildArrayTexture, arrayTextureBytes, gpuBytesOf, isSubManifest,
  LAYERED_REASON, UPLOAD_SLICE_BYTES, type AssetIO, type AssetManagerOptions, type AssetSource,
} from './manager';
export { BUILTIN_MANIFEST, LEGACY_HERO_FILE, LEGACY_HERO_ID, MANIFEST_URL, defaultAssetUrls } from './default-urls';

/**
 * The manager as the app creates it: the built-in manifest behind the published one. A URL is looked up by entry id
 * (the published table), then by file (the shipped table, which names the version 1 model), then under the site root.
 */
export function createDefaultAssets(renderer: unknown, compression: Compression, ledger: GpuLedger | null, options: AssetManagerOptions = {}): ArtAssetManager {
  return createArtAssetManager(renderer, { ...defaultAssetUrls(), ...PUBLISHED.urls }, compression, ledger, { builtin: BUILTIN_MANIFEST, ...options });
}
/** Starts the manager. Call once, after the first frame has been presented. */
export function startAssets(assets: ArtAssetManager) { assets.init(PUBLISHED.manifest); }

/** Compression families of a WebGL2 context, read from its extensions. */
export function webglCompression(has: (name: string) => boolean): Compression {
  return { bc: has('EXT_texture_compression_bptc'), etc2: has('WEBGL_compressed_texture_etc'), astc: has('WEBGL_compressed_texture_astc') };
}

/** Keep a single-layer atlas and its named image fallback on one 2D handle. Release it by the atlas id. */
export function requestSingleLayerTexture(assets: ArtAssetManager, compression: Compression, id: string, priority: number): AssetHandle<THREE.Texture> {
  return assets.request<THREE.Texture>(id, priority, { singleLayer: compression });
}

type ArrayTexture = THREE.CompressedArrayTexture | THREE.DataArrayTexture;
const ANY = /(?:)/;
/**
 * Asks for the array texture `id` in the form this device can sample. One handle answers for it either way.
 *
 * Where the device samples the KTX2 file, that file is the array. Where it does not (no block compression at all, or
 * an ETC1S file on an ASTC-only device) the per-layer files named after it are requested together, in layer order,
 * and the handle shows a texture only once every one of them is in. Until then, and if a layer fails or the layers
 * do not fit together, it shows none: the consumer keeps what it draws with. The layers are also what is tried when
 * the KTX2 file itself cannot be loaded.
 */
export function requestArray(assets: ArtAssetManager, compression: Compression, id: string, priority: number): AssetHandle<ArrayTexture> {
  let whole: AssetHandle<ArrayTexture> | null = null, layered: AssetHandle<ArrayTexture> | null = null;
  const lookup = (other: string) => assets.entry(other) ?? undefined;
  function layers() {
    if (layered) return;
    const siblings = assets.find(ANY).filter(e => e.array?.name === id).sort((a, b) => a.array!.layer - b.array!.layer);
    if (!siblings.length) return;
    layered = assets.array(id);
    for (const e of siblings) assets.request(e.id, priority);
  }
  assets.onManifest(() => {
    const parent = assets.entry(id);
    if (parent && pickSource(parent, compression, lookup).fallback && layeredFallback(parent, lookup)) { layers(); return; }
    assets.onFailed(id, layers);
    whole = assets.request<ArrayTexture>(id, priority);
  });
  return {
    id,
    get state() { return layered ? layered.state : whole ? whole.state : 'queued'; },
    get value() { return layered ? layered.value : whole ? whole.value : null; },
    get generation() { return (whole?.generation ?? 0) + (layered?.generation ?? 0); },
  };
}

/** A version 2 close-up family file: chimp/<family>/lod3. */
const HERO_V2 = /^chimp\/[^/]+\/lod3$/;
const heroV2Id = (family: string) => `chimp/${family}/lod3`;
/**
 * The version 2 close-up entry to try first. With a `family`, that family's file by its exact id. Without one, the
 * first family the manifest lists: one of the cold set (tier 1) before one that is fetched on demand (tier 2).
 */
export function heroV2Entry(assets: ArtAssetManager, family?: string): AssetEntry | null {
  if (family !== undefined) {
    const e = assets.entry(heroV2Id(family));
    return e?.kind === 'glb' ? e : null;
  }
  const found = assets.find(HERO_V2).filter(e => e.kind === 'glb');
  return found.find(e => e.tier === 1) ?? found[0] ?? null;
}

/**
 * Loads the close-up chimpanzee model and hands it to `accept`, which answers whether it can draw it.
 *
 * The version 2 family file is tried first: the one of `family` when a family is given (by its exact id, so a file
 * that only a deferred list names is found too), else the one heroV2Entry picks. One close-up model is held at a
 * time. The version 1 file is requested only when there is no version 2 file, it failed to load, or `accept` turned
 * it down. Pass null to request the legacy model directly. `fail` hears the last reason when no model can be had.
 * Returns a function that stops listening.
 */
export function requestHero(assets: ArtAssetManager, priority: number, accept: (value: unknown, id: string) => boolean, fail: (reason: string) => void, family?: string | null): () => void {
  const stops: (() => void)[] = [];
  let stopped = false;
  function legacy(why: string) {
    if (stopped) return;
    stops.push(assets.onFailed(LEGACY_HERO_ID, reason => fail(`${why}${reason}`)));
    stops.push(assets.onReady(LEGACY_HERO_ID, value => { if (!stopped && !accept(value, LEGACY_HERO_ID)) fail(`${why}version 1 model rejected`); }));
    assets.request(LEGACY_HERO_ID, priority);
  }
  stops.push(assets.onManifest(() => {
    if (stopped) return;
    if (family === null) { legacy(''); return; }
    const id = family !== undefined ? heroV2Id(family) : heroV2Entry(assets)?.id;
    if (!id) { legacy(''); return; }
    let fellBack = false;
    const fallBack = (why: string) => { if (!fellBack) { fellBack = true; assets.release(id); legacy(why); } };
    stops.push(assets.onFailed(id, reason => fallBack(`${id}: ${reason}; `)));
    stops.push(assets.onReady(id, value => { if (!stopped && !fellBack && !accept(value, id)) fallBack(`${id} rejected; `); }));
    assets.request(id, priority);
  }));
  return () => { stopped = true; for (const stop of stops) stop(); };
}
