// Wave 3 C3-E: Dedicated <6,000-vertex portrait bust host adapter connecting webgpu-portrait.ts (`PortraitHost`)
// to `GpuLedger` (`reserveBust`/`releaseBust` on `'portrait-bust'`), `createChimpBustStill` (0 morph loads, 0 vertex
// samplers, <= 5 fragment samplers), and silent fallback to the hero portrait path (`bind(mesh)`).
//
// Strictly read-only with respect to World; never allocates per steady-state portrait frame.
import * as T from 'three/webgpu';
import {
  PORTRAIT_BUST_ASSET_ID, PORTRAIT_BUST_MAX_VERTICES, validatePortraitBust,
} from '../creatures/body-hero';
import type { LightBridge } from './env-bridge-stub';
import { attributeBytes } from './gpu-objects';
import type { GpuLedger } from './ledger';
import {
  createBodyPacker, createChimpBustStill, createChimpStill, packBody,
  type ChimpLook, type ChimpV2Bindings, type PackedBody,
} from './tsl-chimp';
import {
  createGpuPortrait, portraitLight,
  type GpuPortrait, type PortraitHost, type PortraitRenderer,
} from './webgpu-portrait';

export { PORTRAIT_BUST_ASSET_ID, PORTRAIT_BUST_MAX_VERTICES };

/** Ledger row name for the portrait 4x MSAA render target & readback buffer. */
export const PORTRAIT_LEDGER_ROW = 'portrait';
/** Ledger row name for the active `<6,000`-vertex dedicated portrait bust geometry. */
export const PORTRAIT_BUST_LEDGER_ROW = 'portrait-bust';

export interface C3PortraitHostOptions {
  readonly renderer: PortraitRenderer;
  readonly scene: T.Scene;
  readonly ledger: GpuLedger;
  /** Skinned row texture (`rows`, carrying bones + parameters + ChimpFACS F0..F6). */
  readonly rows: T.Texture;
  /** Main scene LightBridge (automatically adapted via `portraitLight(light)`). */
  readonly light: LightBridge;
  /** Creature look uniforms (`uWet`, `uFill`, `uRim`, `uExposure`, `uSkyBounce`). */
  readonly look: ChimpLook;
  /**
   * Optional hero mesh binder (e.g. `scene-webgpu.ts` `packer.bind`). When omitted, an internal `createBodyPacker`
   * backed by `ledger` (`chimp-portrait-hero:<id>` rows, owner `'char'`) binds hero fallback meshes.
   */
  readonly bindHeroMesh?: (mesh: T.Mesh) => boolean;
  /** Main-frame shadow maps preserved untouched during the portrait pass. */
  readonly shadows?: readonly T.LightShadow[];
  /**
   * Dedicated `<6,000`-vertex portrait bust provider for animal `id` (e.g. from `C3HeroBinder.portraitBustFor` or
   * standalone `PORTRAIT_BUST_ASSET_ID`). Returning null/undefined or an invalid/`>= 6,000`-vertex geometry falls
   * back silently to `bind(heroMesh)`.
   */
  readonly bust?: (id: number) => T.BufferGeometry | null | undefined;
  /**
   * Resolves current v2 detail/morph bindings for animal `id`. `bindBust` always strips hero morphs/swelling via
   * `createChimpBustStill` (0 morph loads) and derives `hasTangent`/`hasPart` from the bust geometry itself;
   * hero fallback `bind(mesh)` preserves full v2 bindings.
   */
  readonly v2Bindings?: (id: number) => ChimpV2Bindings | undefined;
  /**
   * Optional host gate checked inside `bindBust` before accepting a bust draw. Returning `false` triggers immediate
   * `retireActiveBust()` rollback (`releaseBust` + wrapper `.dispose()`) and silent hero fallback.
   */
  readonly allowBustBind?: (mesh: T.Mesh, bust: T.BufferGeometry) => boolean;
}

export interface C3PortraitLedgerStats {
  reserves: number;
  releases: number;
  refused: number;
  doubleReleasesPrevented: number;
  activeBustBytes: number;
  bustBinds: number;
  bustBindRefusals: number;
  heroBinds: number;
}

