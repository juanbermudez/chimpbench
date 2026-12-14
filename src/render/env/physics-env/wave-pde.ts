// Auto-sleeping 256 x 256 linear shallow-water wave tile over 32 m.
//
// Split-axis perfectly matched layer (14 cells) absorbs waves at the domain
// edge; solid or dry cells reflect with zero normal face flux (Neumann).
// State per cell: (etaX, etaZ, qX, qZ). eta = etaX + etaZ is height in m,
// q are right/down face discharges in m^2/s on a staggered grid.
//
// The tile sleeps away from water and then submits no GPU work at all.

import type { PackedRows } from '../env-contract';
import type { EnvGate } from './index';

export const WAVE_N = 256;
export const WAVE_DX = 0.125;
export const WAVE_SPAN_M = WAVE_N * WAVE_DX;
export const WAVE_PML = 14;
export const WAVE_C = 1.65;
export const WAVE_C2 = WAVE_C * WAVE_C;
/** Effective depth so that g * depth = c^2 for the visual tile. */
export const WAVE_DEPTH = WAVE_C2 / 9.81;
export const WAVE_DT = 1 / 60, WAVE_DT_SMOOTH = 1 / 30;
export const WAVE_MAX_SUBSTEPS = 2;
export const WAVE_HEIGHT_MAX = 0.14;
export const WAVE_FLUX_MAX = WAVE_C * WAVE_HEIGHT_MAX;
export const WAVE_FADE_M = 3;
export const WAVE_WAKE_RIVER = 24, WAVE_SLEEP_RIVER = 26;
export const WAVE_WAKE_POOL = 20, WAVE_SLEEP_POOL = 22;
export const WAVE_SIGMA_BASE = 1.2, WAVE_SIGMA_PML = 18;
export const KELVIN_DEG = 19.47;
export const RAIN_HZ = 30;
export const WAVE_WORKGROUP = 8;
export const WAVE_DISPATCH = WAVE_N / WAVE_WORKGROUP;
/** Recenter only after the focus drifts this many cells from the tile centre. */
export const WAVE_RECENTER_CELLS = 8;
export const WAVE_MAX_STAMPS = 256;
export const STAMP_FLOATS = 4;
const RAIN_DROPS_PER_TICK = 24;
const KELVIN = KELVIN_DEG * Math.PI / 180;
const N = WAVE_N;

export function waveOrigin(focus: number): number { return Math.floor(focus / WAVE_DX) - N / 2; }
/** PML profile at a position measured in cells from the low edge (faces at i + 0.5). */
export function pmlSigma(pos: number): number {
  const border = Math.min(pos, N - 1 - pos);
  const s = Math.min(1, Math.max(0, 1 - border / WAVE_PML));
  return WAVE_SIGMA_BASE + WAVE_SIGMA_PML * s * s * s;
}
/** Wake/sleep decision with hysteresis, shared by the tile and the WebGL2 ring adapter. */
export function waveWants(awake: boolean, visible: boolean, riverDistance: number, poolDistance: number): boolean {
  const r = Number.isFinite(riverDistance) ? riverDistance : Infinity;
  const p = Number.isFinite(poolDistance) ? poolDistance : Infinity;
  return visible && (awake
    ? r < WAVE_SLEEP_RIVER || p < WAVE_SLEEP_POOL
    : r < WAVE_WAKE_RIVER || p < WAVE_WAKE_POOL);
}
/**
 * Shared E3/E4 flow chart texel: (flowX, flowZ) m/s, B signed wet metres
 * (> 0 open water; <= 0 dry, bank, stone or another body), A wake. NaN is solid.
 */
export const CHART_FLOATS = 4;
export function chartSolid(b: number): boolean { return !(b > 0); }
/** Rendered influence fade over the outer 3 m. */
export function waveFade(ix: number, iz: number): number {
  const e = Math.min(ix + 0.5, N - 0.5 - ix, iz + 0.5, N - 0.5 - iz) * WAVE_DX;
  return Math.min(1, Math.max(0, e / WAVE_FADE_M));
}

/**
 * Integer hash to [0, 2^30). The result always fits a V8 small integer, so
 * returning it never allocates; divide by HASH_SCALE for [0,1).
 */
export function hashU30(a: number, b: number, c: number): number {
  let h = Math.imul(a | 0, 0x8da6b343) ^ Math.imul(b | 0, 0xd8163841) ^ Math.imul(c | 0, 0xcb1ab31f);
  h ^= h >>> 16; h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15; h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 2;
}
export const HASH_SCALE = 1073741824;
/** Convenience [0,1) hash for cold paths. */
export function hash3(a: number, b: number, c: number): number { return hashU30(a, b, c) / HASH_SCALE; }

// Callbacks below take integer wave cells and return booleans or small
// integers: V8 boxes double arguments and results on every non-inlined call.

/** Wet/solid classification, implemented by Astra over terrain and pools. */
export interface WaterMask {
  /**
   * True when absolute wave cell (cellX, cellZ), centred at ((c + 0.5) * 0.125) m,
   * is dry (bed >= level - 0.015), outside the pool mask or inside a solid footprint.
   */
  blocked(cellX: number, cellZ: number): boolean;
}
export interface CoverSource {
  /** Canopy cover at an absolute wave cell as an integer per mille, 0..1000. */
  coverPermille(cellX: number, cellZ: number): number;
}

