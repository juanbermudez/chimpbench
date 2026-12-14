// Wave E4 physics coordinator. Owns the environment physics GPU resources and
// drives them through Fable's shared compute scheduler (the PhysicsGpu port).
//
// Budget: everything here fits 3.5 MiB and adds no sampler bindings; every
// physics read in WGSL is a samplerless textureLoad. Per-frame work reuses
// preallocated views; nothing is allocated after mount.

import type { KineticSnapshot, SupportLoads } from '../env/env-contract';
import {
  BranchBank, BRANCH_SLOTS, BRANCH_SLOT_BYTES, CanopyWeather, CascadePool, CASCADE_CAPACITY, GateTracker,
  LocalBendSources, PARTICLE_BYTES, WAVE_C2, WAVE_DISPATCH, WAVE_DX, WAVE_FLUX_WGSL, WAVE_HEIGHT_WGSL,
  WAVE_MAX_STAMPS, WAVE_N, WavePDE, WIND_DISPATCH, WIND_KERNEL_WGSL, WIND_N, waveFade, WAKE_DECAY_RATE, WIND_CELL_M,
  BRANCH_WGSL, AMBIENT_WIND_WGSL,
  type CascadeTier, type CoverSource, type EnvGate, type GateInput, type GroundHeight, type LimbSource, type WaterMask,
} from '../env/physics-env';

export const PHYSICS_BUDGET_BYTES = 3_670_016;
export const PHYSICS_REMAINING_BYTES = 1_048_576;
export const MAX_SAMPLERS_PER_STAGE = 6;

/** Fixed allocations from the E4 ledger. */
export const PHYSICS_FIXED = {
  wind: 2 * WIND_N * WIND_N * 8,
  wave: 3 * WAVE_N * WAVE_N * 8,
  flow: WAVE_N * WAVE_N * 8,
  cascade: CASCADE_CAPACITY.high * PARTICLE_BYTES,
} as const;

/** Everything else, drawn from the 1 MiB remainder. */
export const PHYSICS_REMAINING = {
  branches: BRANCH_SLOTS * BRANCH_SLOT_BYTES,
  waveFlux: WAVE_N * WAVE_N * 4,
  wakeEvents: 64 * 32,
  waveStamps: WAVE_MAX_STAMPS * 16,
  bursts: 16 * 32,
  compactedIds: CASCADE_CAPACITY.high * 4,
  rainSeeds: 4096,
  caustics: 128 * 128 * 4,
  windParams: 256,
  waveParams: 256,
} as const;

export function ledgerTotal(): { fixed: number; remaining: number; total: number } {
  let fixed = 0, remaining = 0;
  for (const v of Object.values(PHYSICS_FIXED)) fixed += v;
  for (const v of Object.values(PHYSICS_REMAINING)) remaining += v;
  return { fixed, remaining, total: fixed + remaining };
}

/** Sampler bindings declared by a WGSL module (sampler or sampler_comparison). */
export function wgslSamplerCount(wgsl: string): number {
  return (wgsl.match(/var\s+\w+\s*:\s*sampler(?:_comparison)?\b/g) ?? []).length;
}
export const PHYSICS_KERNELS: Readonly<Record<string, string>> = {
  wind: WIND_KERNEL_WGSL,
  waveFlux: WAVE_FLUX_WGSL,
  waveHeight: WAVE_HEIGHT_WGSL,
  branchEval: BRANCH_WGSL,
  ambientWind: AMBIENT_WIND_WGSL,
};
/** Samplers physics adds to any consumer stage. */
export const PHYSICS_SAMPLERS_PER_STAGE = Object.values(PHYSICS_KERNELS).reduce((n, s) => Math.max(n, wgslSamplerCount(s)), 0);
/** True when a consumer stage with `existing` samplers stays within six after physics. */
export function samplerBudgetOk(existing: number): boolean {
  return existing + PHYSICS_SAMPLERS_PER_STAGE <= MAX_SAMPLERS_PER_STAGE;
}

