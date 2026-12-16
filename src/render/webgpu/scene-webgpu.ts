// The WebGPU scene (?backend=webgpu): the frame scheduler and everything it owns on the device.
//
// One frame, in the order the environment contract fixes:
//   1 begin      a ready window, unjittered matrices, asset pump, field swap slice, then the environment's begin and
//                the creature layer's update
//   2 before     the environment's compute callback (the creature layer's own GPU work joins it in a later wave)
//   3 shadows    the environment's shadow callback
//   4 lighting   the scene, drawn once at the internal size into one slot: colour, motion and depth
//   5 resolve    the post chain (webgpu-post.ts) straight into the canvas, then the environment's finish
//
// three draws only step 4 (and its own shadow map with it). It never draws to the canvas, so it never creates the
// native-size output target it would otherwise need for tone mapping. Every texture and buffer this file creates is
// reserved in the ledger first; a frame's serial is handed to the ledger when it is submitted and retired when the
// GPU has finished it, which is when released memory becomes reusable.
//
// Steps 2 to 5 are one timed range (frame-timer.ts): from the first pass the GPU runs for the serial to the present
// pass, with every pass of three's and of the post chain stamped. The GPU's work reaches it in one submission, made
// once the scene is encoded (shadow maps, the scene, the post chain), so the range holds no wait for the CPU: see
// submitFrame.
import * as T from 'three/webgpu';
import { mrt, vec4 } from 'three/tsl';
import type { CameraFootprint, RenderFrame, Scene, createScene } from '../../scene';
import type { Quality } from '../../types';
import { zoomFromFrameHeight } from '../../audio/mix';
import { perfEnd, perfNow } from '../../perf';
import { createDefaultAssets, type Compression } from '../assets';
import { createCreatures, type CreatureFrame } from '../creatures';
import { createCameraRig } from '../env/camera';
import { createCuller } from '../env/cells';
import { FIELD_START_ORBIT, FIELD_START_PITCH, FIELD_START_ZOOM, partyFocus, runSteps, windowCentre } from '../env/field';
import { MAX_ACTORS, type ContactSurface, type LimbInfo } from '../env/env-contract';
import { createFieldEnv, type EnvWindow } from '../env/field-env';
import { cameraFootprint } from '../env/footprint';
import { createOccluderTable } from '../env/occluders';
import { createPace, farStrategyView, observeInterval, outputSizes, shouldRender } from '../env/output';
import { createEnvState, createNoiseTexture, createSharedUniforms, Owner, readEnvironment, directionFrom, solarPosition, WATER_LEVEL } from '../env/shared';
import { createTerrain } from '../env/terrain';
import { createVegetation } from '../env/vegetation';
import { createWater } from '../env/water';
import { actorsEnabled, createAssetPump, sceneFlags } from '../shared-scene-controller';
import { negotiateDevice, probeWebGPUSupport, type GpuCaps } from './capability';
import {
  STUB_EFFECTS, createEmptyKinetics, createEmptyLoads, createEnvFrame, createStubEnvPasses, isStubEnv,
  type EnvPasses, type EnvTargets, type KineticProxy, type KineticSnapshot, type PackedRows, type SupportLoads,
} from './env-bridge-stub';
import { createEnvPasses, createEnvUniforms, type EnvView, type LightBridge, type MountedEnvironment } from './env-passes';
import { FRAME_TIMER_RING, POST_SCOPES, TIMER_SCOPES, createFrameTimer, createGpuLog, createTimerFrames, percentile, type FrameTimer } from './frame-timer';
import { attributeBytes, eachUnread, gpuObjects } from './gpu-objects';
import { tapDevice, type GpuTap } from './gpu-tap';
import { LEDGER_CAP, createGpuLedger, type GpuLedger, type LedgerScope } from './ledger';
import { nextWindowOrigin, type RecoveryState } from './scene-state';
import { JITTER_PHASES, jitterProjection, resetHistory, type HistoryKey } from './traa';
import { createBodyPacker, createChimpMaterials, createChimpStill, type ChimpMaterials } from './tsl-chimp';
import { createAuxActors } from './tsl-creatures-aux';
import { createMaterials } from './tsl-materials';
import { FIELD_SWAP_BUDGET_MS, bindingTier, collectWarmTargets, createArrival, createFieldSwap, settleSwap, steerSwap, uploadOnChange, warmRoots, type AttributeCache } from './webgpu-field';
import { createGpuPortrait, portraitLight, type GpuPortrait } from './webgpu-portrait';
import { EXPOSURE_BAND, EXPOSURE_MODE, createPost, createSceneMRT, developedExposure, motionMatrices, prepassOutputs, runHistoryFixture, sceneOutputs, setMotionCamera, type HistoryKind, type Post } from './webgpu-post';

/** Internal pixels per CSS pixel before the temporal upscale: 1920×1200 into 2880×1800 at High, 1440×900 at Smooth. */
export const GPU_INTERNAL_RATIO = { high: 4 / 3, medium: 1.2, low: 16 / 15 } as const;
export const GPU_SMOOTH_RATIO = 1;
/** History storage of the temporal resolve unless ?history= says otherwise. */
export const DEFAULT_HISTORY: HistoryKind = 'rgb9e5';

/** The environment side of the frame: the real passes (env-passes.ts), or the stand-in with ?env=stub. */
export type EnvKind = 'real' | 'stub';
type NodeClock = { update(): void };
type Internals = { _attributes?: AttributeCache & { delete(attribute: object): void }; _nodes?: { nodeFrame?: NodeClock }; _animation?: { stop(): void } };
type GpuBackend = {
  /** three's record of an object: a texture's GPU texture. */
  get(object: object): { texture?: GPUTexture };
  /** three calls this with the descriptor of every pass it is about to begin (WebGPUBackend.js beginRender, beginCompute). */
  initTimestampQuery(type: string, uid: unknown, descriptor: { timestampWrites?: GPURenderPassTimestampWrites }): void;
};
/** What a serial was, for the timing that comes back later: a frame of the app's loop, of a burst or of a batch. */
const PACED = 0, BURST = 1, BATCH = 2;
const FRAME_KINDS = ['paced', 'burst', 'batch'] as const;
/** Simulated time a replayed frame advances the environment by. */
const REPLAY_DT = 1 / 60;

/**
 * The row of the one shadow map, and the names three gives its two textures (ShadowNode.js). The name is the one the
 * environment passes reserve their shadow map under, so their forecast and three's textures meet in one row.
 */
const SHADOW_ROW: LedgerScope = { name: 'env:shadow-map', owner: 'env' };
const SHADOW_LABELS = { ShadowMap: SHADOW_ROW, ShadowDepthTexture: SHADOW_ROW } as const;
/** Bytes a texel of the shadow map costs: three makes an RGBA8 colour target beside the depth24plus one it samples. */
const SHADOW_TEXEL_BYTES = 8;
/** The smallest shadow map the stand-in light falls back to when larger ones are refused. */
const SHADOW_LEAST = 256;
/** Frames a window has been on screen when its forecast is checked against what was uploaded: early, and once more. */
const SETTLE_AFTER = [45, 300] as const;
/**
 * A committed window's first frames (arrive, below): how many frames it is drawn over before it is shown, and what an
 * object counts for when its shadow program is still to be built (every caster with a material of its own) against
 * one that only needs its buffers and bind groups.
 */
const ARRIVAL = { frames: 8, caster: 4 } as const;

/** What the device will hold for a window, object by object: its meshes' buffers and the textures they sample. */
function windowObjects(win: EnvWindow): Map<object, number> {
  return gpuObjects([win.terrain.group, win.vegetation.group, win.water.mesh], [win.terrain.heightTexture, win.terrain.groundTexture, win.terrain.waterSlopes]);
}

/** Forward and opaque-prepass MRT output builders wired into `createEnvPasses` (slot 0 = color, slot 1 = motionDepth). */
export function createSceneEnvOutputs() {
  return {
    sceneOutputs: (o: { previousWorldPosition?: T.Node<'vec3'>; reactive?: T.Node<'float'> | number }) => mrt({ motionDepth: sceneOutputs(o) }),
    prepassOutputs: (o: { normalWorld: T.Node<'vec3'>; roughness: T.Node<'float'> | number }) => mrt({ motionDepth: prepassOutputs(o) }),
  };
}

/**
 * Three r186 `RenderTarget.setSize` updates colour attachment `image` dimensions but leaves `depthTexture.image` at its
 * initial constructor size. Keep `depthTexture.image` synchronized so `env-passes` prepass validation sees live dimensions.
 */
export function syncSceneDepthTargetSize(rt: T.RenderTarget, width: number, height: number): void {
  if (!rt.depthTexture) return;
  const img = rt.depthTexture.image as { width?: number; height?: number } | null;
  if (img) { img.width = width; img.height = height; }
}

/** True when `rt` names a live 2-slot MRT scene target whose slot 1 (`motionDepth`) and depth match `(width, height)`. */
export function hasValidPrepassTargets(rt: EnvTargets, sceneRT: T.RenderTarget, width: number, height: number, held: boolean): boolean {
  if (held || width < 2 || height < 2) return false;
  if (sceneRT.width !== width || sceneRT.height !== height) return false;
  if (sceneRT.depthTexture !== rt.depth) return false;
  const textures = sceneRT.textures;
  if (!textures || textures.length < 2 || textures[1] !== rt.motionDepth || textures[0] === rt.motionDepth) return false;
  const depthImg = rt.depth.image as { width?: number; height?: number } | null;
  const motionImg = rt.motionDepth.image as { width?: number; height?: number } | null;
  return depthImg?.width === width && depthImg?.height === height && motionImg?.width === width && motionImg?.height === height;
}

/**
 * Runs the forward scene draw with `autoClearDepth = false` when a verified same-serial opaque depth prepass
 * populated `sceneRT.depthTexture`, saving and restoring all four renderer `autoClear*` flags unconditionally.
 */
export function withForwardDepthReuse<TResult>(
  gpu: { autoClear: boolean; autoClearColor: boolean; autoClearDepth: boolean; autoClearStencil: boolean },
  reuseDepth: boolean,
  run: () => TResult,
): TResult {
  if (!reuseDepth) return run();
  const prevAutoClear = gpu.autoClear;
  const prevAutoClearColor = gpu.autoClearColor;
  const prevAutoClearDepth = gpu.autoClearDepth;
  const prevAutoClearStencil = gpu.autoClearStencil;
  gpu.autoClear = true;
  gpu.autoClearColor = true;
  gpu.autoClearDepth = false;
  gpu.autoClearStencil = false;
  try {
    return run();
  } finally {
    gpu.autoClear = prevAutoClear;
    gpu.autoClearColor = prevAutoClearColor;
    gpu.autoClearDepth = prevAutoClearDepth;
    gpu.autoClearStencil = prevAutoClearStencil;
  }
}

/** Rigid terrain/wood casters (`static`) vs foliage, creatures and props (`dynamic`) for E2 shadow cascade filtering. */
export function classifyShadowCaster(object: T.Object3D): 'static' | 'dynamic' {
  const n = object.name;
  if (
    n === 'ground' || n.startsWith('rocks') || n.startsWith('logs') ||
    n.startsWith('trunks') || n.startsWith('limbs') || n.startsWith('twigs') ||
    n.startsWith('buttresses') || n.startsWith('boles') || n.startsWith('knees')
  ) return 'static';
  return 'dynamic';
}

