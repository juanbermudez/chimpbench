// 32 active Euler-Bernoulli cantilever limbs driven by Fable's SupportLoads.
//
// Each limb is a single Ritz tip mode phi(u) = u^2 (3 - u) / 2, so a vertex at
// normalized arclength u moves by phi(u) * tipDelta. The same phi and its
// derivative run on CPU (branchOffset, for seats and IK) and GPU (the 64 B
// slot buffer), so a perched animal and its drawn branch never disagree.

import type { LimbInfo, SupportLoads } from '../env-contract';
import type { EnvGate } from './index';

export const BRANCH_SLOTS = 32;
export const BRANCH_RADIUS_M = 45;
/** Release hysteresis: an unoccupied slot is freed only beyond this distance. */
export const BRANCH_RELEASE_M = 50;
export const BRANCH_FLOATS = 16;
export const BRANCH_SLOT_BYTES = BRANCH_FLOATS * 4;
export const BRANCH_E = 2.0e9;
export const BRANCH_RHO = 650;
export const BRANCH_ZETA = 0.24;
export const BRANCH_OMEGA_MIN = 4.5, BRANCH_OMEGA_MAX = 15;
export const GUST_MAX_M = 0.06;
/** Transverse gust displacement per m/s of local wind, before the 0.06 m cap. */
export const GUST_GAIN = 0.012;
export const FORAGE_AMP_M = 0.018, FORAGE_OMEGA = 9.5, DISPLAY_GAIN = 3.5;
export const LANDING_MAX_MS = 1.8, LANDING_GAIN = 0.45;
export const LIMIT_MAX_M = 0.35, LIMIT_FRACTION = 0.11;
export const BURST_SPEED_MS = 0.35, BURST_COOLDOWN_S = 0.25;
const G = 9.81;
const MAX_ROWS = 160;
const EVENT_LANDED = 1, EVENT_DISPLAY = 4;

export function phi(u: number): number { return u * u * (3 - u) / 2; }
/** d(phi)/du; divide by L for the derivative per metre of arclength. */
export function dphi(u: number): number { return 3 * u - 1.5 * u * u; }
export function limbStiffness(radius: number, length: number): number {
  const rEff = 0.72 * radius, I = Math.PI * rEff ** 4 / 4;
  return 3 * BRANCH_E * I / length ** 3;
}
export function limbSelfMass(radius: number, length: number): number {
  const rEff = 0.72 * radius;
  return 0.24 * BRANCH_RHO * Math.PI * rEff * rEff * length;
}
export function limbLimit(length: number): number { return Math.min(LIMIT_MAX_M, LIMIT_FRACTION * length); }

/** Where limb geometry comes from. Astra implements this on the vegetation window. */
export interface LimbSource {
  /** Seed-selected limb, as WoodQueries.limbInfo. Used by branchOffset. */
  limbInfo(treeId: number, seed: number, out: LimbInfo): boolean;
  /** The same limb record addressed by the resolved limb index in SupportLoads. */
  limbGeometry(treeId: number, limbIndex: number, out: LimbInfo): boolean;
}

/** Anything with set(x, y, z), such as three's Vector3. */
export interface Vec3Out { set(x: number, y: number, z: number): unknown }

export interface BranchContext {
  elapsed: number;
  focusX: number;
  focusZ: number;
  /** Ambient wind at canopy height in m/s, used when no load row carries wind. */
  windX: number;
  windZ: number;
}

function emptyLimb(): LimbInfo {
  return { ax: 0, ay: 0, az: 0, radius: 0, bx: 0, by: 0, bz: 0, lobeRadius: 0, u: 0, tipRadius: 0, objSlot: 0, limbIndex: -1 };
}

export class BranchBank {
  /** GPU upload: 4 x vec4 per slot, see BRANCH slot layout in the E4 plan. */
  readonly buffer = new Float32Array(BRANCH_SLOTS * BRANCH_FLOATS);
  readonly tree = new Int32Array(BRANCH_SLOTS).fill(-1);
  readonly limb = new Int32Array(BRANCH_SLOTS).fill(-1);
  /**
   * burst[i] = 1 when slot i crossed BURST_SPEED_MS upward this step. A flag
   * array, not a bitmask: bit 30+ would box a heap number every frame in V8.
   */
  readonly burst = new Uint8Array(BRANCH_SLOTS);
  burstCount = 0;
  /** Load rows that found no slot (all 32 occupied, or out of range). */
  dropped = 0;

