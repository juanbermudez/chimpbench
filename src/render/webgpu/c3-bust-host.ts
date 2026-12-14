// Wave 3 C3-E: Dedicated <6,000-vertex portrait bust host adapter connecting webgpu-portrait.ts (`PortraitHost`)
// to `GpuLedger` (`reserveBust`/`releaseBust` on `'portrait-bust'`, target release on `'portrait'`, serial-fenced
// disposal queue driven by `ledger.submit`/`ledger.retire`), `createChimpBustStill` (0 morph loads, 0 vertex
// samplers, <= 5 fragment samplers), and silent fallback to the hero portrait path (`bind(mesh)`).
//
// Lifetime notes:
// - Host-owned `'portrait'` target reservation (`PORTRAIT_BYTES`) and `'portrait-bust'` reservations are released
//   when retired/disposed, with previously drawn wrappers, target, and materials disposed only once their submitted
//   GPU serial completes in `ledger.retire(serial)`.
// - When `bindHeroMesh` is omitted, the fallback `createBodyPacker` reserves `chimp-portrait-hero:<id>` rows tied to
//   the caller's external hero `BufferGeometry` lifetime (released when the caller disposes that hero geometry,
//   matching `tsl-chimp.ts:1415-1455`).
//
// Strictly read-only with respect to World; never allocates per steady-state portrait frame.
import * as T from 'three/webgpu';
import {
  PORTRAIT_BUST_ASSET_ID, PORTRAIT_BUST_MAX_VERTICES, isPortraitBustValid,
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
   * backed by `ledger` (`chimp-portrait-hero:<id>` rows, owner `'char'`) binds hero fallback meshes; those rows
   * release when the caller disposes the external hero `BufferGeometry`.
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
   * Optional host gate checked inside `bindBust` before accepting a bust draw. Returning `false` (or throwing)
   * triggers immediate rollback (`releaseBust` + unused wrapper `.dispose()`) and silent hero fallback.
   */
  readonly allowBustBind?: (mesh: T.Mesh, bust: T.BufferGeometry) => boolean;
}

export interface C3PortraitLedgerStats {
  reserves: number;
  releases: number;
  refused: number;
  doubleReleasesPrevented: number;
  staleReleasesIgnored: number;
  activeBustBytes: number;
  bustBinds: number;
  bustBindRefusals: number;
  heroBinds: number;
  deferredDisposals: number;
  drainedDisposals: number;
}

