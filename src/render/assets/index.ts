// Entry point of the runtime art assets: the manager with the shipped URL table, and the one policy that sits on top
// of it, which close-up chimpanzee model to load.
import type { GpuLedger } from '../webgpu/ledger';
import { BUILTIN_MANIFEST, LEGACY_HERO_ID, MANIFEST_URL, defaultAssetUrls } from './default-urls';
import { createArtAssetManager, type AssetManagerOptions } from './manager';
import type { ArtAssetManager, AssetEntry, Compression } from './types';

export * from './types';
export { createArtAssetManager, pickSource, manifestProblem, buildArrayTexture, gpuBytesOf, isSubManifest, UPLOAD_SLICE_BYTES, type AssetIO, type AssetManagerOptions } from './manager';
export { BUILTIN_MANIFEST, LEGACY_HERO_FILE, LEGACY_HERO_ID, MANIFEST_URL, defaultAssetUrls } from './default-urls';

/** The manager as the app creates it: shipped URLs, the built-in manifest behind the published one. */
export function createDefaultAssets(renderer: unknown, compression: Compression, ledger: GpuLedger | null, options: AssetManagerOptions = {}): ArtAssetManager {
  return createArtAssetManager(renderer, defaultAssetUrls(), compression, ledger, { builtin: BUILTIN_MANIFEST, ...options });
}
/** Starts the manager. Call once, after the first frame has been presented. */
export function startAssets(assets: ArtAssetManager) { assets.init(MANIFEST_URL); }

/** Compression families of a WebGL2 context, read from its extensions. */
export function webglCompression(has: (name: string) => boolean): Compression {
  return { bc: has('EXT_texture_compression_bptc'), etc2: has('WEBGL_compressed_texture_etc'), astc: has('WEBGL_compressed_texture_astc') };
}

/** A version 2 close-up family file: chimp/<family>/lod3. */
const HERO_V2 = /^chimp\/[^/]+\/lod3$/;
/** The version 2 close-up entry to try first: the one in the cold set (tier 1), else none. */
export function heroV2Entry(assets: ArtAssetManager): AssetEntry | null {
  return assets.find(HERO_V2).find(e => e.tier === 1 && e.kind === 'glb') ?? null;
}

/**
 * Loads the close-up chimpanzee model and hands it to `accept`, which answers whether it can draw it.
 *
 * The version 2 family file is tried first when the manifest lists one. The version 1 file is requested only when
 * there is no version 2 file, it failed to load, or `accept` turned it down. `fail` hears the last reason when no
 * model can be had. Returns a function that stops listening.
 */
export function requestHero(assets: ArtAssetManager, priority: number, accept: (value: unknown, id: string) => boolean, fail: (reason: string) => void): () => void {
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
    const v2 = heroV2Entry(assets);
    if (!v2) { legacy(''); return; }
    let fellBack = false;
    const fallBack = (why: string) => { if (!fellBack) { fellBack = true; assets.release(v2.id); legacy(why); } };
    stops.push(assets.onFailed(v2.id, reason => fallBack(`${v2.id}: ${reason}; `)));
    stops.push(assets.onReady(v2.id, value => { if (!stopped && !fellBack && !accept(value, v2.id)) fallBack(`${v2.id} rejected; `); }));
    assets.request(v2.id, priority);
  }));
  return () => { stopped = true; for (const stop of stops) stop(); };
}
