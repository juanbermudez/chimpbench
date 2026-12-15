import { Matrix4, type DataTexture, type Texture, type Vector3, type WebGPURenderer } from 'three/webgpu';
import { AttributeType } from 'three/src/renderers/common/Constants.js';
import type { World } from '../../types';
import { MAX_ACTORS, type KineticSnapshot, type LimbInfo, type SupportLoads } from '../env/env-contract';
import type { EnvWindow, FieldEnv } from '../env/field-env';
import { WAVE_DX, waveWants } from '../env/physics-env';
import type { SharedUniforms } from '../env/shared';
import { FIELD_TREE_REACH } from '../env/vegetation';
import { createContactSurface, flushFruit, wrapGroundQueries } from '../physics';
import { C4_LEDGER_ROWS } from './c4-gpu-driver';
import { createEmptyKinetics } from './env-bridge-stub';
import type { EnvFrame } from './env-passes';
import type { GpuLedger } from './ledger';
import type { GpuFormat, GpuKernel, GpuResource, PhysicsFrameInput } from './physics-env';
import { CAUSTIC_TILE_BYTES, FLOW_CHART_BITS_BYTES, FLOW_CHART_BYTES, FLOW_DRY_DEPTH_M } from './stream-optics';
import type { PhysicalWaterResources } from './tsl-water';
import { createWave4Bridge, WAVE4_ENV_LEDGER_ROW, type Wave4FrameInput, type Wave4Gpu } from './w4-bridge';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const E3_SHARED_BYTES = FLOW_CHART_BYTES + FLOW_CHART_BITS_BYTES + CAUSTIC_TILE_BYTES;
const NO_DRAW = { drawPrepass() {} };
const BUFFER_COPY_DST = 0x08, BUFFER_UNIFORM = 0x40, BUFFER_STORAGE = 0x80;
const TEXTURE_COPY_SRC = 0x01, TEXTURE_COPY_DST = 0x02, TEXTURE_BINDING = 0x04, TEXTURE_STORAGE = 0x08;

export interface Wave4SceneGpu {
  readonly gpu: Wave4Gpu;
  prepare(x: number, z: number, wet: boolean): void;
  submit(): void;
  dispose(keepWindowWater?: boolean): void;
}

type SceneGpuFactory = (water: PhysicalWaterResources, epoch: number) => Wave4SceneGpu | undefined;

interface NativeResource extends GpuResource {
  readonly buffer?: GPUBuffer;
  readonly texture?: GPUTexture;
  view?: GPUTextureView;
}
interface NativeKernel extends GpuKernel {
  readonly pipeline: GPUComputePipeline;
  readonly layout: GPUBindGroupLayout;
  readonly groups: { handles: readonly (GPUBuffer | GPUTextureView)[]; group: GPUBindGroup }[];
}

type BackendStore = { get(object: object): { texture?: GPUTexture; buffer?: GPUBuffer } };
type StorageAttributes = {
  update(attribute: PhysicalWaterResources['chart']['bitsAttribute'], type: typeof AttributeType.STORAGE): void;
  delete(attribute: PhysicalWaterResources['chart']['bitsAttribute']): void;
};