export type GpuFormat = 'rgba16float';
export interface GpuResource { readonly label: string; readonly bytes: number }
export interface GpuKernel { readonly label: string }
/**
 * The slice of Fable's compute scheduler physics needs. Fable implements it
 * on the one device; tests use a recording fake.
 */
export interface PhysicsGpu {
  createBuffer(label: string, bytes: number, usage: 'storage' | 'uniform'): GpuResource;
  createTexture(label: string, width: number, height: number, format: GpuFormat): GpuResource;
  createKernel(label: string, wgsl: string): GpuKernel;
  /** Upload the first byteLength bytes of data. */
  writeBuffer(target: GpuResource, data: ArrayBufferView, byteLength: number): void;
  writeTexture(target: GpuResource, data: ArrayBufferView, width: number, height: number): void;
  copyTexture(src: GpuResource, dst: GpuResource): void;
  dispatch(kernel: GpuKernel, bindings: readonly GpuResource[], x: number, y: number, z: number): void;
  destroy(resource: GpuResource): void;
}

export interface PhysicsBinding { current: GpuResource; previous: GpuResource; originX: number; originZ: number }

export interface PhysicsFrameInput extends GateInput {
  /** Ambient wind at canopy height in m/s. */
  windX: number;
  windZ: number;
  rain: number;
  daylight: number;
  cover: number;
  sunVisible: number;
  /** Water state near the focus, from terrain. */
  waterVisible: boolean;
  riverDistance: number;
  poolDistance: number;
}

export interface PhysicsEnvOptions {
  tier: CascadeTier;
  limbs: LimbSource;
  mask: WaterMask;
  cover: CoverSource;
  ground: GroundHeight;
}

// Float32 to IEEE half, round to nearest even, no allocation.
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
export function toHalf(v: number): number {
  f32[0] = v;
  const x = u32[0], sign = (x >>> 16) & 0x8000, exp = (x >>> 23) & 0xff, mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  const e = exp - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    const m = mant | 0x800000, shift = 14 - e;
    let h = m >>> shift;
    const rem = m & ((1 << shift) - 1), half = 1 << (shift - 1);
    if (rem > half || (rem === half && (h & 1))) h++;
    return sign | h;
  }
  let h = sign | (e << 10) | (mant >>> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (h & 1))) h++;
  return h;
}

export class PhysicsEnv {
  readonly tracker = new GateTracker();
  readonly bank: BranchBank;
  readonly wave: WavePDE;
  readonly cascade: CascadePool;
  readonly canopy: CanopyWeather;
  /** WebGL2 fallback only: 24 local bend sources instead of the wake grid. */
  readonly localBend: LocalBendSources | null;
  readonly gpuTier: boolean;
  /** Dispatches issued by the last compute(), for scheduling and tests. */
  lastDispatches = 0;
  lastWaveDispatches = 0;
  bytesAllocated = 0;

  private gpu: PhysicsGpu | null = null;
  private readonly owned: GpuResource[] = [];
  private windTex: GpuResource[] = [];
  private waveTex: GpuResource[] = [];
  private waveDisplayed: GpuResource | null = null;
  private flowTex: GpuResource | null = null;
  private buffers: Record<string, GpuResource> = {};
  private kernels: Record<string, GpuKernel> = {};
  private windBind: GpuResource[] = [];
  private fluxBind: GpuResource[] = [];
  private heightBind: GpuResource[] = [];
  private readonly windOut = { current: null as GpuResource | null, previous: null as GpuResource | null, originX: 0, originZ: 0 };
  private readonly waveOut = { current: null as GpuResource | null, previous: null as GpuResource | null, originX: 0, originZ: 0 };
  private windCur = 0;
  private waveCur = 0;
  private windOx = 0;
  private windOz = 0;
  private windValid = false;
  private readonly windParams = new ArrayBuffer(32);
  private readonly windI = new Int32Array(this.windParams);
  private readonly windF = new Float32Array(this.windParams);
  private readonly windU = new Uint32Array(this.windParams);
  private readonly waveParams = new ArrayBuffer(48);
  private readonly waveI = new Int32Array(this.waveParams);
  private readonly waveF = new Float32Array(this.waveParams);
  private readonly waveU = new Uint32Array(this.waveParams);
  private readonly flowHalf = new Uint16Array(WAVE_N * WAVE_N * 4);
  private readonly ctx = { elapsed: 0, focusX: 0, focusZ: 0, windX: 0, windZ: 0 };
  private readonly canopyIn = { rain: 0, daylight: 0, cover: 0, sunVisible: 0 };
  private readonly waveIn = { focusX: 0, focusZ: 0, visible: false, riverDistance: Infinity, poolDistance: Infinity, smooth: false, rain: 0, elapsed: 0 };
  private gate: EnvGate;