export interface WaveInput {
  focusX: number;
  focusZ: number;
  /** Water surface intersects the view near the focus. */
  visible: boolean;
  riverDistance: number;
  poolDistance: number;
  smooth: boolean;
  rain: number;
  elapsed: number;
}

export class WavePDE {
  ex = new Float32Array(N * N);
  ez = new Float32Array(N * N);
  qx = new Float32Array(N * N);
  qz = new Float32Array(N * N);
  /** Previous displayed height for TAAU, never used as scratch. */
  readonly prevEta = new Float32Array(N * N);
  readonly solid = new Uint8Array(N * N);
  /** Surface flow in m/s per cell, read from the shared chart (zero without one). */
  readonly flowX = new Float32Array(N * N);
  readonly flowZ = new Float32Array(N * N);
  flowActive = false;
  /** CPU copy of the shared chart (CHART_FLOATS per texel) and its absolute cell origin. */
  chart: Float32Array | null = null;
  chartOx = 0;
  chartOz = 0;
  /** Pending impulse stamps (x, z, sigma, amplitude), applied on the next substep. */
  readonly stamps = new Float32Array(WAVE_MAX_STAMPS * STAMP_FLOATS);
  stampCount = 0;
  droppedStamps = 0;
  awake = false;
  valid = false;
  ox = 0;
  oz = 0;
  /**
   * ox/oz are the pending tile origin. On the GPU path pixels move only when a
   * substep runs: shiftX/Z accumulate (new - old origin) until that first
   * substep consumes them once. The CPU path shifts its arrays immediately.
   */
  shiftX = 0;
  shiftZ = 0;
  /** GPU state textures hold nothing valid yet (after sleep, reset or a jump). */
  gpuFresh = true;
  /** Substeps to run this frame; zero while asleep. */
  substeps = 0;
  stepDt = WAVE_DT;
  maskDirty = false;

  private nex = new Float32Array(N * N);
  private nez = new Float32Array(N * N);
  private nqx = new Float32Array(N * N);
  private nqz = new Float32Array(N * N);
  private readonly etaAdv = new Float32Array(N * N);
  private readonly maskScratch = new Uint8Array(N * N);
  private readonly sv = new Float64Array(4);
  private readonly focus = { focusX: 0.5, focusZ: 0.5 };
  private readonly decayCell = new Float64Array(N);
  private readonly decayFace = new Float64Array(N);
  private decayDt = -1;
  private acc = 0;
  private rainTick = -1;

  constructor(private mask: WaterMask, private cover: CoverSource, readonly cpuSolve = true) {}

  setMask(mask: WaterMask): void { this.mask = mask; this.refreshMask(); }

  /**
   * Bind the shared chart (CPU copy). B <= 0 cells are solid, XY is flow.
   * Re-classifies every cell; cells that turned solid are zeroed.
   */
  setChart(chart: Float32Array | null, originX = 0, originZ = 0): void {
    if (chart && chart.length < N * N * CHART_FLOATS) throw new Error(`wave-pde: chart needs ${N * N * CHART_FLOATS} floats`);
    this.chart = chart; this.chartOx = originX; this.chartOz = originZ;
    this.refreshMask();
  }

  /** Wake/sleep with hysteresis. Sleeping clears emitters and invalidates state. */
  updateActivity(visible: boolean, riverDistance: number, poolDistance: number): boolean {
    const want = waveWants(this.awake, visible, riverDistance, poolDistance);
    if (want && !this.awake) { this.awake = true; this.valid = false; this.gpuFresh = true; }
    if (!want && this.awake) this.sleep();
    return this.awake;
  }

  sleep(): void {
    this.awake = false;
    this.valid = false;
    this.substeps = 0;
    this.stampCount = 0;
    this.shiftX = this.shiftZ = 0;
    this.gpuFresh = true;
    this.acc = 0;
    this.clearFields();
    this.prevEta.fill(0);
  }

  /**
   * One display frame with this frame's water rows: activity, reset and
   * recenter first, so the rows of a hidden -> visible frame are kept; then the
   * rows (skipped on a cut, whose rows predate it); then the step. Pass null
   * when the rows were already consumed for this snapshot serial.
   */
  frame(gate: EnvGate, input: WaveInput, rows: PackedRows | null): number {
    if (!this.prepare(gate, input)) return 0;
    if (rows && !gate.reset) this.enqueue(rows, gate);
    return this.advance(gate, input);
  }

  /**
   * One display frame. Returns the substep count; on the CPU reference path
   * it also solves them. Events enqueued earlier are applied on the first
   * substep and retained across zero-step frames.
   */
  update(gate: EnvGate, input: WaveInput): number {
    return this.prepare(gate, input) ? this.advance(gate, input) : 0;
  }

  /** Suppression, activity, reset and recenter. False when asleep. */
  private prepare(gate: EnvGate, input: WaveInput): boolean {
    this.substeps = 0;
    if (gate.suppressed) { if (this.awake) this.sleep(); return false; }
    if (!this.updateActivity(input.visible, input.riverDistance, input.poolDistance)) return false;
    if (gate.reset) { this.valid = false; this.stampCount = 0; this.acc = 0; }
    // Cheap drift check inline; the full recenter runs only when needed.
    const dfx = input.focusX / WAVE_DX - this.ox - N / 2, dfz = input.focusZ / WAVE_DX - this.oz - N / 2;
    // Compare directly against the boundaries of the integer cells.
    if (!this.valid || dfx >= WAVE_RECENTER_CELLS || dfx < 1 - WAVE_RECENTER_CELLS ||
        dfz >= WAVE_RECENTER_CELLS || dfz < 1 - WAVE_RECENTER_CELLS) this.recenterOn(input);
    return true;
  }