/** Encode native E4 compute on the renderer's device. Three owns the shared E3 objects. */
export function createWave4SceneGpu(renderer: WebGPURenderer, device: GPUDevice, ledger: GpuLedger,
                                    water: PhysicalWaterResources, epoch: number): Wave4SceneGpu | undefined {
  const backend = renderer.backend as unknown as BackendStore & { isWebGPUBackend?: boolean };
  const attributes = (renderer as unknown as { _attributes?: StorageAttributes })._attributes;
  if (!backend.isWebGPUBackend || !attributes || typeof renderer.compute !== 'function') return;
  const { chart, caustics } = water;
  const waterRow = 'env:w3:water:' + epoch;
  let encoder: GPUCommandEncoder | undefined;
  let ownsBitset = false, ownsChart = false, reservedWater = false;
  let chartVersion = -1;
  const chartResource = { label: 'E3.flow', bytes: FLOW_CHART_BYTES, texture: undefined as GPUTexture | undefined,
    view: undefined as GPUTextureView | undefined };
  const bitset = { label: 'E3.stream-bits', bytes: FLOW_CHART_BITS_BYTES, buffer: undefined as GPUBuffer | undefined };
  const queue = device.queue;
  const commandDescriptor = { label: 'Wave 4 environment' };
  const source = { texture: undefined as unknown as GPUTexture };
  const destination = { texture: undefined as unknown as GPUTexture };
  const extent = { width: 0, height: 0 };
  const textureLayout = { offset: 0, bytesPerRow: 0 };

  function ownsWaterRow() { return reservedWater && ledger.rows().get(waterRow) === E3_SHARED_BYTES; }
  function commands() { return encoder ??= device.createCommandEncoder(commandDescriptor); }
  function initWater() {
    if (!backend.get(chart.texture).texture) ownsChart = ownsWaterRow();
    renderer.initTexture(chart.texture);
    const texture = backend.get(chart.texture).texture;
    if (!texture) throw new Error('Wave 4 could not bind the resident E3 flow chart');
    if (chartResource.texture !== texture) {
      chartResource.texture = texture;
      chartResource.view = texture.createView();
    }
    if (!bitset.buffer) {
      ownsBitset = !backend.get(chart.bitsAttribute).buffer;
      attributes!.update(chart.bitsAttribute, AttributeType.STORAGE);
      bitset.buffer = backend.get(chart.bitsAttribute).buffer;
      if (!bitset.buffer) throw new Error('Wave 4 could not bind the resident E3 stream bitset');
    }
  }

  function bindingGroup(kernel: NativeKernel, resources: readonly GpuResource[]): GPUBindGroup {
    for (let i = 0; i < kernel.groups.length; i++) {
      const entry = kernel.groups[i];
      let match = true;
      for (let j = 0; j < resources.length; j++) {
        const native = resources[j] as NativeResource;
        if (entry.handles[j] !== (native.buffer ?? native.view)) { match = false; break; }
      }
      if (match) return entry.group;
    }
    const entries = resources.map((resource, binding) => {
      const native = resource as NativeResource;
      const value = native.buffer ? { buffer: native.buffer } : native.view!;
      return { binding, resource: value };
    });
    const group = device.createBindGroup({ layout: kernel.layout, entries });
    kernel.groups.push({ handles: resources.map(resource => {
      const native = resource as NativeResource;
      return native.buffer ?? native.view!;
    }), group });
    return group;
  }

  const gpu: Wave4Gpu = {
    renderer,
    chart: { texture: chartResource, streamBitset: bitset, flow: chart },
    caustics: { label: caustics.name || 'E3.caustics', bytes: CAUSTIC_TILE_BYTES },
    physics: {
      createBuffer(label, bytes, kind) {
        const usage = BUFFER_COPY_DST | (kind === 'storage' ? BUFFER_STORAGE : BUFFER_UNIFORM);
        const buffer = ledger.within(WAVE4_ENV_LEDGER_ROW, 'env', () => device.createBuffer({ label, size: bytes, usage }));
        return { label, bytes, buffer } satisfies NativeResource;
      },
      createTexture(label: string, width: number, height: number, format: GpuFormat) {
        const usage = TEXTURE_BINDING | TEXTURE_COPY_SRC | TEXTURE_COPY_DST |
          (format === 'rgba16float' ? TEXTURE_STORAGE : 0);
        const texture = ledger.within(WAVE4_ENV_LEDGER_ROW, 'env', () => device.createTexture({ label, size: { width, height }, format, usage }));
        try {
          return { label, bytes: width * height * (format === 'rgba16float' ? 8 : 1), texture, view: texture.createView() } satisfies NativeResource;
        } catch (error) { texture.destroy(); throw error; }
      },
      createKernel(label, code) {
        const module = device.createShaderModule({ label, code });
        const pipeline = device.createComputePipeline({ label, layout: 'auto', compute: { module, entryPoint: 'main' } });
        return { label, pipeline, layout: pipeline.getBindGroupLayout(0), groups: [] } satisfies NativeKernel;
      },
      destroyKernel(kernel) { (kernel as NativeKernel).groups.length = 0; },
      writeBuffer(target, data, bytes) {
        if (bytes) queue.writeBuffer((target as NativeResource).buffer!, 0, data.buffer, data.byteOffset, bytes);
      },
      writeTexture(target, data, width, height) {
        destination.texture = (target as NativeResource).texture!;
        extent.width = width; extent.height = height;
        textureLayout.offset = data.byteOffset;
        textureLayout.bytesPerRow = target.bytes / height;
        queue.writeTexture(destination, data.buffer, textureLayout, extent);
      },
      copyTexture(from, to) {
        source.texture = (from as NativeResource).texture!;
        destination.texture = (to as NativeResource).texture!;
        extent.width = source.texture.width; extent.height = source.texture.height;
        commands().copyTextureToTexture(source, destination, extent);
      },
      dispatch(resource, bindings, x, y, z) {
        const kernel = resource as NativeKernel;
        const group = bindingGroup(kernel, bindings);
        const pass = commands().beginComputePass();
        pass.setPipeline(kernel.pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(x, y, z);
        pass.end();
      },
      destroy(resource) {
        const native = resource as NativeResource;
        native.buffer?.destroy();
        native.texture?.destroy();
      },
    },
  };
  const batch: GPUCommandBuffer[] = [undefined!];
  return {
    gpu,
    prepare(x, z, wet) {
      if (wet) water.update(x, z);
      if (chartVersion !== chart.texture.version) {
        if (!ledger.rows().has(waterRow)) {
          if (!ledger.reserve(waterRow, E3_SHARED_BYTES, 'env')) throw new RangeError('Wave 4 GPU ledger refused E3 shared residency');
          reservedWater = true;
        }
        ledger.within(waterRow, 'env', initWater);
        chartVersion = chart.texture.version;
      }
    },
    submit() {
      if (!encoder) return;
      batch[0] = encoder.finish();
      encoder = undefined;
      try { queue.submit(batch); } finally { batch[0] = undefined!; }
    },
    dispose(keepWindowWater) {
      encoder = undefined;
      // Wave 3 takes over the row by extending its forecast for its own bindings.
      const releaseWater = ownsWaterRow();
      try {
        if (ownsBitset) {
          if (keepWindowWater && !releaseWater && ledger.rows().has(waterRow)) {
            // The window's water material may already bind this buffer.
            chart.texture.addEventListener('dispose', function releaseStreamBits() {
              chart.texture.removeEventListener('dispose', releaseStreamBits);
              attributes!.delete(chart.bitsAttribute);
            });
          } else attributes!.delete(chart.bitsAttribute);
        }
      } finally {
        try { if (releaseWater && ownsChart) chart.texture.dispose(); }
        finally {
          if (releaseWater) ledger.release(waterRow);
          ownsBitset = ownsChart = reservedWater = false;
          bitset.buffer = chartResource.texture = chartResource.view = undefined;
        }
      }
    },
  };
}

function newLimb(): LimbInfo {
  return { ax: 0, ay: 0, az: 0, radius: 0, bx: 0, by: 0, bz: 0, lobeRadius: 0, u: 0, tipRadius: 0, objSlot: -1, limbIndex: -1 };
}
function copyLimb(to: LimbInfo, from: LimbInfo) {
  to.ax = from.ax; to.ay = from.ay; to.az = from.az; to.radius = from.radius;
  to.bx = from.bx; to.by = from.by; to.bz = from.bz; to.lobeRadius = from.lobeRadius;
  to.u = from.u; to.tipRadius = from.tipRadius; to.objSlot = from.objSlot; to.limbIndex = from.limbIndex;
}
function ledgerRefused(error: unknown): boolean {
  return error instanceof RangeError && /ledger|fit the GPU|cull view matrices/.test(error.message);
}

function usableDepth(depth?: Texture): boolean {
  const image = depth?.image as { width: number; height: number } | null | undefined;
  return !!image && Number.isInteger(image.width) && image.width > 0 && Number.isInteger(image.height) && image.height > 0;
}

interface SceneWave4Options {
  readonly ledger: GpuLedger;
  readonly world: Pick<World, 'trees'>;
  readonly field?: Pick<FieldEnv, 'treesNear'> | null;
  readonly uniforms: SharedUniforms;
  readonly stamp: DataTexture;
}

/** Own the bridge for exactly the window that supplied its queries and GPU chart. */
export function createWave4Scene({ ledger, world, field, uniforms, stamp }: SceneWave4Options) {
  let win: EnvWindow | undefined, water: PhysicalWaterResources | undefined, epoch = -1;
  let native: Wave4SceneGpu | undefined, bridge: ReturnType<typeof createWave4Bridge> | undefined;
  let gpuFactory: SceneGpuFactory | undefined, bones: DataTexture | undefined;
  let ground: ReturnType<typeof wrapGroundQueries> | undefined;
  let gpuRefused = false, serial = -1, completed = -1;
  let reset = true, waterAwake = false;

  const depthView = new Matrix4(), previousDepthView = new Matrix4();
  const frame: Mutable<Wave4FrameInput> = {
    epoch: -1, loads: undefined!, kinetic: createEmptyKinetics(), c4: undefined!, physics: undefined!,
  };
  const c4: Mutable<Wave4FrameInput['c4']> = {
    serial: 0, origin: new Float64Array(3), viewProj: depthView, previousViewProj: previousDepthView,
    cut: true, depth: undefined!, width: 0, height: 0,
  };
  const physics: PhysicsFrameInput = {
    realDt: 0, elapsed: 0, simRate: 1, focusX: 0, focusZ: 0, farRTS: false, reducedMotion: false,
    cut: true, frozen: false, paused: false, suppressedPlayback: false, backgroundResume: false,
    windX: 0, windZ: 0, rain: 0, daylight: 0, cover: 0, sunVisible: 0, waterVisible: false,
    riverDistance: Infinity, poolDistance: Infinity,
  };
  frame.c4 = c4;
  frame.physics = physics;
  const contact = createContactSurface();
  // Creature support collection resolves the seed before E4 begins. Cache the
  // corresponding geometry by the exact (tree, limb index) packed in SupportLoads.
  const limbTrees = new Float64Array(MAX_ACTORS * 2);
  const limbs = Array.from({ length: limbTrees.length }, newLimb);
  let limbCount = 0, nextLimb = 0;
  function limbSlot(treeId: number, index: number): number {
    for (let i = 0; i < limbCount; i++) if (limbTrees[i] === treeId && limbs[i].limbIndex === index) return i;
    return -1;
  }
  function limbInfo(treeId: number, seed: number, out: LimbInfo) {
    if (!win?.vegetation.limbInfo(treeId, seed, out)) return false;
    let at = limbSlot(treeId, out.limbIndex);
    if (at < 0) {
      at = nextLimb;
      nextLimb = (nextLimb + 1) % limbs.length;
      if (limbCount < limbs.length) limbCount++;
      limbTrees[at] = treeId;
    }
    copyLimb(limbs[at], out);
    return true;
  }
  const limbSource = { limbInfo, limbGeometry(treeId: number, index: number, out: LimbInfo) {
    const at = limbSlot(treeId, index);
    if (at < 0) return false;
    copyLimb(out, limbs[at]);
    return true;
  } };
  const sceneLedger: GpuLedger = {
    ...ledger,
    get capBytes() { return ledger.capBytes; },
    reserve(name, bytes, owner) {
      // Wave 3 already owns the chart, stream bitset and caustic tile forecast.
      return ledger.reserve(name, name === WAVE4_ENV_LEDGER_ROW ? bytes - E3_SHARED_BYTES : bytes, owner);
    },
  };

  function release() {
    try { bridge?.dispose(); }
    finally {
      bridge = undefined;
      native?.dispose();
      native = undefined;
      win = water = ground = undefined;
      serial = completed = -1;
      limbCount = nextLimb = 0;
      reset = true;
      gpuRefused = waterAwake = false;
    }
  }
  function fallback() {
    try { bridge?.dispose(); }
    finally {
      bridge = undefined;
      const retiring = native;
      native = undefined;
      gpuRefused = reset = true;
      retiring?.dispose(true);
    }
  }

  function resumeOnCpu(beginCurrent = false) {
    fallback();
    bridge = open();
    if (beginCurrent) {
      bridge.begin(frame);
      reset = false;
    }
  }

  function open() {
    const window = win!, { terrain, vegetation } = window;
    if (!gpuRefused && water && usableDepth(c4.depth)) native ??= gpuFactory?.(water, epoch);
    ground ??= wrapGroundQueries(terrain);
    const options = {
      environment: {
        limbs: limbSource,
        mask: { blocked(x: number, z: number) {
          return !terrain.contactSurface((x + 0.5) * WAVE_DX, (z + 0.5) * WAVE_DX, contact) ||
            !(contact.waterY - contact.solidY > FLOW_DRY_DEPTH_M);
        } },
        cover: { coverPermille: (x: number, z: number) => Math.round(1000 * terrain.coverAt((x + 0.5) * WAVE_DX, (z + 0.5) * WAVE_DX)) },
        ground: { groundMm: (x: number, z: number) => Math.round(1000 * terrain.height(x * 0.01, z * 0.01)) },
      },
      c4: { bones: bones!, skinCapacity: 0, lightViews: 0 },
      ground, queries: vegetation, window,
      trunks: [vegetation, field?.treesNear(window.origin[0], window.origin[1], FIELD_TREE_REACH + 2) ?? world.trees,
        terrain.height] satisfies Parameters<typeof createWave4Bridge>[0]['trunks'],
      mudStamp: { texture: stamp, rect: uniforms.uContactRect.value },
    };
    if (!gpuRefused && native) {
      try {
        const mounted = createWave4Bridge({ ...options, gpu: native.gpu, ledger: sceneLedger });
        ledger.own(C4_LEDGER_ROWS.hiZ, 'core', ...mounted.hiZ);
        return mounted;
      } catch (error) {
        if (!ledgerRefused(error)) throw error;
        fallback();
      }
    }
    return createWave4Bridge(options);
  }

  return {
    configure(rows: DataTexture, depth: Texture | undefined, makeGpu?: SceneGpuFactory) {
      bones = rows;
      c4.depth = depth!; // The GPU phases require a usable depth; CPU phases never read it.
      gpuFactory = makeGpu;
    },
    mount(next: EnvWindow, nextEpoch: number, nextWater?: PhysicalWaterResources) {
      if (win === next && epoch === nextEpoch) return;
      release();
      win = next; epoch = nextEpoch; water = nextWater;
    },
    unmount(window: EnvWindow) { if (window === win) release(); },
    limbInfo,
    settleBeforeReset(cut: boolean) {
      if (!cut || !bridge || !win || !ground) return;
      const { core, fruit } = bridge.dynamics;
      fruit.drops.count = 0;
      flushFruit(core, fruit, ground, win.vegetation);
    },
    branchOffset(treeId: number, seed: number, out: Vector3, u?: number, previous?: boolean, tangentDelta?: Vector3) {
      return bridge?.physics.bank.branchOffset(treeId, seed, out, u, previous, tangentDelta) ?? false;
    },
    begin(env: EnvFrame, loads: SupportLoads) {
      if (!win || !bones || serial === env.serial) return;
      if (env.win !== win || env.epoch !== epoch) throw new Error('Wave 4 frame uses a stale window');
      if (native && !usableDepth(c4.depth)) fallback();
      bridge ??= open();
      const terrain = win.terrain, x = env.focusX, z = env.focusZ;
      c4.serial = env.serial; c4.width = env.width; c4.height = env.height;
      c4.cut = reset || env.cut || env.resetHistory;
      c4.viewMatrix = env.camera.matrixWorldInverse;
      const origin = c4.origin as Float64Array;
      origin[0] = win.origin[0]; origin[2] = win.origin[1];
      // Draw-space C4 uses view-relative groups. Fold the window origin into
      // both camera projections without changing the scene's matrices.
      depthView.copy(env.currVP);
      previousDepthView.copy(env.prevVP);
      for (let i = 0; i < 4; i++) {
        const cur = depthView.elements, prev = previousDepthView.elements;
        cur[i + 12] += cur[i] * origin[0] + cur[i + 8] * origin[2];
        prev[i + 12] += prev[i] * origin[0] + prev[i + 8] * origin[2];
      }
      physics.realDt = env.dt; physics.elapsed = env.elapsed; physics.simRate = env.simRate;
      physics.focusX = x; physics.focusZ = z;
      physics.farRTS = env.farRTS; physics.reducedMotion = env.reducedMotion; physics.cut = c4.cut;
      physics.paused = env.simRate === 0; physics.frozen = env.dt === 0;
      physics.windX = uniforms.uWind.value * env.env.windDir.x;
      physics.windZ = uniforms.uWind.value * env.env.windDir.y;
      physics.rain = uniforms.uRain.value; physics.daylight = env.env.daylight;
      physics.cover = terrain.coverAt(x, z); physics.sunVisible = 1 - env.env.cloud;
      physics.riverDistance = terrain.riverDistance(x, z); physics.poolDistance = terrain.poolDistance(x, z);
      physics.waterVisible = win.water.mesh.visible && !env.farRTS && win.water.mesh.parent?.visible !== false;
      waterAwake = waveWants(waterAwake && !c4.cut, physics.waterVisible, physics.riverDistance, physics.poolDistance);
      frame.loads = loads; frame.epoch = epoch;
      try { bridge.begin(frame); }
      catch (error) {
        if (!ledgerRefused(error)) throw error;
        resumeOnCpu(true);
      }
      serial = env.serial;
      reset = false;
    },
    compute(env: EnvFrame, poses: KineticSnapshot) {
      if (!bridge || serial !== env.serial || bridge.phase !== 'begun') return;
      frame.kinetic = poses;
      if (native && !usableDepth(c4.depth)) resumeOnCpu(true);
      if (native) {
        try { native.prepare(env.focusX, env.focusZ, waterAwake && env.simRate < 180 && !c4.cut); }
        catch (error) {
          if (!ledgerRefused(error)) throw error;
          // Poses are published but unconsumed, so CPU can run this same serial.
          resumeOnCpu(true);
        }
      }
      try {
        bridge!.cull();
        native?.submit();
        bridge!.prepass(NO_DRAW);
      } catch (error) {
        if (!ledgerRefused(error)) throw error;
        resumeOnCpu();
      }
    },
    finish(nextSerial: number, renderer?: WebGPURenderer) {
      if (!bridge || serial !== nextSerial || completed === serial || bridge.phase !== 'prepassed') return;
      if (native && !usableDepth(c4.depth)) {
        resumeOnCpu();
        return;
      }
      const runningOnGpu = !!native;
      if (runningOnGpu && !renderer) return;
      const target = runningOnGpu ? renderer!.getRenderTarget() : null;
      const mrt = runningOnGpu ? renderer!.getMRT() : null;
      try {
        if (runningOnGpu) { renderer!.setRenderTarget(null); renderer!.setMRT(null); }
        bridge.buildHiZ();
        bridge.retest(NO_DRAW);
        completed = serial;
      } catch (error) {
        if (!ledgerRefused(error)) throw error;
        resumeOnCpu();
      } finally {
        if (runningOnGpu) { renderer!.setRenderTarget(target); renderer!.setMRT(mrt); }
      }
    },
    get bridge() { return bridge; },
    dispose: release,
  };
}
