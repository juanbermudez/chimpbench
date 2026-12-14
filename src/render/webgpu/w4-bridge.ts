import { RedFormat, UnsignedByteType, type DataTexture, type Node, type TextureNode, type Vector4, type WebGPURenderer } from 'three/webgpu';
import { reference } from 'three/tsl';
import { EVENT_FLOATS, MAX_FRUIT_DROPS, MAX_WATER, MAX_WAKES, type KineticSnapshot, type SupportLoads } from '../env/env-contract';
import { SIMRATE_SUPPRESS } from '../env/physics-env';
import type { SharedUniforms } from '../env/shared';
import {
  FRUIT, WATER_KIND_FRUIT, WATER_ROW, createContactSurface, createDynamics, createPackedGroundQueries,
  createTrunkCapsules, createTrunkSource, fillTrunkCapsulesAt, flushFruit, updateDynamics,
  type DynamicsEnv, type DynamicsFrame, type DynamicsQueries, type FastGroundQueries,
} from '../physics';
import {
  createC4GpuDriver, type C4FrameInput, type C4GpuDriver, type C4GpuDriverOptions,
  type CpuCulledWindowLike, type CullHandleRuntime, type CullKind, type Matrix4Input, type SkinKind,
} from './c4-gpu-driver';
import { INDIRECT, INDIRECT_WORDS } from './gpu-culler';
import type { GpuLedger } from './ledger';
import {
  PHYSICS_BUDGET_BYTES, createPhysicsEnv, ledgerTotal,
  type GpuKernel, type GpuResource, type PhysicsEnv, type PhysicsEnvOptions, type PhysicsFrameInput, type PhysicsGpu,
} from './physics-env';
import {
  CAUSTIC_SIZE, FLOW_CHART_BITS_BYTES, FLOW_CHART_BYTES, FLOW_CHART_CELL_M, buildCausticTile, type FlowChart,
} from './stream-optics';
import { contactMudNormal, tslContactMud } from './tsl-contact-mud';

const DRY_GRADIENT = [0, 0] as const;

type MudUniforms = Pick<SharedUniforms, 'uRain' | 'uContactRect'>;
type MudSurface = Omit<Parameters<typeof tslContactMud>[0], 'stamp' | 'rect' | 'rain'>;

/** Attach to a ground or bank material with the same R8 binding E1 already uses. */
export function createMudSurfaceHook(u: MudUniforms, stampTex: TextureNode, rectUniform: Node<'vec4'>) {
  const rain = reference('value', 'float', u.uRain);
  return {
    surface: (surface: MudSurface) => tslContactMud({ ...surface, stamp: stampTex, rect: rectUniform, rain }),
    /** CPU reference for the guarded normal response, with the sampled world gradient. */
    normalAt(x: number, z: number, normal: readonly [number, number, number], gradient: readonly [number, number]) {
      const rect = u.uContactRect.value;
      const active = rect.w > 0 && rect.z > 0
        && Math.abs((x - rect.x) * rect.z) < 0.5 && Math.abs((z - rect.y) * rect.z) < 0.5;
      return contactMudNormal(normal, active ? gradient : DRY_GRADIENT);
    },
  };
}

export const WAVE4_ENV_LEDGER_ROW = 'wave4:environment';

export interface Wave4Gpu {
  readonly renderer: WebGPURenderer;
  readonly physics: PhysicsGpu & { destroyKernel(kernel: GpuKernel): void };
  /** Borrow E3's chart texture and bitsAttribute buffer on the same device. */
  readonly chart: {
    readonly texture: GpuResource;
    readonly streamBitset: GpuResource;
    readonly flow: Pick<FlowChart, 'origin' | 'bits' | 'texture'>;
  };
  /** Borrow E3's initialized R8 tile if present. Otherwise E3 can bind the tile produced here. */
  readonly caustics?: GpuResource;
}

