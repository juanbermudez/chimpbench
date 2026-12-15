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
  WAVE_MAX_STAMPS, WAVE_MAX_SUBSTEPS, WAVE_N, WAVE_PARAMS_BYTES, WavePDE, WebGL2RingAdapter, WIND_DISPATCH, WIND_KERNEL_WGSL,
  WIND_N, WAKE_DECAY_RATE, WIND_CELL_M, BRANCH_WGSL, AMBIENT_WIND_WGSL,
  type CascadeTier, type CoverSource, type EnvGate, type GateInput, type GroundHeight, type LimbSource, type WaterMask,
} from '../env/physics-env';

export const PHYSICS_BUDGET_BYTES = 3_670_016;
export const PHYSICS_REMAINING_BYTES = 1_048_576;
export const MAX_SAMPLERS_PER_STAGE = 6;
const UNIFORM_SLOT = 256;

/** Fixed allocations from the E4 ledger. */
export const PHYSICS_FIXED = {
  wind: 2 * WIND_N * WIND_N * 8,
  /** Two ping-pong states plus the last displayed state. */
  wave: 3 * WAVE_N * WAVE_N * 8,
  /** E3's 256^2 RGBA16F flow chart, charged here once. Bound, never duplicated. */
  sharedChart: WAVE_N * WAVE_N * 8,
  /** The one 256^2 R8 caustic tile shared with E3. */
  caustics: WAVE_N * WAVE_N,
  cascade: CASCADE_CAPACITY.high * PARTICLE_BYTES,
} as const;