type ShadowCasterRenderer = {
  getRenderTarget?(): T.RenderTarget | null;
  getRenderObjectFunction?(): unknown;
  setRenderObjectFunction?(fn: unknown): void;
  renderObject?(...args: unknown[]): void;
  render?(scene: T.Scene, camera: T.Camera): void;
  autoClear?: boolean;
  autoClearColor?: boolean;
  autoClearDepth?: boolean;
  autoClearStencil?: boolean;
  reversedDepthBuffer?: boolean;
  getClearDepth?(): number;
  setClearDepth?(depth: number): void;
};

/**
 * Scene-side E2 shadow caster callback for `passes.shadows(gpu, frame, drawCasters)`.
 * When `env-passes` has already rendered the scene with `isShadowPassMaterial`, avoids double-drawing or clearing the
 * bound cascade target (preserving C1 static depth during `1:dynamic` load-only passes). When invoked directly against
 * a bound cascade target without an active shadow override pass, draws layer 0/1 casters filtered by `static`/`dynamic`/`all`
 * without clearing existing depth.
 */
export function createSceneCasterDrawer(
  scene: T.Scene,
  getGpu: () => ShadowCasterRenderer | undefined,
  getShadowCamera?: () => T.Camera | null,
) {
  let activeGroup: 'static' | 'dynamic' | 'all' = 'all';
  let activeGpu: ShadowCasterRenderer | null = null;
  let submitted = 0;
  const filterCaster = (
    object: T.Object3D, sc: T.Scene, cam: T.Camera, geometry: T.BufferGeometry,
    material: T.Material, group: unknown, lightsNode: unknown, clippingContext: unknown, passId: unknown,
  ) => {
    if (!object.castShadow) return;
    if (activeGroup !== 'all' && classifyShadowCaster(object) !== activeGroup) return;
    activeGpu?.renderObject?.(object, sc, cam, geometry, material, group, lightsNode, clippingContext, passId);
    submitted++;
  };
  return function drawCasters(_cascade: number, group: 'static' | 'dynamic' | 'all'): boolean {
    const override = scene.overrideMaterial as (T.Material & { isShadowPassMaterial?: boolean }) | null;
    if (override?.isShadowPassMaterial === true) return false;
    const gpu = getGpu();
    const cam = getShadowCamera?.() ?? null;
    if (!gpu || !cam || typeof gpu.render !== 'function' || !gpu.getRenderTarget?.()) return false;
    const prevFn = gpu.getRenderObjectFunction?.();
    const prevAutoClear = gpu.autoClear;
    const prevClearColor = gpu.autoClearColor;
    const prevClearDepth = gpu.autoClearDepth;
    const prevClearStencil = gpu.autoClearStencil;
    const prevMask = cam.layers.mask;
    activeGroup = group;
    activeGpu = gpu;
    submitted = 0;
    try {
      // Never clear the bound cascade depth here: C1 dynamic passes load restored static depth.
      gpu.autoClear = false;
      gpu.autoClearColor = false;
      gpu.autoClearDepth = false;
      gpu.autoClearStencil = false;
      cam.layers.mask = 3; // layers 0 and 1 exclusively
      gpu.setRenderObjectFunction?.(filterCaster);
      gpu.render(scene, cam);
      return submitted > 0;
    } finally {
      activeGpu = null;
      activeGroup = 'all';
      cam.layers.mask = prevMask;
      gpu.setRenderObjectFunction?.(prevFn ?? null);
      if (prevAutoClear !== undefined) gpu.autoClear = prevAutoClear;
      if (prevClearColor !== undefined) gpu.autoClearColor = prevClearColor;
      if (prevClearDepth !== undefined) gpu.autoClearDepth = prevClearDepth;
      if (prevClearStencil !== undefined) gpu.autoClearStencil = prevClearStencil;
    }
  };
}

/**
 * Applies sub-pixel jitter for the frame's passes while unconditionally restoring both `camera.projectionMatrix` and
 * `camera.projectionMatrixInverse` in `finally` — even when shadows, sky refresh, prepass, lighting, or forward draw throws.
 */
export function withJitteredProjection<R>(
  camera: T.Camera,
  perspective: boolean,
  phase: number,
  width: number,
  height: number,
  savedProjection: T.Matrix4,
  savedInverse: T.Matrix4,
  fn: () => R,
): R {
  savedProjection.copy(camera.projectionMatrix);
  savedInverse.copy(camera.projectionMatrixInverse);
  try {
    jitterProjection(camera.projectionMatrix.elements, perspective, phase, width, height);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    return fn();
  } finally {
    camera.projectionMatrix.copy(savedProjection);
    camera.projectionMatrixInverse.copy(savedInverse);
  }
}

/**
 * Reserves a packed body mesh's GPU buffers in `ledger`, first trimming any non-resident replaced asset
 * backing stores that are NOT shared with the retained `index` buffer so `live <= used <= cap` holds
 * unconditionally (including adversarial aliased vertex+index ArrayBuffers).
 */