  constructor(readonly opts: PhysicsEnvOptions) {
    this.gpuTier = opts.tier !== 'webgl2';
    this.bank = new BranchBank(opts.limbs);
    this.wave = new WavePDE(opts.mask, opts.cover, false);
    this.cascade = new CascadePool(opts.tier, opts.ground);
    this.canopy = new CanopyWeather(opts.tier);
    this.localBend = this.gpuTier ? null : new LocalBendSources();
    this.gate = this.tracker.gate;
  }

  /** Allocate every GPU resource once. Throws if the ledger would exceed 3.5 MiB. */
  mount(gpu: PhysicsGpu): void {
    if (!this.gpuTier) throw new Error('physics-env: WebGL2 tier has no compute device');
    this.dispose();
    const { total, remaining } = ledgerTotal();
    if (remaining > PHYSICS_REMAINING_BYTES || total > PHYSICS_BUDGET_BYTES) {
      throw new Error(`physics-env: ledger ${total} B (remaining ${remaining} B) exceeds ${PHYSICS_BUDGET_BYTES} B`);
    }
    this.gpu = gpu;
    const tex = (label: string, n: number) => this.own(gpu.createTexture(label, n, n, 'rgba16float'));
    this.windTex = [tex('physics.wind.a', WIND_N), tex('physics.wind.b', WIND_N)];
    this.waveTex = [tex('physics.wave.a', WAVE_N), tex('physics.wave.b', WAVE_N)];
    this.waveDisplayed = tex('physics.wave.displayed', WAVE_N);
    this.flowTex = tex('physics.flow', WAVE_N);
    const buf = (label: keyof typeof PHYSICS_REMAINING | 'cascade', bytes: number, usage: 'storage' | 'uniform' = 'storage') => {
      this.buffers[label] = this.own(gpu.createBuffer('physics.' + label, bytes, usage));
    };
    buf('cascade', this.cascade.capacity * PARTICLE_BYTES);
    for (const [k, bytes] of Object.entries(PHYSICS_REMAINING)) {
      buf(k as keyof typeof PHYSICS_REMAINING, bytes, k.endsWith('Params') ? 'uniform' : 'storage');
    }
    this.kernels = {
      wind: gpu.createKernel('physics.wind', WIND_KERNEL_WGSL),
      waveFlux: gpu.createKernel('physics.wave.flux', WAVE_FLUX_WGSL),
      waveHeight: gpu.createKernel('physics.wave.height', WAVE_HEIGHT_WGSL),
    };
    // Binding lists are built once; compute() only swaps ping-pong entries.
    const b = this.buffers, flow = this.flowTex;
    this.windBind = [b.windParams, b.wakeEvents, this.windTex[0], this.windTex[1]];
    this.fluxBind = [b.waveParams, this.waveTex[0], flow, b.waveFlux];
    this.heightBind = [b.waveParams, this.waveTex[0], flow, b.waveFlux, b.waveStamps, this.waveTex[1]];
    this.windValid = false;
  }