  private readonly base = new Float64Array(BRANCH_SLOTS * 3);
  private readonly axis = new Float64Array(BRANCH_SLOTS * 3);
  private readonly len = new Float64Array(BRANCH_SLOTS);
  private readonly lobeR = new Float64Array(BRANCH_SLOTS);
  private readonly obj = new Float64Array(BRANCH_SLOTS);
  private readonly k = new Float64Array(BRANCH_SLOTS);
  private readonly mSelf = new Float64Array(BRANCH_SLOTS);
  private readonly mEff = new Float64Array(BRANCH_SLOTS);
  private readonly d = new Float64Array(BRANCH_SLOTS * 3);
  private readonly v = new Float64Array(BRANCH_SLOTS * 3);
  private readonly eq = new Float64Array(BRANCH_SLOTS * 3);
  private readonly disp = new Float64Array(BRANCH_SLOTS * 3);
  private readonly prev = new Float64Array(BRANCH_SLOTS * 3);
  private readonly peak = new Float64Array(BRANCH_SLOTS);
  private readonly lastSpeed = new Float64Array(BRANCH_SLOTS);
  private readonly cooldown = new Float64Array(BRANCH_SLOTS);
  private readonly occupied = new Uint8Array(BRANCH_SLOTS);
  private readonly mPhi = new Float64Array(BRANCH_SLOTS);
  private readonly mPhi2 = new Float64Array(BRANCH_SLOTS);
  private readonly forage = new Float64Array(BRANCH_SLOTS);
  private readonly wind = new Float64Array(BRANCH_SLOTS * 2);
  private readonly hasWind = new Uint8Array(BRANCH_SLOTS);
  private readonly rowSlot = new Int16Array(MAX_ROWS);
  private readonly rowMass = new Float64Array(MAX_ROWS);
  private readonly scratch = emptyLimb();
  private readonly tv = new Float64Array(4);
  private lastSerial = NaN;

  constructor(private source: LimbSource) {}

  /** Swap geometry source (window swap) and re-resolve every slot by stable ID. */
  rebind(source: LimbSource = this.source): void {
    this.source = source;
    for (let i = 0; i < BRANCH_SLOTS; i++) {
      if (this.tree[i] < 0) continue;
      if (!this.loadGeometry(i, this.tree[i], this.limb[i])) this.free(i);
    }
  }

  findSlot(treeId: number, limbIndex: number): number {
    for (let i = 0; i < BRANCH_SLOTS; i++) if (this.tree[i] === treeId && this.limb[i] === limbIndex) return i;
    return -1;
  }

  activeCount(): number {
    let n = 0;
    for (let i = 0; i < BRANCH_SLOTS; i++) if (this.tree[i] >= 0) n++;
    return n;
  }

  /** Kinetic plus strain energy about the current equilibrium, in joules. */
  energy(i: number): number {
    if (this.tree[i] < 0) return 0;
    let e2 = 0, v2 = 0;
    for (let a = 0; a < 3; a++) {
      const e = this.d[i * 3 + a] - this.eq[i * 3 + a], v = this.v[i * 3 + a];
      e2 += e * e; v2 += v * v;
    }
    return 0.5 * this.k[i] * e2 + 0.5 * this.mEff[i] * v2;
  }

  tipDisplacement(i: number, out: Vec3Out, previous = false): void {
    const s = previous ? this.prev : this.disp;
    out.set(s[i * 3], s[i * 3 + 1], s[i * 3 + 2]);
  }
  tipVelocity(i: number, out: Vec3Out): void { out.set(this.v[i * 3], this.v[i * 3 + 1], this.v[i * 3 + 2]); }
  /** Rest tip position plus displayed displacement, in world metres. */
  tipPosition(i: number, out: Vec3Out): void {
    out.set(this.base[i * 3] + this.axis[i * 3] + this.disp[i * 3],
      this.base[i * 3 + 1] + this.axis[i * 3 + 1] + this.disp[i * 3 + 1],
      this.base[i * 3 + 2] + this.axis[i * 3 + 2] + this.disp[i * 3 + 2]);
  }
  /** Burst row for slot i: tip position at 0..2 and tip velocity at 4..6 (lanes 3, 7 untouched). */
  tipRow(i: number, out: Float32Array): void {
    const j = i * 3;
    out[0] = this.base[j] + this.axis[j] + this.disp[j];
    out[1] = this.base[j + 1] + this.axis[j + 1] + this.disp[j + 1];
    out[2] = this.base[j + 2] + this.axis[j + 2] + this.disp[j + 2];
    out[4] = this.v[j]; out[5] = this.v[j + 1]; out[6] = this.v[j + 2];
  }
  slotSpeed(i: number): number {
    const x = this.v[i * 3], y = this.v[i * 3 + 1], z = this.v[i * 3 + 2];
    return Math.sqrt(x * x + y * y + z * z);
  }
  modalMass(i: number): number { return this.mEff[i]; }
  equilibrium(i: number, out: Vec3Out): void { out.set(this.eq[i * 3], this.eq[i * 3 + 1], this.eq[i * 3 + 2]); }