export function reservePackedBodyBuffers(
  ledger: Pick<GpuLedger, 'rowOf' | 'rows' | 'resident' | 'trim' | 'reserve' | 'own'>,
  trimmed: WeakMap<object, string>,
  id: number,
  buffer: T.InterleavedBuffer,
  index: T.BufferAttribute | null,
  replaced: readonly (T.BufferAttribute | T.InterleavedBufferAttribute)[],
): boolean {
  const forecast = (object: object) => { const r = ledger.rowOf(object); return !!r && ledger.rows().has(r.name); };
  const row = `chimp-mesh:${id}`, mine = index && !forecast(index) ? [buffer, index] : [buffer];
  const needed = mine.reduce((sum, held) => sum + attributeBytes(held), 0);
  const retainedBuffer = index ? (index.array as ArrayBufferView).buffer : null;
  const seen = new Set<ArrayBufferLike>();
  for (const source of replaced) {
    const held = (source as T.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (source as T.InterleavedBufferAttribute).data : source as T.BufferAttribute;
    const from = ledger.rowOf(held), bytes = (held.array as ArrayBufferView).buffer;
    if (!from || from.name === row || bytes === retainedBuffer || trimmed.get(bytes) === from.name || ledger.resident(held) || seen.has(bytes)) continue;
    seen.add(bytes);
    trimmed.set(bytes, from.name);
    ledger.trim(from.name, bytes.byteLength);
  }
  if (!ledger.reserve(row, needed, 'char')) return false;
  ledger.own(row, 'char', ...mine);
  return true;
}

/** Maximum legacy ripple strength forwarded to real E2 passes (drinking = 0.5; wading = 0.8 goes via poses.water). */
export const DRINKING_RIPPLE_MAX_STRENGTH = 0.55;
/** Maximum simulation rate (x real time) at which water ripples are emitted. */
export const RIPPLE_MAX_SIM_RATE = 180;

export interface RippleSink {
  ripple(x: number, z: number, strength: number): void;
}

/**
 * Gate legacy creature-layer `ripple(x, z, strength)` calls when real E2 passes are active:
 * only drinking-lip ripples (`strength <= 0.55`) on non-cut frames at `simRate <= 180` reach `real.ripple`.
 * Wading ripples (`0.8`) are suppressed here because `env-passes.compute` drives them once from `poses.water`.
 */
export function forwardCreatureRipple(
  real: RippleSink | null | undefined,
  x: number,
  z: number,
  strength: number,
  cut: boolean,
  simRate: number,
): boolean {
  if (!real || cut || !(simRate <= RIPPLE_MAX_SIM_RATE)) return false;
  if (!(strength > 0 && strength <= DRINKING_RIPPLE_MAX_STRENGTH)) return false;
  if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
  real.ripple(x, z, strength);
  return true;
}

/**
 * Dynamic, zero-rest-alloc `EnvWindow` query bindings for `createCreatures`.
 * Every callback resolves the active window through `getWin()` so compressed/field swaps never read stale windows.
 */
export function createEnvWindowQueries(getWin: () => EnvWindow) {
  return {
    groundHeight: (x: number, z: number) => getWin().terrain.walkable(x, z),
    treeAnchor: (treeId: number, out: T.Vector3) => getWin().vegetation.treeAnchor(treeId, out),
    branchAnchor: (treeId: number, seed: number, out: T.Vector3, outAxisRadius?: T.Vector4, outCenter?: T.Vector3) =>
      getWin().vegetation.branchAnchor(treeId, seed, out, outAxisRadius, outCenter),
    contactSurface: (x: number, z: number, out: ContactSurface) => getWin().terrain.contactSurface(x, z, out),
    puddleDepth: (x: number, z: number) => getWin().terrain.puddleDepth(x, z),
    limbInfo: (treeId: number, seed: number, out: LimbInfo) => getWin().vegetation.limbInfo(treeId, seed, out),
    branchOffset: (treeId: number, seed: number, out: T.Vector3, u?: number, previous?: boolean, tangentDelta?: T.Vector3) =>
      getWin().vegetation.branchOffset(treeId, seed, out, u, previous, tangentDelta),
    trunkAt: (treeId: number, y: number, out: T.Vector4) => getWin().vegetation.trunkAt(treeId, y, out),
    limbNear: (treeId: number, x: number, y: number, z: number, out: T.Vector4) => getWin().vegetation.limbNear(treeId, x, y, z, out),
    barkColor: (treeId: number, out: T.Color) => getWin().vegetation.barkColor(treeId, out),
    waterEdge: (x: number, z: number, out: T.Vector3, into?: T.Vector3) => getWin().terrain.waterEdge(x, z, out, into),
    waterLevelAt(x: number, z: number) {
      const t = getWin().terrain, h = t.height(x, z);
      for (const p of t.pools) if ((p.x - x) ** 2 + (p.z - z) ** 2 < p.r ** 2 && h < p.level) return p.level;
      return h < WATER_LEVEL && t.riverDistance(x, z) <= t.river.width ? WATER_LEVEL : NaN;
    },
  };
}

export interface Wave2ReplayViews {
  readonly loads: SupportLoads;
  readonly poses: KineticSnapshot;
}

export interface Wave2FrameCoupler {
  readonly loads: SupportLoads;
  readonly poses: KineticSnapshot;
  liveBegin(serial: number, loads: SupportLoads): SupportLoads;
  liveUpdate(serial: number, snapshot: KineticSnapshot): KineticSnapshot;
  prepareReplay(serial: number): Wave2ReplayViews;
}

type MutableSupportLoads = { -readonly [K in keyof SupportLoads]: SupportLoads[K] };
type MutablePackedRows = { readonly data: Float32Array; count: number };
type MutableKineticSnapshot = {
  serial: number;
  count: number;
  rows: readonly KineticProxy[];
  wakes: PackedRows;
  water: PackedRows;
  bursts: PackedRows;
};

/**
 * Zero-allocation frame coupler bridging live Phase A/B publications (`collectSupports` / `kinetic.snapshot`) and
 * `replayFrame` / `batchMean` cycles. Replays reuse preallocated views with updated `serial`, retain the last live
 * steady-state `loads` and posed `rows`, and always expose empty (`count = 0`) transient `wakes`/`water`/`bursts`.
 */
export function createWave2FrameCoupler(): Wave2FrameCoupler {
  const emptyLoads = createEmptyLoads();
  const emptyPoses = createEmptyKinetics();
  const replayWakes: MutablePackedRows = { data: emptyPoses.wakes.data, count: 0 };
  const replayWater: MutablePackedRows = { data: emptyPoses.water.data, count: 0 };
  const replayBursts: MutablePackedRows = { data: emptyPoses.bursts.data, count: 0 };

  const replayLoads: MutableSupportLoads = {
    serial: 0,
    count: 0,
    ids: emptyLoads.ids,
    values: emptyLoads.values,
  };
  const replayPoses: MutableKineticSnapshot = {
    serial: 0,
    count: 0,
    rows: emptyPoses.rows,
    wakes: replayWakes,
    water: replayWater,
    bursts: replayBursts,
  };
  const alignedPoses: MutableKineticSnapshot = {
    serial: 0,
    count: 0,
    rows: emptyPoses.rows,
    wakes: emptyPoses.wakes,
    water: emptyPoses.water,
    bursts: emptyPoses.bursts,
  };
  const replayResult: Wave2ReplayViews = {
    loads: replayLoads,
    poses: replayPoses,
  };

  let activeLoads: SupportLoads = replayLoads;
  let activePoses: KineticSnapshot = replayPoses;

  return {
    get loads() { return activeLoads; },
    get poses() { return activePoses; },
    liveBegin(serial: number, loads: SupportLoads): SupportLoads {
      const count = loads.count > 0 ? (loads.count > MAX_ACTORS ? MAX_ACTORS : loads.count) : 0;
      replayLoads.ids = loads.ids;
      replayLoads.values = loads.values;
      replayLoads.count = count;
      if (loads.serial === serial && loads.count === count) {
        activeLoads = loads;
      } else {
        replayLoads.serial = serial;
        activeLoads = replayLoads;
      }
      return activeLoads;
    },
    liveUpdate(serial: number, snapshot: KineticSnapshot): KineticSnapshot {
      const maxRows = snapshot.rows.length;
      const count = snapshot.count > 0 ? (snapshot.count > maxRows ? maxRows : snapshot.count) : 0;
      replayPoses.rows = snapshot.rows;
      replayPoses.count = count;
      if (snapshot.serial === serial && snapshot.count === count) {
        activePoses = snapshot;
      } else {
        alignedPoses.serial = serial;
        alignedPoses.count = count;
        alignedPoses.rows = snapshot.rows;
        alignedPoses.wakes = snapshot.wakes;
        alignedPoses.water = snapshot.water;
        alignedPoses.bursts = snapshot.bursts;
        activePoses = alignedPoses;
      }
      return activePoses;
    },
    prepareReplay(serial: number): Wave2ReplayViews {
      replayLoads.serial = serial;
      replayPoses.serial = serial;
      replayWakes.count = 0;
      replayWater.count = 0;
      replayBursts.count = 0;
      activeLoads = replayLoads;
      activePoses = replayPoses;
      return replayResult;
    },
  };
}

export function createSceneWebGPU(args: Parameters<typeof createScene>, adapter: GPUAdapter | undefined,
  onFailure: (error: unknown, state: RecoveryState) => void, envKind: EnvKind = 'real'): Scene {
  const [container, world, select, opts = {}] = args;
  const owner = new Owner();
  const host = document.createElement('div');
  Object.assign(host.style, { position: 'absolute', inset: '0' });
  container.append(host);
  owner.own({ dispose: () => host.remove() });
  try {
    return build();
  } catch (error) {
    owner.dispose();
    throw error;
  }

  function build(): Scene {
    const flags = sceneFlags();
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', 'Interactive chimpanzee forest. Drag to pan, scroll to zoom, select an individual.');
    Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%', touchAction: 'none' });
    host.append(canvas);
    const scene = new T.Scene(), env = createEnvState();
    const mats = createMaterials(owner);
    // The ledger comes before the environment: the real passes reserve their rows in it as they are created.
    const ledger = createGpuLedger(LEDGER_CAP.high);
    const noise = owner.own(createNoiseTexture(world.seed + 3));
    // The stand-in's generic binding has no decoder for swept wood or proxies; the real passes draw the scene defaults.
    const uniforms = envKind === 'stub' ? createSharedUniforms(noise, noise, STUB_EFFECTS) : createEnvUniforms(noise, noise);
    const field = world.size > 1000 ? createFieldEnv(world, uniforms, owner) : null;
    const start = field && partyFocus(world, opts.focusId);
    const nextOrigin: [number, number] = [0, 0];
    if (start) windowCentre(...start, 0, 0, nextOrigin, 0, world.size / 2);
    const layers = { canopy: true, fruit: true, labels: true, weather: true, social: false, territory: false, perception: false };
    let quality: Quality = 'high', smooth = false;
    // What the real passes read of the view, filled before each begin. The stand-in has a view record of its own.
    const subjects: number[] = [];
    const view: EnvView = { layers, subjects };
    const passes: EnvPasses = owner.own(envKind === 'stub' ? createStubEnvPasses(mats, owner) : createEnvPasses({
      scene, uniforms, world, field, container: host, view, ledger,
      // A field window's bytes are reserved by the swap (createFieldSwap below), before the passes prepare it.
      fieldSwapOwnsWindows: !!field,
      ...createSceneEnvOutputs(),
    }));
    const stub = isStubEnv(passes) ? passes : null;
    const real = stub ? null : passes as MountedEnvironment;

    // --- Memory, timing and the device-side state that exists before the device does.
    let renderer: T.WebGPURenderer | undefined, device: GPUDevice | undefined, caps: GpuCaps | undefined;
    let tap: GpuTap | undefined;
    let post: Post | undefined, timer: FrameTimer = createFrameTimer(null), context: GPUCanvasContext | null = null, clock: NodeClock | undefined;
    // The asset manager is created before the device so the creature layer can ask for its model at once. It reads
    // these two only when its first request is processed, which is after the first presented frame.
    const compression = { bc: false, etc2: false, astc: false };
    const gpuRef = {
      isWebGPURenderer: true,
      hasFeature: (name: string) => renderer?.hasFeature(name) ?? false,
      initTexture: (texture: T.Texture) => { renderer?.initTexture(texture); },
    };
    const assets = owner.own(createDefaultAssets(gpuRef, compression as Compression, ledger));
    const assetPump = createAssetPump(assets);
    /** Whether a reserved row has forecast `object` already: it is another window's, or an asset's. */
    const forecast = (object: object) => { const row = ledger.rowOf(object); return !!row && ledger.rows().has(row.name); };
    /** Bytes a window adds to the device: what it shares with one that is already there, or on its way, is not its own. */
    function windowBytes(w: EnvWindow): number {
      let bytes = 0;
      for (const [object, size] of windowObjects(w)) if (!ledger.resident(object) && !forecast(object)) bytes += size;
      return bytes;
    }
    /** Row `row` has been reserved for `w`: what the device makes for the window's objects is counted in it. */
    const windowRow = new WeakMap<EnvWindow, string>(), trimmed = new WeakMap<object, string>();
    function claimWindow(w: EnvWindow, row: string) {
      if (real) real.claimWindow(w, row);
      else ledger.own(row, 'env', ...windowObjects(w).keys());
      windowRow.set(w, row);
    }
    /**
     * A window that has been on screen for a while: what its row still forecasts for buffers that no material reads
     * (three uploads an attribute only when a shader asks for it) is given back, each buffer once.
     */
    function settleWindow(w: EnvWindow) {
      const row = windowRow.get(w) ?? ledger.rowOf(w.terrain.heightTexture)?.name;
      if (!row) return;
      let bytes = 0;
      eachUnread([w.terrain.group, w.vegetation.group, w.water.mesh], ledger.resident, (buffer, size) => {
        if (trimmed.get(buffer) === row || ledger.rowOf(buffer)?.name !== row) return;
        trimmed.set(buffer, row);
        bytes += size;
      });
      ledger.trim(row, bytes);
    }

    // --- Environment windows.
    function habitat(x: number, z: number): EnvWindow {
      if (field) return runSteps(field.build(x, z));
      const occ = createOccluderTable(), culler = owner.own(createCuller());
      const terrain = createTerrain(world, uniforms, owner, occ, culler);
      const vegetation = createVegetation(world, terrain, uniforms, owner, occ, culler);
      return { owner, terrain, vegetation, water: createWater(terrain, uniforms, owner), occ, culler, origin: [0, 0] };
    }
    function* bindWindow(win: EnvWindow): Generator<void, void, void> {
      if (stub) yield* stub.bind(win, quality, layers.canopy);
      // The real passes give a detached window the materials it is drawn with, so a compile warms those: a step at a
      // time where the environment offers that, so the swap can spread it over frames.
      else {
        const steps = (real as MountedEnvironment & { prepareSteps?: (w: EnvWindow) => Generator<void, void, void> }).prepareSteps;
        if (steps) yield* steps.call(real, win);
        else real!.prepare(win);
      }
    }
    /** The stand-in's windows hang from the scene. The real passes parent a window themselves when it is mounted. */
    function show(win: EnvWindow) { if (stub) scene.add(win.terrain.group, win.vegetation.group, win.water.mesh); }
    let win = habitat(...nextOrigin), epoch = 1;
    runSteps(bindWindow(win));
    // The one habitat of a compressed map is reserved here, before anything else is; a field map's first window is
    // adopted by the swap below. Nothing can be shown in its place: without it the scene falls back to WebGL2. The
    // real passes have reserved theirs already, when they prepared it (env:win:1 and its foliage): not a second time.
    if (!field && stub) {
      if (!ledger.reserve('habitat', windowBytes(win), 'env')) throw new Error('The habitat does not fit in GPU memory');
      claimWindow(win, 'habitat');
    }
    show(win);
    passes.mount(win, epoch);
    if (stub) { scene.fog = stub.fog; scene.add(...stub.objects); }

    const envQueries = createEnvWindowQueries(() => win);
    const groundHeight = envQueries.groundHeight;
    const creatures = owner.own(createCreatures({
      scene, world, container: host, assets,
      ...envQueries,
      // Drinking lips ring the water when real passes are active; wading (0.8) is driven once via poses.water in env-passes.
      ripple: (x, z, strength) => { forwardCreatureRipple(real, x, z, strength, envFrame.cut, envFrame.simRate); },
    }));
    const actors = scene.getObjectByName('creatures')!;
    // ?actors=0: the frame without the creature layer, so its GPU cost reads as a difference.
    actors.visible = actorsEnabled(flags);
    // The creature layer's rows, and last frame's copy of them for motion.
    const look = creatures.gpu;
    if (!look) throw new Error('The creature layer does not expose its rows');
    const bones = look.rows;
    const data = bones.image.data as unknown as Float32Array;
    const oldData = new Float32Array(data.length);
    const previous = owner.own(new T.DataTexture(oldData, bones.image.width, bones.image.height, T.RGBAFormat, T.FloatType));
    ledger.reserve('bone-rows', data.byteLength, 'char');
    ledger.reserve('bone-rows-previous', oldData.byteLength, 'char');
    ledger.own('bone-rows', 'char', bones);
    ledger.own('bone-rows-previous', 'char', previous);
    // One set of body materials per tier; Smooth's is built the first time that tier is drawn.
    // Actors are excluded from the opaque GTAO prepass and carry per-pixel baked cavity/fur AO in regB.w;
    // skip wasted background-depth GTAO reads and use fast 2-tap IGN PCF + L1/L0 SH.
    const chimpLight: LightBridge = real ? {
      ...passes.light,
      occlusion: () => vec4(0.5, 0.5, 1, 1),
      keyVisibility: (p, n) => real.keyVisibilityFast(p, n),
      irradiance: (p, d) => real.irradianceChimp(p, d),
    } : passes.light;
    const chimpSets: { high: ChimpMaterials | null; smooth: ChimpMaterials | null } = { high: null, smooth: null };
    const chimpSet = () => chimpSets[smooth ? 'smooth' : 'high'] ??= owner.own(createChimpMaterials(bones, previous, chimpLight, look.look, look.xray, smooth));
    const packer = createBodyPacker(
      (id, _bytes, { buffer, index, replaced }) => reservePackedBodyBuffers(ledger, trimmed, id, buffer, index, replaced),
      id => ledger.release(`chimp-mesh:${id}`),
    );
    // Everything else the layer draws: props, nests, remains, colobus and the overlays. The key light's shadow camera
    // draws layer 1, the stand-in's and the real passes' alike.
    const aux = createAuxActors(actors, passes.light, 1, (bytes, objects) => {
      const ok = ledger.reserve('actors-aux', bytes, 'char');
      // Also by their arrays: an instanced mesh's matrices reach the device in a buffer three wraps around them.
      if (ok) for (const object of objects) ledger.own('actors-aux', 'char', object, (object as { array?: object }).array);
      return ok;
    });
    // The UI's picture of one animal (webgpu-portrait.ts): the layer's portrait instance with a still of the body, lit
    // for a view of its own. Both exist from the first request on.
    let portrait: GpuPortrait | null = null, still: T.NodeMaterial | null = null;
    function bindPortrait(mesh: T.Mesh): boolean {
      still ??= owner.own(createChimpStill(bones, portraitLight(passes.light), look!.look));
      if (mesh.material !== still) mesh.material = still;
      return packer.bind(mesh);
    }
    /**
     * After the creature layer's update, every frame: its meshes get this renderer's materials. Finer levels and the
     * close-up model arrive later, and the shells move to a finer level's buffers when one does.
     */
    function bindActors() {
      const set = chimpSet();
      for (const node of actors.children) {
        const name = node.name;
        const material = name.startsWith('chimps-lod') ? set.body : name.startsWith('chimps-shells') ? set.shell : name === 'chimps-shadow' ? set.shadow
          : name === 'chimps-xray' ? set.xrayFill : name === 'chimps-xray-outline' ? set.xrayLine : null;
        if (!material) continue;
        const mesh = node as T.InstancedMesh;
        if (mesh.material !== material) {
          mesh.material = material;
          // The caster proxy is drawn into the shadow map only.
          if (material === set.shadow) mesh.layers.set(1);
        }
        // A body whose buffer the ledger refuses is not drawn; the creature layer sets the count again next frame.
        if (!packer.bind(mesh)) mesh.count = 0;
      }
      aux.bind();
    }
    const position = (id: number, out: T.Vector3) => {
      if (creatures.getPosition(id, out)) return true;
      const chimp = world.chimps.find(c => c.id === id);
      if (!chimp) return false;
      const [x, y, z] = chimp.position;
      out.set(x, groundHeight(x, z) + Math.max(y, 0), z);
      return true;
    };
    // What the real passes ask of the creature layer: where an animal is drawn, and the act its body is in.
    view.feed = {
      getPosition: position,
      drawnAct: (id, out) => creatures.drawnAct?.(id, out) ?? false,
      keptProxies: () => creatures.keptProxies?.(),
    };
    const rig = owner.own(createCameraRig(canvas, world, groundHeight, position, win.vegetation.lobes,
      win.vegetation.trunkList, { mapSize: world.size, keptProxies: () => creatures.keptProxies?.() }));
    if (field) rig.setObstacles(win.vegetation.lobes, win.vegetation.trunkList, ...win.origin);
    if (start) {
      rig.panTo(...start);
      rig.setZoomNow(FIELD_START_ZOOM);
      if (opts.view === 'close' && opts.focusId !== undefined) {
        rig.setView('close', opts.focusId);
        rig.setOrbit(FIELD_START_ORBIT, FIELD_START_PITCH, null, true);
      }
    }
    const center = new T.Vector3();
    const footprint: CameraFootprint = { pts: new Float32Array(8), fx: 0, fz: 0, followId: -1, version: 0 };
    const insets = { left: 0, right: 0, top: 0, bottom: 0 };
    let selected: number | null = opts.focusId ?? null, cut = true, disposed = false;
    let width = 1, height = 1, sizes = outputSizes(1, 1, 1, 1), sizeDirty = true;
    const debug = { autoQuality: false, frameCap: true };
    // The HUD writes this switch directly, even while the device request is pending.
    const handle = { scene, rig, debug };
    Object.assign(canvas, { __env: handle });
    function recover(error: unknown) {
      if (disposed) return;
      const { x, z } = rig.target;
      const state: RecoveryState = {
        followId: rig.followId, selectedId: selected, mode: rig.mode, x, z,
        layers: { ...layers }, smooth, quality, frameCap: debug.frameCap,
        autoQuality: debug.autoQuality, insets: { ...insets },
      };
      // controls.object is the mode's own camera even mid-blend, so it holds the settled framing.
      const cam = rig.controls.object;
      if (rig.mode === 'rts' && 'isOrthographicCamera' in cam && cam.isOrthographicCamera && Number.isFinite(cam.zoom) && cam.zoom > 0) {
        state.rtsZoom = cam.zoom;
      }
      if (rig.mode === 'close') {
        const dx = cam.position.x - rig.target.x, dy = cam.position.y - rig.target.y, dz = cam.position.z - rig.target.z;
        const distance = Math.hypot(dx, dy, dz);
        // setOrbit takes azimuth as atan2(offset.z, offset.x), not the rig's internal atan2(x, z).
        if (distance > 1e-4) state.orbit = { distance, elevation: Math.asin(T.MathUtils.clamp(dy / distance, -1, 1)), azimuth: Math.atan2(dz, dx) };
      }
      onFailure(error, state);
    }
    const diagnostics = { drawCalls: 0, triangles: 0, points: 0, fps: 0 };

    // --- Scene targets: one slot at the internal size. The post chain reads the three textures from the device.
    const sceneRT = owner.own(new T.RenderTarget(1, 1, { count: 2, type: T.HalfFloatType, depthBuffer: true, stencilBuffer: false, samples: 0, generateMipmaps: false }));
    sceneRT.depthTexture = new T.DepthTexture(1, 1, T.FloatType);
    sceneRT.textures[0].name = 'output'; sceneRT.textures[1].name = 'motionDepth';
    ledger.own('scene', 'core', sceneRT.textures[0], sceneRT.textures[1], sceneRT.depthTexture);
    const sceneMRT = createSceneMRT();
    const targets: EnvTargets = { output: sceneRT.textures[0], motionDepth: sceneRT.textures[1], depth: sceneRT.depthTexture, hiZ: [] };
    const disabledPrepassTargets: EnvTargets = { output: sceneRT.textures[0], motionDepth: sceneRT.textures[0], depth: sceneRT.depthTexture, hiZ: [] };
    const inputs = { color: null as unknown as GPUTexture, motion: null as unknown as GPUTexture, depth: null as unknown as GPUTexture };
    let sceneW = 0, sceneH = 0, sceneHeld = false, shadowSize = 0;

    function resize() {
      width = Math.max(1, host.clientWidth);
      height = Math.max(1, host.clientHeight);
      sizes = outputSizes(width, height, devicePixelRatio, smooth ? GPU_SMOOTH_RATIO : GPU_INTERNAL_RATIO[quality]);
      rig.resize(width, height);
      sizeDirty = cut = true;
    }
    /** The side of the stand-in's shadow map for the tier and the view. */
    const shadowWanted = (perspective: boolean) => (perspective && quality === 'high' && !smooth ? (env.sunDir.y < 0.2 ? 1280 : 2048) : 1024);
    /**
     * Everything sized for the old picture leaves the GPU: the scene slot, the post chain's targets, and the
     * stand-in's shadow map when the tier wants a smaller one (the map is then drawn again at its new size).
     */
    function vacateTargets() {
      if (!sceneHeld) { sceneRT.dispose(); ledger.release('scene'); sceneHeld = true; sceneW = sceneH = 0; }
      post!.vacate();
      if (stub && shadowSize > shadowWanted((rig.camera as T.PerspectiveCamera).isPerspectiveCamera === true)) {
        (scene.getObjectByName('key-light') as T.DirectionalLight | undefined)?.shadow.map?.dispose();
        ledger.release(SHADOW_ROW.name);
        shadowSize = 0;
      }
    }
    /**
     * Brings the targets to the current sizes. False: what they replace is still counted, draw again next frame.
     * Throws when the picture does not fit with nothing left to wait for; the scene then falls back to WebGL2.
     */
    function applySize(): boolean {
      // First, whatever is asked: a window being prepared goes, and while its warm-up is still compiling against
      // these targets and under this cap (webgpu-field.ts) nothing here changes. The sizes stay dirty, and what is
      // applied when the compile has settled is what is asked then.
      if (!settleSwap(swap)) return false;
      const { internalW: w, internalH: h, nativeW, nativeH } = sizes, tier = smooth ? 'Smooth' : quality;
      const cap = smooth ? LEDGER_CAP.smooth : LEDGER_CAP.high, down = cap < ledger.capBytes;
      if (down) {
        // The last submitted High frame keeps its own cap until its targets
        // have retired. No Smooth allocation or draw may precede that fence.
        vacateTargets();
        real?.retireHigh();
        if (ledger.pending() > 0) return false;
      }
      ledger.setCap(cap);
      // The environment goes first: on the way down what it held for the higher tier leaves before anything is sized.
      const envReady = real ? real.setTier(smooth) : stub?.setTier?.(smooth) ?? true;
      if (w !== sceneW || h !== sceneH || sceneHeld) {
        if (ledger.used() + w * h * 20 > cap || !ledger.reserve('scene', w * h * 20, 'core')) {
          // The new slot does not fit beside what is there: the old picture's targets go, and the frames that drew
          // into them have to finish.
          vacateTargets();
          if (ledger.pending() > 0) return false;
          if (!ledger.reserve('scene', w * h * 20, 'core')) throw new Error(`The ${tier} picture does not fit in GPU memory: its scene targets were refused`);
        }
        sceneRT.setSize(w, h);
        syncSceneDepthTargetSize(sceneRT, w, h);
        sceneW = w; sceneH = h; sceneHeld = false;
      }
      const sized = post!.resize(w, h, nativeW, nativeH, !smooth && quality === 'high');
      if (sized === 'refused') throw new Error(`The ${tier} picture does not fit in GPU memory: its history was refused`);
      if (!envReady && ledger.pending() === 0) throw new Error(`The ${tier} environment does not fit in GPU memory`);
      if (sized !== 'ok' || !envReady) return false;
      renderer!.setSize(nativeW, nativeH, false);
      sizeDirty = false;
      return true;
    }
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    owner.own({ dispose: () => observer.disconnect() });
    resize();
    let downX = 0, downY = 0;
    canvas.addEventListener('pointerdown', e => { downX = e.clientX; downY = e.clientY; });
    canvas.addEventListener('pointerup', e => {
      if (e.button !== 0 || Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return;
      const { offsetX: x, offsetY: y } = e;
      let id = creatures.labelAt?.(x, y) ?? -1;
      if (id < 0) id = creatures.nearestAt?.(x, y, rig.camera, 28, -1) ?? -1;
      if (id >= 0) { select(id); rig.follow(id); }
    });
    function updateFootprint() {
      const camera = rig.camera, t = rig.target, hf = rig.frameHeight();
      footprint.fx = t.x; footprint.fz = t.z; footprint.followId = rig.followId ?? -1;
      cameraFootprint(camera, -1 + 2 * insets.left / width, 1 - 2 * insets.right / width, -1 + 2 * insets.bottom / height,
        1 - 2 * insets.top / height, groundHeight(t.x, t.z), rig.mode === 'rts' ? world.size * 2 : T.MathUtils.clamp(4 * hf, 30, 150), footprint.pts);
      footprint.version++;
    }

    // --- Field window swap: a few milliseconds a frame, committed on one frame.
    // Two windows do not fit under the cap (Smooth on a field map): the one on screen leaves the GPU first. From then
    // until the next one is committed the frame is held, so the last picture stays up and nothing else is created.
    let windowOff = false;
    function disposeWindow(w: EnvWindow) {
      field!.dispose(w);
      // r186 ties node attributes to the first render object of a geometry.
      // The kit keeps that geometry, but each window owns new instance streams.
      // Release only those streams, including three's private colour wrappers.
      const cache = (renderer as Internals | undefined)?._attributes;
      if (!cache || !tap) return;
      for (const root of [w.terrain.group, w.vegetation.group]) root.traverse(o => {
        if (!(o instanceof T.InstancedMesh)) return;
        for (const a of [o.instanceMatrix, o.instanceColor]) {
          const stream = a && tap!.instanceAttribute(a.array);
          if (stream) cache.delete(stream);
        }
      });
    }
    function leave(w: EnvWindow) {
      for (const root of [w.terrain.group, w.vegetation.group, w.water.mesh]) root.removeFromParent();
      disposeWindow(w);
    }
    function vacateWindow() {
      arrival.cancel();
      leave(win);
      windowOff = true;
    }
    // A committed window's first frames. The warm-up compiles what the camera's pass draws. Everything else three
    // makes the first time it draws an object was left to the frame the window was committed on: the shadow pass's
    // programs (three skips shadow maps while it compiles) and their pipelines, bind groups, vertex buffers. That
    // frame took 19 to 25 ms on the main thread at High, and two frames later the page stood still for another 30 ms
    // inside writeBuffer, until the GPU process had compiled the 33 pipelines the first frame had asked for at once.
    // A committed window is now drawn in parts first, over ARRIVAL.frames frames that are not shown: the last picture
    // stays up, as it does while a window is away. An object waits on no layer, where no camera draws it. The first
    // of those frames draws none of the window: it has the commit to pay for, and the first time the environment
    // begins a frame with it. Each one after lets the next share in, and begins once the GPU has finished the frame
    // before, so the page never waits on the GPU process. The first frame that is shown draws nothing for the first
    // time. It also carries the cut: until it has gone out the post chain's history is the old window's, and no
    // batch or burst may replay the state (webgpu-field.ts, createArrival).
    const arrival = createArrival<T.Object3D>(ARRIVAL.frames);
    const casters = new Set<T.Object3D>();
    function arrive(w: EnvWindow) {
      arrival.cancel();
      const objects: T.Object3D[] = [], seen = new Set<T.Material>();
      casters.clear();
      for (const root of [w.terrain.group, w.vegetation.group, w.water.mesh]) root.traverse(o => {
        const m = o as T.Mesh;
        if ((!m.isMesh && !(o as T.Line).isLine && !(o as T.Points).isPoints) || o.layers.mask === 0) return;
        // The shadow pass builds one program for each material its casters come with.
        const material = Array.isArray(m.material) ? m.material[0] : m.material;
        if (o.castShadow && !!material && !seen.has(material)) { seen.add(material); casters.add(o); }
        objects.push(o);
      });
      arrival.start(objects, o => (casters.has(o) ? ARRIVAL.caster : 1));
      casters.clear();
    }
    // The scene's rule for where a focus wants its window (scene-state.ts), on this map.
    const wantsOrigin = (origin: readonly [number, number], x: number, z: number, out: [number, number]) => nextWindowOrigin(origin, x, z, world.size / 2, out);
    /**
     * The camera's intent for this frame, before the swap is stepped (steerSwap). A window is bound with the tier's
     * settings (the stand-in binds it to the quality, under Smooth too), so one that was being prepared for another
     * tier or another quality starts over.
     */
    function steer() { steerSwap(swap!, win.origin, windowOff, rig.target.x, rig.target.z, wantsOrigin, bindingTier(smooth, quality)); }
    const warmedMaterials = new WeakMap<object, boolean>();
    const swap = field ? createFieldSwap<EnvWindow>(
      (x, z) => field.build(x, z), bindWindow,
      // Compiles only newly created or tier-invalidated forward materials one leaf per macrotask while detached,
      // skipping pooled materials already compiled for the active tier.
      (next, cancelled) => {
        const tier = smooth;
        const targets = collectWarmTargets<T.Object3D>([next.terrain.group, next.vegetation.group, next.water.mesh]).filter(leaf => {
          const mat = (leaf as { material?: unknown }).material;
          const m = Array.isArray(mat) ? mat[0] : mat;
          return !m || warmedMaterials.get(m as object) !== tier;
        });
        return warmRoots(
          targets,
          async leaf => {
            await renderer!.compileAsync(leaf, rig.camera, scene);
            const mat = (leaf as { material?: unknown }).material;
            const m = Array.isArray(mat) ? mat[0] : mat;
            if (m) warmedMaterials.set(m as object, tier);
          },
          cancelled,
          () => new Promise<void>(resolve => { setTimeout(resolve, 4); }),
        );
      },
      ledger, { bytes: real ? w => real.windowGpuBytes(w) : windowBytes, claimed: claimWindow,
        discard: disposeWindow, vacate: vacateWindow, compileHeadroom: real ? 2_500_000 : 0 }) : null;
    swap?.adopt(win);
    function commitWindow(next: EnvWindow) {
      const old = win;
      arrive(next);
      show(next);
      win = next;
      shownAt = serial; settled = 0;
      // Mounted before the old window is disposed: the real passes still reset its dynamics, take its roots off
      // their group and release what they reserved for it.
      passes.mount(win, ++epoch);
      if (!windowOff) leave(old);
      windowOff = false;
      rig.setObstacles(win.vegetation.lobes, win.vegetation.trunkList, ...win.origin);
      cut = true;
    }

    // --- Per-frame records, all reused.
    const envFrame = createEnvFrame(win, env, rig.camera);
    const coupler = createWave2FrameCoupler();
    const creatureFrame: CreatureFrame = {
      dt: 0, elapsed: 0, selectedId: null, simRate: 0, playbackRate: 0, subTick: 0, camera: rig.camera, daylight: 1, rain: 0, highlightTroopId: null,
      layers: { labels: true, social: false, perception: false }, closeView: false, quality: 'high', shadowUpdate: true, aspect: 1, heroHint: -1,
      epoch: 1, serial: 0, cut: true, focusX: 0, focusZ: 0,
    };
    const solar = { alt: 0, az: 0 }, listener = { x: 0, y: 0, z: 0, yaw: 0, zoom01: 0, view: rig.mode }, listenDir = new T.Vector3();
    const savedProjection = new T.Matrix4(), savedInverse = new T.Matrix4();
    const historyKey: HistoryKey = { mode: '', window: win, width: 0, height: 0, nativeWidth: 0, nativeHeight: 0, generation: 0 };
    const nextKey: HistoryKey = { mode: '', window: win, width: 0, height: 0, nativeWidth: 0, nativeHeight: 0, generation: 0 };
    let hasKey = false, generation = 0;
    const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
    // Image gates: ?exposure=fixed develops every frame at the environment's exposure alone (metered gain exactly 1),
    // ?tonemap=neutral with the WebGL2 renderer's curve, ?grain=0 without grain, and ?jitter=0 holds the sub-pixel
    // jitter on its first phase, so a scene that stands still is drawn the same way every frame.
    const fixedExposure = flags.get('exposure') === 'fixed', tonemap = flags.get('tonemap') === 'neutral' ? 'neutral' : 'agx';
    const grain = flags.get('grain') !== '0', jitter = flags.get('jitter') !== '0';
    const pace = createPace(), lastEye = new T.Vector3(), lastRotation = new T.Quaternion();
    let last = performance.now(), first = true, replay = false, lastCamera = rig.camera;
    let serial = 0, phase = 0, steady = 0, far = false, fence = false, retired = -1, frameEma = 1 / 60;
    // The serial the window on screen was first shown at, and how many of SETTLE_AFTER's checks it has had.
    let shownAt = 0, settled = 0;
    // Probes: the picture's pass drawn with every frame, so its GPU time reads as a difference of two batches.
    const probe = { portrait: false };

    // GPU times as they come back, for the HUD and the probes: the last 240 frames, their scopes and the CPU's side.
    const SCOPES = TIMER_SCOPES.length, POST = POST_SCOPES.map(name => TIMER_SCOPES.indexOf(name));
    const drained = createTimerFrames(FRAME_TIMER_RING), times = createTimerFrames(FRAME_TIMER_RING), timeCpu = new Float64Array(FRAME_TIMER_RING);
    let timeHead = 0, timeCount = 0;
    // What the scheduler knew when it handed a serial over, kept until that serial's GPU time comes back: the tier,
    // the kind of frame, and how long the CPU took from the first command of steps 2 to 5 to the last submission.
    const SENT = 256, sentSerial = new Float64Array(SENT).fill(-1), sentTier = new Uint8Array(SENT), sentKind = new Uint8Array(SENT), sentCpu = new Float64Array(SENT);
    const TIERS = ['high', 'medium', 'low', 'smooth'] as const;
    // A batch is one range over many frames: the start of its first frame to the end of its last.
    let batchFirst = -1, batchLast = -1, batchStart = NaN, batchEnd = NaN;
    // The probe's record: every frame that comes back while it is open, by serial. The HUD's ring forgets after 240.
    const log = createGpuLog({
      get status() { return timer.status; },
      collect: collectTimes,
      fence: () => (device ? device.queue.onSubmittedWorkDone() : Promise.resolve()),
    });
    const lostSerials = new Uint32Array(64);
    function collectTimes() {
      const n = timer.drain(drained);
      for (let i = 0; i < n; i++) {
        const id = drained.serial[i], at = id % SENT, known = sentSerial[at] === id, kind = known ? sentKind[at] : PACED;
        if (kind === BATCH) {
          if (id === batchFirst) batchStart = drained.start[i];
          if (id === batchLast) batchEnd = drained.end[i];
          continue;
        }
        const w = (timeHead + timeCount) % FRAME_TIMER_RING, cpu = known ? sentCpu[at] : NaN;
        if (timeCount < FRAME_TIMER_RING) timeCount++; else timeHead = (timeHead + 1) % FRAME_TIMER_RING;
        times.serial[w] = id; times.ms[w] = drained.ms[i]; times.busy[w] = drained.busy[i]; timeCpu[w] = cpu;
        for (let j = 0; j < SCOPES; j++) times.scopes[w * SCOPES + j] = drained.scopes[i * SCOPES + j];
        log.frame(id, drained.ms[i], drained.busy[i], cpu, drained.scopes, i * SCOPES);
      }
      // What the timer dropped, by serial: a record counts a loss only if the frame is its own.
      for (let lost = timer.drainDropped(lostSerials), i = 0; i < lost; i++) log.lost(lostSerials[i]);
    }
    /**
     * Median and nearest-rank p95 of the frames resolved since `since` (a serial): the whole frame (first pass to
     * present), the part of it the GPU spent in passes, the gap that is left, the CPU's time to encode and submit it,
     * the post chain (the sum of its scopes, frame by frame) and each scope. Allocates: for probes.
     */
    function gpuTimes(since = 0) {
      collectTimes();
      const frame: number[] = [], busy: number[] = [], gap: number[] = [], cpu: number[] = [], post: number[] = [], scopes = TIMER_SCOPES.map(() => [] as number[]);
      for (let i = 0; i < timeCount; i++) {
        const r = (timeHead + i) % FRAME_TIMER_RING;
        if (times.serial[r] < since) continue;
        frame.push(times.ms[r]); busy.push(times.busy[r]); gap.push(times.ms[r] - times.busy[r]);
        if (!Number.isNaN(timeCpu[r])) cpu.push(timeCpu[r]);
        let chain = 0;
        for (let j = 0; j < SCOPES; j++) {
          const v = times.scopes[r * SCOPES + j];
          if (Number.isNaN(v)) continue;
          scopes[j].push(v);
          if (POST.includes(j)) chain += v;
        }
        post.push(chain);
      }
      const stat = (a: number[]) => { const f = Float64Array.from(a); return { n: a.length, p50: percentile(f, a.length, 0.5), p95: percentile(f, a.length, 0.95) }; };
      return { status: timer.status, dropped: timer.dropped, frame: stat(frame), busy: stat(busy), gap: stat(gap), cpu: stat(cpu), post: stat(post),
        scopes: Object.fromEntries(TIMER_SCOPES.map((name, j) => [name, stat(scopes[j])])) };
    }
    /**
     * Probe: keeps every timed frame handed over between start() and stop(), by serial, with its tier and kind
     * (frame-timer.ts, createGpuLog). The record closes at the serial the first stop() is called on. stop() then
     * waits for the frames still on the GPU; a frame handed over during that wait is no part of the record, and
     * calling stop() again returns the same result. A frame is counted, timed or dropped in the record whose serial
     * it is, per kind, and what had not come back when the wait ran out is listed as `unresolved`.
     */
    const gpuLog = {
      start() { collectTimes(); log.start(serial + 1); },
      stop: () => log.stop(serial),
    };

    /** The GPU textures behind the scene slot. three creates them on first use and again after a resize. */
    function sceneTextures(): boolean {
      const backend = renderer!.backend as unknown as GpuBackend;
      const color = backend.get(sceneRT.textures[0]).texture, motion = backend.get(sceneRT.textures[1]).texture, depth = backend.get(sceneRT.depthTexture!).texture;
      if (!color || !motion || !depth) return false;
      inputs.color = color; inputs.motion = motion; inputs.depth = depth;
      return true;
    }
    // One submission a frame. three draws a light's shadow map when it reaches the first surface that light falls
    // on, early in the scene's encoding, and submits it there: the GPU ran the map (1.2 ms at High) and then had
    // nothing until the CPU had encoded the rest of the scene, 2.1 ms idle inside every frame's range at High and
    // 1.1 ms at Smooth. From the start of the scene's render to the end of the post chain, what three and the chain
    // hand to the queue is kept, in order, and goes to the GPU together: shadow maps, the scene, the post chain.
    // Nothing a kept pass reads is written again before it is submitted: three keeps the uniforms of every render
    // target apart (the bind groups it shares are per render context), and the rest is uploaded once a frame.
    const gathered: GPUCommandBuffer[] = [];
    let gathering = false, submitNow: ((buffers: Iterable<GPUCommandBuffer>) => void) | null = null;
    function submitFrame() {
      gathering = false;
      if (gathered.length === 0) return;
      try { submitNow!(gathered); } finally { gathered.length = 0; }
    }
    /** The serial three's passes are stamped for, or -1 outside a timed frame. */
    let timing = -1;
    /** Advance once, before begin/compute consume this serial's unjittered pair. */
    function beginFrame(reset: boolean, activeLoads: SupportLoads = coupler.loads) {
      const camera = envFrame.camera;
      // three switches a camera to the device's clip space on first use, which would discard the jitter below.
      const c = camera as T.Camera & { _reversedDepth?: boolean };
      if (c.coordinateSystem !== T.WebGPUCoordinateSystem || c._reversedDepth !== true) {
        c.coordinateSystem = T.WebGPUCoordinateSystem; c._reversedDepth = true;
        (camera as T.PerspectiveCamera).updateProjectionMatrix();
      }
      setMotionCamera(camera, reset);
      envFrame.prevVP.copy(motionMatrices.previous); envFrame.currVP.copy(motionMatrices.current);
      passes.begin(envFrame, activeLoads);
    }
    /**
     * Steps 3 to 5 for the state as it stands: shadows, the scene, and unless the frame is not `shown`, the post chain.
     * True when the post chain's passes went to the GPU: the frame reached the canvas.
     */
    function draw(reset: boolean, shown = true): boolean {
      const gpu = renderer!, camera = rig.camera, perspective = (camera as T.PerspectiveCamera).isPerspectiveCamera === true;
      // Sub-pixel jitter for this frame only; both projection matrices are unconditionally restored on throw.
      const posted = withJitteredProjection(camera, perspective, phase, sceneW, sceneH, savedProjection, savedInverse, () => {
        const p = post!.params;
        p.invProjection.copy(camera.projectionMatrixInverse);
        p.phase = phase; p.reset = reset;
        // One serial advances the node clock once; three's own animation loop is stopped.
        clock!.update();
        // Keep the entire frame (shadows + lighting + forward scene + post chain) in one queue submission
        // so the GPU never sits idle waiting for CPU scene encoding between passes.
        gathering = submitNow !== null;
        try {
          passes.shadows(gpu, envFrame, drawCasters);
          // Sky PMREM refreshes in a single CubeUV pass with one output, and E2 prepass/GTAO binds its own 2-slot
          // prepassMRT before detaching RT/MRT for compute. Restore the scene target and forward MRT unconditionally.
          const lightingTargets = hasValidPrepassTargets(targets, sceneRT, sceneW, sceneH, sceneHeld) ? targets : disabledPrepassTargets;
          gpu.setRenderTarget(sceneRT);
          gpu.setMRT(null);
          try { passes.lighting(gpu, envFrame, lightingTargets); } finally { gpu.setRenderTarget(sceneRT); gpu.setMRT(sceneMRT); }
          // Clear depth on High perspective forward until prepass-vs-forward vertex invariance is proved
          // (reusing prepass depth caused reversed-Z self-rejection patches on terrain). Keep GTAO prepass
          // and `withForwardDepthReuse` intact so the forward draw stays clean.
          withForwardDepthReuse(gpu, false, () => gpu.render(scene, camera));
          passes.afterOpaque(gpu, envFrame, targets);
          camera.projectionMatrix.copy(savedProjection); camera.projectionMatrixInverse.copy(savedInverse);
          if (shown && sceneTextures()) { post!.render(inputs, context!.getCurrentTexture().createView(), serial); return true; }
          return false;
        } finally { submitFrame(); }
      });
      // The probe's extra picture is no part of the frame: it goes unstamped and shows in a batch's total.
      if (probe.portrait) { const held = timing; timing = -1; portrait?.redraw(); timing = held; }
      if (jitter) phase = (phase + 1) % JITTER_PHASES;
      return posted;
    }
    /**
     * Steps 2 to 5 for the frame record as it stands, as serial `serial`: the environment's compute, shadows, the
     * scene and the post chain, timed as one range unless `timed` is false. A frame that is not `shown` stops short
     * of the post chain: the canvas keeps its picture. True when the frame reached the canvas.
     */
    function present(reset: boolean, kind: number, timed = true, shown = true): boolean {
      const at = serial % SENT, started = performance.now();
      sentSerial[at] = serial; sentKind[at] = kind; sentTier[at] = smooth ? 3 : quality === 'high' ? 0 : quality === 'medium' ? 1 : 2;
      if (timed) { timer.begin(serial); timing = serial; if (kind !== BATCH && timer.supported) log.opened(serial, FRAME_KINDS[kind], TIERS[sentTier[at]]); }
      let posted = false;
      try {
        // 2 Before draw.
        passes.compute(renderer!, envFrame, coupler.poses);
        // 3 to 5: shadows, lighting, resolve.
        posted = draw(reset, shown);
      } finally { timing = -1; }
      if (timed) timer.end(serial);
      ledger.submit(serial);
      passes.finish(serial);
      sentCpu[at] = performance.now() - started;
      return posted;
    }
    /**
     * A frame of a batch or a burst: the world and the camera as the last frame of the app's loop left them, and
     * everything a frame does on the GPU done again under a serial of its own. The environment begins and computes,
     * the row textures are uploaded, the node clock, the jitter and the history advance.
     */
    function replayFrame(kind: number, timed: boolean) {
      const f = envFrame, p = post!.params;
      f.serial = ++serial; f.dt = REPLAY_DT; f.elapsed += REPLAY_DT; f.cut = false; f.resetHistory = false;
      coupler.prepareReplay(serial);
      beginFrame(false, coupler.loads);
      oldData.set(data);
      previous.needsUpdate = true; bones.needsUpdate = true;
      p.dt = REPLAY_DT; p.time = f.elapsed;
      if (p.exposureMode === EXPOSURE_MODE.cut) p.exposureMode = EXPOSURE_MODE.adapt;
      present(false, kind, timed);
    }
    // E2 shadow caster callback: env-passes drives reversed-depth cascade clears/loads and static vs dynamic filtering;
    // drawCasters supplies scene-side layer 0/1 caster filtering without ever clearing restored C1 static depth.
    const drawCasters = createSceneCasterDrawer(scene, () => renderer as unknown as ShadowCasterRenderer | undefined);

    function update(frame: RenderFrame) {
      selected = frame.selectedId;
      // While the device request is pending, keep stepping the camera so pans, zooms and orbits made during loading
      // settle into real framing that a WebGL2 fallback can carry over.
      if (!renderer && !disposed) rig.update(Math.min(0.1, frame.dt || 1 / 60), frame.elapsed, selected, frame.simRate);
      if (!renderer || !post || disposed || replay) return;
      const now = performance.now(), elapsed = now - last;
      last = now;
      observeInterval(pace, elapsed);
      // A frame the GPU has finished frees the memory released before it.
      if (ledger.pending() > 0 && !fence) {
        fence = true;
        const at = serial;
        void device!.queue.onSubmittedWorkDone().then(() => { fence = false; retired = at; ledger.retire(at); }, () => { fence = false; });
      }
      if (!shouldRender(pace, now, debug.frameCap, smooth)) return;
      // An arriving window's frame waits for the GPU to finish the one before it.
      if (arrival.busy) return;
      const dt = Math.min(0.1, frame.dt || elapsed / 1000);
      // The window on screen has left to make room for the next (vacateWindow). Until one is in nothing is drawn,
      // sized or created for anything else. The camera goes on (the rig reads nothing from the GPU), and the swap
      // follows it: a focus that has gone elsewhere gets the window it wants now, not the one it left for.
      const vacant = windowOff;
      if (vacant) {
        rig.update(dt, frame.elapsed, selected, frame.simRate);
        steer();
        const next = swap!.step(smooth ? FIELD_SWAP_BUDGET_MS.smooth : FIELD_SWAP_BUDGET_MS.high);
        if (!next) return;
        commitWindow(next);
      }
      if (sizeDirty && !applySize()) return;

      // 1 Begin.
      assetPump.begin();
      readEnvironment(world, env, dt, frame.elapsed, first);
      if (!vacant) rig.update(dt, frame.elapsed, selected, frame.simRate);
      const camera = rig.camera, perspective = (camera as T.PerspectiveCamera).isPerspectiveCamera === true;
      const t = rig.target;
      let swapping = false;
      if (swap) {
        steer();
        swapping = swap.pending;
        const next = swap.step(smooth ? FIELD_SWAP_BUDGET_MS.smooth : FIELD_SWAP_BUDGET_MS.high);
        if (next) commitWindow(next);
        if (windowOff) return;
      }
      // Match the main renderer's mid-morning light during fast-forward: the sun, and with it everything the sky and
      // the exposure are worked out from, or they would follow the clock through day and night several times a second.
      steady += (T.MathUtils.smoothstep(frame.simRate / 3600, 6, 20) - steady) * (1 - Math.exp(-1.5 * dt));
      if (steady > 0.001) {
        solarPosition(10, env.dayOfYear, solar);
        env.sunDir.lerp(directionFrom(solar.alt, solar.az, center), steady).normalize();
        env.sunAltitude = Math.asin(env.sunDir.y); env.sunAzimuth = Math.atan2(env.sunDir.x, -env.sunDir.z);
        env.daylight = T.MathUtils.lerp(env.daylight, 1, steady); env.night = T.MathUtils.lerp(env.night, 0, steady);
        env.moonLight *= 1 - steady; env.hour = T.MathUtils.lerp(env.hour, 10, steady);
      }
      cut ||= first || camera !== lastCamera || rig.cutDip > 0.05 || camera.position.distanceTo(lastEye) > Math.max(2, rig.frameHeight() * 0.3)
        || camera.quaternion.angleTo(lastRotation) > 0.35;
      nextKey.mode = rig.mode; nextKey.window = win; nextKey.width = sceneW; nextKey.height = sceneH;
      nextKey.nativeWidth = sizes.nativeW; nextKey.nativeHeight = sizes.nativeH; nextKey.generation = generation;
      // A frame that is not shown cuts nothing. The cut, and a reset the history is owed, wait for the first frame
      // that is shown, and stay owed until one has gone out through the post chain (arrival.shown below).
      const hidden = arrival.hidden;
      arrival.frame(cut, resetHistory(hasKey ? historyKey : undefined, nextKey, false));
      const cutNow = arrival.cut, reset = arrival.reset;
      Object.assign(historyKey, nextKey); hasKey = true;
      far = farStrategyView(far, perspective, rig.frameHeight());
      const f = envFrame;
      if (settled < SETTLE_AFTER.length && serial - shownAt >= SETTLE_AFTER[settled]) { settled++; settleWindow(win); }
      f.serial = ++serial; f.epoch = epoch; f.win = win; f.camera = camera; f.dt = dt; f.elapsed = frame.elapsed; f.simRate = frame.simRate;
      f.focusX = t.x; f.focusZ = t.z; f.width = sceneW; f.height = sceneH; f.smooth = smooth; f.farRTS = far;
      f.reducedMotion = reducedMotion?.matches === true; f.cut = cutNow; f.resetHistory = reset;
      if (stub) {
        const low = T.MathUtils.smoothstep(env.sunDir.y, 0, 0.44), v = stub.view;
        v.focusY = t.y; v.perspective = perspective; v.eyeFar = (camera as T.PerspectiveCamera).far;
        v.shadowSpan = perspective ? 24 : Math.max(15, rig.shadowExtent());
        let size = shadowWanted(perspective);
        // The shadow map is reserved before it changes size; a refusal keeps the size it has. With none (the
        // picture's targets have just been sized again) it takes the largest size that fits.
        if (size !== shadowSize) {
          let fits = ledger.reserve(SHADOW_ROW.name, size * size * SHADOW_TEXEL_BYTES, SHADOW_ROW.owner);
          while (!fits && !shadowSize && size > SHADOW_LEAST) {
            size = Math.max(SHADOW_LEAST, size >> 1);
            fits = ledger.reserve(SHADOW_ROW.name, size * size * SHADOW_TEXEL_BYTES, SHADOW_ROW.owner);
          }
          if (fits) shadowSize = size;
        }
        // The light cannot do without a map: with every size refused the smallest is made, and counted as it is made.
        v.shadowSize = shadowSize || SHADOW_LEAST;
        v.fogNear = perspective ? 18 : Math.max(1, camera.position.distanceTo(t) - 50);
        v.fogFar = v.fogNear + (perspective ? 138 + 100 * low : 265);
      }
      if (real) {
        view.target = t; view.frameHeight = rig.frameHeight(); view.selectedId = selected; view.highlightTroopId = frame.highlightTroopId;
        view.lens = rig.lens; view.viewW = width; view.viewH = height;
        // The camera's subjects are kept clear in perspective views only.
        subjects.length = perspective ? rig.subjectCount : 0;
        for (let i = 0; i < subjects.length; i++) subjects[i] = rig.subjectIds[i];
      }
      const cf = creatureFrame;
      cf.dt = dt; cf.elapsed = frame.elapsed; cf.selectedId = frame.selectedId; cf.simRate = frame.simRate; cf.playbackRate = frame.playbackRate;
      cf.subTick = frame.subTick ?? 0; cf.camera = camera; cf.daylight = env.daylight; cf.rain = layers.weather ? env.rain : 0;
      cf.highlightTroopId = frame.highlightTroopId; cf.layers.labels = layers.labels; cf.layers.social = layers.social; cf.layers.perception = layers.perception;
      cf.closeView = rig.mode !== 'rts'; cf.quality = quality; cf.aspect = width / height;
      cf.heroHint = rig.mode !== 'cinematic' && rig.followId !== null ? rig.followId : -1;
      cf.epoch = epoch; cf.serial = serial; cf.cut = cutNow; cf.focusX = t.x; cf.focusZ = t.z;
      const liveLoads = creatures.collectSupports(cf);
      coupler.liveBegin(serial, liveLoads);
      beginFrame(reset, coupler.loads);
      const forward = camera.getWorldDirection(center);
      mats.tile.value.set(camera.position.x + forward.x * 15, camera.position.z + forward.z * 15);
      mats.wind.value.set(frame.elapsed, env.windDir.x, env.windDir.y, env.wind);
      // The real passes cull and update their window in begin.
      if (stub) {
        const key = scene.getObjectByName('key-light') as T.DirectionalLight | undefined;
        if (key) win.culler.update(camera, key, perspective, rig.frameHeight(), true);
        win.vegetation.update(world, quality, env.daylight, perspective, { camera, viewH: height, on: layers.fruit });
      }
      oldData.set(data);
      previous.needsUpdate = true;
      creatures.update(cf);
      bindActors();
      coupler.liveUpdate(serial, creatures.kinetic.snapshot);
      if (selected !== null && position(selected, center)) {
        mats.focus.value.set(center.x, center.y + 0.6, center.z, rig.mode === 'close' ? 1 : 0);
      } else mats.focus.value.w = 0;
      if (reset) { oldData.set(data); mats.lastWind.value.copy(mats.wind.value); }

      // What steps 3 to 5 develop the picture with, from the same inputs as the WebGL2 renderer's grade (../env/post.ts)
      // so the two can be compared: the exposure is the environment's, applied once, and the metered gain works to
      // that renderer's comfort band, so in daylight it is 1.
      const night = env.night, flash = env.flash ?? 0, p = post.params;
      p.dt = dt; p.time = frame.elapsed;
      p.exposureBase = developedExposure((real ? real.sky.rig.exposure : stub?.sky?.rig.exposure) ?? 1, flash, tonemap === 'neutral' && perspective ? night : 0);
      p.bandLo = T.MathUtils.lerp(EXPOSURE_BAND.day[0], EXPOSURE_BAND.night[0], night);
      p.bandHi = T.MathUtils.lerp(EXPOSURE_BAND.day[1], EXPOSURE_BAND.night[1], night);
      p.exposureMode = fixedExposure ? EXPOSURE_MODE.fixed : cutNow ? EXPOSURE_MODE.cut : EXPOSURE_MODE.adapt;
      p.bloom = (0.18 + night * 0.3 + flash * 0.3) * 0.6; p.vignette = perspective ? 0.2 : 0.3; p.grain = grain ? 0.018 + night * 0.02 : 0;
      p.tonemap = tonemap; p.flash = flash * 2.5;
      const begin = perfNow();
      renderer.info.reset();
      if (hidden) arrival.reveal();
      // 2 to 5: compute, shadows, lighting, resolve.
      if (present(reset, PACED, !hidden, !hidden)) arrival.shown();
      if (hidden) arrival.revealed(performance.now() - now, device!.queue.onSubmittedWorkDone());
      assetPump.presented();
      updateFootprint();
      perfEnd('render', begin);
      collectTimes();
      lastCamera = camera;
      lastEye.copy(camera.position);
      lastRotation.copy(camera.quaternion);
      mats.lastWind.value.copy(mats.wind.value);
      // After the first frame is out: the pipelines of what starts hidden, built without holding a frame.
      if (first) {
        const gpu = renderer;
        // Warm-up spans several frames. Compiling into the vacated target
        // would recreate the old attachments while the tier fence is pending.
        void aux.warm(node => sceneHeld || sizeDirty || windowOff
          ? Promise.resolve() : gpu.compileAsync(node, rig.camera, scene)).catch(recover);
      }
      first = cut = false;
      const info = renderer.info.render;
      diagnostics.drawCalls = info.drawCalls;
      diagnostics.triangles = info.triangles;
      diagnostics.points = info.points;
      diagnostics.fps += (1000 / Math.max(1, elapsed) - diagnostics.fps) * 0.1;
      frameEma += (Math.min(elapsed / 1000, 0.1) - frameEma) * 0.1;
      // The UI's picture, once the frame is out: never next to a swap slice or an upload.
      portrait?.render(creatures, now, !swapping && !hidden && !assets.uploaded);
    }

    /**
     * Replays the current state as `n` frames back to back (replayFrame) and reports the GPU time of the whole batch:
     * from the first pass of its first frame to the present pass of its last, on the GPU's clock (wall time until the
     * queue is empty when the device has no timestamps, marked UNVERIFIED).
     */
    async function batchMean(n: number) {
      if (!renderer || !post || !device || first || replay || sizeDirty || windowOff || !arrival.settled || !Number.isSafeInteger(n) || n < 1) return null;
      replay = true;
      try {
        await device.queue.onSubmittedWorkDone();
        collectTimes();
        const before = renderer.info.render.calls, t0 = performance.now();
        batchFirst = serial + 1; batchLast = serial + n; batchStart = batchEnd = NaN;
        // Only the two ends are timed: four readbacks can be on their way at once, and the frames between need none.
        for (let i = 0; i < n; i++) replayFrame(BATCH, i === 0 || i === n - 1);
        await device.queue.onSubmittedWorkDone();
        const wallMs = performance.now() - t0;
        const passesDrawn = renderer.info.render.calls - before;
        for (let tries = 0; tries < 50 && timer.supported && (Number.isNaN(batchStart) || Number.isNaN(batchEnd)); tries++) {
          await new Promise(resolve => setTimeout(resolve, 4));
          collectTimes();
        }
        const gpuMs = batchEnd - batchStart, totalMs = Number.isNaN(gpuMs) ? wallMs : gpuMs;
        return { frames: n, totalMs, meanMs: totalMs / n, wallMs, passes: passesDrawn, status: Number.isNaN(gpuMs) ? 'UNVERIFIED' as const : timer.status, valid: !disposed };
      } finally { replay = false; batchFirst = batchLast = -1; last = performance.now(); }
    }
    /**
     * Probe: replays the current state as `n` frames with the GPU kept busy, each frame timed on its own (read the
     * result with gpuTimes or gpuLog). Frames go out `group` at a time, three at most because the timer reads back four
     * at once. One at a time keeps a frame's passes from sharing the GPU with the next frame's, which is what a
     * per-pass time needs.
     */
    async function burst(n: number, group = 1) {
      if (!renderer || !post || !device || first || replay || sizeDirty || windowOff || !arrival.settled || !Number.isSafeInteger(n) || n < 1) return false;
      group = Math.min(3, Math.max(1, group | 0));
      replay = true;
      try {
        for (let i = 0; i < n; i++) {
          replayFrame(BURST, true);
          if (i % group === group - 1) { await device.queue.onSubmittedWorkDone(); collectTimes(); }
        }
        await device.queue.onSubmittedWorkDone();
        await new Promise(resolve => setTimeout(resolve, 20));
        collectTimes();
        return !disposed;
      } finally { replay = false; last = performance.now(); }
    }

    async function init() {
      if (!adapter) {
        const next = await probeWebGPUSupport();
        if (!next.supported) throw new Error(next.reason);
        adapter = next.adapter;
      }
      const negotiated = await negotiateDevice(adapter);
      if (!negotiated.ok) throw new Error(negotiated.reason);
      device = negotiated.device; caps = negotiated.caps;
      if (disposed) { device.destroy(); return; }
      Object.assign(compression, caps.compression);
      const gpu = new T.WebGPURenderer({ canvas, device, alpha: false, antialias: false, reversedDepthBuffer: true, depth: false, stencil: false });
      // Setup that stops before the scene has its renderer, because a step failed or the scene was disposed while
      // one waited, leaves nothing of its own behind: the post chain, the timer, the renderer, the queue's hook and
      // the device's. Once the scene has them (`published`), dispose() below is what takes them down.
      let initialized = false, published = false, frameTimer: FrameTimer | null = null, chain: Post | null = null;
      const undo = () => {
        chain?.dispose();
        frameTimer?.dispose();
        // three's dispose() first initializes a renderer that is not: one that never came up has nothing to dispose.
        if (initialized) gpu.dispose();
        if (submitNow) { delete (negotiated.device.queue as { submit?: unknown }).submit; submitNow = null; }
        tap?.dispose();
      };
      try {
        await setup(negotiated.device);
      } catch (error) {
        if (!published) undo();
        throw error;
      }
      if (!published) undo();

      /** Leaves `published` false when the scene was disposed while it waited. */
      async function setup(device: GPUDevice) {
        // From here on the ledger hears of every texture and buffer the device is asked for, three's own included.
        tap = owner.own(tapDevice(device, ledger, gpu.backend, real ? {
          ...SHADOW_LABELS, 'PMREM.cubeUv': { name: 'env:sky-pmrem', owner: 'env' },
        } : SHADOW_LABELS));
        gpu.onDeviceLost = () => {}; // The listener below also catches explicit device destruction.
        void device.lost.then(info => {
          if (!disposed) recover(`WebGPU device lost: ${info.reason} ${info.message}`);
        });
        device.addEventListener('uncapturederror', e => { e.preventDefault(); recover(e.error.message); });
        await gpu.init();
        initialized = true;
        if (disposed) return;
        if (!('isWebGPUBackend' in gpu.backend)) throw new Error('Three WebGPU backend initialization failed');
        // Tone mapping and the transfer function happen in the present pass. With neither set here and every draw going
        // to the scene slot, three has no reason to create a native-size output target of its own.
        gpu.toneMapping = T.NoToneMapping;
        gpu.outputColorSpace = T.LinearSRGBColorSpace;
        gpu.shadowMap.enabled = true;
        gpu.shadowMap.type = T.PCFShadowMap;
        gpu.info.autoReset = false;
        gpu.setRenderTarget(sceneRT);
        gpu.setMRT(sceneMRT);
        const internals = gpu as unknown as Internals;
        clock = internals._nodes?.nodeFrame;
        if (!clock) throw new Error('Cannot drive the Three.js node clock');
        internals._animation?.stop();
        // An instance stream is sent when it changes, not on every pass that draws it.
        if (internals._attributes) uploadOnChange(internals._attributes);
        // The canvas belongs to the present pass.
        const format = navigator.gpu.getPreferredCanvasFormat();
        context = canvas.getContext('webgpu') as GPUCanvasContext | null;
        if (!context) throw new Error('No WebGPU canvas context');
        context.configure({ device, format, alphaMode: 'opaque', usage: 0x10 | 0x01 }); // RENDER_ATTACHMENT | COPY_SRC
        const measured = frameTimer = createFrameTimer(device, ledger, 24);
        // three's own passes carry the frame's marks too: the shadow maps and the scene are where a frame's GPU work
        // begins. three asks its backend for a pass's timestamp writes and gets none (it is not tracking); here it gets
        // the frame timer's. The field is set on every call because three keeps its descriptors.
        const backend = gpu.backend as unknown as GpuBackend;
        backend.initTimestampQuery = (type, _uid, descriptor) => {
          descriptor.timestampWrites = timing < 0 ? undefined
            : timer.stamp(type === 'compute' ? 'env' : gpu.getRenderTarget() === sceneRT ? 'scene' : 'shadow', timing, true);
        };
        // What is submitted while the scene and the post chain are encoded waits for the frame's one submission.
        const queue = device.queue, submit = queue.submit.bind(queue);
        submitNow = submit;
        queue.submit = buffers => { if (gathering) gathered.push(...buffers); else submit(buffers); };
        const wanted = flags.get('history') as HistoryKind | null;
        const made = chain = await createPost(device, ledger, measured, { format, kind: wanted === 'rg11b10' || wanted === 'fp16' || wanted === 'rgb9e5' ? wanted : DEFAULT_HISTORY });
        if (disposed) return;
        timer = measured; post = made; renderer = gpu;
        published = true;
        const keyLight = scene.getObjectByName('key-light') as T.DirectionalLight | undefined;
        portrait = createGpuPortrait({ renderer: gpu, scene, bind: bindPortrait, reserve: bytes => ledger.reserve('portrait', bytes, 'char'),
          within: fn => ledger.within('portrait', 'char', fn),
          shadows: keyLight?.shadow ? [keyLight.shadow] : [] });
        resize();
        Object.assign(handle, { renderer, env, batchMean, burst, creatures, device, ledger, timer, post, caps, passes, assets, swap, arrival: arrival.stats, gpuTimes, gpuLog, portrait, probe,
          frame: envFrame, frames: () => serial, retired: () => retired, sizes: () => sizes,
          setHistory: async (kind: HistoryKind) => { const ok = await made.setKind(kind); if (ok) { generation++; sizeDirty = true; } return ok; },
          // The history storage gate (amendment A1), on this device and under this ledger: every scale unless one is named.
          historyFixture: (kinds?: HistoryKind[], scales?: number | number[]) => runHistoryFixture(device, ledger, kinds, scales) });
      }
    }
    void init().catch(recover);
    return {
      update(frame) { try { update(frame); } catch (error) { recover(error); } },
      setView(mode) { rig.setView(mode, selected); cut = true; },
      setLayer(layer, on) { layers[layer] = on; win.vegetation.canopy.visible = layers.canopy; },
      setQuality(q) { quality = q; win.vegetation.setQuality(q); resize(); },
      setSmoothMode(on) { smooth = on; resize(); },
      setFrameCap(on) { debug.frameCap = on; },
      getFrameCap: () => debug.frameCap,
      focusChimp(id) { if (first) rig.focusChimp(id); else rig.follow(id, true); cut = true; },
      followChimp(id) { rig.follow(id); },
      panTo(x, z) { rig.panTo(x, z); },
      resetCamera() { rig.reset(); cut = true; },
      getDiagnostics: () => ({ ...diagnostics }),
      getQuality: () => quality,
      setInsets(value) { Object.assign(insets, value); rig.setInsets(value); },
      getListener() {
        const t = rig.target, d = rig.camera.getWorldDirection(listenDir);
        listener.x = t.x; listener.y = groundHeight(t.x, t.z) + 2; listener.z = t.z; listener.yaw = Math.atan2(d.x, -d.z);
        listener.zoom01 = zoomFromFrameHeight(rig.frameHeight()); listener.view = rig.mode;
        return listener;
      },
      getZoom: () => rig.zoom(),
      getFootprint: () => footprint,
      cineSubject: () => rig.shotSubject,
      drawnAct: (id, out) => creatures.drawnAct?.(id, out) ?? false,
      // As on WebGL2: no picture at the lowest quality or in the cinematic view, and a refresh waits while frames run long.
      portrait: { request: (id, canvas, refresh = false) => !!portrait && !!creatures.portrait && quality !== 'low' && rig.mode !== 'cinematic'
        && !(refresh && frameEma > 0.024) && portrait.request(id, canvas) },
      dispose() {
        if (disposed) return;
        disposed = true;
        swap?.cancel();
        // Off the page at once, whatever still has to wait below.
        host.remove();
        const finish = () => {
          // The creature layer gets its own materials back before it is disposed with the rest.
          aux.dispose();
          portrait?.dispose();
          if (field && !windowOff) disposeWindow(win);
          post?.dispose();
          timer.dispose();
          owner.dispose();
          renderer?.dispose();
          device?.destroy();
        };
        // A cancelled warm-up may still be compiling a window against the renderer, the scene and its targets: they
        // outlive it. Its window is disposed first, when the compile settles (webgpu-field.ts).
        if (swap?.draining) void swap.drained().then(finish, finish);
        else finish();
      },
    };
  }
}