  /** Begin: gate, then the CPU limb bank and canopy weather. Before Fable's final FK. */
  begin(input: PhysicsFrameInput, loads: SupportLoads): EnvGate {
    const g = this.gate = this.tracker.update(input);
    const c = this.ctx;
    c.elapsed = input.elapsed; c.focusX = input.focusX; c.focusZ = input.focusZ; c.windX = input.windX; c.windZ = input.windZ;
    this.bank.step(loads, g, c);
    const w = this.canopyIn;
    w.rain = input.rain; w.daylight = input.daylight; w.cover = input.cover; w.sunVisible = input.sunVisible;
    this.canopy.step(g, w);
    const v = this.waveIn;
    v.focusX = input.focusX; v.focusZ = input.focusZ; v.visible = input.waterVisible && this.gpuTier;
    v.riverDistance = input.riverDistance; v.poolDistance = input.poolDistance;
    v.smooth = this.opts.tier === 'smooth'; v.rain = input.rain; v.elapsed = input.elapsed;
    return g;
  }

  /** Compute: wakes, waves, cascade and uploads. After Fable publishes poses. */
  compute(poses: KineticSnapshot): void {
    const g = this.gate;
    this.lastDispatches = 0;
    this.lastWaveDispatches = 0;
    this.cascade.step(g, poses.bursts, this.bank, this.canopy.canopyWet);
    if (this.localBend) { this.localBend.step(poses.wakes, g); return; }
    this.wave.enqueue(poses.water, g);
    this.wave.update(g, this.waveIn);
    const gpu = this.gpu;
    if (!gpu) return;
    const b = this.buffers;
    gpu.writeBuffer(b.branches, this.bank.buffer, this.bank.buffer.byteLength);
    gpu.writeBuffer(b.cascade, this.cascade.data, this.cascade.highWater * PARTICLE_BYTES);
    this.dispatchWind(gpu, poses, g);
    this.dispatchWave(gpu);
  }

  /** Current and previous wind textures with their cell origins (reused object). */
  windBinding(): Readonly<PhysicsBinding> | null {
    if (!this.gpu) return null;
    const o = this.windOut;
    o.current = this.windTex[this.windCur]; o.previous = this.windTex[1 - this.windCur];
    o.originX = this.windOx; o.originZ = this.windOz;
    return o as PhysicsBinding;
  }
  /** Current and last displayed wave state with cell origin, or null while asleep (reused object). */
  waveBinding(): Readonly<PhysicsBinding> | null {
    if (!this.gpu || !this.wave.awake || !this.waveDisplayed) return null;
    const o = this.waveOut;
    o.current = this.waveTex[this.waveCur]; o.previous = this.waveDisplayed;
    o.originX = this.wave.ox; o.originZ = this.wave.oz;
    return o as PhysicsBinding;
  }

  dispose(): void {
    if (this.gpu) for (const r of this.owned) this.gpu.destroy(r);
    this.owned.length = 0;
    this.bytesAllocated = 0;
    this.buffers = {};
    this.kernels = {};
    this.windTex = []; this.waveTex = []; this.waveDisplayed = null; this.flowTex = null;
    this.gpu = null;
  }

  private own(r: GpuResource): GpuResource {
    this.owned.push(r);
    this.bytesAllocated += r.bytes;
    if (this.bytesAllocated > PHYSICS_BUDGET_BYTES) throw new Error(`physics-env: ${this.bytesAllocated} B exceeds budget`);
    return r;
  }

