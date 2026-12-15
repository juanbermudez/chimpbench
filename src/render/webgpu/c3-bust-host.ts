// Wave 3 C3-E: Dedicated <6,000-vertex portrait bust host adapter connecting webgpu-portrait.ts (`PortraitHost`)
// to `GpuLedger` (`reserveBust`/`releaseBust` on `'portrait-bust'`, target release on `'portrait'`, per-ledger
// shared serial-fenced completion dispatcher driven by `ledger.submit`/`ledger.retire`), `createChimpBustStill`
// (0 morph loads, 0 vertex samplers, <= 5 fragment samplers), and silent fallback to the hero portrait path.
//
// Lifetime & mutation contracts:
// - Host-owned `'portrait'` target reservation (`PORTRAIT_BYTES`) and `'portrait-bust'` reservations are released
//   when retired/disposed, with previously drawn wrappers, target, and materials disposed in two phases (wrappers
//   before superseded materials) only once their submitted GPU serial completes in `ledger.retire(serial)`.
// - One shared completion dispatcher per `GpuLedger` manages independent host subscriptions so a retiring host
//   never removes a replacement host's hooks; original ledger methods are restored only once the last subscriber
//   has drained. Supplying `requestCompletion(serial)` lets callers schedule `onSubmittedWorkDone -> retire(serial)`
//   even when `ledger.pending() === 0`, including after teardown.
// - Direct callers mutating a cached bust's attributes in place must bump `attr.needsUpdate = true` (advancing
//   `.version`) before calling `bindBust` directly; the paired `createGpuPortrait` path additionally rescans with
//   zero-allocation `isPortraitBustValid` on every portrait draw.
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

// ---------------------------------------------------------------------------------------------------------------
// Shared per-ledger completion dispatcher (safe across overlapping / replaced hosts on the same GpuLedger).

interface LedgerSubscriber {
  onSubmit(serial: number): void;
  onRetire(serial: number): void;
}

interface LedgerDispatcher {
  origSubmit: GpuLedger['submit'];
  origRetire: GpuLedger['retire'];
  submittedSerial: number;
  retiredSerial: number;
  readonly subscribers: Set<LedgerSubscriber>;
  /** Immutable subscriber snapshot rebuilt only on subscribe/unsubscribe (0 B/call in submit/retire). */
  snapshot: readonly LedgerSubscriber[];
  installed: boolean;
}

const LEDGER_DISPATCHERS = new WeakMap<GpuLedger, LedgerDispatcher>();

interface LedgerSubscription {
  getSubmitted(): number;
  getRetired(): number;
  ensureSubscribed(minSubmitted?: number): void;
  unsubscribe(): void;
}

function getOrCreateDispatcher(ledger: GpuLedger): LedgerDispatcher {
  let disp = LEDGER_DISPATCHERS.get(ledger);
  if (!disp) {
    disp = {
      origSubmit: ledger.submit,
      origRetire: ledger.retire,
      submittedSerial: -1,
      retiredSerial: -1,
      subscribers: new Set(),
      snapshot: [],
      installed: false,
    };
    LEDGER_DISPATCHERS.set(ledger, disp);
  }
  if (!disp.installed) {
    const activeDisp = disp;
    activeDisp.origSubmit = ledger.submit;
    activeDisp.origRetire = ledger.retire;
    ledger.submit = (serial: number) => {
      activeDisp.origSubmit.call(ledger, serial);
      if (serial > activeDisp.submittedSerial) activeDisp.submittedSerial = serial;
      const snap = activeDisp.snapshot;
      for (let i = 0; i < snap.length; i++) snap[i].onSubmit(activeDisp.submittedSerial);
    };
    ledger.retire = (serial: number) => {
      activeDisp.origRetire.call(ledger, serial);
      if (serial > activeDisp.retiredSerial) activeDisp.retiredSerial = Math.min(serial, activeDisp.submittedSerial);
      const snap = activeDisp.snapshot;
      for (let i = 0; i < snap.length; i++) snap[i].onRetire(activeDisp.retiredSerial);
    };
    activeDisp.installed = true;
  }
  return disp;
}