  private advance(gate: EnvGate, input: WaveInput): number {
    this.stepDt = input.smooth ? WAVE_DT_SMOOTH : WAVE_DT;
    let n = 1;
    if (this.acc !== 0 || gate.dt !== this.stepDt) {
      const elapsed = this.acc + gate.dt;
      const whole = Math.floor(elapsed / this.stepDt + 1e-9);
      n = Math.min(WAVE_MAX_SUBSTEPS, whole);
      // Discard whole steps of excess debt; keep the fraction.
      this.acc = Math.max(0, elapsed - whole * this.stepDt);
    }
    if (input.rain > 0) this.enqueueRain(input);
    this.substeps = n;
    if (this.cpuSolve) {
      for (let i = 0; i < N * N; i++) this.prevEta[i] = this.ex[i] + this.ez[i];
      for (let s = 0; s < n; s++) this.step(this.stepDt);
      this.shiftX = this.shiftZ = 0;
    }
    return n;
  }

  /** GPU path: the first substep consumed pending stamps, shift and freshness, once. */
  gpuConsumed(): void {
    this.stampCount = 0;
    this.shiftX = this.shiftZ = 0;
    this.gpuFresh = false;
  }

  /** Move the tile; content keeps world alignment, uncovered cells start flat. */
  recenter(focusX: number, focusZ: number): void {
    const f = this.focus;
    f.focusX = focusX; f.focusZ = focusZ;
    this.recenterOn(f);
  }