  /**
   * Translation of the limb point at normalized arclength u (or the seat's
   * selected u). Optional tangentDelta receives the derivative per metre.
   * Writes exact zero and returns false for limbs without an active slot.
   */
  branchOffset(treeId: number, seed: number, out: Vec3Out, u?: number,
               previous = false, tangentDelta?: Vec3Out): boolean {
    const info = this.scratch;
    const slot = this.source.limbInfo(treeId, seed, info) ? this.findSlot(treeId, info.limbIndex) : -1;
    if (slot < 0) {
      out.set(0, 0, 0);
      tangentDelta?.set(0, 0, 0);
      return false;
    }
    const uu = u === undefined ? info.u : Math.min(1, Math.max(0, u));
    const s = previous ? this.prev : this.disp, j = slot * 3;
    // phi and dphi written out: a non-inlined call would box its double result.
    const f = uu * uu * (3 - uu) * 0.5;
    out.set(f * s[j], f * s[j + 1], f * s[j + 2]);
    if (tangentDelta) {
      const g = (3 * uu - 1.5 * uu * uu) / this.len[slot];
      tangentDelta.set(g * s[j], g * s[j + 1], g * s[j + 2]);
    }
    return true;
  }

  /** Every slot to rest equilibrium with zero velocity and previous = current. */
  settle(): void {
    for (let i = 0; i < BRANCH_SLOTS; i++) {
      for (let a = 0; a < 3; a++) {
        const j = i * 3 + a;
        this.d[j] = this.eq[j]; this.v[j] = 0; this.disp[j] = this.eq[j]; this.prev[j] = this.eq[j];
      }
      this.peak[i] = 0; this.lastSpeed[i] = 0;
    }
    this.writeAll();
  }

