// C4-D GPU integration driver (PLAN-FABLE-CHAR-MOTION §1.6.2, §1.6.5, §1.6.6, §2.4):
//
// Bridges `compute-skinning.ts` and `gpu-culler.ts` behind a single-call lifecycle aligned with
// `scene-webgpu.ts` and `env-passes.ts`:
//  - Maintains double-precision view origins (`setView(origin, previousOrigin)`) across 50 m field
//    recenterings without spurious cuts (keeping current local reconstruction <= 0.0004 mm near the
//    current origin and previous-frame / stationary world drift <= 0.004 mm at 50 m, honoring the
//    0.003815 mm float32 ULP at 50 m and staying > 12× below the 0.05 mm GD-5 gate), and issues
//    `cut()` + equalized origins on real cuts/swaps.
//  - Enforces the single-pyramid two-phase culling order:
//      skin -> cull(previousHiZ) -> prepass -> buildHiZ -> cull(retest) -> drawRetest
//  - Exposes the 5-level reverse-Z Hi-Z pyramid (`EnvTargets.hiZ`, 3,069,120 B at High, [] at Smooth).
//  - Propagates viewport/depth resizes (1920×1200 <-> 1440×900 <-> custom) to immediate Hi-Z
//    invalidation before the primary cull pass, keeping the fixed 960×600 pyramid textures resident.
//  - Guards against double-culling E1's CPU-culled window kinds (`win.culler.kinds`).
//  - Disposes every owned GPU buffer, texture, kernel, and ledger row (`skin-pool`, `skin-jobs`,
//    `skin-anchors`, `cull-views`, `hiZ`, and per-handle rows) without touching borrowed resources.
import * as T from 'three/webgpu';
import {
  ANCHORS_BYTES, ANCHORS_LEDGER_ROW, JOBS_BYTES, JOBS_LEDGER_ROW, POOL_BYTES, POOL_LEDGER_ROW,
  SKIN_CAPACITY, createComputeSkinning,
  type ComputeSkinningRuntime, type SkinJob, type SkinJobRuntime, type SkinKind,
} from './compute-skinning';
import {
  HIZ_BYTES, HIZ_HEIGHT, HIZ_LEDGER_ROW, HIZ_LEVELS, HIZ_WIDTH, LIGHT_VIEWS, VIEWS_LEDGER_ROW,
  createGpuCuller, viewRotation,
  type CullHandle, type CullHandleRuntime, type CullKind, type GpuCullerRuntime,
} from './gpu-culler';
import type { EnvTargets } from './env-passes';
import type { GpuLedger } from './ledger';

/** Minimal window shape needed to read E1's CPU-culled vegetation/terrain kinds. */
export interface CpuCulledWindowLike {
  readonly culler: { readonly kinds: readonly { readonly name: string }[] };
}

export interface C4GpuDriverOptions {
  /** Shared uBones row texture (ROW_TEXELS wide, RGBA32F). Borrowed — never disposed by the driver. */
  readonly bones: T.DataTexture;
  /** Shared WebGPU memory ledger. Optional for standalone unit tests. */
  readonly ledger?: GpuLedger;
  /** Compute skinning vertex pool capacity. Defaults to `SKIN_CAPACITY` (131,072). */
  readonly skinCapacity?: number;
  /** Number of light cull views after camera view 0. Defaults to `LIGHT_VIEWS` (3). */
  readonly lightViews?: number;
  /** Smooth tier uses frustum-only culling (`hiZ: null`, 0 B pyramid). Defaults to `false` (High). */
  readonly smooth?: boolean;
  /** Optional explicit Hi-Z level-0 dimensions in High mode. Defaults to 960×600. */
  readonly hiZSize?: { readonly width: number; readonly height: number };
  /** Environment kind names already culled on the CPU by E1 (`win.culler.update`). */
  readonly cpuCulledKinds?: ReadonlySet<string> | readonly string[];
}

export type Matrix4Input = T.Matrix4 | Float32Array | ArrayLike<number>;