  /** Per-frame form: reads the focus from an object so no double crosses a call. */
  private recenterOn(focus: { focusX: number; focusZ: number }): void {
    const cx = this.ox + N / 2, cz = this.oz + N / 2;
    const fx = Math.floor(focus.focusX / WAVE_DX), fz = Math.floor(focus.focusZ / WAVE_DX);
    if (this.valid && Math.abs(fx - cx) < WAVE_RECENTER_CELLS && Math.abs(fz - cz) < WAVE_RECENTER_CELLS) return;
    const nx = fx - N / 2, nz = fz - N / 2;
    if (!this.valid || Math.abs(nx - this.ox) >= N || Math.abs(nz - this.oz) >= N) {
      this.ox = nx; this.oz = nz;
      this.clearFields();
      this.prevEta.fill(0);
      this.refreshMask();
      this.valid = true;
      this.gpuFresh = true;
      this.shiftX = this.shiftZ = 0;
      return;
    }
    const sx = nx - this.ox, sz = nz - this.oz;
    this.shiftX += sx; this.shiftZ += sz;
    if (this.cpuSolve) {
      this.shiftInto(this.ex, this.nex, sx, sz); this.shiftInto(this.ez, this.nez, sx, sz);
      this.shiftInto(this.qx, this.nqx, sx, sz); this.shiftInto(this.qz, this.nqz, sx, sz);
      this.swap();
    }
    this.ox = nx; this.oz = nz;
    // A chart carries flow too: re-read it at the new origin. Otherwise copy
    // the mask overlap and classify only newly uncovered cells.
    if (this.chart) { this.refreshMask(); return; }
    const m = this.maskScratch;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const si = i + sx, sj = j + sz;
      m[j * N + i] = si >= 0 && si < N && sj >= 0 && sj < N
        ? this.solid[sj * N + si]
        : this.mask.blocked(nx + i, nz + j) ? 1 : 0;
    }
    this.solid.set(m);
    this.maskDirty = true;
  }

  /**
   * Re-classify every cell, zeroing any cell that became solid. With a chart:
   * B <= 0 or outside the chart is solid and XY is the flow; else the mask.
   */
  refreshMask(): void {
    const chart = this.chart;
    let flowing = false;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i;
      let b = 0, fx = 0, fz = 0;
      if (chart) {
        const ci = this.ox + i - this.chartOx, cj = this.oz + j - this.chartOz;
        if (ci < 0 || cj < 0 || ci >= N || cj >= N) b = 1;
        else {
          const o = (cj * N + ci) * CHART_FLOATS;
          if (chartSolid(chart[o + 2])) b = 1;
          else { fx = chart[o]; fz = chart[o + 1]; }
        }
      } else b = this.mask.blocked(this.ox + i, this.oz + j) ? 1 : 0;
      if (b && !this.solid[k]) { this.ex[k] = this.ez[k] = this.qx[k] = this.qz[k] = 0; }
      this.solid[k] = b;
      this.flowX[k] = Number.isFinite(fx) ? fx : 0; this.flowZ[k] = Number.isFinite(fz) ? fz : 0;
      if (this.flowX[k] !== 0 || this.flowZ[k] !== 0) flowing = true;
    }
    this.flowActive = flowing;
    this.maskDirty = true;
  }

  /**
   * Water entries: x, z, radius, surfaceY, vx, vz, signed displacement, kind.
   * Moving strokes get a signed Gaussian pair along motion plus Kelvin-style
   * shoulders; still entries get a zero-volume hat.
   */
  enqueue(rows: PackedRows, gate: EnvGate): void {
    if (!this.awake || gate.suppressed || gate.impulseScale <= 0) return;
    const n = Math.min(rows.count, rows.data.length / 8);
    for (let i = 0; i < n; i++) {
      const o = i * 8, d = rows.data;
      const x = d[o], z = d[o + 1], vx = d[o + 4], vz = d[o + 5];
      if (!Number.isFinite(x + z + vx + vz + d[o + 2] + d[o + 6])) continue;
      const r = Math.min(0.32, Math.max(0.18, d[o + 2]));
      const amp = Math.max(-0.045, Math.min(0.045, d[o + 6])) * gate.impulseScale;
      if (amp === 0) continue;
      let sp = Math.sqrt(vx * vx + vz * vz);
      const cap = Math.min(sp, gate.speedCap);
      const sigma = 0.5 * r;
      const sv = this.sv;
      if (sp < 0.05) {
        // Narrow crest and a wider opposite trough of equal volume (A sigma^2).
        sv[0] = x; sv[1] = z; sv[2] = sigma; sv[3] = amp; this.stamp();
        sv[2] = 2 * sigma; sv[3] = -amp / 4; this.stamp();
        continue;
      }
      const nx = vx / sp, nz = vz / sp;
      sp = cap;
      sv[0] = x + nx * 0.35 * r; sv[1] = z + nz * 0.35 * r; sv[2] = sigma; sv[3] = amp; this.stamp();
      sv[0] = x - nx * 0.35 * r; sv[1] = z - nz * 0.35 * r; sv[3] = -amp; this.stamp();
      if (sp > 0.1) {
        const k = 0.5 * Math.min(1, sp / 1.5) * amp;
        for (let side = -1; side <= 1; side += 2) {
          const c = Math.cos(KELVIN), s = Math.sin(KELVIN) * side;
          // Behind the track: rotate -n by +/-19.47 degrees.
          const bx = -(nx * c - nz * s), bz = -(nx * s + nz * c);
          sv[0] = x + bx * 0.4; sv[1] = z + bz * 0.4; sv[2] = 0.6 * sigma; sv[3] = k; this.stamp();
          sv[0] = x + bx * 0.8; sv[1] = z + bz * 0.8; sv[3] = 0.5 * k; this.stamp();
        }
      }
    }
  }

  /** 30 Hz seeded rain clock; each drop is shielded by cover at its world cell. */
  enqueueRain(input: WaveInput): void {
    const rain = input.rain, elapsed = input.elapsed;
    const tick = Math.floor(elapsed * RAIN_HZ);
    if (tick === this.rainTick) return;
    const first = this.rainTick < 0 || tick < this.rainTick ? tick : Math.max(this.rainTick + 1, tick - 1);
    this.rainTick = tick;
    const drops = Math.round(Math.min(1, rain) * RAIN_DROPS_PER_TICK);
    for (let t = first; t <= tick; t++) {
      for (let k = 0; k < drops; k++) {
        const i = hashU30(t, k, 1) & (N - 1), j = hashU30(t, k, 2) & (N - 1);
        const wx = this.ox + i, wz = this.oz + j;
        if (hashU30(wx, wz, t) % 1000 < this.cover.coverPermille(wx, wz)) continue;
        const sv = this.sv, a = 0.002 + 0.003 * rain;
        sv[0] = (wx + 0.5) * WAVE_DX; sv[1] = (wz + 0.5) * WAVE_DX;
        sv[2] = 0.09; sv[3] = -a; this.stamp();
        sv[2] = 0.18; sv[3] = a / 4; this.stamp();
      }
    }
  }

  pushStamp(x: number, z: number, sigma: number, amp: number): void {
    const sv = this.sv;
    sv[0] = x; sv[1] = z; sv[2] = sigma; sv[3] = amp;
    this.stamp();
  }

  /** Queue the stamp in sv (x, z, sigma, amplitude). Hot callers fill sv directly. */
  private stamp(): void {
    if (this.stampCount >= WAVE_MAX_STAMPS) { this.droppedStamps++; return; }
    const o = this.stampCount++ * STAMP_FLOATS, sv = this.sv;
    this.stamps[o] = sv[0]; this.stamps[o + 1] = sv[1]; this.stamps[o + 2] = sv[2]; this.stamps[o + 3] = sv[3];
  }

  /** One solver substep of dt seconds (CPU reference of the two GPU dispatches). */
  step(dt: number): void {
    this.prepareDecay(dt);
    const ex = this.ex, ez = this.ez, qx = this.qx, qz = this.qz, solid = this.solid;
    const lam = WAVE_C2 * dt / WAVE_DX, inv = dt / WAVE_DX;
    const eta = this.etaAdv;
    for (let k = 0; k < N * N; k++) eta[k] = this.adv(ex, k) + this.adv(ez, k);
    // Dispatch 1: face fluxes.
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i;
      let fx = 0, fz = 0;
      if (!solid[k]) {
        if (i + 1 < N && !solid[k + 1]) {
          fx = this.decayFace[i] * (this.adv(qx, k) - lam * (eta[k + 1] - eta[k]));
          fx = Math.max(-WAVE_FLUX_MAX, Math.min(WAVE_FLUX_MAX, fx));
        }
        if (j + 1 < N && !solid[k + N]) {
          fz = this.decayFace[j] * (this.adv(qz, k) - lam * (eta[k + N] - eta[k]));
          fz = Math.max(-WAVE_FLUX_MAX, Math.min(WAVE_FLUX_MAX, fz));
        }
      }
      this.nqx[k] = fx; this.nqz[k] = fz;
    }
    // Dispatch 2: heights from the new fluxes, impulses, clamp.
    const nqx = this.nqx, nqz = this.nqz;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i;
      if (solid[k]) { this.nex[k] = 0; this.nez[k] = 0; continue; }
      const left = i > 0 ? nqx[k - 1] : 0, up = j > 0 ? nqz[k - N] : 0;
      this.nex[k] = this.decayCell[i] * (this.adv(ex, k) - inv * (nqx[k] - left));
      this.nez[k] = this.decayCell[j] * (this.adv(ez, k) - inv * (nqz[k] - up));
    }
    this.applyStamps();
    for (let k = 0; k < N * N; k++) {
      const h = this.nex[k] + this.nez[k];
      if (Math.abs(h) > WAVE_HEIGHT_MAX) {
        const f = WAVE_HEIGHT_MAX / Math.abs(h);
        this.nex[k] *= f; this.nez[k] *= f;
      }
    }
    this.swap();
  }

  height(ix: number, iz: number): number { return this.ex[iz * N + ix] + this.ez[iz * N + ix]; }

  /** Rendered height at world (x,z): bilinear, faded over the outer 3 m, zero outside. */
  heightAt(x: number, z: number): number {
    if (!this.valid) return 0;
    const fx = x / WAVE_DX - this.ox - 0.5, fz = z / WAVE_DX - this.oz - 0.5;
    const i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j;
    let h = 0;
    for (let k = 0; k < 4; k++) {
      const a = i + (k & 1), b = j + (k >> 1);
      if (a < 0 || b < 0 || a >= N || b >= N) continue;
      h += this.height(a, b) * waveFade(a, b) * ((k & 1) ? tx : 1 - tx) * ((k >> 1) ? tz : 1 - tz);
    }
    return h;
  }

  /** Discrete energy (c^2 eta^2 + q^2) / 2 over a cell rectangle [i0,i1) x [j0,j1). */
  energy(i0 = 0, j0 = 0, i1 = N, j1 = N): number {
    let e = 0;
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) {
      const k = j * N + i, h = this.ex[k] + this.ez[k];
      e += 0.5 * (WAVE_C2 * h * h + this.qx[k] * this.qx[k] + this.qz[k] * this.qz[k]);
    }
    return e;
  }

  private applyStamps(): void {
    for (let s = 0; s < this.stampCount; s++) {
      const o = s * STAMP_FLOATS;
      const sx = this.stamps[o] / WAVE_DX - this.ox - 0.5, sz = this.stamps[o + 1] / WAVE_DX - this.oz - 0.5;
      const sig = this.stamps[o + 2] / WAVE_DX, amp = this.stamps[o + 3], reach = Math.ceil(3 * sig);
      const i0 = Math.max(0, Math.floor(sx) - reach), i1 = Math.min(N - 1, Math.ceil(sx) + reach);
      const j0 = Math.max(0, Math.floor(sz) - reach), j1 = Math.min(N - 1, Math.ceil(sz) + reach);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const k = j * N + i;
        if (this.solid[k]) continue;
        const d2 = (i - sx) * (i - sx) + (j - sz) * (j - sz);
        if (d2 > 9 * sig * sig) continue;
        const h = 0.5 * amp * Math.exp(-d2 / (2 * sig * sig));
        this.nex[k] += h; this.nez[k] += h;
      }
    }
    this.stampCount = 0;
  }

  /** Semi-Lagrangian backtrace by flow; falls back to the cell value near solids. */
  private adv(f: Float32Array, k: number): number {
    if (!this.flowActive) return f[k];
    const i = k % N, j = (k - i) / N;
    const px = i - this.flowX[k] * this.stepDt / WAVE_DX, pz = j - this.flowZ[k] * this.stepDt / WAVE_DX;
    const a = Math.floor(px), b = Math.floor(pz), tx = px - a, tz = pz - b;
    if (a < 0 || b < 0 || a + 1 >= N || b + 1 >= N) return f[k];
    const k00 = b * N + a;
    if (this.solid[k00] | this.solid[k00 + 1] | this.solid[k00 + N] | this.solid[k00 + N + 1]) return f[k];
    return (f[k00] * (1 - tx) + f[k00 + 1] * tx) * (1 - tz) + (f[k00 + N] * (1 - tx) + f[k00 + N + 1] * tx) * tz;
  }

  private prepareDecay(dt: number): void {
    if (dt === this.decayDt) return;
    for (let i = 0; i < N; i++) {
      this.decayCell[i] = Math.exp(-pmlSigma(i) * dt);
      this.decayFace[i] = Math.exp(-pmlSigma(i + 0.5) * dt);
    }
    this.decayDt = dt;
  }

  private shiftInto(src: Float32Array, dst: Float32Array, sx: number, sz: number): void {
    for (let j = 0; j < N; j++) {
      const sj = j + sz;
      for (let i = 0; i < N; i++) {
        const si = i + sx;
        dst[j * N + i] = si >= 0 && si < N && sj >= 0 && sj < N ? src[sj * N + si] : 0;
      }
    }
  }

  private swap(): void {
    let t = this.ex; this.ex = this.nex; this.nex = t;
    t = this.ez; this.ez = this.nez; this.nez = t;
    t = this.qx; this.qx = this.nqx; this.nqx = t;
    t = this.qz; this.qz = this.nqz; this.nqz = t;
  }

  private clearFields(): void {
    this.ex.fill(0); this.ez.fill(0); this.qx.fill(0); this.qz.fill(0);
    this.nex.fill(0); this.nez.fill(0); this.nqx.fill(0); this.nqz.fill(0);
  }
}