export interface Wave4Options {
  readonly environment: Omit<PhysicsEnvOptions, 'tier' | 'chart'>;
  readonly c4: Omit<C4GpuDriverOptions, 'ledger' | 'smooth'>;
  /** Supply only when both WebGPU compute and Hi-Z are available. */
  readonly gpu?: Wave4Gpu;
  readonly ledger?: GpuLedger;
  readonly ground: FastGroundQueries;
  readonly queries: DynamicsQueries;
  readonly trunks: Parameters<typeof createTrunkSource>;
  readonly window?: CpuCulledWindowLike;
  /** Borrow E1's R8 pixels and live rectangle. E1 can refresh the base before each prepass. */
  readonly mudStamp?: { readonly texture: DataTexture; readonly rect: Vector4 };
}

export interface Wave4FrameInput {
  readonly physics: PhysicsFrameInput;
  readonly loads: SupportLoads;
  /** Monotonic snapshot serial within the mounted epoch. */
  readonly kinetic: KineticSnapshot;
  readonly epoch: number;
  /** Matrices and cull groups share this view-relative origin. */
  readonly c4: C4FrameInput;
}

export interface Wave4FrameHooks {
  /** Draw from the bridge's current skinning and culler outputs. */
  drawPrepass(): void;
  drawRetest?(): void;
  readonly externalRetestDraw?: boolean;
}

type Wave4CullKind = CullKind & { readonly cpuOwned?: boolean };
type Phase = 'idle' | 'begun' | 'culled' | 'prepassed' | 'hizBuilt';
const MAX_SETTLED = 2 * MAX_FRUIT_DROPS;

function writeOrigin(to: Float64Array, from: ArrayLike<number>): void {
  if (from.length < 2) throw new RangeError('Wave 4 origin requires at least two coordinates');
  to[0] = from[0];
  to[1] = from.length === 2 ? 0 : from[1];
  to[2] = from.length === 2 ? from[1] : from[2];
}

function copyProjection(to: Float32Array, from: Matrix4Input): void {
  const values = 'elements' in from ? from.elements : from;
  if (values.length < 16) throw new RangeError('Wave 4 projection requires 16 elements');
  for (let i = 0; i < 16; i++) to[i] = values[i];
}

