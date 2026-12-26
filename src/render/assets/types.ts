// Art asset manifest (version 1) and the runtime manager's interface.
//
// The manifest is written by the shared asset factory (scripts/assets, public/assets/manifest.json). This file is the
// reader's view of it. Nothing here loads anything.
import type * as THREE from 'three';
import type { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import type { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export type AssetKind = 'glb' | 'ktx2' | 'image' | 'bin';
/** 1: needed for the first complete look (cold). 2: detail fetched on demand (extended). */
export type Tier = 1 | 2;
export type AssetOwner = 'char' | 'env' | 'common';
export type AssetMetaValue = number | string;

export interface AssetEntry {
  readonly id: string;
  readonly kind: AssetKind;
  readonly tier: Tier;
  /** Size of `file` in bytes, as served. */
  readonly bytes: number;
  readonly sha256: string;
  /** Path from the site root, for example assets/chimp/body-color.3f2a.ktx2. */
  readonly file: string;
  /** What to load instead when `file` cannot be used on this device: an entry id, or a file path from the site root. */
  readonly fallback?: string;
  readonly owner: AssetOwner;
  readonly group: string;
  /** Layer of a named texture array this file fills. */
  readonly array?: { readonly name: string; readonly layer: number };
  /**
   * Free-form scalar facts for the consumer. Two are read by the manager:
   *  codec: 'etc1s' | 'uastc' on a ktx2 entry (ETC1S has no cheap ASTC path, see pickSource);
   *  submanifest: 1 with groups: 'a,b' (comma-delimited) on a bin entry that points to a deferred list of tier 2 entries.
   */
  readonly meta?: Readonly<Record<string, AssetMetaValue>>;
}

export interface AssetBudgets {
  readonly coldBytes: 7980000; readonly extendedBytes: 10430000;
  readonly charColdBytes: 2860000; readonly envColdBytes: 4440000; readonly commonBytes: 680000;
}
export const ASSET_BUDGETS: AssetBudgets = { coldBytes: 7980000, extendedBytes: 10430000, charColdBytes: 2860000, envColdBytes: 4440000, commonBytes: 680000 };
/** No deployed file may be larger (Cloudflare Pages: 25 MiB). */
export const MAX_FILE_BYTES = 26214400;

export interface AssetManifest {
  readonly version: 1;
  readonly budgets: AssetBudgets;
  readonly entries: readonly AssetEntry[];
}
/** A deferred list of tier 2 entries, named by a `submanifest` pointer in the root manifest. */
export interface AssetSubManifest {
  readonly version: 1;
  readonly entries: readonly AssetEntry[];
}

export type AssetState = 'idle' | 'queued' | 'loading' | 'ready' | 'failed';
export interface AssetHandle<T> {
  readonly id: string;
  readonly state: AssetState;
  readonly value: T | null;
  /** Grows each time `value` changes, so a consumer can tell a new value from the one it already bound. */
  readonly generation: number;
}

export interface AssetStats {
  /** Bytes received over the network, manifests included. */
  readonly loadedBytes: number;
  /** GPU bytes of the assets that are ready. */
  readonly residentBytes: number;
  readonly pending: number;
  readonly failed: number;
  /** Results that arrived for a request nobody holds any more (released, disposed, or a renderer swap). */
  readonly dropped: number;
}

export interface ArtAssetManager {
  /**
   * Starts reading the manifest. Call after the first frame has been presented, never before: nothing drawn in the
   * first frame may wait on art. An empty URL means the built-in manifest only.
   */
  init(manifestUrl: string): void;
  /** The handle for an asset, and a request to load it. Idempotent; returns at once. A higher priority loads sooner. */
  request<T = unknown>(id: string, priority: number, options?: { singleLayer: Compression }): AssetHandle<T>;
  /**
   * Leaves out the `skip` largest stored levels of a compressed texture, for a tier with less memory: each one saves
   * three quarters. Loads the asset again when it is here at another detail, and its handle is empty meanwhile.
   */
  setDetail(id: string, skip: number): void;
  /** Requests every entry of `group` up to `tier`. */
  requestGroup(group: string, tier: Tier, priority: number): void;
  /** `fn` runs when the asset is ready (at once if it already is) and again whenever its value is replaced. */
  onReady(id: string, fn: (value: unknown) => void): () => void;
  /** `fn` runs once when the asset has failed for good (after its one retry and its fallback). */
  onFailed(id: string, fn: (reason: string) => void): () => void;
  /** The texture array `name`, assembled from the ready entries that name it. */
  array(name: string): AssetHandle<THREE.CompressedArrayTexture | THREE.DataArrayTexture>;
  /** Once per frame. Starts at most one decode and hands over at most one upload slice (4 MiB or `budgetMs`). */
  pump(budgetMs: number): void;
  release(id: string): void;
  /** The same object every call, refreshed in place. */
  stats(): AssetStats;
  /** The manifest entry for `id`: null when the manifest has none, undefined while the manifest is still loading. */
  entry(id: string): AssetEntry | null | undefined;
  /** Every known entry whose id matches. Empty while the manifest is loading. */
  find(match: RegExp): AssetEntry[];
  /** `fn` runs once the root manifest is known (at once if it already is). */
  onManifest(fn: () => void): () => void;
  /** True when the last pump() handed an upload to the GPU. A portrait is never taken on such a frame. */
  readonly uploaded: boolean;
  readonly ktx2: KTX2Loader;
  readonly meshopt: typeof MeshoptDecoder;
  dispose(): void;
}

/** Block compression families a device can sample. */
export interface Compression { readonly bc: boolean; readonly etc2: boolean; readonly astc: boolean }