export interface C4FrameInput {
  /** Monotonic frame serial (matching `EnvFrame.serial`). */
  readonly serial: number;
  /**
   * World-space reference origin for view-relative skinning anchors (double precision):
   * `[x, y, z]` or 2-element `[x, z]` (`win.origin`, with `y = 0`).
   */
  readonly origin: ArrayLike<number>;
  /**
   * Optional explicit previous-frame origin (`[x, y, z]` or `[x, z]`).
   * Omit to let the driver carry forward last frame's `origin` across recenterings.
   */
  readonly previousOrigin?: ArrayLike<number>;
  /** Unjittered current camera view-projection (column-major, reverse-Z, depth 0..1). */
  readonly viewProj: Matrix4Input;
  /** Optional explicit previous camera view-projection. Omit to carry forward last frame's. */
  readonly previousViewProj?: Matrix4Input;
  /** Optional current camera view matrix (`camera.matrixWorldInverse`) used to compute whip-pan rotation. */
  readonly viewMatrix?: Matrix4Input;
  /** Optional explicit camera rotation since last frame in radians (overrides `viewMatrix` delta). */
  readonly rotation?: number;
  /** Optional light view-projection matrices (in view order 1..views-1). */
  readonly lightViewProj?: readonly Matrix4Input[];
  /** True on a camera cut, mode switch, teleport, or window swap that invalidates temporal history. */
  readonly cut: boolean;
  /** Scene depth texture (`sceneRT.depthTexture`) used to build the 5-level Hi-Z pyramid. Borrowed. */
  readonly depth: T.Texture;
  /** Optional internal render dimensions; if changed since the last frame, invalidates Hi-Z before culling. */
  readonly width?: number;
  readonly height?: number;
}

export interface C4FrameHooks {
  /** Renders the depth prepass using the primary camera visible lists (view `0`) and skinned vertex pool. */
  drawPrepass(gpu: T.WebGPURenderer, culler: GpuCullerRuntime): void;
  /**
   * Draws retest survivors (view `culler.retestView`) when High-tier two-phase occlusion runs.
   * Required in High mode unless `externalRetestDraw: true` is set to signal external consumption.
   */
  drawRetest?(gpu: T.WebGPURenderer, culler: GpuCullerRuntime): void;
  /**
   * Set `true` when the caller consumes `culler.retestView` outside `runFrame` instead of providing `drawRetest`.
   * When omitted/false in High mode and phase-2 retest runs, omitting `drawRetest` throws so recovered groups
   * cannot be dropped silently.
   */
  readonly externalRetestDraw?: boolean;
}

export interface C4FrameResult {
  readonly serial: number;
  readonly cut: boolean;
  readonly cullCut: boolean;
  readonly occlusionActive: boolean;
  /** True when phase-2 retest dispatched and `drawRetest` was deferred via `externalRetestDraw: true`. */
  readonly retestPending: boolean;
  readonly hiZRebuilt: boolean;
  readonly hiZLevels: number;
  readonly skinBank: number;
  readonly rotation: number;
}

export interface C4LedgerSnapshot {
  readonly skinPool: number;
  readonly skinJobs: number;
  readonly skinAnchors: number;
  readonly cullViews: number;
  readonly hiZ: number;
  readonly handles: number;
  readonly total: number;
}

export type C4DriverPhase = 'idle' | 'begun' | 'culled' | 'prepassed' | 'hizBuilt' | 'retested';