/** Rendered edge fade over the outer 3 m, computed analytically (no texture channel). */
export const WAVE_FADE_WGSL = /* wgsl */`
fn waveFade(c: vec2i) -> f32 {
  let p = vec2f(c) + 0.5;
  let e = min(min(p.x, f32(${N}) - p.x), min(p.y, f32(${N}) - p.y)) * ${WAVE_DX};
  return clamp(e / ${WAVE_FADE_M}.0, 0.0, 1.0);
}
`;

/** Byte size of WaveParams; every substep gets its own uniform buffer. */
export const WAVE_PARAMS_BYTES = 48;

// GPU kernels. State texture (etaX, etaZ, qX, qZ) RGBA16F; the shared E3 chart
// RGBA16F (flowX, flowZ, signed wet metres B, wake A) at its own origin; flux
// buffer one packed half2 per cell. No samplers: every read is a textureLoad.
const WAVE_COMMON_WGSL = /* wgsl */`
struct WaveParams {
  shift: vec2i,       // new origin - old origin, first substep only
  origin: vec2i,      // world cell of the low corner
  chartOffset: vec2i, // tile origin - chart origin
  dt: f32,
  c2: f32,
  invDx: f32,
  stampCount: u32,
  flags: u32,         // bit 0 previous valid, bit 1 first substep, bit 2 flow active
  pad0: u32,
}
@group(0) @binding(0) var<uniform> P: WaveParams;
@group(0) @binding(1) var stateTex: texture_2d<f32>;
@group(0) @binding(2) var flowChart: texture_2d<f32>;

const N: i32 = ${N};
fn inside(c: vec2i) -> bool { return all(c >= vec2i(0)) && all(c < vec2i(N)); }
fn sigmaAt(pos: f32) -> f32 {
  let border = min(pos, f32(N - 1) - pos);
  let s = clamp(1.0 - border / ${WAVE_PML}.0, 0.0, 1.0);
  return ${WAVE_SIGMA_BASE} + ${WAVE_SIGMA_PML}.0 * s * s * s;
}
// Chart texel for tile cell c; outside the chart reads as dry (B = -1).
fn chartAt(c: vec2i) -> vec4f {
  let k = c + P.chartOffset;
  if (!inside(k)) { return vec4f(0.0, 0.0, -1.0, 0.0); }
  return textureLoad(flowChart, k, 0);
}
// B is signed wet metres: > 0 open water, <= 0 (or NaN) dry, bank, stone or another body.
fn isSolid(c: vec2i) -> bool { return !inside(c) || !(chartAt(c).z > 0.0); }
${WAVE_FADE_WGSL}
// State at this substep's source, applying the recenter shift on the first one.
fn stateAt(c: vec2i) -> vec4f {
  let shift = select(vec2i(0), P.shift, (P.flags & 2u) != 0u);
  let s = c + shift;
  if ((P.flags & 1u) == 0u || !inside(s)) { return vec4f(0.0); }
  return textureLoad(stateTex, s, 0);
}
// Semi-Lagrangian backtrace by flow, falling back to the cell near solids.
fn advected(c: vec2i) -> vec4f {
  let here = stateAt(c);
  if ((P.flags & 4u) == 0u) { return here; }
  let flow = chartAt(c).xy;
  let p = vec2f(c) - flow * P.dt * P.invDx;
  let a = vec2i(floor(p));
  let t = p - vec2f(a);
  if (isSolid(a) || isSolid(a + vec2i(1, 0)) || isSolid(a + vec2i(0, 1)) || isSolid(a + vec2i(1, 1))) { return here; }
  return mix(mix(stateAt(a), stateAt(a + vec2i(1, 0)), t.x), mix(stateAt(a + vec2i(0, 1)), stateAt(a + vec2i(1, 1)), t.x), t.y);
}
fn etaAdv(c: vec2i) -> f32 { let s = advected(c); return s.x + s.y; }
`;