/** Mount one render-only bridge. The frame inputs and published views can be reused. */
export function createWave4Bridge(options: Wave4Options) {
  const { environment, gpu, ledger, queries, mudStamp } = options;
  const renderer = typeof gpu?.renderer.compute === 'function' ? gpu.renderer : null;
  const device = renderer ? gpu! : null;
  const chart = device && { texture: device.chart.texture, originX: 0, originZ: 0 };
  if (device && (device.chart.texture.bytes !== FLOW_CHART_BYTES || device.chart.streamBitset.bytes !== FLOW_CHART_BITS_BYTES
    || device.chart.flow.bits.byteLength !== FLOW_CHART_BITS_BYTES || (device.caustics && device.caustics.bytes !== CAUSTIC_SIZE ** 2))) {
    throw new RangeError('Wave 4 requires the existing RGBA16F flow chart, 8 KiB stream bitset and R8 caustic format');
  }

  const stampImage = mudStamp?.texture.image;
  const pixels = stampImage?.data as unknown;
  const stampWidth = stampImage?.width ?? 0, stampHeight = stampImage?.height ?? 0;
  if (mudStamp && (!(pixels instanceof Uint8Array) || pixels.length !== stampWidth * stampHeight
    || stampWidth <= 0 || stampHeight <= 0 || mudStamp.texture.format !== RedFormat || mudStamp.texture.type !== UnsignedByteType)) {
    throw new RangeError('Wave 4 contact stamp must use the existing R8 pixel buffer');
  }
  const stampPixels = pixels instanceof Uint8Array ? pixels : null;
  const basePixels = stampPixels && new Uint8Array(stampPixels.length);
  let stampVersion = -1, baseStrength = 0;

  const physics = createPhysicsEnv({ ...environment, tier: device ? 'high' : 'webgl2', chart: chart ?? undefined });
  const environmentBytes = device ? ledgerTotal().total : 0;
  const dynamics = createDynamics();
  const trunks = createTrunkCapsules();
  let trunkSource = createTrunkSource(...options.trunks);
  const focus = new Float64Array(2);
  const contactPoint = new Float64Array(2);
  const contact = createContactSurface();
  const ground = createPackedGroundQueries((q, o, out) => {
    out.waterY = -Infinity;
    const hit = options.ground.contactSurfaceAt(q, o, out);
    // Invalid water must not invalidate an otherwise usable dry collision.
    if (!Number.isFinite(Math.fround(out.waterY))) out.waterY = -Infinity;
    return hit;
  });

  const waveRows = { data: new Float32Array((MAX_WATER + FRUIT.maxWater + MAX_SETTLED) * WATER_ROW), count: 0 };
  const impulseRows = { data: new Float32Array(MAX_SETTLED * WATER_ROW), count: 0 };
  const emptyRows = { data: new Float32Array(0), count: 0 };
  const wakes: { data: Float32Array; count: number } = { data: emptyRows.data, count: 0 };
  const poses = { serial: 0, count: 0, rows: [] as const, wakes, water: waveRows, bursts: emptyRows as KineticSnapshot['bursts'] };
  const impacts = new Float32Array(MAX_SETTLED * 3);
  let impactCount = 0, collectImpacts = false;

  function fruitSettledAt(id: number, position: Float32Array, offset: number): void {
    if (collectImpacts) {
      const x = position[offset], z = position[offset + 2], radius = position[offset + 3];
      const bottom = position[offset + 1] - radius;
      if (Number.isFinite(x + z + radius + bottom) && radius > 0) {
        contactPoint[0] = x; contactPoint[1] = z;
        if (ground.contactSurfaceAt(contactPoint, 0, contact)) {
          if (mudStamp && impactCount < MAX_SETTLED && Number.isFinite(contact.solidY) && bottom <= contact.solidY + 1e-4) {
            const stamp = impactCount++ * 3;
            impacts[stamp] = x; impacts[stamp + 1] = z; impacts[stamp + 2] = radius;
          }
          if (impulseRows.count < MAX_SETTLED && Number.isFinite(contact.waterY) && bottom <= contact.waterY) {
            const o = impulseRows.count++ * WATER_ROW, d = impulseRows.data;
            d[o] = x; d[o + 1] = z; d[o + 2] = Math.min(0.32, Math.max(0.18, 8 * radius));
            d[o + 3] = contact.waterY; d[o + 6] = -0.012; d[o + 7] = WATER_KIND_FRUIT;
          }
        }
      }
    }
    if (queries.fruitSettledAt) queries.fruitSettledAt(id, position, offset);
    else queries.fruitSettled(id, position[offset], position[offset + 1], position[offset + 2]);
  }

  const dynamicsEnv: DynamicsEnv = {
    ground, trunks,
    queries: {
      vineAnchors: out => queries.vineAnchors(out),
      fruitDrops: out => queries.fruitDrops(out),
      fruitSettled: (id, x, y, z) => queries.fruitSettled(id, x, y, z),
      fruitSettledAt,
      onFruitLost: (id, p, o) => queries.onFruitLost?.(id, p, o),
    },
  };
  const dynamicsFrame: DynamicsFrame = { dt: 0, simRate: 1, serial: 0, epoch: 0, cut: true };
  const envFrame = {} as PhysicsFrameInput;
  type Mutable<T> = { -readonly [K in keyof T]: T[K] };
  const gpuFrame = {} as Mutable<C4FrameInput>;
  const origin = new Float64Array(3), previousOrigin = new Float64Array(3);
  const projection = new Float32Array(16);
  const cpuKinds: { handle: CullHandleRuntime; lists: Uint32Array[] }[] = [];
  const ownedRows = new Set<string>();
  const kernels: GpuKernel[] = [];
  let shortfall = false;
  let driver: C4GpuDriver | undefined;
  let phase: Phase = 'idle', disposed = false, remounted = true;
  let lastSnapshot = -Infinity, chartVersion = -1;
  let needsFieldStep = true;
  let unlisten: (() => void) | undefined;
  let shared: ReturnType<typeof physics.sharedResources> = null;

  // Isolate releases from other users of the shared device ledger. Some C4
  // reservations degrade silently, so remember every refusal before proceeding.
  const scopedLedger: GpuLedger | undefined = ledger && {
    ...ledger,
    get capBytes() { return ledger.capBytes; },
    reserve(name, bytes, owner) {
      const ok = !ledger.rows().has(name) && ledger.reserve(name, bytes, owner);
      if (ok) ownedRows.add(name);
      else shortfall = true;
      return ok;
    },
    release(name) {
      if (ownedRows.delete(name)) ledger.release(name);
    },
  };

  function checkLedger(): void {
    if (shortfall) throw new RangeError('Wave 4 GPU ledger refused residency');
  }

  function undoStamp(): void {
    if (!mudStamp || !stampPixels || !basePixels || stampVersion < 0) return;
    if (mudStamp.texture.version === stampVersion) {
      stampPixels.set(basePixels);
      if (mudStamp.rect.w === 1) mudStamp.rect.w = baseStrength;
      mudStamp.texture.needsUpdate = true;
    }
    stampVersion = -1;
  }

  function stampImpacts(): void {
    if (!mudStamp || !stampPixels || !basePixels || !impactCount || !(mudStamp.rect.z > 0)) return;
    const { rect, texture } = mudStamp;
    basePixels.set(stampPixels);
    baseStrength = rect.w;
    if (!(baseStrength > 0)) stampPixels.fill(0);
    let changed = false;
    for (let i = 0; i < impactCount; i++) {
      const o = i * 3;
      const x = ((impacts[o] - rect.x) * rect.z + 0.5) * stampWidth - 0.5;
      const z = ((impacts[o + 1] - rect.y) * rect.z + 0.5) * stampHeight - 0.5;
      const radius = Math.max(impacts[o + 2] * 2 * rect.z, 1 / Math.min(stampWidth, stampHeight));
      const rx = radius * stampWidth, rz = radius * stampHeight;
      for (let b = Math.max(0, Math.ceil(z - rz)); b < stampHeight && b <= z + rz; b++) {
        for (let a = Math.max(0, Math.ceil(x - rx)); a < stampWidth && a <= x + rx; a++) {
          const dist = ((a - x) / rx) ** 2 + ((b - z) / rz) ** 2;
          const k = b * stampWidth + a, value = Math.round(255 * Math.max(0, 1 - dist));
          if (value > stampPixels[k]) { stampPixels[k] = value; changed = true; }
        }
      }
    }
    if (changed) {
      rect.w = 1;
      texture.needsUpdate = true;
      stampVersion = texture.version;
    } else if (!(baseStrength > 0)) stampPixels.set(basePixels);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    phase = 'idle';
    unlisten?.();
    undoStamp();
    try {
      driver?.dispose();
    } finally {
      try {
        physics.dispose();
        if (device) for (const kernel of kernels) device.physics.destroyKernel(kernel);
      } finally {
        kernels.length = 0;
        shared = null;
        cpuKinds.length = 0;
        for (const name of ownedRows) scopedLedger!.release(name);
      }
    }
  }

  try {
    if (device) {
      unlisten = ledger?.onShortfall(name => { if (ownedRows.has(name)) shortfall = true; });
      scopedLedger?.reserve(WAVE4_ENV_LEDGER_ROW, environmentBytes, 'env');
      checkLedger();
      const port = device.physics;
      // Keep the PhysicsGpu receiver intact and retain the kernels, which
      // PhysicsEnv only borrows from its scheduler.
      const trackedPort: PhysicsGpu = {
        createBuffer: (name, bytes, usage) =>
          name === 'physics.streamBitset' ? device.chart.streamBitset : port.createBuffer(name, bytes, usage),
        createTexture: (name, width, height, format) =>
          name === 'physics.caustics' && device.caustics ? device.caustics : port.createTexture(name, width, height, format),
        createKernel(name, wgsl) {
          const kernel = port.createKernel(name, wgsl);
          kernels.push(kernel);
          return kernel;
        },
        writeBuffer: (target, data, bytes) => port.writeBuffer(target, data, bytes),
        writeTexture: (target, data, width, height) => port.writeTexture(target, data, width, height),
        copyTexture: (src, dst) => port.copyTexture(src, dst),
        dispatch: (kernel, bindings, x, y, z) => port.dispatch(kernel, bindings, x, y, z),
        destroy(target) {
          if (target !== device.chart.streamBitset && target !== device.caustics) port.destroy(target);
        },
      };
      physics.mount(trackedPort);
      if (physics.bytesAllocated + chart!.texture.bytes !== environmentBytes || environmentBytes > PHYSICS_BUDGET_BYTES) {
        throw new RangeError('Wave 4 shared E3/E4 residency does not match the physics budget');
      }
      shared = physics.sharedResources()!;
      if (!device.caustics) port.writeTexture(shared.caustics, buildCausticTile(), CAUSTIC_SIZE, CAUSTIC_SIZE);
    }
    driver = createC4GpuDriver({ ...options.c4, ledger: device ? scopedLedger : undefined, smooth: !device });
    driver.syncCpuCulledWindow(options.window ?? null);
    checkLedger();
  } catch (error) {
    dispose();
    throw error;
  }
  const c4 = driver;

  function assertPhase(expected: Phase): void {
    if (disposed) throw new Error('Wave 4 bridge is disposed');
    if (phase !== expected) throw new Error(`Wave 4 bridge requires phase ${expected}, got ${phase}`);
  }

  function appendWater(rows: Float32Array, count: number): void {
    const limit = Math.min(count, Math.floor(rows.length / WATER_ROW));
    for (let i = 0; i < limit; i++) {
      const src = i * WATER_ROW;
      if (!Number.isFinite(rows[src + 3])) continue;
      const dst = waveRows.count++ * WATER_ROW;
      for (let j = 0; j < WATER_ROW; j++) waveRows.data[dst + j] = rows[src + j];
    }
  }

  function updatePhysics(input: Wave4FrameInput): boolean {
    const epochChanged = input.epoch !== dynamics.epoch;
    const replacing = remounted || epochChanged;
    undoStamp();
    const p = input.physics;
    envFrame.realDt = p.realDt; envFrame.elapsed = p.elapsed; envFrame.simRate = p.simRate;
    envFrame.focusX = p.focusX; envFrame.focusZ = p.focusZ;
    envFrame.farRTS = p.farRTS; envFrame.reducedMotion = p.reducedMotion; envFrame.backgroundResume = p.backgroundResume;
    envFrame.frozen = p.frozen; envFrame.paused = p.paused;
    envFrame.windX = p.windX; envFrame.windZ = p.windZ;
    envFrame.rain = p.rain; envFrame.daylight = p.daylight; envFrame.cover = p.cover; envFrame.sunVisible = p.sunVisible;
    envFrame.waterVisible = p.waterVisible; envFrame.riverDistance = p.riverDistance; envFrame.poolDistance = p.poolDistance;
    envFrame.cut = p.cut || input.c4.cut || replacing;
    envFrame.suppressedPlayback = p.suppressedPlayback || !(p.simRate < SIMRATE_SUPPRESS);
    const gate = physics.begin(envFrame, input.loads);
    const reset = gate.reset || gate.suppressed;
    const fresh = input.kinetic.serial > lastSnapshot;
    const step = !reset && gate.dt > 0 && gate.impulseScale > 0;
    if (gate.reset || (fresh && (reset || step))) lastSnapshot = input.kinetic.serial;

    focus[0] = envFrame.focusX; focus[1] = envFrame.focusZ;
    if (trunkSource.baked) fillTrunkCapsulesAt(trunkSource, focus, 0, trunks);
    else trunks.count = 0;
    impactCount = 0; impulseRows.count = 0;
    collectImpacts = step;
    // XPBD invalidates tokens on a cut. Settle the current window's outstanding
    // tokens first, so the contact producer can release their hidden instances.
    if (gate.reset && !replacing) {
      dynamics.fruit.drops.count = 0;
      flushFruit(dynamics.core, dynamics.fruit, ground, dynamicsEnv.queries);
    }
    dynamicsFrame.dt = envFrame.paused || reset ? 0 : gate.dt;
    dynamicsFrame.simRate = reset ? SIMRATE_SUPPRESS + 1 : envFrame.simRate;
    dynamicsFrame.cut = gate.reset;
    dynamicsFrame.epoch = input.epoch;
    dynamicsFrame.serial = input.c4.serial;
    updateDynamics(dynamics, dynamicsFrame, dynamicsEnv);
    collectImpacts = false;
    remounted = false;

    if (chart && device && shared) {
      const flow = device.chart.flow;
      chart.originX = flow.origin.x / FLOW_CHART_CELL_M;
      chart.originZ = flow.origin.y / FLOW_CHART_CELL_M;
      if (chartVersion !== flow.texture.version) {
        device.physics.writeBuffer(shared.streamBitset, flow.bits, FLOW_CHART_BITS_BYTES);
        chartVersion = flow.texture.version;
      }
    }

    wakes.count = 0;
    wakes.data = emptyRows.data;
    waveRows.count = 0;
    poses.bursts = emptyRows;
    if (step) {
      if (fresh) {
        const events = input.kinetic;
        wakes.count = Math.min(events.wakes.count, MAX_WAKES, Math.floor(events.wakes.data.length / EVENT_FLOATS));
        wakes.data = events.wakes.data;
        poses.bursts = events.bursts;
        appendWater(events.water.data, Math.min(events.water.count, MAX_WATER));
      }
      appendWater(dynamics.fruit.water, dynamics.fruit.waterCount);
      appendWater(impulseRows.data, impulseRows.count);
    }
    poses.serial++;
    // A cut clears the textures and queued stamps. The next normal step, not
    // the cut itself, is the first frame allowed to publish a field.
    if (reset) needsFieldStep = true;
    else if (gate.dt > 0 && !envFrame.paused) needsFieldStep = false;
    if (needsFieldStep) gate.suppressed = true;
    physics.compute(poses);
    checkLedger();
    return gate.reset;
  }

  function begin(input: Wave4FrameInput): void {
    assertPhase('idle');
    try {
      const cut = updatePhysics(input);
      if (renderer) {
        const frame = input.c4;
        gpuFrame.serial = frame.serial; gpuFrame.origin = frame.origin; gpuFrame.previousOrigin = frame.previousOrigin;
        gpuFrame.viewProj = frame.viewProj; gpuFrame.previousViewProj = frame.previousViewProj;
        gpuFrame.viewMatrix = frame.viewMatrix; gpuFrame.rotation = frame.rotation; gpuFrame.lightViewProj = frame.lightViewProj;
        gpuFrame.depth = frame.depth; gpuFrame.width = frame.width; gpuFrame.height = frame.height;
        gpuFrame.cut = cut;
        c4.beginFrame(gpuFrame);
      } else {
        writeOrigin(origin, input.c4.origin);
        if (cut) previousOrigin.set(origin);
        else if (input.c4.previousOrigin) writeOrigin(previousOrigin, input.c4.previousOrigin);
        c4.skinning.setView(origin, previousOrigin);
        if (cut) c4.skinning.cut();
      }
      // Borrow the input through cull/buildHiZ. No per-frame hook closures.
      currentFrame = input.c4;
      checkLedger();
      phase = 'begun';
    } catch (error) {
      dispose();
      throw error;
    }
  }
  let currentFrame: C4FrameInput;

  function cull(): void {
    assertPhase('begun');
    try {
      if (renderer) {
        c4.runSkinning(renderer);
        c4.cullPrevious(renderer);
      } else {
        c4.skinning.runReference();
        for (let view = 0; view < c4.culler.views; view++) {
          const matrix = view === 0 ? currentFrame.viewProj : currentFrame.lightViewProj?.[view - 1];
          if (matrix) copyProjection(projection, matrix);
          for (let i = 0; i < cpuKinds.length; i++) {
            const { handle, lists } = cpuKinds[i];
            const draw = matrix && (view === 0 || (handle.cullKind.lightMask & (1 << (view - 1))) !== 0);
            const count = draw ? c4.culler.reference(projection, null, 0, 0, handle, lists[view]) : 0;
            (handle.indirect.array as Uint32Array)[view * INDIRECT_WORDS + INDIRECT.instanceCount] = count;
          }
        }
      }
      checkLedger();
      phase = 'culled';
    } catch (error) {
      dispose();
      throw error;
    }
  }

  function prepass(hooks: Wave4FrameHooks): void {
    assertPhase('culled');
    try {
      stampImpacts();
      hooks.drawPrepass();
      if (renderer) c4.markPrepassComplete();
      checkLedger();
      phase = 'prepassed';
    } catch (error) {
      dispose();
      throw error;
    }
  }

  function buildHiZ(): void {
    assertPhase('prepassed');
    try {
      if (renderer) c4.buildHiZ(renderer, currentFrame.depth);
      checkLedger();
      phase = 'hizBuilt';
    } catch (error) {
      dispose();
      throw error;
    }
  }

  function retest(hooks: Wave4FrameHooks): boolean {
    assertPhase('hizBuilt');
    try {
      let pending = false;
      if (renderer) {
        if (c4.cullRetest(renderer)) {
          if (hooks.drawRetest) hooks.drawRetest();
          else if (hooks.externalRetestDraw) pending = true;
          else throw new Error('Wave 4 retest survivors require a draw consumer');
        }
        c4.endFrame();
      } else {
        previousOrigin.set(origin);
      }
      checkLedger();
      phase = 'idle';
      return pending;
    } catch (error) {
      dispose();
      throw error;
    }
  }

  return {
    physics: physics as Pick<PhysicsEnv, 'bank' | 'canopy' | 'cascade' | 'localBend' | 'bytesAllocated'
      | 'windBinding' | 'waveBinding' | 'readWaterRings'>,
    dynamics, trunks,
    skinning: c4.skinning as Omit<C4GpuDriver['skinning'],
      'setView' | 'cut' | 'run' | 'runReference' | 'dispose' | 'registerKind' | 'acquire' | 'release'>,
    get environmentBytes() { return disposed ? 0 : environmentBytes; },
    get hiZ() { return c4.hiZ; },
    get sharedResources() { return shared; },
    get disposed() { return disposed; },
    get phase() { return phase; },
    remount(trunkInputs: Wave4Options['trunks'], window: CpuCulledWindowLike | null) {
      assertPhase('idle');
      const source = createTrunkSource(...trunkInputs);
      c4.syncCpuCulledWindow(window);
      trunkSource = source;
      remounted = true;
    },
    registerSkinKind(kind: SkinKind) {
      assertPhase('idle');
      return c4.registerSkinKind(kind);
    },
    acquireSkinJob: c4.acquireSkinJob,
    releaseSkinJob: c4.releaseSkinJob,
    registerCullKind(kind: Wave4CullKind): CullHandleRuntime {
      assertPhase('idle');
      if ((!renderer) !== (kind.cpuOwned === true)) throw new Error('Wave 4 CPU fallback requires explicit cpuOwned: true');
      try {
        const handle = c4.registerCullKind(kind);
        if (!renderer) {
          const visible = handle.visible.array as Uint32Array;
          const lists = Array.from({ length: c4.culler.views }, (_, view) =>
            visible.subarray(handle.visibleBase(view), handle.visibleBase(view) + kind.maxInstances));
          const entry = { handle, lists };
          cpuKinds.push(entry);
          const release = handle.dispose.bind(handle);
          handle.dispose = () => {
            const index = cpuKinds.indexOf(entry);
            if (index >= 0) cpuKinds.splice(index, 1);
            release();
          };
        }
        return handle;
      } catch (error) {
        if (shortfall) dispose();
        throw error;
      }
    },
    begin, cull, prepass, buildHiZ, retest,
    step(input: Wave4FrameInput, hooks: Wave4FrameHooks): boolean {
      begin(input);
      cull();
      prepass(hooks);
      buildHiZ();
      return retest(hooks);
    },
    dispose,
  };
}