export interface C4GpuDriver {
  readonly skinning: ComputeSkinningRuntime;
  readonly culler: GpuCullerRuntime;
  readonly smooth: boolean;
  /** Live 5-level Hi-Z texture slice (`EnvTargets.hiZ`, empty on Smooth or after `dispose()`). */
  readonly hiZ: readonly T.Texture[];
  readonly phase: C4DriverPhase;
  readonly disposed: boolean;
  /** Builds an `EnvTargets` record with `hiZ` wired to this driver's 5-level pyramid. */
  createEnvTargets(output: T.Texture, motionDepth: T.Texture, depth: T.Texture): EnvTargets;
  /** Updates `targets.hiZ` reference (returns a new `EnvTargets` sharing the textures + live `hiZ`). */
  bindTargets(targets: EnvTargets): EnvTargets;
  /** Registers a skinning mesh kind (delegates to `ComputeSkinning.registerKind`). */
  registerSkinKind(kind: SkinKind): number;
  acquireSkinJob(slot: number, kind: number): SkinJobRuntime | null;
  releaseSkinJob(job: SkinJob): void;
  /**
   * Registers an instanced GPU cull kind after verifying it is not owned by E1's CPU culler
   * (`win.culler.kinds`), guaranteeing window vegetation/terrain instances are never culled twice.
   */
  registerCullKind(kind: CullKind): CullHandleRuntime;
  /**
   * Synchronizes the authoritative set of E1 CPU-culled window kinds on window mount/swap.
   * Validates the full proposed kind list against live GPU cull handles BEFORE mutating state
   * (preserving previous ownership state on failure) and resets mount-scoped handoffs.
   */
  syncCpuCulledWindow(win: CpuCulledWindowLike | null): void;
  /**
   * Releases a static `cpuCulledKinds` fallback entry for the current mount generation ONLY after
   * the active window's CPU culler no longer contains `name`. Throws if `name` is still listed in
   * the active mounted window's `win.culler.kinds`. Cleared automatically on the next `syncCpuCulledWindow`.
   */
  handoffCpuKind(name: string): void;
  /** True while `name` is owned by E1's CPU culler (`win.culler.update` or an un-handed-off static default). */
  isCpuCulled(name: string): boolean;
  /**
   * Propagates viewport/depth resize (`1920×1200 <-> 1440×900 <-> custom`) into Hi-Z invalidation
   * before the next frame's `cull('previousHiZ')` pass. If `depth` is supplied and resized in place,
   * superseded Hi-Z kernels are rebuilt and disposed immediately.
   */
  resize(width: number, height: number, depth?: T.Texture): void;
  /** Current tracked internal viewport dimensions `[width, height]`. */
  viewportSize(): readonly [number, number];
  /** Step 1: updates skinning view anchors (`setView`/`cut`), resize state, and culler view matrices. */
  beginFrame(frame: C4FrameInput): void;
  /** Step 2a: runs compute skinning dispatches on the GPU. */
  runSkinning(gpu: T.WebGPURenderer): void;
  /** Step 2a (CPU reference path for deterministic Node verification). */
  runSkinningReference(): void;
  /** Step 2b: runs phase-1 culling against the previous Hi-Z pyramid (or frustum-only on cut/resize/Smooth). */
  cullPrevious(gpu: T.WebGPURenderer): boolean;
  /** Step 3a: marks the caller's depth prepass complete so `buildHiZ` can run. */
  markPrepassComplete(): void;
  /** Step 3b: reduces this frame's prepass depth texture into the 5-level 960×600 Hi-Z pyramid. */
  buildHiZ(gpu: T.WebGPURenderer, depth: T.Texture): void;
  /** Step 3c: retests phase-1 occluded groups against the fresh pyramid. Returns true if retest draw is needed. */
  cullRetest(gpu: T.WebGPURenderer): boolean;
  /** Step 4: commits previous-frame origins and matrices and returns frame diagnostics. */
  endFrame(): C4FrameResult;
  /**
   * Single-call frame lifecycle enforcing the exact order:
   * `beginFrame -> runSkinning -> cullPrevious -> drawPrepass -> buildHiZ -> cullRetest -> drawRetest -> endFrame`.
   */
  runFrame(gpu: T.WebGPURenderer, frame: C4FrameInput, hooks: C4FrameHooks): C4FrameResult;
  /** Collects every active compute node (skin kernels, culler kernels, Hi-Z kernels) for WGSL inspection. */
  collectComputeNodes(depth?: T.Texture): Array<{ readonly name: string; readonly node: T.ComputeNode }>;
  /** Reports the driver's owned rows from the GPU ledger (zeros when disposed or no ledger is attached). */
  ledgerSnapshot(): C4LedgerSnapshot;
  /** Idempotent disposal of all owned buffers, textures, kernels, and ledger rows. Borrowed objects stay intact. */
  dispose(): void;
}