export const WAVE_FLUX_WGSL = WAVE_COMMON_WGSL + /* wgsl */`
@group(0) @binding(3) var<storage, read_write> flux: array<u32>;

@compute @workgroup_size(${WAVE_WORKGROUP}, ${WAVE_WORKGROUP}, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let c = vec2i(gid.xy);
  if (!inside(c)) { return; }
  var q = vec2f(0.0);
  if (!isSolid(c)) {
    let lam = P.c2 * P.dt * P.invDx;
    let e = etaAdv(c);
    let a = advected(c);
    if (!isSolid(c + vec2i(1, 0))) {
      q.x = exp(-sigmaAt(f32(c.x) + 0.5) * P.dt) * (a.z - lam * (etaAdv(c + vec2i(1, 0)) - e));
    }
    if (!isSolid(c + vec2i(0, 1))) {
      q.y = exp(-sigmaAt(f32(c.y) + 0.5) * P.dt) * (a.w - lam * (etaAdv(c + vec2i(0, 1)) - e));
    }
    q = clamp(q, vec2f(-${WAVE_FLUX_MAX}), vec2f(${WAVE_FLUX_MAX}));
  }
  flux[u32(c.y * N + c.x)] = pack2x16float(q);
}
`;

export const WAVE_HEIGHT_WGSL = WAVE_COMMON_WGSL + /* wgsl */`
@group(0) @binding(3) var<storage, read> flux: array<u32>;
@group(0) @binding(4) var<storage, read> stamps: array<vec4f>;
@group(0) @binding(5) var nextState: texture_storage_2d<rgba16float, write>;

fn fluxAt(c: vec2i) -> vec2f {
  if (!inside(c)) { return vec2f(0.0); }
  return unpack2x16float(flux[u32(c.y * N + c.x)]);
}

@compute @workgroup_size(${WAVE_WORKGROUP}, ${WAVE_WORKGROUP}, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let c = vec2i(gid.xy);
  if (!inside(c)) { return; }
  if (isSolid(c)) { textureStore(nextState, c, vec4f(0.0)); return; }
  let a = advected(c);
  let q = fluxAt(c);
  let left = fluxAt(c - vec2i(1, 0)).x;
  let up = fluxAt(c - vec2i(0, 1)).y;
  var ex = exp(-sigmaAt(f32(c.x)) * P.dt) * (a.x - P.dt * P.invDx * (q.x - left));
  var ez = exp(-sigmaAt(f32(c.y)) * P.dt) * (a.y - P.dt * P.invDx * (q.y - up));
  if ((P.flags & 2u) != 0u) {
    let world = (vec2f(P.origin + c) + 0.5) * ${WAVE_DX};
    for (var i = 0u; i < P.stampCount; i++) {
      let s = stamps[i];
      let d = world - s.xy;
      let d2 = dot(d, d);
      if (d2 > 9.0 * s.z * s.z) { continue; }
      let h = 0.5 * s.w * exp(-d2 / (2.0 * s.z * s.z));
      ex += h;
      ez += h;
    }
  }
  let total = abs(ex + ez);
  if (total > ${WAVE_HEIGHT_MAX}) { let f = ${WAVE_HEIGHT_MAX} / total; ex *= f; ez *= f; }
  textureStore(nextState, c, vec4f(ex, ez, q.x, q.y));
}
`;