function subscribeLedger(ledger: GpuLedger, sub: LedgerSubscriber): LedgerSubscription {
  let activeDisp = getOrCreateDispatcher(ledger);
  activeDisp.subscribers.add(sub);
  activeDisp.snapshot = [...activeDisp.subscribers];
  let active = true;
  return {
    getSubmitted: () => activeDisp.submittedSerial,
    getRetired: () => activeDisp.retiredSerial,
    ensureSubscribed(minSubmitted?: number) {
      if (!active) {
        activeDisp = getOrCreateDispatcher(ledger);
        activeDisp.subscribers.add(sub);
        activeDisp.snapshot = [...activeDisp.subscribers];
        active = true;
      }
      if (minSubmitted !== undefined && minSubmitted > activeDisp.submittedSerial) {
        activeDisp.submittedSerial = minSubmitted;
      }
    },
    unsubscribe() {
      if (!active) return;
      active = false;
      activeDisp.subscribers.delete(sub);
      activeDisp.snapshot = [...activeDisp.subscribers];
      if (activeDisp.subscribers.size === 0 && activeDisp.installed) {
        activeDisp.installed = false;
        ledger.submit = activeDisp.origSubmit;
        ledger.retire = activeDisp.origRetire;
        LEDGER_DISPATCHERS.delete(ledger);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Host options & types.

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
  /**
   * Optional GPU completion-request hook invoked whenever fenced disposal callbacks are queued for a submitted
   * frame `serial` — even when `ledger.pending() === 0` — and rearmed whenever newer submissions or partial
   * retirements leave callbacks pending (staying active after `dispose()`). Callers typically schedule
   * `device.queue.onSubmittedWorkDone().then(() => ledger.retire(serial))`.
   */
  readonly requestCompletion?: (serial: number) => void;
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
  completionRequests: number;
}

export type C3PortraitHost = PortraitHost & {
  bindBust(mesh: T.Mesh, bust: T.BufferGeometry): boolean;
  reserveBust(bytes: number, token?: number): boolean;
  releaseBust(bytes: number, token?: number): void;
  release(): void;
  deferDispose(fn: () => void): void;
  beginBustBind(): void;
  endBustBind(): void;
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
 * `reserveBust`/`releaseBust` + shared per-ledger serial-fenced `deferDispose` + `requestCompletion` hook),
 * dedicated `<6,000`-vertex bust rendering via `createChimpBustStill` (0 morph loads, 0 vertex samplers, <= 5
 * fragment samplers), and automatic silent fallback to `bind(mesh)`.
 */
export function createC3PortraitHost(options: C3PortraitHostOptions): C3PortraitHost {
  const { renderer, scene, ledger, rows, look, requestCompletion } = options;
  const pLight = portraitLight(options.light);
  const bustPackCache = new WeakMap<object, PackedBody>();
  const bustStamps = new WeakMap<T.BufferGeometry, BustAttrStamp>();
  const packedHolders = new Map<T.InterleavedBuffer, {
    readonly rawPos: object;
    readonly holder: T.InterleavedBuffer;
    readonly wraps: Set<T.BufferGeometry>;
  }>();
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
    completionRequests: 0,
  };

  // Two-phase serial-indexed retirement queues:
  //   Phase 1 (`geometryQueue`): bust wrappers & meshes (runs BEFORE materials at the same fence so Three's
  //                              RenderObject.onGeometryDispose clears cached node attributes before Geometries.onDispose)
  //   Phase 2 (`materialQueue`): replaced/torn-down NodeMaterials
  const geometryQueue: { fence: number; fn: () => void }[] = [];
  const materialQueue: { fence: number; fn: () => void }[] = [];
  let completionRequestedFor = -1;
  let disposed = false;

  const totalPending = (): number => geometryQueue.length + materialQueue.length;

  function maxPendingFence(): number {
    let maxF = -1;
    for (let i = 0; i < geometryQueue.length; i++) if (geometryQueue[i].fence > maxF) maxF = geometryQueue[i].fence;
    for (let i = 0; i < materialQueue.length; i++) if (materialQueue[i].fence > maxF) maxF = materialQueue[i].fence;
    return maxF;
  }

  function signalCompletion(fence: number, force = false): void {
    if (!requestCompletion || fence < 0) return;
    if (!force && fence <= completionRequestedFor) return;
    completionRequestedFor = fence;
    stats.completionRequests++;
    requestCompletion(fence);
  }

  function drainQueue(queue: { fence: number; fn: () => void }[], upToSerial: number, ready: (() => void)[]): void {
    let kept = 0;
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      if (item.fence <= upToSerial) ready.push(item.fn);
      else queue[kept++] = item;
    }
    queue.length = kept;
  }

  let seenSubmitted = -1;
  let seenRetired = -1;
  const ledgerSub = subscribeLedger(ledger, {
    onSubmit(serial) {
      if (serial > seenSubmitted) seenSubmitted = serial;
    },
    onRetire(upToSerial) {
      if (upToSerial > seenRetired) seenRetired = upToSerial;
      drainRetired(upToSerial);
    },
  });

  function maybeUnsubscribe(): void {
    if (disposed && totalPending() === 0) ledgerSub.unsubscribe();
  }

  function drainRetired(upToSerial: number): void {
    if (totalPending() === 0) {
      completionRequestedFor = -1;
      maybeUnsubscribe();
      return;
    }
    const ready: (() => void)[] = [];
    // Phase 1: geometry/wrapper disposals strictly BEFORE Phase 2 material disposals.
    drainQueue(geometryQueue, upToSerial, ready);
    drainQueue(materialQueue, upToSerial, ready);
    for (let i = 0; i < ready.length; i++) {
      stats.drainedDisposals++;
      ready[i]();
    }
    if (totalPending() === 0) {
      completionRequestedFor = -1;
      maybeUnsubscribe();
    } else {
      // Rearm completion for newer still-pending submissions so single-flight schedulers never stall.
      const nextFence = maxPendingFence();
      if (nextFence > upToSerial) signalCompletion(nextFence, true);
    }
  }

  function enqueueDeferred(queue: { fence: number; fn: () => void }[], fn: () => void): void {
    const submitted = Math.max(ledgerSub.getSubmitted(), seenSubmitted);
    const retired = Math.max(ledgerSub.getRetired(), seenRetired);
    if (submitted > retired) {
      ledgerSub.ensureSubscribed(submitted);
      queue.push({ fence: submitted, fn });
      stats.deferredDisposals++;
      signalCompletion(submitted, false);
    } else {
      stats.drainedDisposals++;
      fn();
    }
  }

  // Transactional material retirement bracket: holds superseded bust materials until `endBustBind()` so retiring
  // wrappers & meshes always dispose strictly BEFORE superseded materials (both deferred and synchronous paths).
  const pendingBindMats: T.NodeMaterial[] = [];
  let bindTxDepth = 0;

  function deferDispose(fn: () => void): void {
    enqueueDeferred(geometryQueue, fn);
  }

  function enqueueMaterialDispose(mat: T.NodeMaterial): void {
    enqueueDeferred(materialQueue, () => mat.dispose());
  }

  function deferMaterialDispose(mat: T.NodeMaterial): void {
    if (bindTxDepth > 0) {
      pendingBindMats.push(mat);
      return;
    }
    enqueueMaterialDispose(mat);
  }

  function beginBustBind(): void {
    bindTxDepth++;
  }

  function flushPendingBindMats(): void {
    if (pendingBindMats.length === 0) return;
    const count = pendingBindMats.length;
    for (let i = 0; i < count; i++) {
      const mat = pendingBindMats[i];
      pendingBindMats[i] = null as unknown as T.NodeMaterial;
      enqueueMaterialDispose(mat);
    }
    pendingBindMats.length = 0;
  }

  function endBustBind(): void {
    if (bindTxDepth <= 0) return;
    bindTxDepth--;
    if (bindTxDepth === 0) flushPendingBindMats();
  }

  function trackPackedWrapper(wrap: T.BufferGeometry, rawPos: object, holder: T.InterleavedBuffer): void {
    let entry = packedHolders.get(holder);
    if (!entry) {
      entry = { rawPos, holder, wraps: new Set() };
      packedHolders.set(holder, entry);
    }
    if (entry.wraps.has(wrap)) return;
    entry.wraps.add(wrap);
    const activeEntry = entry;
    const onWrapDispose = () => {
      wrap.removeEventListener('dispose', onWrapDispose);
      activeEntry.wraps.delete(wrap);
      if (activeEntry.wraps.size === 0) {
        packedHolders.delete(activeEntry.holder);
        // Generation guard: only evict if bustPackCache[rawPos] still points to this retired holder.
        const cached = bustPackCache.get(activeEntry.rawPos);
        if (cached && cached.buffer === activeEntry.holder) {
          bustPackCache.delete(activeEntry.rawPos);
        }
      }
    };
    wrap.addEventListener('dispose', onWrapDispose);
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

    const nextMat = createChimpBustStill(rows, pLight, look, hasV2 ? effV2 : undefined, rawBust);
    if (bustMat) deferMaterialDispose(bustMat);
    bustMat = nextMat;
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

    const finalV2 = hasV2 ? { ...effV2!, hasTangent, hasPart } : undefined;
    const nextMat = createChimpStill(rows, pLight, look, finalV2);
    if (heroMat) deferMaterialDispose(heroMat);
    heroMat = nextMat;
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
        if (packedPos?.isInterleavedBufferAttribute) {
          trackPackedWrapper(mesh.geometry, pos, packedPos.data);
        }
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
    beginBustBind,
    endBustBind,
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
      return totalPending();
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
        enqueueMaterialDispose(oldBustMat);
      }
      if (heroMat) {
        const oldHeroMat = heroMat;
        heroMat = null;
        heroKeyReady = false;
        enqueueMaterialDispose(oldHeroMat);
      }
      bindTxDepth = 0;
      flushPendingBindMats();
      lastOwnedBustGeo = null;
      maybeUnsubscribe();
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