  /**
   * One display step. Order: consume loads, resolve slots, integrate exactly,
   * clamp, publish. Call once per frame serial before Fable's final FK.
   */
  step(loads: SupportLoads, gate: EnvGate, ctx: BranchContext): void {
    this.burst.fill(0);
    this.burstCount = 0;
    this.dropped = 0;
    const dt = gate.dt;
    this.occupied.fill(0); this.mPhi.fill(0); this.mPhi2.fill(0); this.forage.fill(0); this.hasWind.fill(0);
    if (gate.suppressed) {
      // Above 180x or far RTS: no flex. Branches rest; slots stay bound.
      this.eq.fill(0);
      this.settle();
      this.lastSerial = loads.serial;
      return;
    }
    const freshEvents = loads.serial !== this.lastSerial;
    this.lastSerial = loads.serial;
    const count = Math.min(loads.count, MAX_ROWS), ids = loads.ids, val = loads.values;

    // Pass 0: occupancy of already-bound slots, so eviction never takes a limb
    // that a later row in this table also loads.
    for (let r = 0; r < count; r++) {
      const s = this.findSlot(ids[4 * r + 1], ids[4 * r + 2]);
      if (s >= 0) this.occupied[s] = 1;
    }
    // Pass 1: split weights per actor and accumulate generalized load.
    for (let r = 0; r < count; r++) {
      this.rowSlot[r] = -1;
      const actor = ids[4 * r], treeId = ids[4 * r + 1], limbIndex = ids[4 * r + 2];
      if (treeId < 0 || limbIndex < 0) continue;
      let sum = 0;
      for (let q = 0; q < count; q++) if (ids[4 * q] === actor) sum += Math.max(0, val[8 * q + 3]);
      const w = Math.max(0, val[8 * r + 3]), weight = sum > 1 ? w / sum : w;
      let s = this.findSlot(treeId, limbIndex);
      if (s < 0) s = this.activate(treeId, limbIndex, ctx);
      if (s < 0) { this.dropped++; continue; }
      this.occupied[s] = 1;
      this.rowSlot[r] = s;
      const u = Math.min(1, Math.max(0, val[8 * r])), m = Math.max(0, val[8 * r + 1]) * weight, f = u * u * (3 - u) * 0.5;
      this.rowMass[r] = m;
      this.mPhi[s] += m * f;
      this.mPhi2[s] += m * f * f;
      const bits = ids[4 * r + 3];
      const shake = Math.min(1, Math.max(0, val[8 * r + 4])) * FORAGE_AMP_M * ((bits & EVENT_DISPLAY) ? DISPLAY_GAIN : 1);
      if (shake > this.forage[s]) this.forage[s] = shake;
      const wx = val[8 * r + 5], wz = val[8 * r + 6];
      if ((wx !== 0 || wz !== 0) && (!this.hasWind[s] || wx * wx + wz * wz > this.wind[2 * s] ** 2 + this.wind[2 * s + 1] ** 2)) {
        this.wind[2 * s] = wx; this.wind[2 * s + 1] = wz; this.hasWind[s] = 1;
      }
    }
    // Modal mass and equilibrium per slot.
    for (let i = 0; i < BRANCH_SLOTS; i++) {
      if (this.tree[i] < 0) continue;
      this.mEff[i] = this.mSelf[i] + this.mPhi2[i];
      const wx = this.hasWind[i] ? this.wind[2 * i] : ctx.windX, wz = this.hasWind[i] ? this.wind[2 * i + 1] : ctx.windZ;
      let gx = wx * GUST_GAIN, gz = wz * GUST_GAIN;
      const gl = Math.sqrt(gx * gx + gz * gz);
      if (gl > GUST_MAX_M) { gx *= GUST_MAX_M / gl; gz *= GUST_MAX_M / gl; }
      const tv = this.tv;
      tv[0] = gx; tv[1] = -G * this.mPhi[i] / this.k[i]; tv[2] = gz;
      this.transverse(this.eq, i, false);
    }
    // Pass 2: landing impulses, once per serial, after mEff is known.
    if (freshEvents && gate.impulseScale > 0) {
      for (let r = 0; r < count; r++) {
        const s = this.rowSlot[r];
        if (s < 0 || !(ids[4 * r + 3] & EVENT_LANDED)) continue;
        const approach = Math.max(0, val[8 * r + 2]), u = Math.min(1, Math.max(0, val[8 * r]));
        const dv = Math.min(LANDING_MAX_MS, LANDING_GAIN * approach * this.rowMass[r] * (u * u * (3 - u) * 0.5) / this.mEff[s]) * gate.impulseScale;
        // Downward, minus its axial component (inlined: a call would box dv).
        const j = s * 3, L = this.len[s], ay = this.axis[j + 1] / L;
        this.v[j] += dv * ay * this.axis[j] / L;
        this.v[j + 1] += -dv + dv * ay * ay;
        this.v[j + 2] += dv * ay * this.axis[j + 2] / L;
      }
    }
    // Integrate and publish.
    for (let i = 0; i < BRANCH_SLOTS; i++) {
      if (this.tree[i] < 0) continue;
      const j = i * 3;
      if (!gate.reset) for (let a = 0; a < 3; a++) this.prev[j + a] = this.disp[j + a];
      if (gate.reset) {
        for (let a = 0; a < 3; a++) { this.d[j + a] = this.eq[j + a]; this.v[j + a] = 0; }
      } else if (dt > 0) {
        this.tv[3] = dt;
        this.exactStep(i);
      }
      const speedCap = gate.speedCap;
      const v = this.v;
      let sp = Math.sqrt(v[j] * v[j] + v[j + 1] * v[j + 1] + v[j + 2] * v[j + 2]);
      if (sp > speedCap) {
        const f = speedCap / sp;
        for (let a = 0; a < 3; a++) this.v[j + a] *= f;
        sp = speedCap;
      }
      this.clampToLimit(i, this.d, true);
      sp = Math.sqrt(v[j] * v[j] + v[j + 1] * v[j + 1] + v[j + 2] * v[j + 2]);
      // Display: dynamic displacement plus kinematic forage flutter, scaled
      // for reduced motion and clamped again so flutter never breaks the limit.
      const flutter = gate.reducedMotion ? 0 : this.forage[i] * gate.impulseScale * Math.sin(FORAGE_OMEGA * ctx.elapsed);
      this.disp[j] = this.d[j]; this.disp[j + 1] = this.d[j + 1]; this.disp[j + 2] = this.d[j + 2];
      this.tv[0] = 0; this.tv[1] = flutter; this.tv[2] = 0;
      this.transverse(this.disp, i, true);
      this.clampToLimit(i, this.disp, false);
      for (let a = 0; a < 3; a++) this.disp[j + a] *= gate.displayScale;
      if (gate.reset) for (let a = 0; a < 3; a++) this.prev[j + a] = this.disp[j + a];
      this.peak[i] = Math.max(sp, this.peak[i] * Math.exp(-dt / 0.5));
      this.cooldown[i] = Math.max(0, this.cooldown[i] - dt);
      if (!gate.reset && this.lastSpeed[i] < BURST_SPEED_MS && sp >= BURST_SPEED_MS && this.cooldown[i] === 0) {
        this.burst[i] = 1;
        this.burstCount++;
        this.cooldown[i] = BURST_COOLDOWN_S;
      }
      this.lastSpeed[i] = sp;
      // Release far, idle limbs so the bank follows the focal animal.
      if (!this.occupied[i]) {
        const dx = this.base[j] - ctx.focusX, dz = this.base[j + 2] - ctx.focusZ;
        if (dx * dx + dz * dz > BRANCH_RELEASE_M * BRANCH_RELEASE_M) { this.free(i); continue; }
      }
      this.writeSlot(i);
    }
  }