export type C3PortraitHost = PortraitHost & {
  bindBust(mesh: T.Mesh, bust: T.BufferGeometry): boolean;
  reserveBust(bytes: number): boolean;
  releaseBust(bytes: number): void;
  /** Current cached dedicated bust still material (0 morph loads), or null before first bust bind / after dispose. */
  readonly bustMaterial: T.NodeMaterial | null;
  /** Current cached hero fallback still material, or null before first hero bind / after dispose. */
  readonly heroMaterial: T.NodeMaterial | null;
  /** Live accounting and bind diagnostics. */
  readonly stats: Readonly<C3PortraitLedgerStats>;
  /** Current reserved bytes on the `'portrait-bust'` ledger row (exact 0 when released or absent). */
  bustLedgerBytes(): number;
  /** Disposes cached materials and guarantees `'portrait-bust'` is released back to 0 B. */
  dispose(): void;
};

export interface C3GpuPortrait {
  readonly portrait: GpuPortrait;
  readonly host: C3PortraitHost;
  dispose(): void;
}

interface BustMaterialKey {
  hasV2: boolean;
  albedo: T.DataArrayTexture | T.CompressedArrayTexture | null;
  normal: T.DataArrayTexture | T.CompressedArrayTexture | null;
  material: T.DataArrayTexture | T.CompressedArrayTexture | null;
  flow: T.DataArrayTexture | T.CompressedArrayTexture | null;
  diffusion: T.DataTexture | T.Texture | null;
  hasTangent: boolean;
  hasPart: boolean;
  tierMix: { value: number } | null;
}

interface HeroMaterialKey extends BustMaterialKey {
  morphPos: T.DataArrayTexture | null;
  morphNrm: T.DataArrayTexture | null;
  morphMeta: T.DataTexture | null;
  hasSwellMorph: boolean;
  morphCount: number;
  au26MorphLayer: number;
  tongueMorphLayer: number;
  au26Scale: number;
}

function makeEmptyHeroKey(): HeroMaterialKey {
  return {
    hasV2: false,
    albedo: null,
    normal: null,
    material: null,
    flow: null,
    diffusion: null,
    hasTangent: false,
    hasPart: false,
    tierMix: null,
    morphPos: null,
    morphNrm: null,
    morphMeta: null,
    hasSwellMorph: false,
    morphCount: 0,
    au26MorphLayer: -1,
    tongueMorphLayer: -1,
    au26Scale: 0,
  };
}

/**
 * Builds a complete Wave 3 C3-E `PortraitHost` wiring `GpuLedger` (`portrait` + paired `'portrait-bust'`
 * `reserveBust`/`releaseBust`), dedicated `<6,000`-vertex bust rendering via `createChimpBustStill` (0 morph loads,
 * 0 vertex samplers, <= 5 fragment samplers), and automatic silent fallback to `bind(mesh)`.
 */