/** Everything else, drawn from the 1 MiB remainder. */
export const PHYSICS_REMAINING = {
  branches: BRANCH_SLOTS * BRANCH_SLOT_BYTES,
  waveFlux: WAVE_N * WAVE_N * 4,
  wakeEvents: 64 * 32,
  waveStamps: WAVE_MAX_STAMPS * 16,
  /** Stream-membership bitset E3's SSR reads (one bit per chart texel). */
  streamBitset: WAVE_N * WAVE_N / 8,
  windParams: UNIFORM_SLOT,
  /** One uniform slot per substep, so batched commands each see their own bytes. */
  waveParams: WAVE_MAX_SUBSTEPS * UNIFORM_SLOT,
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

export type GpuFormat = 'rgba16float' | 'r8unorm';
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

/**
 * A published field: current and previous textures, each with its own
 * absolute cell origin. When no step ran, previous aliases current.
 */
export interface PhysicsBinding {
  current: GpuResource;
  previous: GpuResource;
  originX: number;
  originZ: number;
  previousOriginX: number;
  previousOriginZ: number;
}

/**
 * E3's shared 256^2 RGBA16F chart: XY flow m/s, B signed wet metres (> 0 open
 * water, <= 0 dry, bank, stone or another body, terrain dry threshold and
 * obstacle footprints already applied), A wake. originX/Z is the absolute
 * 0.125 m cell of texel (0,0); E3 may move it any frame and E4 reads it
 * before the first flux pass of each step.
 */
export interface SharedFlowChart {
  readonly texture: GpuResource;
  originX: number;
  originZ: number;
}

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
  /** E3's chart. Without it (unit isolation) mount() fills the ledgered chart slot from the mask. */
  chart?: SharedFlowChart;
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
  /** WebGL2 fallback only: 16 obstacle-masked analytic water rings for water.ts. */
  readonly rings: WebGL2RingAdapter | null;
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
  /** Mask-filled chart for unit isolation; occupies the ledgered sharedChart slot. */
  private fallbackChart: GpuResource | null = null;
  private fallbackOx = 0;
  private fallbackOz = 0;
  private chart: SharedFlowChart | null;
  private causticTex: GpuResource | null = null;
  private buffers: Record<string, GpuResource> = {};
  private waveParamBufs: GpuResource[] = [];
  private kernels: Record<string, GpuKernel> = {};
  private windBind: GpuResource[] = [];
  private fluxBind: GpuResource[][] = [];
  private heightBind: GpuResource[][] = [];
  private readonly windOut = { current: null as GpuResource | null, previous: null as GpuResource | null,
    originX: 0, originZ: 0, previousOriginX: 0, previousOriginZ: 0 };
  private readonly waveOut = { current: null as GpuResource | null, previous: null as GpuResource | null,
    originX: 0, originZ: 0, previousOriginX: 0, previousOriginZ: 0 };
  // Published state. Pending origins live in the solvers (wave.ox) or are
  // computed per frame (wind); these change only when a dispatch moves pixels.
  private windCur = 0;
  private windDt = Number.NaN;
  private windValid = false;
  private windAlias = true;
  private windOx = 0;
  private windOz = 0;
  private windPrevOx = 0;
  private windPrevOz = 0;
  private waveCur = 0;
  private waveValid = false;
  private waveAlias = true;
  private waveOx = 0;
  private waveOz = 0;
  private wavePrevOx = 0;
  private wavePrevOz = 0;
  private waterSerial = Number.NaN;
  private readonly windParams = new ArrayBuffer(32);
  private readonly windI = new Int32Array(this.windParams);
  private readonly windF = new Float32Array(this.windParams);
  private readonly windU = new Uint32Array(this.windParams);
  private readonly waveParams = new ArrayBuffer(WAVE_PARAMS_BYTES);
  private readonly waveI = new Int32Array(this.waveParams);
  private readonly waveF = new Float32Array(this.waveParams);
  private readonly waveU = new Uint32Array(this.waveParams);
  private readonly chartHalf = new Uint16Array(WAVE_N * WAVE_N * 4);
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
    this.rings = this.gpuTier ? null : new WebGL2RingAdapter(opts.mask);
    this.chart = opts.chart ?? null;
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
    this.causticTex = this.own(gpu.createTexture('physics.caustics', WAVE_N, WAVE_N, 'r8unorm'));
    const b = this.buffers;
    b.cascade = this.own(gpu.createBuffer('physics.cascade', this.cascade.capacity * PARTICLE_BYTES, 'storage'));
    b.branches = this.own(gpu.createBuffer('physics.branches', PHYSICS_REMAINING.branches, 'storage'));
    b.waveFlux = this.own(gpu.createBuffer('physics.waveFlux', PHYSICS_REMAINING.waveFlux, 'storage'));
    b.wakeEvents = this.own(gpu.createBuffer('physics.wakeEvents', PHYSICS_REMAINING.wakeEvents, 'storage'));
    b.waveStamps = this.own(gpu.createBuffer('physics.waveStamps', PHYSICS_REMAINING.waveStamps, 'storage'));
    b.streamBitset = this.own(gpu.createBuffer('physics.streamBitset', PHYSICS_REMAINING.streamBitset, 'storage'));
    b.windParams = this.own(gpu.createBuffer('physics.windParams', UNIFORM_SLOT, 'uniform'));
    this.waveParamBufs = [];
    for (let s = 0; s < WAVE_MAX_SUBSTEPS; s++) {
      this.waveParamBufs.push(this.own(gpu.createBuffer('physics.waveParams' + s, UNIFORM_SLOT, 'uniform')));
    }
    this.kernels = {
      wind: gpu.createKernel('physics.wind', WIND_KERNEL_WGSL),
      waveFlux: gpu.createKernel('physics.wave.flux', WAVE_FLUX_WGSL),
      waveHeight: gpu.createKernel('physics.wave.height', WAVE_HEIGHT_WGSL),
    };
    // Binding lists are built once per substep; compute() only swaps ping-pong entries.
    this.windBind = [b.windParams, b.wakeEvents, this.windTex[0], this.windTex[1]];
    this.fluxBind = []; this.heightBind = [];
    for (let s = 0; s < WAVE_MAX_SUBSTEPS; s++) {
      const u = this.waveParamBufs[s];
      this.fluxBind.push([u, this.waveTex[0], this.waveTex[0], b.waveFlux]);
      this.heightBind.push([u, this.waveTex[0], this.waveTex[0], b.waveFlux, b.waveStamps, this.waveTex[1]]);
    }
    this.bindFlowChart(this.chart);
    this.invalidateHistory();
  }

  /**
   * Bind E3's shared chart (or null for the isolation fallback). The fallback
   * texture exists only while no external chart is bound.
   */
  bindFlowChart(chart: SharedFlowChart | null): void {
    this.chart = chart;
    const gpu = this.gpu;
    if (!gpu) return;
    if (chart && this.fallbackChart) { this.disown(this.fallbackChart); this.fallbackChart = null; }
    if (!chart && !this.fallbackChart) {
      this.fallbackChart = this.own(gpu.createTexture('physics.chart.fallback', WAVE_N, WAVE_N, 'rgba16float'));
      this.wave.maskDirty = true;
    }
    const view = chart ? chart.texture : this.fallbackChart as GpuResource;
    for (let s = 0; s < WAVE_MAX_SUBSTEPS; s++) { this.fluxBind[s][2] = view; this.heightBind[s][2] = view; }
    this.invalidateHistory();
  }

  /** Shared with E3: the R8 caustic tile and the stream-membership bitset. */
  sharedResources(): { caustics: GpuResource; streamBitset: GpuResource } | null {
    if (!this.gpu || !this.causticTex) return null;
    return { caustics: this.causticTex, streamBitset: this.buffers.streamBitset };
  }

  /** Begin: gate, then the CPU limb bank and canopy weather. Before Fable's final FK. */
  begin(input: PhysicsFrameInput, loads: SupportLoads, forceCut = false, forceSuppression = false): EnvGate {
    const g = this.gate = this.tracker.update(input, forceCut, forceSuppression);
    const c = this.ctx;
    c.elapsed = input.elapsed; c.focusX = input.focusX; c.focusZ = input.focusZ; c.windX = input.windX; c.windZ = input.windZ;
    this.bank.step(loads, g, c);
    const w = this.canopyIn;
    w.rain = input.rain; w.daylight = input.daylight; w.cover = input.cover; w.sunVisible = input.sunVisible;
    this.canopy.step(g, w);
    const v = this.waveIn;
    v.focusX = input.focusX; v.focusZ = input.focusZ; v.visible = input.waterVisible;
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
    if (this.localBend) {
      this.localBend.step(poses.wakes, g);
      if (this.rings) this.rings.step(g, this.waveIn, poses.water, poses.serial);
      return;
    }
    // Water rows of a snapshot serial are consumed once, after activity is resolved.
    const fresh = poses.serial !== this.waterSerial;
    this.waterSerial = poses.serial;
    this.wave.frame(g, this.waveIn, fresh ? poses.water : null);
    const gpu = this.gpu;
    if (!gpu) return;
    const b = this.buffers;
    gpu.writeBuffer(b.branches, this.bank.buffer, this.bank.buffer.byteLength);
    gpu.writeBuffer(b.cascade, this.cascade.data, this.cascade.highWater * PARTICLE_BYTES);
    this.dispatchWind(gpu, poses, g);
    this.dispatchWave(gpu);
  }

  /** WebGL2 tier: the 16-slot ring output for water.ts, or null on compute tiers. */
  readWaterRings(): WebGL2RingAdapter | null { return this.rings; }

  /**
   * Published wind field, or null until a field is initialized (after mount,
   * a cut or a reset) and while suppressed. Reused object.
   */
  windBinding(): Readonly<PhysicsBinding> | null {
    if (!this.gpu || !this.windValid) return null;
    const o = this.windOut, cur = this.windTex[this.windCur];
    o.current = cur; o.previous = this.windAlias ? cur : this.windTex[1 - this.windCur];
    o.originX = this.windOx; o.originZ = this.windOz;
    o.previousOriginX = this.windAlias ? this.windOx : this.windPrevOx;
    o.previousOriginZ = this.windAlias ? this.windOz : this.windPrevOz;
    return o as PhysicsBinding;
  }
  /**
   * Published wave field with its own origin, or null while asleep and until
   * the first step after wake, a cut, a reset or a jump. Reused object.
   */
  waveBinding(): Readonly<PhysicsBinding> | null {
    if (!this.gpu || !this.waveValid || !this.wave.awake || !this.waveDisplayed) return null;
    const o = this.waveOut, cur = this.waveTex[this.waveCur];
    o.current = cur; o.previous = this.waveAlias ? cur : this.waveDisplayed;
    o.originX = this.waveOx; o.originZ = this.waveOz;
    o.previousOriginX = this.waveAlias ? this.waveOx : this.wavePrevOx;
    o.previousOriginZ = this.waveAlias ? this.waveOz : this.wavePrevOz;
    return o as PhysicsBinding;
  }

  dispose(): void {
    if (this.gpu) for (const r of this.owned) this.gpu.destroy(r);
    this.owned.length = 0;
    this.bytesAllocated = 0;
    this.buffers = {};
    this.waveParamBufs = [];
    this.kernels = {};
    this.windTex = []; this.waveTex = []; this.waveDisplayed = null; this.fallbackChart = null; this.causticTex = null;
    this.gpu = null;
    this.invalidateHistory();
  }

  /** Drop both published histories; the next valid dispatch publishes previous = current. */
  invalidateHistory(): void {
    this.windValid = false; this.windAlias = true;
    this.waveValid = false; this.waveAlias = true;
    this.wave.gpuFresh = true;
  }

  private own(r: GpuResource): GpuResource {
    this.owned.push(r);
    this.bytesAllocated += r.bytes;
    if (this.bytesAllocated > PHYSICS_BUDGET_BYTES) throw new Error(`physics-env: ${this.bytesAllocated} B exceeds budget`);
    return r;
  }
  private disown(r: GpuResource): void {
    const i = this.owned.indexOf(r);
    if (i < 0) return;
    this.owned.splice(i, 1);
    this.bytesAllocated -= r.bytes;
    if (this.gpu) this.gpu.destroy(r);
  }

  private dispatchWind(gpu: PhysicsGpu, poses: KineticSnapshot, g: EnvGate): void {
    // Suppressed: no work and no field. A reset starts a fresh history.
    if (g.suppressed) { this.windValid = false; return; }
    if (g.reset) this.windValid = false;
    // Zero-step frame: keep the displayed field and origin; previous = current.
    if (this.windValid && g.dt <= 0) { this.windAlias = true; return; }
    const first = !this.windValid;
    const cellX = this.ctx.focusX / WIND_CELL_M - WIND_N / 2, cellZ = this.ctx.focusZ / WIND_CELL_M - WIND_N / 2;
    let nx = this.windOx, nz = this.windOz;
    if (first || !(cellX >= nx && cellX < nx + 1)) nx = Math.floor(cellX);
    if (first || !(cellZ >= nz && cellZ < nz + 1)) nz = Math.floor(cellZ);
    this.windI[0] = nx; this.windI[1] = nz; this.windI[2] = this.windOx; this.windI[3] = this.windOz;
    if (g.dt !== this.windDt) {
      this.windDt = g.dt;
      this.windF[4] = Math.exp(-WAKE_DECAY_RATE * g.dt);
    }
    // Wakes on a cut frame predate the cut: never inject them.
    const wakes = g.reset ? 0 : Math.min(poses.wakes.count, 64);
    this.windU[5] = wakes;
    this.windU[6] = first ? 0 : 1;
    this.windF[7] = g.impulseScale;
    gpu.writeBuffer(this.buffers.windParams, this.windI, 32);
    if (wakes > 0) gpu.writeBuffer(this.buffers.wakeEvents, poses.wakes.data, wakes * 32);
    const src = this.windTex[this.windCur], dst = this.windTex[1 - this.windCur];
    this.windBind[2] = src; this.windBind[3] = dst;
    gpu.dispatch(this.kernels.wind, this.windBind, WIND_DISPATCH, WIND_DISPATCH, 1);
    this.lastDispatches++;
    this.windCur = 1 - this.windCur;
    this.windPrevOx = this.windOx; this.windPrevOz = this.windOz;
    this.windOx = nx; this.windOz = nz;
    this.windAlias = first;
    this.windValid = true;
  }

  private dispatchWave(gpu: PhysicsGpu): void {
    const w = this.wave;
    // Asleep: zero wave work, not even an upload, and no published field.
    if (!w.awake || !this.waveDisplayed) { this.waveValid = false; return; }
    // Wake, cut, reset or jump: the textures are stale until the next step.
    if (w.gpuFresh) this.waveValid = false;
    // No step due: keep the displayed field and its origin; previous = current.
    if (w.substeps === 0) { this.waveAlias = true; return; }
    // Sync the chart (fallback contents or the shared origin) before the first flux pass.
    if (!this.chart && w.maskDirty) this.uploadFallbackChart(gpu);
    w.maskDirty = false;
    const chartOx = this.chart ? this.chart.originX : this.fallbackOx, chartOz = this.chart ? this.chart.originZ : this.fallbackOz;
    const first = !this.waveValid;
    // Preserve the last displayed field and its origin, once, before the first substep.
    if (!first) {
      gpu.copyTexture(this.waveTex[this.waveCur], this.waveDisplayed);
      this.wavePrevOx = this.waveOx; this.wavePrevOz = this.waveOz;
    }
    if (w.stampCount > 0) gpu.writeBuffer(this.buffers.waveStamps, w.stamps, w.stampCount * 16);
    const n = Math.min(w.substeps, WAVE_MAX_SUBSTEPS);
    for (let s = 0; s < n; s++) {
      const lead = s === 0;
      // The accumulated shift is consumed exactly once, by the substep that moves pixels.
      this.waveI[0] = lead ? w.shiftX : 0; this.waveI[1] = lead ? w.shiftZ : 0;
      this.waveI[2] = w.ox; this.waveI[3] = w.oz;
      this.waveI[4] = w.ox - chartOx; this.waveI[5] = w.oz - chartOz;
      this.waveF[6] = w.stepDt; this.waveF[7] = WAVE_C2; this.waveF[8] = 1 / WAVE_DX;
      this.waveU[9] = lead ? w.stampCount : 0;
      this.waveU[10] = (lead && w.gpuFresh ? 0 : 1) | (lead ? 2 : 0) | (this.chart || w.flowActive ? 4 : 0);
      this.waveU[11] = 0;
      gpu.writeBuffer(this.waveParamBufs[s], this.waveI, WAVE_PARAMS_BYTES);
      const src = this.waveTex[this.waveCur], dst = this.waveTex[1 - this.waveCur];
      const flux = this.fluxBind[s], height = this.heightBind[s];
      flux[1] = src; height[1] = src; height[5] = dst;
      gpu.dispatch(this.kernels.waveFlux, flux, WAVE_DISPATCH, WAVE_DISPATCH, 1);
      gpu.dispatch(this.kernels.waveHeight, height, WAVE_DISPATCH, WAVE_DISPATCH, 1);
      this.waveCur = 1 - this.waveCur;
      this.lastDispatches += 2;
      this.lastWaveDispatches += 2;
      if (lead) w.gpuConsumed();
    }
    this.waveOx = w.ox; this.waveOz = w.oz;
    if (first) { this.wavePrevOx = this.waveOx; this.wavePrevOz = this.waveOz; }
    this.waveAlias = first;
    this.waveValid = true;
  }

  /** Isolation only: encode the mask as the shared chart (B = +1 open, -1 solid). */
  private uploadFallbackChart(gpu: PhysicsGpu): void {
    const w = this.wave, h = this.chartHalf;
    const pos = toHalf(1), neg = toHalf(-1);
    for (let k = 0; k < WAVE_N * WAVE_N; k++) {
      const o = k * 4;
      h[o] = toHalf(w.flowX[k]); h[o + 1] = toHalf(w.flowZ[k]);
      h[o + 2] = w.solid[k] ? neg : pos; h[o + 3] = 0;
    }
    if (this.fallbackChart) gpu.writeTexture(this.fallbackChart, h, WAVE_N, WAVE_N);
    this.fallbackOx = w.ox; this.fallbackOz = w.oz;
  }
}

export function createPhysicsEnv(opts: PhysicsEnvOptions): PhysicsEnv { return new PhysicsEnv(opts); }