  // Helpers below take doubles through this.tv, never as arguments: when V8
  // does not inline a call, every double argument is boxed on the heap.
  /** Exact damped step of slot i by dt = tv[3]. */
  private exactStep(i: number): void {
    const j = i * 3, dt = this.tv[3];
    const omega = Math.min(BRANCH_OMEGA_MAX, Math.max(BRANCH_OMEGA_MIN, Math.sqrt(this.k[i] / this.mEff[i])));
    const a = BRANCH_ZETA * omega, b = omega * Math.sqrt(1 - BRANCH_ZETA * BRANCH_ZETA);
    const ex = Math.exp(-a * dt), c = Math.cos(b * dt), s = Math.sin(b * dt);
    for (let q = 0; q < 3; q++) {
      const e = this.d[j + q] - this.eq[j + q], v = this.v[j + q], C = (v + a * e) / b;
      this.d[j + q] = this.eq[j + q] + ex * (e * c + C * s);
      this.v[j + q] = ex * (v * c - (b * e + a * C) * s);
    }
  }

  /** Clamp |disp| to the hard limit. For the dynamic state also drop outward velocity. */
  private clampToLimit(i: number, arr: Float64Array, dynamic: boolean): void {
    const j = i * 3, lim = Math.min(LIMIT_MAX_M, LIMIT_FRACTION * this.len[i]);
    const m = Math.sqrt(arr[j] * arr[j] + arr[j + 1] * arr[j + 1] + arr[j + 2] * arr[j + 2]);
    if (m <= lim) return;
    const nx = arr[j] / m, ny = arr[j + 1] / m, nz = arr[j + 2] / m;
    arr[j] = nx * lim; arr[j + 1] = ny * lim; arr[j + 2] = nz * lim;
    if (!dynamic) return;
    const out = this.v[j] * nx + this.v[j + 1] * ny + this.v[j + 2] * nz;
    if (out > 0) { this.v[j] -= out * nx; this.v[j + 1] -= out * ny; this.v[j + 2] -= out * nz; }
  }

  /** Write (add=false) or add tv[0..2] minus its component along the limb axis. */
  private transverse(arr: Float64Array, i: number, add: boolean): void {
    const j = i * 3, L = this.len[i], x = this.tv[0], y = this.tv[1], z = this.tv[2];
    const ax = this.axis[j] / L, ay = this.axis[j + 1] / L, az = this.axis[j + 2] / L;
    const p = x * ax + y * ay + z * az;
    if (!add) { arr[j] = 0; arr[j + 1] = 0; arr[j + 2] = 0; }
    arr[j] += x - p * ax; arr[j + 1] += y - p * ay; arr[j + 2] += z - p * az;
  }

  private activate(treeId: number, limbIndex: number, ctx: BranchContext): number {
    const info = this.scratch;
    if (!this.source.limbGeometry(treeId, limbIndex, info)) return -1;
    const dx = info.ax - ctx.focusX, dz = info.az - ctx.focusZ;
    if (dx * dx + dz * dz > BRANCH_RADIUS_M * BRANCH_RADIUS_M) return -1;
    let slot = -1;
    for (let i = 0; i < BRANCH_SLOTS && slot < 0; i++) if (this.tree[i] < 0) slot = i;
    if (slot < 0) {
      // Evict the unoccupied slot with the least energy; ties keep lower index.
      let best = Infinity;
      for (let i = 0; i < BRANCH_SLOTS; i++) {
        if (this.occupied[i]) continue;
        const e = this.energy(i);
        if (e < best) { best = e; slot = i; }
      }
      if (slot < 0) return -1;
    }
    if (!this.loadGeometry(slot, treeId, limbIndex)) return -1;
    for (let a = 0; a < 3; a++) {
      const j = slot * 3 + a;
      this.d[j] = 0; this.v[j] = 0; this.eq[j] = 0; this.disp[j] = 0; this.prev[j] = 0;
    }
    this.peak[slot] = 0; this.lastSpeed[slot] = 0; this.cooldown[slot] = 0;
    return slot;
  }