export function createC3PortraitHost(options: C3PortraitHostOptions): C3PortraitHost {
  const { renderer, scene, ledger, rows, look } = options;
  const pLight = portraitLight(options.light);
  const bustPackCache = new WeakMap<object, PackedBody>();
  const validatedBusts = new WeakSet<T.BufferGeometry>();
  const stats: C3PortraitLedgerStats = {
    reserves: 0,
    releases: 0,
    refused: 0,
    doubleReleasesPrevented: 0,
    activeBustBytes: 0,
    bustBinds: 0,
    bustBindRefusals: 0,
    heroBinds: 0,
  };

  const fallbackHeroPacker = options.bindHeroMesh
    ? null
    : createBodyPacker(
      (id, _bytes, { buffer, index }) => {
        const row = `chimp-portrait-hero:${id}`;
        const objects = index ? [buffer, index] : [buffer];
        const total = objects.reduce((sum, held) => sum + attributeBytes(held), 0);
        if (!ledger.reserve(row, total, 'char')) return false;
        ledger.own(row, 'char', ...objects);
        return true;
      },
      id => ledger.release(`chimp-portrait-hero:${id}`),
    );
  const heroMeshBinder = options.bindHeroMesh ?? ((mesh: T.Mesh) => fallbackHeroPacker!.bind(mesh));

  let disposed = false;
  let activeBustBytes = 0;
  let lastPortraitId = 0;
  let lastOwnedBustGeo: T.BufferGeometry | null = null;

  let bustMat: T.NodeMaterial | null = null;
  let bustKeyReady = false;
  const bustKey: BustMaterialKey = {
    hasV2: false,
    albedo: null,
    normal: null,
    material: null,
    flow: null,
    diffusion: null,
    hasTangent: false,
    hasPart: false,
    tierMix: null,
  };

  let heroMat: T.NodeMaterial | null = null;
  let heroKeyReady = false;
  const heroKey: HeroMaterialKey = makeEmptyHeroKey();

  function ensureBustMaterial(v2: ChimpV2Bindings | undefined, rawBust: T.BufferGeometry): T.NodeMaterial {
    // Only bind UV-sampled detail maps when the bust geometry carries a `uv` attribute (all P1 v2 busts do;
    // procedural sliced fallback busts omit `uv` and stay on the pure procedural still shader).
    const hasUv = !!rawBust.getAttribute('uv');
    const effV2 = hasUv ? v2 : undefined;
    const hasV2 = !!(effV2 && (effV2.albedo || effV2.normal || effV2.material || effV2.flow || effV2.diffusion));
    const albedo = hasV2 ? (effV2!.albedo ?? null) : null;
    const normal = hasV2 ? (effV2!.normal ?? null) : null;
    const material = hasV2 ? (effV2!.material ?? null) : null;
    const flow = hasV2 ? (effV2!.flow ?? null) : null;
    const diffusion = hasV2 ? (effV2!.diffusion ?? null) : null;
    const hasTangent = hasV2 && !!rawBust.getAttribute('tangent');
    const hasPart = hasV2 && !!rawBust.getAttribute('aPart');
    const tierMix = hasV2 ? (effV2!.tierMix ?? null) : null;

    if (
      bustMat && bustKeyReady
      && bustKey.hasV2 === hasV2
      && bustKey.albedo === albedo
      && bustKey.normal === normal
      && bustKey.material === material
      && bustKey.flow === flow
      && bustKey.diffusion === diffusion
      && bustKey.hasTangent === hasTangent
      && bustKey.hasPart === hasPart
      && bustKey.tierMix === tierMix
    ) {
      return bustMat;
    }

    bustMat?.dispose();
    bustMat = createChimpBustStill(rows, pLight, look, hasV2 ? effV2 : undefined, rawBust);
    bustKey.hasV2 = hasV2;
    bustKey.albedo = albedo;
    bustKey.normal = normal;
    bustKey.material = material;
    bustKey.flow = flow;
    bustKey.diffusion = diffusion;
    bustKey.hasTangent = hasTangent;
    bustKey.hasPart = hasPart;
    bustKey.tierMix = tierMix;
    bustKeyReady = true;
    return bustMat;
  }

  function ensureHeroMaterial(v2: ChimpV2Bindings | undefined, mesh: T.Mesh): T.NodeMaterial {
    const hasUv = !!mesh.geometry.getAttribute('uv');
    const hasDetailOrMorph = !!(
      v2 && (
        (hasUv && (v2.albedo || v2.normal || v2.material || v2.flow || v2.diffusion))
        || (v2.morphPos && v2.morphNrm && (v2.morphMeta || (v2.morphCount ?? 0) > 0))
      )
    );
    const effV2: ChimpV2Bindings | undefined = !hasDetailOrMorph
      ? undefined
      : hasUv
        ? v2
        : {
          morphPos: v2!.morphPos ?? null,
          morphNrm: v2!.morphNrm ?? null,
          morphMeta: v2!.morphMeta ?? null,
          hasSwellMorph: v2!.hasSwellMorph ?? false,
          morphCount: v2!.morphCount ?? 0,
          au26MorphLayer: v2!.au26MorphLayer ?? -1,
          tongueMorphLayer: v2!.tongueMorphLayer ?? -1,
          au26Scale: v2!.au26Scale,
          tierMix: v2!.tierMix,
        };
    const hasV2 = effV2 !== undefined;
    const albedo = hasV2 ? (effV2!.albedo ?? null) : null;
    const normal = hasV2 ? (effV2!.normal ?? null) : null;
    const material = hasV2 ? (effV2!.material ?? null) : null;
    const flow = hasV2 ? (effV2!.flow ?? null) : null;
    const diffusion = hasV2 ? (effV2!.diffusion ?? null) : null;
    const hasTangent = hasV2 && !!effV2!.hasTangent && !!mesh.geometry.getAttribute('tangent');
    const hasPart = hasV2 && !!effV2!.hasPart && !!mesh.geometry.getAttribute('aPart');
    const tierMix = hasV2 ? (effV2!.tierMix ?? null) : null;
    const morphPos = hasV2 ? (effV2!.morphPos ?? null) : null;
    const morphNrm = hasV2 ? (effV2!.morphNrm ?? null) : null;
    const morphMeta = hasV2 ? (effV2!.morphMeta ?? null) : null;
    const hasSwellMorph = hasV2 && !!effV2!.hasSwellMorph;
    const morphCount = hasV2 ? (effV2!.morphCount ?? 0) : 0;
    const au26MorphLayer = hasV2 ? (effV2!.au26MorphLayer ?? -1) : -1;
    const tongueMorphLayer = hasV2 ? (effV2!.tongueMorphLayer ?? -1) : -1;
    const au26Scale = hasV2 ? (effV2!.au26Scale ?? 0) : 0;

    if (
      heroMat && heroKeyReady
      && heroKey.hasV2 === hasV2
      && heroKey.albedo === albedo
      && heroKey.normal === normal
      && heroKey.material === material
      && heroKey.flow === flow
      && heroKey.diffusion === diffusion
      && heroKey.hasTangent === hasTangent
      && heroKey.hasPart === hasPart
      && heroKey.tierMix === tierMix
      && heroKey.morphPos === morphPos
      && heroKey.morphNrm === morphNrm
      && heroKey.morphMeta === morphMeta
      && heroKey.hasSwellMorph === hasSwellMorph
      && heroKey.morphCount === morphCount
      && heroKey.au26MorphLayer === au26MorphLayer
      && heroKey.tongueMorphLayer === tongueMorphLayer
      && heroKey.au26Scale === au26Scale
    ) {
      return heroMat;
    }

    heroMat?.dispose();
    const finalV2 = hasV2 ? { ...effV2!, hasTangent, hasPart } : undefined;
    heroMat = createChimpStill(rows, pLight, look, finalV2);
    heroKey.hasV2 = hasV2;
    heroKey.albedo = albedo;
    heroKey.normal = normal;
    heroKey.material = material;
    heroKey.flow = flow;
    heroKey.diffusion = diffusion;
    heroKey.hasTangent = hasTangent;
    heroKey.hasPart = hasPart;
    heroKey.tierMix = tierMix;
    heroKey.morphPos = morphPos;
    heroKey.morphNrm = morphNrm;
    heroKey.morphMeta = morphMeta;
    heroKey.hasSwellMorph = hasSwellMorph;
    heroKey.morphCount = morphCount;
    heroKey.au26MorphLayer = au26MorphLayer;
    heroKey.tongueMorphLayer = tongueMorphLayer;
    heroKey.au26Scale = au26Scale;
    heroKeyReady = true;
    return heroMat;
  }

  function reserveBust(bytes: number): boolean {
    if (disposed || !Number.isSafeInteger(bytes) || bytes <= 0) {
      stats.refused++;
      return false;
    }
    if (activeBustBytes > 0) {
      // Defensive: ensure a stale reservation is never orphaned before reserving a replacement.
      activeBustBytes = 0;
      stats.activeBustBytes = 0;
      stats.releases++;
      lastOwnedBustGeo = null;
      ledger.release(PORTRAIT_BUST_LEDGER_ROW);
    }
    if (!ledger.reserve(PORTRAIT_BUST_LEDGER_ROW, bytes, 'char')) {
      stats.refused++;
      return false;
    }
    activeBustBytes = bytes;
    stats.activeBustBytes = bytes;
    stats.reserves++;
    return true;
  }

  function releaseBust(_bytes: number): void {
    if (activeBustBytes <= 0) {
      stats.doubleReleasesPrevented++;
      return;
    }
    activeBustBytes = 0;
    stats.activeBustBytes = 0;
    stats.releases++;
    lastOwnedBustGeo = null;
    ledger.release(PORTRAIT_BUST_LEDGER_ROW);
  }

  function bindBust(mesh: T.Mesh, rawBust: T.BufferGeometry): boolean {
    if (disposed) {
      stats.bustBindRefusals++;
      return false;
    }
    const pos = rawBust.getAttribute('position');
    if (!pos || pos.count <= 0 || pos.count >= PORTRAIT_BUST_MAX_VERTICES) {
      stats.bustBindRefusals++;
      return false;
    }
    if (!validatedBusts.has(rawBust)) {
      if (validatePortraitBust(rawBust).length > 0) {
        stats.bustBindRefusals++;
        return false;
      }
      validatedBusts.add(rawBust);
    }
    if (options.allowBustBind && !options.allowBustBind(mesh, rawBust)) {
      stats.bustBindRefusals++;
      return false;
    }
    try {
      packBody(mesh.geometry, bustPackCache);
    } catch {
      stats.bustBindRefusals++;
      return false;
    }
    if (lastOwnedBustGeo !== mesh.geometry) {
      const packedPos = mesh.geometry.getAttribute('position') as T.InterleavedBufferAttribute | undefined;
      const packedBuf = packedPos?.isInterleavedBufferAttribute ? packedPos.data : packedPos;
      ledger.own(
        PORTRAIT_BUST_LEDGER_ROW,
        'char',
        packedBuf,
        mesh.geometry.getIndex(),
        mesh.geometry.getAttribute('uv'),
        mesh.geometry.getAttribute('aPart'),
        mesh.geometry.getAttribute('tangent'),
      );
      lastOwnedBustGeo = mesh.geometry;
    }
    const v2 = options.v2Bindings?.(lastPortraitId);
    const mat = ensureBustMaterial(v2, rawBust);
    if (mesh.material !== mat) mesh.material = mat;
    stats.bustBinds++;
    return true;
  }

  function bind(mesh: T.Mesh): boolean {
    if (disposed) return false;
    const v2 = options.v2Bindings?.(lastPortraitId);
    const mat = ensureHeroMaterial(v2, mesh);
    if (mesh.material !== mat) mesh.material = mat;
    const ok = heroMeshBinder(mesh);
    if (ok) stats.heroBinds++;
    return ok;
  }

  function bust(id: number): T.BufferGeometry | null | undefined {
    lastPortraitId = id;
    if (disposed) return null;
    return options.bust?.(id) ?? null;
  }

  return {
    renderer,
    scene,
    shadows: options.shadows,
    stats,
    get bustMaterial() { return bustMat; },
    get heroMaterial() { return heroMat; },
    bind,
    bindBust,
    bust,
    reserve(bytes: number): boolean {
      if (disposed || !Number.isSafeInteger(bytes) || bytes <= 0) return false;
      return ledger.reserve(PORTRAIT_LEDGER_ROW, bytes, 'char');
    },
    within<R>(fn: () => R): R {
      return ledger.within(PORTRAIT_LEDGER_ROW, 'char', fn);
    },
    reserveBust,
    releaseBust,
    bustLedgerBytes(): number {
      return ledger.rows().get(PORTRAIT_BUST_LEDGER_ROW) ?? 0;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (activeBustBytes > 0) releaseBust(activeBustBytes);
      bustMat?.dispose();
      bustMat = null;
      bustKeyReady = false;
      heroMat?.dispose();
      heroMat = null;
      heroKeyReady = false;
      lastOwnedBustGeo = null;
    },
  };
}

/** Convenience factory creating paired `C3PortraitHost` + `GpuPortrait` with ordered teardown. */
export function createC3GpuPortrait(options: C3PortraitHostOptions): C3GpuPortrait {
  const host = createC3PortraitHost(options);
  const portrait = createGpuPortrait(host);
  return {
    portrait,
    host,
    dispose() {
      portrait.dispose();
      host.dispose();
    },
  };
}