// ---------------------------------------------------------------------------
// WebGL2 fallback: bounded analytic water rings
// ---------------------------------------------------------------------------

/** Matches water.ts MAX_RIPPLES and its uRipples vec4 (x, z, start time, strength). */
export const WATER_RING_SLOTS = 16;
export const WATER_RING_FLOATS = 4;
/** water.ts rings expand at 0.35 m/s for 2.5 s. */
export const WATER_RING_SPEED = 0.35;
export const WATER_RING_LIFE = 2.5;
export const WATER_RING_REACH_M = WATER_RING_SPEED * WATER_RING_LIFE;
/** Clear radius is resolved in eight 45 degree sectors per ring. */
export const WATER_RING_SECTORS = 8;
/** water.ts parks unused slots far away with an expired start time. */
const RING_IDLE_XZ = 1e4, RING_IDLE_T = -99;
/** Corner tie tolerance for the cell walk, in metres along the ray. */
const RING_TIE = 1e-9;
const SECTOR_DIRS = Float64Array.from({ length: WATER_RING_SECTORS * 2 }, (_, k) =>
  (k & 1 ? Math.sin : Math.cos)(((k >> 1) * 2 * Math.PI) / WATER_RING_SECTORS));

/**
 * Event output for water.ts's 16-slot ring buffer on the WebGL2 tier, where
 * the wave PDE does not run. Each valid water row of a new snapshot serial is
 * forwarded once while the water is awake, never across a cut or suppression.
 * Sources inside blocked cells are rejected; `reach` holds each ring's clear
 * radius per sector so rings stop at stones, banks and separate pools, and
 * receiver() is the exact line-of-sight check. Both use one exact 2D cell walk
 * (Amanatides-Woo), so no cell a ray crosses can be skipped, however short
 * the chord; at a corner tie both side cells must be open. The 17th live event overwrites
 * the oldest slot, as water.ts does.
 */
export class WebGL2RingAdapter {
  /** WATER_RING_SLOTS x (x, z, start time, strength in [0,1]). */
  readonly rings = new Float32Array(WATER_RING_SLOTS * WATER_RING_FLOATS);
  /** WATER_RING_SLOTS x WATER_RING_SECTORS clear radii in metres. */
  readonly reach = new Float32Array(WATER_RING_SLOTS * WATER_RING_SECTORS);
  /** Next slot to write; slots fill in ring-buffer order. */
  next = 0;
  awake = false;
  forwarded = 0;
  rejected = 0;
  private lastSerial = Number.NaN;
  private live = 0;
  /** Cell walk in/out: source x, z, unit direction x, z, max distance; [5] = clear distance. */
  private readonly ray = new Float64Array(6);

  constructor(private mask: WaterMask) { this.clear(); }

  setMask(mask: WaterMask): void { this.mask = mask; this.clear(); }

  /** Park every slot (water.ts idle values). */
  clear(): void {
    for (let s = 0; s < WATER_RING_SLOTS; s++) {
      const o = s * WATER_RING_FLOATS;
      this.rings[o] = RING_IDLE_XZ; this.rings[o + 1] = RING_IDLE_XZ; this.rings[o + 2] = RING_IDLE_T; this.rings[o + 3] = 0;
    }
    this.reach.fill(0);
    this.next = 0;
    this.live = 0;
  }