  private loadGeometry(slot: number, treeId: number, limbIndex: number): boolean {
    const info = this.scratch;
    if (!this.source.limbGeometry(treeId, limbIndex, info)) return false;
    const ax = info.bx - info.ax, ay = info.by - info.ay, az = info.bz - info.az;
    const L = Math.sqrt(ax * ax + ay * ay + az * az);
    if (!(L > 1e-3) || !(info.radius > 0) || !Number.isFinite(L + info.radius)) return false;
    const j = slot * 3;
    this.tree[slot] = treeId; this.limb[slot] = limbIndex;
    this.base[j] = info.ax; this.base[j + 1] = info.ay; this.base[j + 2] = info.az;
    this.axis[j] = ax; this.axis[j + 1] = ay; this.axis[j + 2] = az;
    this.len[slot] = L; this.lobeR[slot] = info.lobeRadius; this.obj[slot] = info.objSlot;
    this.k[slot] = limbStiffness(info.radius, L);
    this.mSelf[slot] = limbSelfMass(info.radius, L);
    if (!(this.mEff[slot] > 0)) this.mEff[slot] = this.mSelf[slot];
    return true;
  }

  private free(i: number): void {
    this.tree[i] = -1; this.limb[i] = -1;
    for (let a = 0; a < 3; a++) {
      const j = i * 3 + a;
      this.d[j] = 0; this.v[j] = 0; this.eq[j] = 0; this.disp[j] = 0; this.prev[j] = 0;
    }
    this.mEff[i] = 0;
    this.buffer.fill(0, i * BRANCH_FLOATS, (i + 1) * BRANCH_FLOATS);
  }

  private writeAll(): void {
    for (let i = 0; i < BRANCH_SLOTS; i++) if (this.tree[i] >= 0) this.writeSlot(i);
  }

  private writeSlot(i: number): void {
    const o = i * BRANCH_FLOATS, j = i * 3, b = this.buffer, L = this.len[i];
    b[o] = this.base[j]; b[o + 1] = this.base[j + 1]; b[o + 2] = this.base[j + 2]; b[o + 3] = this.obj[i];
    b[o + 4] = this.axis[j]; b[o + 5] = this.axis[j + 1]; b[o + 6] = this.axis[j + 2]; b[o + 7] = 1 / (L * L);
    b[o + 8] = this.disp[j]; b[o + 9] = this.disp[j + 1]; b[o + 10] = this.disp[j + 2]; b[o + 11] = this.lobeR[i];
    b[o + 12] = this.prev[j]; b[o + 13] = this.prev[j + 1]; b[o + 14] = this.prev[j + 2]; b[o + 15] = this.peak[i];
  }
}

/** WGSL evaluator shared by vegetation vertex shaders: same phi as the CPU. */
export const BRANCH_WGSL = /* wgsl */`
struct BranchSlot { base: vec4f, axis: vec4f, tip: vec4f, prev: vec4f }
fn branchPhi(u: f32) -> f32 { return u * u * (3.0 - u) * 0.5; }
fn branchDPhi(u: f32) -> f32 { return 3.0 * u - 1.5 * u * u; }
// Offset of world point p on the limb in slot s. previous selects last frame.
fn branchOffset(s: BranchSlot, p: vec3f, previous: bool) -> vec3f {
  let u = clamp(dot(p - s.base.xyz, s.axis.xyz) * s.axis.w, 0.0, 1.0);
  let d = select(s.tip.xyz, s.prev.xyz, previous);
  return branchPhi(u) * d;
}
fn branchTangentDelta(s: BranchSlot, p: vec3f) -> vec3f {
  let u = clamp(dot(p - s.base.xyz, s.axis.xyz) * s.axis.w, 0.0, 1.0);
  return branchDPhi(u) * sqrt(s.axis.w) * s.tip.xyz;
}
`;