export type C3PortraitHost = PortraitHost & {
  bindBust(mesh: T.Mesh, bust: T.BufferGeometry): boolean;
  reserveBust(bytes: number, token?: number): boolean;
  releaseBust(bytes: number, token?: number): void;
  release(): void;
  deferDispose(fn: () => void): void;
  /** Active reservation ownership token (0 when no bust reservation is held). */
  readonly activeBustToken: number;
  /** Current cached dedicated bust still material (0 morph loads), or null before first bust bind / after dispose. */
  readonly bustMaterial: T.NodeMaterial | null;
  /** Current cached hero fallback still material, or null before first hero bind / after dispose. */
  readonly heroMaterial: T.NodeMaterial | null;
  /** Live accounting and bind diagnostics. */
  readonly stats: Readonly<C3PortraitLedgerStats>;
  /** Current reserved bytes on the `'portrait-bust'` ledger row (exact 0 when released or absent). */
  bustLedgerBytes(): number;
  /** Current reserved bytes on the `'portrait'` target ledger row (exact 0 when released or absent). */
  portraitLedgerBytes(): number;
  /** Number of fenced disposal callbacks still waiting on `ledger.retire(serial)`. */
  pendingDisposals(): number;
  /** Disposes cached materials (fenced if frames are in flight) and releases portrait/bust rows cleanly. */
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

interface BustAttrStamp {
  readonly refs: (object | null)[];
  readonly vers: Int32Array;
  posRef: object | null;
}

const STAMP_ATTRS = [
  'position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC', 'uv', 'aPart', 'tangent',
] as const;

function attrVersion(a: T.BufferAttribute | T.InterleavedBufferAttribute | undefined): number {
  if (!a) return -1;
  return (a as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
    ? (a as T.InterleavedBufferAttribute).data.version
    : (a as T.BufferAttribute).version;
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
 * Builds a complete Wave 3 C3-E `PortraitHost` wiring `GpuLedger` (`portrait` + token-scoped `'portrait-bust'`
 * `reserveBust`/`releaseBust` + serial-fenced `deferDispose` driven by `ledger.submit`/`ledger.retire`), dedicated
 * `<6,000`-vertex bust rendering via `createChimpBustStill` (0 morph loads, 0 vertex samplers, <= 5 fragment
 * samplers), and automatic silent fallback to `bind(mesh)`.
 */
export function createC3PortraitHost(options: C3PortraitHostOptions): C3PortraitHost {
  const { renderer, scene, ledger, rows, look } = options;
  const pLight = portraitLight(options.light);
  const bustPackCache = new WeakMap<object, PackedBody>();
  const bustStamps = new WeakMap<T.BufferGeometry, BustAttrStamp>();
  const stats: C3PortraitLedgerStats = {
    reserves: 0,
    releases: 0,
    refused: 0,
    doubleReleasesPrevented: 0,
    staleReleasesIgnored: 0,
    activeBustBytes: 0,
    bustBinds: 0,
    bustBindRefusals: 0,
    heroBinds: 0,
    deferredDisposals: 0,
    drainedDisposals: 0,
  };

  // Serial-indexed completion fence driven by `ledger.submit`/`ledger.retire`. Kept attached past `dispose()` until
  // every queued disposal callback drains on completion, even when no other ledger rows remain pending.
  const retirementQueue: { fence: number; fn: () => void }[] = [];
  let submittedSerial = -1;
  let retiredSerial = -1;
  let disposed = false;
  let hooksInstalled = true;
  const origSubmit = ledger.submit;
  const origRetire = ledger.retire;

  function maybeRestoreLedgerHooks(): void {
    if (!hooksInstalled || !disposed || retirementQueue.length > 0) return;
    hooksInstalled = false;
    ledger.submit = origSubmit;
    ledger.retire = origRetire;
  }

  function drainRetired(upToSerial: number): void {
    if (retirementQueue.length === 0) {
      maybeRestoreLedgerHooks();
      return;
    }
    let kept = 0;
    const ready: (() => void)[] = [];
    for (let i = 0; i < retirementQueue.length; i++) {
      const item = retirementQueue[i];
      if (item.fence <= upToSerial) ready.push(item.fn);
      else retirementQueue[kept++] = item;
    }
    retirementQueue.length = kept;
    for (let i = 0; i < ready.length; i++) {
      stats.drainedDisposals++;
      ready[i]();
    }
    maybeRestoreLedgerHooks();
  }

  ledger.submit = (serial: number) => {
    origSubmit.call(ledger, serial);
    if (serial > submittedSerial) submittedSerial = serial;
  };
  ledger.retire = (serial: number) => {
    origRetire.call(ledger, serial);
    if (serial > retiredSerial) retiredSerial = Math.min(serial, submittedSerial);
    drainRetired(retiredSerial);
  };

  function deferDispose(fn: () => void): void {
    if (submittedSerial > retiredSerial) {
      retirementQueue.push({ fence: submittedSerial, fn });
      stats.deferredDisposals++;
    } else {
      stats.drainedDisposals++;
      fn();
    }
  }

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

  let targetReserved = false;
  let activeBustBytes = 0;
  let activeBustToken = 0;
  let activeBustHasExternalToken = false;
  let localTokenGen = 1;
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

  let lastStampOldPosRef: object | null = null;
  function matchAndUpdateStamp(rawBust: T.BufferGeometry): boolean {
    lastStampOldPosRef = null;
    let stamp = bustStamps.get(rawBust);
    const idx = rawBust.getIndex();
    const idxVer = idx ? idx.version : -1;
    if (stamp) {
      let same = (idx ?? null) === stamp.refs[STAMP_ATTRS.length] && idxVer === stamp.vers[STAMP_ATTRS.length];
      if (same) {
        for (let i = 0; i < STAMP_ATTRS.length; i++) {
          const a = rawBust.getAttribute(STAMP_ATTRS[i]) as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
          if ((a ?? null) !== stamp.refs[i] || attrVersion(a) !== stamp.vers[i]) { same = false; break; }
        }
      }
      if (same) return true;
      lastStampOldPosRef = stamp.posRef;
      for (let i = 0; i < STAMP_ATTRS.length; i++) {
        const a = rawBust.getAttribute(STAMP_ATTRS[i]) as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
        stamp.refs[i] = a ?? null;
        stamp.vers[i] = attrVersion(a);
      }
      stamp.refs[STAMP_ATTRS.length] = idx ?? null;
      stamp.vers[STAMP_ATTRS.length] = idxVer;
      stamp.posRef = rawBust.getAttribute('position') ?? null;
      return false;
    }
    const refs: (object | null)[] = new Array(STAMP_ATTRS.length + 1);
    const vers = new Int32Array(STAMP_ATTRS.length + 1);
    for (let i = 0; i < STAMP_ATTRS.length; i++) {
      const a = rawBust.getAttribute(STAMP_ATTRS[i]) as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
      refs[i] = a ?? null;
      vers[i] = attrVersion(a);
    }
    refs[STAMP_ATTRS.length] = idx ?? null;
    vers[STAMP_ATTRS.length] = idxVer;
    stamp = { refs, vers, posRef: rawBust.getAttribute('position') ?? null };
    bustStamps.set(rawBust, stamp);
    return false;
  }

  function deferMaterialDispose(mat: T.NodeMaterial): void {
    deferDispose(() => mat.dispose());
  }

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

    if (bustMat) deferMaterialDispose(bustMat);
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

    if (heroMat) deferMaterialDispose(heroMat);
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

  function releaseTarget(): void {
    if (!targetReserved) return;
    targetReserved = false;
    ledger.release(PORTRAIT_LEDGER_ROW);
  }

  function releaseActiveBustInternal(): void {
    if (activeBustBytes <= 0) return;
    activeBustBytes = 0;
    activeBustToken = 0;
    activeBustHasExternalToken = false;
    stats.activeBustBytes = 0;
    stats.releases++;
    lastOwnedBustGeo = null;
    ledger.release(PORTRAIT_BUST_LEDGER_ROW);
  }

  function reserveBust(bytes: number, token?: number): boolean {
    if (disposed || !Number.isSafeInteger(bytes) || bytes <= 0) {
      stats.refused++;
      return false;
    }
    if (activeBustBytes > 0) releaseActiveBustInternal();
    if (!ledger.reserve(PORTRAIT_BUST_LEDGER_ROW, bytes, 'char')) {
      stats.refused++;
      return false;
    }
    const hasExtToken = typeof token === 'number' && Number.isSafeInteger(token) && token > 0;
    activeBustBytes = bytes;
    activeBustToken = hasExtToken ? token : ++localTokenGen;
    activeBustHasExternalToken = hasExtToken;
    stats.activeBustBytes = bytes;
    stats.reserves++;
    return true;
  }

  function releaseBust(bytes: number, token?: number): void {
    if (activeBustBytes <= 0) {
      stats.doubleReleasesPrevented++;
      return;
    }
    // Reject mismatched byte counts and mismatched/missing tokens for external-token reservations so a delayed
    // duplicate release from a superseded bust can never free a live replacement row (even equal-sized ones).
    if (bytes !== activeBustBytes) {
      stats.staleReleasesIgnored++;
      stats.doubleReleasesPrevented++;
      return;
    }
    if ((token !== undefined && token !== activeBustToken) || (activeBustHasExternalToken && token === undefined)) {
      stats.staleReleasesIgnored++;
      stats.doubleReleasesPrevented++;
      return;
    }
    releaseActiveBustInternal();
  }

  function bindBust(mesh: T.Mesh, rawBust: T.BufferGeometry): boolean {
    if (disposed) {
      stats.bustBindRefusals++;
      return false;
    }
    try {
      const pos = rawBust.getAttribute('position');
      if (!pos || pos.count <= 0 || pos.count >= PORTRAIT_BUST_MAX_VERTICES) {
        stats.bustBindRefusals++;
        return false;
      }
      const matched = matchAndUpdateStamp(rawBust);
      if (!matched) {
        // Invalidate stale packed buffers on attribute reference or version mutation before re-validating & repacking.
        if (lastStampOldPosRef) bustPackCache.delete(lastStampOldPosRef);
        bustPackCache.delete(pos);
        if (lastOwnedBustGeo === mesh.geometry) lastOwnedBustGeo = null;
        if (!isPortraitBustValid(rawBust)) {
          bustStamps.delete(rawBust);
          stats.bustBindRefusals++;
          return false;
        }
      }
      if (options.allowBustBind && !options.allowBustBind(mesh, rawBust)) {
        stats.bustBindRefusals++;
        return false;
      }
      packBody(mesh.geometry, bustPackCache);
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
    } catch {
      stats.bustBindRefusals++;
      return false;
    }
  }

  function bind(mesh: T.Mesh): boolean {
    if (disposed) return false;
    try {
      const v2 = options.v2Bindings?.(lastPortraitId);
      const mat = ensureHeroMaterial(v2, mesh);
      if (mesh.material !== mat) mesh.material = mat;
      const ok = heroMeshBinder(mesh);
      if (ok) stats.heroBinds++;
      return ok;
    } catch {
      return false;
    }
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
    get activeBustToken() { return activeBustToken; },
    get bustMaterial() { return bustMat; },
    get heroMaterial() { return heroMat; },
    bind,
    bindBust,
    bust,
    reserve(bytes: number): boolean {
      if (disposed || !Number.isSafeInteger(bytes) || bytes <= 0) return false;
      const ok = ledger.reserve(PORTRAIT_LEDGER_ROW, bytes, 'char');
      if (ok) targetReserved = true;
      return ok;
    },
    release: releaseTarget,
    deferDispose,
    within<R>(fn: () => R): R {
      return ledger.within(PORTRAIT_LEDGER_ROW, 'char', fn);
    },
    reserveBust,
    releaseBust,
    bustLedgerBytes(): number {
      return ledger.rows().get(PORTRAIT_BUST_LEDGER_ROW) ?? 0;
    },
    portraitLedgerBytes(): number {
      return ledger.rows().get(PORTRAIT_LEDGER_ROW) ?? 0;
    },
    pendingDisposals(): number {
      return retirementQueue.length;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      releaseActiveBustInternal();
      releaseTarget();
      if (bustMat) {
        const oldBustMat = bustMat;
        bustMat = null;
        bustKeyReady = false;
        deferDispose(() => oldBustMat.dispose());
      }
      if (heroMat) {
        const oldHeroMat = heroMat;
        heroMat = null;
        heroKeyReady = false;
        deferDispose(() => oldHeroMat.dispose());
      }
      lastOwnedBustGeo = null;
      maybeRestoreLedgerHooks();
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