  private dispatchWind(gpu: PhysicsGpu, poses: KineticSnapshot, g: EnvGate): void {
    if (g.reset || g.suppressed) this.windValid = false;
    // windOrigin written out: a double argument would be boxed if not inlined.
    const nx = Math.floor(this.ctx.focusX / WIND_CELL_M) - WIND_N / 2, nz = Math.floor(this.ctx.focusZ / WIND_CELL_M) - WIND_N / 2;
    this.windI[0] = nx; this.windI[1] = nz; this.windI[2] = this.windOx; this.windI[3] = this.windOz;
    this.windF[4] = Math.exp(-WAKE_DECAY_RATE * g.dt);
    const wakes = Math.min(poses.wakes.count, 64);
    this.windU[5] = wakes;
    this.windU[6] = (this.windValid ? 1 : 0) | (g.suppressed ? 2 : 0);
    this.windF[7] = g.impulseScale;
    gpu.writeBuffer(this.buffers.windParams, this.windI, 32);
    if (wakes > 0) gpu.writeBuffer(this.buffers.wakeEvents, poses.wakes.data, wakes * 32);
    const src = this.windTex[this.windCur], dst = this.windTex[1 - this.windCur];
    this.windBind[2] = src; this.windBind[3] = dst;
    gpu.dispatch(this.kernels.wind, this.windBind, WIND_DISPATCH, WIND_DISPATCH, 1);
    this.lastDispatches++;
    this.windCur = 1 - this.windCur;
    this.windOx = nx; this.windOz = nz; this.windValid = true;
  }

  private dispatchWave(gpu: PhysicsGpu): void {
    const w = this.wave;
    // Asleep or no step due: zero wave work, not even an upload.
    if (!w.awake || w.substeps === 0 || !this.flowTex || !this.waveDisplayed) return;
    if (w.maskDirty) { this.uploadFlow(gpu); w.maskDirty = false; }
    gpu.copyTexture(this.waveTex[this.waveCur], this.waveDisplayed);
    const b = this.buffers;
    if (w.stampCount > 0) gpu.writeBuffer(b.waveStamps, w.stamps, w.stampCount * 16);
    for (let s = 0; s < w.substeps; s++) {
      const first = s === 0;
      this.waveI[0] = first ? w.shiftX : 0; this.waveI[1] = first ? w.shiftZ : 0;
      this.waveI[2] = w.ox; this.waveI[3] = w.oz;
      this.waveF[4] = w.stepDt; this.waveF[5] = WAVE_C2; this.waveF[6] = 1 / WAVE_DX;
      this.waveU[7] = first ? w.stampCount : 0;
      this.waveU[8] = (first && w.gpuFresh ? 0 : 1) | (first ? 2 : 0) | (w.flowActive ? 4 : 0);
      this.waveU[9] = this.waveU[10] = this.waveU[11] = 0;
      gpu.writeBuffer(b.waveParams, this.waveI, 48);
      const src = this.waveTex[this.waveCur], dst = this.waveTex[1 - this.waveCur];
      this.fluxBind[1] = src; this.heightBind[1] = src; this.heightBind[5] = dst;
      gpu.dispatch(this.kernels.waveFlux, this.fluxBind, WAVE_DISPATCH, WAVE_DISPATCH, 1);
      gpu.dispatch(this.kernels.waveHeight, this.heightBind, WAVE_DISPATCH, WAVE_DISPATCH, 1);
      this.waveCur = 1 - this.waveCur;
      this.lastDispatches += 2;
      this.lastWaveDispatches += 2;
      if (first) w.gpuConsumed();
    }
  }

  private uploadFlow(gpu: PhysicsGpu): void {
    const w = this.wave, h = this.flowHalf;
    for (let j = 0; j < WAVE_N; j++) for (let i = 0; i < WAVE_N; i++) {
      const k = j * WAVE_N + i, o = k * 4;
      h[o] = toHalf(w.flowX[k]); h[o + 1] = toHalf(w.flowZ[k]);
      h[o + 2] = toHalf(w.solid[k]); h[o + 3] = toHalf(waveFade(i, j));
    }
    if (this.flowTex) gpu.writeTexture(this.flowTex, h, WAVE_N, WAVE_N);
  }
}

export function createPhysicsEnv(opts: PhysicsEnvOptions): PhysicsEnv { return new PhysicsEnv(opts); }