function readOrigin(src: ArrayLike<number>, dst: Float64Array): void {
  if (src.length === 2) {
    dst[0] = src[0];
    dst[1] = 0;
    dst[2] = src[1];
    return;
  }
  if (src.length < 3) throw new RangeError(`origin must have 2 or 3 coordinates, got ${src.length}`);
  dst[0] = src[0];
  dst[1] = src[1];
  dst[2] = src[2];
}

function copyMatrix4(src: Matrix4Input, dst: Float32Array): void {
  const el = src instanceof T.Matrix4 ? src.elements : src;
  if (el.length < 16) throw new RangeError(`matrix must have 16 elements, got ${el.length}`);
  for (let i = 0; i < 16; i++) dst[i] = el[i];
}

function textureSize(tex: T.Texture): [number, number] {
  const img = tex.image as { width?: number; height?: number } | undefined;
  return [img?.width ?? 0, img?.height ?? 0];
}

export function createC4GpuDriver(options: C4GpuDriverOptions): C4GpuDriver {
  const smooth = options.smooth ?? false;
  const ledger = options.ledger;
  const lightViews = options.lightViews ?? LIGHT_VIEWS;
  const hiZOpt = smooth ? null : (options.hiZSize ?? { width: HIZ_WIDTH, height: HIZ_HEIGHT });

  const skinning = createComputeSkinning({
    bones: options.bones,
    ledger,
    capacity: options.skinCapacity ?? SKIN_CAPACITY,
  });

  let rawCuller: GpuCullerRuntime;
  try {
    rawCuller = createGpuCuller({ ledger, lightViews, hiZ: hiZOpt });
  } catch (error) {
    skinning.dispose();
    throw error;
  }
  const rawRegister = rawCuller.register.bind(rawCuller);

  // Ownership separation between E1 CPU culling (`win.culler`) and GPU culling (`gpu-culler.ts`).
  // `windowCpuKinds` is authoritative for the active window mount; `mountHandoffs` is strictly scoped to
  // the current window generation (`windowGen`) and can never override an active `windowCpuKinds` member.
  const baseCpuKinds = new Set<string>(options.cpuCulledKinds ?? []);
  let windowCpuKinds = new Set<string>();
  const mountHandoffs = new Set<string>();
  let windowGen = 0;
  const liveHandles = new Set<CullHandleRuntime>();
  const freshHandles = new Set<CullHandleRuntime>();
  const frameRetestEligible = new Set<CullHandleRuntime>();
  const liveSkinKinds: number[] = [];

  // Preallocated per-frame state: zero heap allocations across steady-state frames.
  const currOrigin = new Float64Array(3);
  const prevOrigin = new Float64Array(3);
  const currVP = new Float32Array(16);
  const prevVP = new Float32Array(16);
  const currViewMat = new Float32Array(16);
  const prevViewMat = new Float32Array(16);
  const lightVPs: Float32Array[] = Array.from({ length: lightViews }, () => new Float32Array(16));
  const activeLightVPs: Float32Array[] = [];

  let phase: C4DriverPhase = 'idle';
  let disposed = false;
  let hasFrame = false;
  let hasPrevViewMat = false;
  let hasCurrViewMat = false;
  let skinnedThisFrame = false;
  let viewportW = 0;
  let viewportH = 0;
  let lastDepth: T.Texture | null = null;
  let lastDepthW = 0;
  let lastDepthH = 0;
  let resizeInvalidated = false;
  let hiZRebuiltPending = false;

  // Frame summary fields populated during the frame and returned by endFrame().
  let frameSerial = 0;
  let frameCut = false;
  let frameCullCut = false;
  let frameRetestPending = false;
  let frameHiZRebuilt = false;
  let frameRotation = 0;

  function assertAlive(): void {
    if (disposed) throw new Error('C4 GPU driver is disposed');
  }

  function assertPhase(expected: C4DriverPhase, action: string): void {
    if (phase !== expected) {
      throw new Error(`C4 GPU driver out of order: ${action} requires phase '${expected}', got '${phase}'`);
    }
  }

  function isCpuCulled(name: string): boolean {
    // Active mounted window CPU list is strictly authoritative: E1 processes every listed kind.
    if (windowCpuKinds.has(name)) return true;
    return baseCpuKinds.has(name) && !mountHandoffs.has(name);
  }

  function registerCullKind(kind: CullKind): CullHandleRuntime {
    assertAlive();
    if (isCpuCulled(kind.name)) {
      throw new Error(`GPU cull kind "${kind.name}" is already culled on the CPU by E1 win.culler; hand off before registering`);
    }
    const raw = rawRegister(kind);
    // Keep the real Handle instance so culler.kernels() and culler.reference() accept it directly.
    liveHandles.add(raw);
    freshHandles.add(raw);
    const originalDispose = raw.dispose.bind(raw);
    raw.dispose = () => {
      liveHandles.delete(raw);
      freshHandles.delete(raw);
      frameRetestEligible.delete(raw);
      originalDispose();
    };
    return raw;
  }

  // Guarded culler facade exposed on both `driver.culler` and frame hook callbacks so every `.register(kind)`
  // call passes through the same CPU-ownership check, handle/fresh tracking, and disposal cleanup.
  const culler: GpuCullerRuntime = {
    get views() { return rawCuller.views; },
    get hiZ() { return rawCuller.hiZ; },
    get hiZSize() { return rawCuller.hiZSize; },
    get occlusionActive() { return rawCuller.occlusionActive; },
    get retestView() { return rawCuller.retestView; },
    register: registerCullKind,
    setFrame: (frame) => rawCuller.setFrame(frame),
    cull: (gpu, cullPhase) => rawCuller.cull(gpu, cullPhase),
    buildHiZ: (gpu, depth) => rawCuller.buildHiZ(gpu, depth),
    reference: (viewProj, hiZ, hiZW, hiZH, handle, out, occlusionViewProj) =>
      rawCuller.reference(viewProj, hiZ, hiZW, hiZH, handle, out, occlusionViewProj),
    referenceTwoPhase: (viewProj, previousViewProj, previousHiZ, freshHiZ, hiZW, hiZH, handle, main, retest, allowed) =>
      rawCuller.referenceTwoPhase(viewProj, previousViewProj, previousHiZ, freshHiZ, hiZW, hiZH, handle, main, retest, allowed),
    kernels: (handle) => rawCuller.kernels(handle),
    hiZKernels: (depth) => rawCuller.hiZKernels(depth),
    dispose: () => rawCuller.dispose(),
  };

  function preflightDepth(depth: T.Texture): boolean {
    const [dw, dh] = textureSize(depth);
    const changed = depth !== lastDepth || dw !== lastDepthW || dh !== lastDepthH;
    if (!changed) return false;
    lastDepth = depth;
    lastDepthW = dw;
    lastDepthH = dh;
    if (dw > 0 && dh > 0) {
      viewportW = dw;
      viewportH = dh;
    }
    if (!smooth && culler.hiZSize !== null) {
      // Preflight invalidates builtSerial and disposes superseded Hi-Z kernels BEFORE cull('previousHiZ').
      culler.hiZKernels(depth);
      hiZRebuiltPending = true;
    }
    resizeInvalidated = true;
    return true;
  }

  function beginFrame(frame: C4FrameInput): void {
    assertAlive();
    assertPhase('idle', 'beginFrame');

    readOrigin(frame.origin, currOrigin);
    const skinCut = frame.cut || !hasFrame;
    if (skinCut) {
      prevOrigin.set(currOrigin);
      skinning.setView(currOrigin, currOrigin);
      skinning.cut();
    } else {
      if (frame.previousOrigin !== undefined) readOrigin(frame.previousOrigin, prevOrigin);
      skinning.setView(currOrigin, prevOrigin);
    }

    if (frame.width !== undefined && frame.height !== undefined) {
      if (!Number.isInteger(frame.width) || frame.width <= 0 || !Number.isInteger(frame.height) || frame.height <= 0) {
        throw new RangeError(`invalid frame dimensions ${frame.width}x${frame.height}`);
      }
      if (frame.width !== viewportW || frame.height !== viewportH) {
        viewportW = frame.width;
        viewportH = frame.height;
        resizeInvalidated = true;
      }
    }

    const depthChanged = preflightDepth(frame.depth);
    const cullCut = Boolean(frame.cut || !hasFrame || resizeInvalidated);

    copyMatrix4(frame.viewProj, currVP);
    if (frame.previousViewProj !== undefined) {
      copyMatrix4(frame.previousViewProj, prevVP);
    } else if (cullCut) {
      prevVP.set(currVP);
    }

    hasCurrViewMat = frame.viewMatrix !== undefined;
    if (frame.viewMatrix !== undefined) copyMatrix4(frame.viewMatrix, currViewMat);

    let rotation = 0;
    if (frame.rotation !== undefined) {
      rotation = frame.rotation;
    } else if (!cullCut && hasCurrViewMat && hasPrevViewMat) {
      rotation = viewRotation(prevViewMat, currViewMat);
    }

    const lightCount = frame.lightViewProj ? Math.min(frame.lightViewProj.length, lightViews) : 0;
    activeLightVPs.length = lightCount;
    for (let i = 0; i < lightCount; i++) {
      copyMatrix4(frame.lightViewProj![i], lightVPs[i]);
      activeLightVPs[i] = lightVPs[i];
    }

    culler.setFrame({
      viewProj: currVP,
      previousViewProj: prevVP,
      lightViewProj: activeLightVPs,
      cut: cullCut,
      rotation,
    });

    frameSerial = frame.serial;
    frameCut = skinCut;
    frameCullCut = cullCut;
    frameRetestPending = false;
    frameRetestEligible.clear();
    frameHiZRebuilt = depthChanged || hiZRebuiltPending;
    hiZRebuiltPending = false;
    frameRotation = rotation;
    skinnedThisFrame = false;
    phase = 'begun';
  }

  function runSkinning(gpu: T.WebGPURenderer): void {
    assertAlive();
    assertPhase('begun', 'runSkinning');
    if (skinnedThisFrame) throw new Error('C4 GPU driver: runSkinning already ran this frame');
    skinning.run(gpu);
    skinnedThisFrame = true;
  }

  function runSkinningReference(): void {
    assertAlive();
    assertPhase('begun', 'runSkinningReference');
    if (skinnedThisFrame) throw new Error('C4 GPU driver: runSkinning already ran this frame');
    skinning.runReference();
    skinnedThisFrame = true;
  }

  function cullPrevious(gpu: T.WebGPURenderer): boolean {
    assertAlive();
    assertPhase('begun', 'cullPrevious');
    culler.cull(gpu, 'previousHiZ');
    // Mirror gpu-culler.ts:722–731: culler.occlusionActive updates inside cull('previousHiZ'), and only
    // non-fresh occlusion-enabled handles in High mode receive occlusionU=1 and can dispatch a retest pass.
    frameRetestEligible.clear();
    const primaryOcclusion = culler.occlusionActive && culler.hiZSize !== null;
    for (const h of liveHandles) {
      const wasFresh = freshHandles.delete(h);
      if (primaryOcclusion && h.cullKind.occlusion && !wasFresh) {
        frameRetestEligible.add(h);
      }
    }
    phase = 'culled';
    return culler.occlusionActive;
  }

  function markPrepassComplete(): void {
    assertAlive();
    assertPhase('culled', 'markPrepassComplete');
    phase = 'prepassed';
  }

  function buildHiZ(gpu: T.WebGPURenderer, depth: T.Texture): void {
    assertAlive();
    assertPhase('prepassed', 'buildHiZ');
    const [dw, dh] = textureSize(depth);
    if (depth !== lastDepth || dw !== lastDepthW || dh !== lastDepthH) {
      lastDepth = depth;
      lastDepthW = dw;
      lastDepthH = dh;
      if (dw > 0 && dh > 0) {
        viewportW = dw;
        viewportH = dh;
      }
      frameHiZRebuilt = true;
    }
    if (!smooth && culler.hiZSize !== null) {
      culler.buildHiZ(gpu, depth);
    }
    resizeInvalidated = false;
    phase = 'hizBuilt';
  }

  function cullRetest(gpu: T.WebGPURenderer): boolean {
    assertAlive();
    assertPhase('hizBuilt', 'cullRetest');
    culler.cull(gpu, 'retest');
    // Mirror gpu-culler.ts:736–743: retest only dispatches survivor work when occlusion is active and at least one
    // eligible live handle has a nonempty group batch (groupCount > 0).
    let dispatched = false;
    if (culler.occlusionActive && culler.hiZSize !== null) {
      for (const h of frameRetestEligible) {
        if (liveHandles.has(h) && h.groupCount > 0) {
          dispatched = true;
          break;
        }
      }
    }
    frameRetestEligible.clear();
    frameRetestPending = dispatched;
    phase = 'retested';
    return dispatched;
  }

  function endFrame(): C4FrameResult {
    assertAlive();
    assertPhase('retested', 'endFrame');
    prevOrigin.set(currOrigin);
    prevVP.set(currVP);
    if (hasCurrViewMat) {
      prevViewMat.set(currViewMat);
      hasPrevViewMat = true;
    }
    hasFrame = true;
    phase = 'idle';
    return {
      serial: frameSerial,
      cut: frameCut,
      cullCut: frameCullCut,
      occlusionActive: culler.occlusionActive,
      retestPending: frameRetestPending,
      hiZRebuilt: frameHiZRebuilt,
      hiZLevels: culler.hiZ.length,
      skinBank: skinning.bank,
      rotation: frameRotation,
    };
  }

  function runFrame(gpu: T.WebGPURenderer, frame: C4FrameInput, hooks: C4FrameHooks): C4FrameResult {
    assertAlive();
    try {
      beginFrame(frame);
      runSkinning(gpu);
      cullPrevious(gpu);
      hooks.drawPrepass(gpu, culler);
      markPrepassComplete();
      buildHiZ(gpu, frame.depth);
      const needsRetest = cullRetest(gpu);
      if (needsRetest) {
        if (hooks.drawRetest) {
          hooks.drawRetest(gpu, culler);
          frameRetestPending = false;
        } else if (!hooks.externalRetestDraw) {
          throw new Error(
            'C4 GPU driver: High-tier two-phase occlusion dispatched retest survivors without hooks.drawRetest; '
            + 'supply drawRetest or set externalRetestDraw: true if consuming culler.retestView externally',
          );
        }
      }
      return endFrame();
    } finally {
      if (phase !== 'idle') phase = 'idle';
    }
  }

  return {
    skinning,
    culler,
    smooth,
    get hiZ(): readonly T.Texture[] { return culler.hiZ; },
    get phase() { return phase; },
    get disposed() { return disposed; },

    createEnvTargets(output, motionDepth, depth): EnvTargets {
      return { output, motionDepth, depth, hiZ: culler.hiZ };
    },

    bindTargets(targets): EnvTargets {
      return { output: targets.output, motionDepth: targets.motionDepth, depth: targets.depth, hiZ: culler.hiZ };
    },

    registerSkinKind(kind) {
      assertAlive();
      const id = skinning.registerKind(kind);
      liveSkinKinds.push(id);
      return id;
    },

    acquireSkinJob(slot, kind) {
      assertAlive();
      return skinning.acquire(slot, kind);
    },

    releaseSkinJob(job) {
      if (disposed) return;
      skinning.release(job);
    },

    registerCullKind,

    syncCpuCulledWindow(win) {
      assertAlive();
      const nextWindowKinds = new Set<string>();
      if (win) {
        for (const k of win.culler.kinds) nextWindowKinds.add(k.name);
      }
      // Validate the full proposed state BEFORE mutating active ownership or clearing mount handoffs.
      for (const h of liveHandles) {
        const name = h.cullKind.name;
        if (nextWindowKinds.has(name) || baseCpuKinds.has(name)) {
          throw new Error(`Window CPU culler overlaps live GPU cull kind "${name}"; instances must not be culled twice`);
        }
      }
      windowCpuKinds = nextWindowKinds;
      mountHandoffs.clear();
      windowGen++;
    },

    handoffCpuKind(name) {
      assertAlive();
      if (windowCpuKinds.has(name)) {
        throw new Error(
          `Cannot hand off CPU-culled kind "${name}" while it remains active in mounted win.culler.kinds (mount #${windowGen}); `
          + 'remove it from the window CPU culler and call syncCpuCulledWindow first',
        );
      }
      mountHandoffs.add(name);
    },

    isCpuCulled,

    resize(width, height, depth) {
      assertAlive();
      if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        throw new RangeError(`invalid resize dimensions ${width}x${height}`);
      }
      const changed = width !== viewportW || height !== viewportH;
      viewportW = width;
      viewportH = height;
      if (changed) resizeInvalidated = true;
      if (depth) {
        const [dw, dh] = textureSize(depth);
        if (depth !== lastDepth || dw !== lastDepthW || dh !== lastDepthH) {
          lastDepth = depth;
          lastDepthW = dw;
          lastDepthH = dh;
          if (!smooth && culler.hiZSize !== null) {
            culler.hiZKernels(depth);
            hiZRebuiltPending = true;
          }
          resizeInvalidated = true;
        }
      }
    },

    viewportSize: () => [viewportW, viewportH] as const,

    beginFrame,
    runSkinning,
    runSkinningReference,
    cullPrevious,
    markPrepassComplete,
    buildHiZ,
    cullRetest,
    endFrame,
    runFrame,

    collectComputeNodes(depth) {
      assertAlive();
      const nodes: Array<{ readonly name: string; readonly node: T.ComputeNode }> = [];
      for (const id of liveSkinKinds) {
        const node = skinning.kernel(id);
        nodes.push({ name: node.name || `skin:${id}`, node });
      }
      for (const h of liveHandles) {
        const k = culler.kernels(h);
        nodes.push({ name: k.clear.name, node: k.clear });
        nodes.push({ name: k.cull.name, node: k.cull });
        if (k.retest) nodes.push({ name: k.retest.name, node: k.retest });
        nodes.push({ name: k.fixup.name, node: k.fixup });
      }
      const hiZDepth = depth ?? lastDepth;
      if (!smooth && hiZDepth && culler.hiZSize !== null) {
        for (const k of culler.hiZKernels(hiZDepth)) nodes.push({ name: k.name, node: k });
      }
      return nodes;
    },

    ledgerSnapshot(): C4LedgerSnapshot {
      if (disposed || !ledger) {
        return { skinPool: 0, skinJobs: 0, skinAnchors: 0, cullViews: 0, hiZ: 0, handles: 0, total: 0 };
      }
      const rows = ledger.rows();
      const skinPool = rows.get(POOL_LEDGER_ROW) ?? 0;
      const skinJobs = rows.get(JOBS_LEDGER_ROW) ?? 0;
      const skinAnchors = rows.get(ANCHORS_LEDGER_ROW) ?? 0;
      const cullViews = rows.get(VIEWS_LEDGER_ROW) ?? 0;
      const hiZ = rows.get(HIZ_LEDGER_ROW) ?? 0;
      let handles = 0;
      for (const h of liveHandles) handles += rows.get(`cull:${h.cullKind.name}:${h.kind}`) ?? 0;
      return {
        skinPool, skinJobs, skinAnchors, cullViews, hiZ, handles,
        total: skinPool + skinJobs + skinAnchors + cullViews + hiZ + handles,
      };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      phase = 'idle';
      liveHandles.clear();
      freshHandles.clear();
      frameRetestEligible.clear();
      liveSkinKinds.length = 0;
      windowCpuKinds.clear();
      mountHandoffs.clear();
      lastDepth = null;
      lastDepthW = 0;
      lastDepthH = 0;
      culler.dispose();
      skinning.dispose();
    },
  };
}

export const C4_LEDGER_ROWS = {
  skinPool: POOL_LEDGER_ROW,
  skinJobs: JOBS_LEDGER_ROW,
  skinAnchors: ANCHORS_LEDGER_ROW,
  cullViews: VIEWS_LEDGER_ROW,
  hiZ: HIZ_LEDGER_ROW,
} as const;

export const C4_EXPECTED_BYTES = {
  skinPool: POOL_BYTES,
  skinJobs: JOBS_BYTES,
  skinAnchors: ANCHORS_BYTES,
  hiZ: HIZ_BYTES,
  hiZLevels: HIZ_LEVELS,
} as const;

export type { ComputeSkinningRuntime, CullHandle, CullHandleRuntime, CullKind, GpuCullerRuntime, SkinJob, SkinJobRuntime, SkinKind };