  /**
   * Water rows (x, z, radius, surfaceY, vx, vz, signed displacement, kind) of
   * snapshot `serial`. Suppression, a cut or sleep clear every slot and mark
   * the serial consumed, so stale rows never come back after the reset.
   */
  step(gate: EnvGate, input: WaveInput, rows: PackedRows, serial: number): void {
    this.awake = waveWants(this.awake, input.visible, input.riverDistance, input.poolDistance);
    const fresh = serial !== this.lastSerial;
    this.lastSerial = serial;
    if (gate.suppressed || gate.reset || !this.awake) { if (this.live > 0 || this.next > 0) this.clear(); return; }
    if (!fresh || gate.impulseScale <= 0) return;
    const n = Math.min(rows.count, rows.data.length / 8);
    for (let i = 0; i < n; i++) {
      const o = i * 8, d = rows.data;
      const x = d[o], z = d[o + 1], amp = d[o + 6];
      if (!Number.isFinite(x + z + amp)) continue;
      const strength = Math.min(1, Math.abs(amp) / 0.045) * gate.impulseScale;
      if (strength <= 0) continue;
      if (this.mask.blocked(Math.floor(x / WAVE_DX), Math.floor(z / WAVE_DX))) { this.rejected++; continue; }
      const s = this.next, r = s * WATER_RING_FLOATS;
      this.rings[r] = x; this.rings[r + 1] = z; this.rings[r + 2] = input.elapsed; this.rings[r + 3] = strength;
      const ray = this.ray;
      for (let k = 0; k < WATER_RING_SECTORS; k++) {
        ray[0] = x; ray[1] = z; ray[2] = SECTOR_DIRS[2 * k]; ray[3] = SECTOR_DIRS[2 * k + 1]; ray[4] = WATER_RING_REACH_M;
        this.walk();
        this.reach[s * WATER_RING_SECTORS + k] = ray[5];
      }
      this.next = (s + 1) % WATER_RING_SLOTS;
      if (this.live < WATER_RING_SLOTS) this.live++;
      this.forwarded++;
    }
  }

  /** Slots holding a ring that has not finished expanding at `elapsed`. */
  active(elapsed: number): number {
    let n = 0;
    for (let s = 0; s < WATER_RING_SLOTS; s++) {
      const o = s * WATER_RING_FLOATS, age = elapsed - this.rings[o + 2];
      if (this.rings[o + 3] > 0 && age >= 0 && age < WATER_RING_LIFE) n++;
    }
    return n;
  }

  /**
   * Visibility of slot s at receiver (x, z): 1 when within reach with a clear
   * line of sight through open water, 0 across a stone, bank or other pool.
   */
  receiver(s: number, x: number, z: number): number {
    const o = s * WATER_RING_FLOATS;
    if (s < 0 || s >= WATER_RING_SLOTS || this.rings[o + 3] <= 0) return 0;
    const sx = this.rings[o], sz = this.rings[o + 1], dx = x - sx, dz = z - sz;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > WATER_RING_REACH_M) return 0;
    if (this.mask.blocked(Math.floor(x / WAVE_DX), Math.floor(z / WAVE_DX))) return 0;
    if (d === 0) return this.mask.blocked(Math.floor(sx / WAVE_DX), Math.floor(sz / WAVE_DX)) ? 0 : 1;
    const ray = this.ray;
    ray[0] = sx; ray[1] = sz; ray[2] = dx / d; ray[3] = dz / d; ray[4] = d;
    this.walk();
    return ray[5] < d ? 0 : 1;
  }

  /**
   * Exact cell walk from ray[0..1] along unit ray[2..3] up to ray[4] metres.
   * Writes to ray[5] the distance at which the ray enters its first blocked
   * cell (0 if it starts in one), or ray[4] when every crossed cell is open.
   * At a corner tie both side cells are checked before the diagonal one, so
   * a ray cannot slip between two diagonally touching blocked cells. Inputs
   * and output go through the typed array so no double is boxed.
   */
  private walk(): void {
    const r = this.ray, sx = r[0], sz = r[1], ux = r[2], uz = r[3], max = r[4], m = this.mask;
    let cx = Math.floor(sx / WAVE_DX), cz = Math.floor(sz / WAVE_DX);
    if (m.blocked(cx, cz)) { r[5] = 0; return; }
    const stepX = ux > 0 ? 1 : ux < 0 ? -1 : 0, stepZ = uz > 0 ? 1 : uz < 0 ? -1 : 0;
    let tMaxX = stepX > 0 ? ((cx + 1) * WAVE_DX - sx) / ux : stepX < 0 ? (cx * WAVE_DX - sx) / ux : Infinity;
    let tMaxZ = stepZ > 0 ? ((cz + 1) * WAVE_DX - sz) / uz : stepZ < 0 ? (cz * WAVE_DX - sz) / uz : Infinity;
    const dX = stepX !== 0 ? WAVE_DX / Math.abs(ux) : Infinity, dZ = stepZ !== 0 ? WAVE_DX / Math.abs(uz) : Infinity;
    for (;;) {
      const t = tMaxX < tMaxZ ? tMaxX : tMaxZ;
      if (t > max) { r[5] = max; return; }
      if (stepX !== 0 && stepZ !== 0 && Math.abs(tMaxX - tMaxZ) <= RING_TIE) {
        if (m.blocked(cx + stepX, cz) || m.blocked(cx, cz + stepZ)) { r[5] = t; return; }
        cx += stepX; cz += stepZ; tMaxX += dX; tMaxZ += dZ;
      } else if (tMaxX < tMaxZ) { cx += stepX; tMaxX += dX; }
      else { cz += stepZ; tMaxZ += dZ; }
      if (m.blocked(cx, cz)) { r[5] = t; return; }
    }
  }
}
