// Deterministic cascade particles (leaves, droplets, bark chips, dust) and the
// canopy weather state that drives drips, bark rivulets and ground steam.
//
// Allocation is prefix-based: each frame the dead slots are listed in index
// order and every event takes a disjoint, contiguous range of that list in
// stable event order. Same inputs give the same bytes, and the GPU can use
// the same ranges with no cross-workgroup claim races.

import type { PackedRows } from '../env-contract';
import type { EnvGate } from './index';
import type { BranchBank } from './cantilever';
import { hashU30, HASH_SCALE } from './wave-pde';

export type CascadeTier = 'high' | 'smooth' | 'webgl2';
export const CASCADE_CAPACITY: Readonly<Record<CascadeTier, number>> = { high: 4096, smooth: 1536, webgl2: 512 };
export const DRIP_CAPACITY: Readonly<Record<CascadeTier, number>> = { high: 2048, smooth: 800, webgl2: 800 };
export const STEAM_CAPACITY: Readonly<Record<CascadeTier, number>> = { high: 192, smooth: 0, webgl2: 0 };
export const PARTICLE_FLOATS = 16;
export const PARTICLE_BYTES = PARTICLE_FLOATS * 4;
export const CASCADE_GROUP = 64;
export const MAX_CASCADE_EVENTS = 64;

export const KIND_LEAF = 0, KIND_DROPLET = 1, KIND_CHIP = 2, KIND_DUST = 3;
const G = 9.81;
export const LEAF_TERMINAL = 1.35;
export const DRAG: readonly number[] = [G / LEAF_TERMINAL, 0.25, 0.25, 3.0];
const GRAVITY: readonly number[] = [G, G, G, 0.6];
// Leaves get 30 s so a fall from a 35 m crown at 1.35 m/s still lands.
const LIFE: readonly number[] = [30, 3, 5, 1.6];
const SPREAD: readonly number[] = [0.9, 1.4, 1.1, 0.5];
export const LEAF_REST_M = 0.02, LEAF_FADE_S = 2;
export const CHIP_RESTITUTION = 0.25;
const FLUTTER = 2.0;
const BRANCH_LEAVES = 6;
const SHAKE_DROPLETS = 10;

export const WET_CHARGE_S = 4, WET_DISCHARGE_S = 45;
export const DRIP_GATE = 0.12;
export const DRIP_FADE_START_S = 45, DRIP_FADE_END_S = 60;
export const DRIP_SPEED = 4.8;
export const RIVULET_WET = 0.15;
export const RIVULET_ROUGHNESS = 0.18;
export const RIVULET_DARKEN = 0.15;
export const STEAM_SQUARE_M = 44;
export const STEAM_FOCAL_FADE_M = 5;

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Crown-edge drip weight from local cover. */
export function crownEdge(cover: number): number {
  return smoothstep(0.20, 0.42, cover) * (1 - smoothstep(0.75, 0.92, cover));
}
/** Steam wisps fade out within 5 m of the focal animal. */
export function steamFocalFade(distance: number): number { return smoothstep(0, STEAM_FOCAL_FADE_M, distance); }

/**
 * Ground under a particle. Integer centimetres in, integer millimetres out:
 * small integers cross a non-inlined call without boxing in V8.
 */
export interface GroundHeight { groundMm(xCm: number, zCm: number): number }

export class CascadePool {
  readonly capacity: number;
  /** 4 x vec4 per slot: (pos, life), (vel, kind), (prev, seed), (axis, spin). */
  readonly data: Float32Array;
  /** One past the highest live slot; upload [0, highWater) only. */
  highWater = 0;
  live = 0;
  /** Events and particles dropped for capacity since construction. */
  droppedEvents = 0;
  droppedParticles = 0;

  private readonly state: Uint8Array;
  private readonly free: Uint16Array;
  private readonly events = new Float32Array(MAX_CASCADE_EVENTS * 8);
  private readonly eventKey = new Uint32Array(MAX_CASCADE_EVENTS);
  private eventCount = 0;
  private serial = 0;
  private readonly row = new Float32Array(8);

  constructor(readonly tier: CascadeTier, private ground: GroundHeight) {
    this.capacity = CASCADE_CAPACITY[tier];
    this.data = new Float32Array(this.capacity * PARTICLE_FLOATS);
    this.state = new Uint8Array(this.capacity);
    this.free = new Uint16Array(this.capacity);
  }

  clear(): void {
    this.data.fill(0);
    this.state.fill(0);
    this.eventCount = 0;
    this.highWater = 0;
    this.live = 0;
  }

  /** Queue one burst. Dropped silently past MAX_CASCADE_EVENTS (counted). */
  emit(x: number, y: number, z: number, count: number, vx: number, vy: number, vz: number, kind: number, key: number): void {
    const r = this.row;
    r[0] = x; r[1] = y; r[2] = z; r[3] = count; r[4] = vx; r[5] = vy; r[6] = vz; r[7] = kind;
    this.emitRow(r, 0, key);
  }

  /**
   * Queue a burst row (x, y, z, count, vx, vy, vz, kind) read from src at o.
   * Hot callers use this form: doubles stay in typed arrays and never box.
   */
  emitRow(src: Float32Array, o: number, key: number): void {
    const count = src[o + 3], kind = src[o + 7];
    if (this.eventCount >= MAX_CASCADE_EVENTS) { this.droppedEvents++; this.droppedParticles += Math.max(0, count | 0); return; }
    if (!Number.isFinite(src[o] + src[o + 1] + src[o + 2] + src[o + 4] + src[o + 5] + src[o + 6]) ||
        !(count >= 1) || !(kind >= 0 && kind <= 3)) return;
    const e = this.events, q = this.eventCount * 8;
    for (let k = 0; k < 8; k++) e[q + k] = src[o + k];
    e[q + 3] = Math.floor(count); e[q + 7] = Math.floor(kind);
    this.eventKey[this.eventCount++] = key >>> 0;
  }

  /**
   * One frame: collect Fable bursts and branch rising edges, allocate by
   * prefix, then integrate every live particle.
   */
  step(gate: EnvGate, bursts: PackedRows, bank: BranchBank | null, canopyWet: number): void {
    this.serial++;
    if (gate.suppressed || gate.reset) {
      this.clear();
      return;
    }
    if (!gate.reducedMotion && gate.impulseScale > 0) {
      const n = Math.min(bursts.count, bursts.data.length / 8), b = bursts.data;
      for (let i = 0; i < n; i++) {
        const o = i * 8;
        this.emitRow(b, o, i);
      }
      if (bank && bank.burstCount > 0) {
        for (let s = 0; s < bank.burst.length; s++) {
          if (!bank.burst[s]) continue;
          const r = this.row;
          bank.tipRow(s, r);
          r[3] = BRANCH_LEAVES; r[7] = KIND_LEAF;
          this.emitRow(r, 0, 64 + s);
          if (canopyWet > DRIP_GATE) {
            r[3] = Math.round(SHAKE_DROPLETS * Math.min(1, canopyWet)); r[7] = KIND_DROPLET;
            this.emitRow(r, 0, 96 + s);
          }
        }
      }
    }
    this.allocate(gate);
    this.integrate(gate);
  }

  private allocate(gate: EnvGate): void {
    let freeCount = 0;
    for (let i = 0; i < this.capacity; i++) if (!(this.data[i * PARTICLE_FLOATS + 3] > 0)) this.free[freeCount++] = i;
    let prefix = 0;
    const e = this.events;
    for (let ev = 0; ev < this.eventCount; ev++) {
      const o = ev * 8, n = Math.floor(e[o + 3] * gate.impulseScale);
      if (n <= 0) continue;
      if (prefix + n > freeCount) { this.droppedEvents++; this.droppedParticles += n; continue; }
      const kind = e[o + 7], key = this.eventKey[ev];
      for (let k = 0; k < n; k++) this.spawn(this.free[prefix + k], e, o, kind, key, k, gate);
      prefix += n;
    }
    this.eventCount = 0;
  }

  private spawn(slot: number, e: Float32Array, o: number, kind: number, key: number, k: number, gate: EnvGate): void {
    const speedCap = gate.speedCap;
    const p = slot * PARTICLE_FLOATS, d = this.data, s = this.serial;
    const h0 = hashU30(s, key, 4 * k) / HASH_SCALE, h1 = hashU30(s, key, 4 * k + 1) / HASH_SCALE;
    const h2 = hashU30(s, key, 4 * k + 2) / HASH_SCALE, h3 = hashU30(s, key, 4 * k + 3) / HASH_SCALE;
    const sp = SPREAD[kind];
    let vx = e[o + 4] + (h0 - 0.5) * sp, vy = e[o + 5] + h1 * 0.5 * sp, vz = e[o + 6] + (h2 - 0.5) * sp;
    const m = Math.sqrt(vx * vx + vy * vy + vz * vz);
    if (m > speedCap) { vx *= speedCap / m; vy *= speedCap / m; vz *= speedCap / m; }
    const x = e[o] + (h1 - 0.5) * 0.3, y = e[o + 1], z = e[o + 2] + (h3 - 0.5) * 0.3;
    d[p] = x; d[p + 1] = y; d[p + 2] = z; d[p + 3] = LIFE[kind] * (0.75 + 0.25 * h3);
    d[p + 4] = vx; d[p + 5] = vy; d[p + 6] = vz; d[p + 7] = kind;
    d[p + 8] = x; d[p + 9] = y; d[p + 10] = z; d[p + 11] = h0;
    // Axis on the unit sphere from two hashes; spin starts at a seeded angle.
    const cz = 2 * h2 - 1, r = Math.sqrt(Math.max(0, 1 - cz * cz)), a = 2 * Math.PI * h1;
    d[p + 12] = r * Math.cos(a); d[p + 13] = cz; d[p + 14] = r * Math.sin(a); d[p + 15] = 2 * Math.PI * h0;
    this.state[slot] = 0;
  }

  private integrate(gate: EnvGate): void {
    const dt = gate.dt, d = this.data;
    let high = 0, live = 0;
    for (let i = 0; i < this.capacity; i++) {
      const p = i * PARTICLE_FLOATS;
      if (!(d[p + 3] > 0)) continue;
      d[p + 8] = d[p]; d[p + 9] = d[p + 1]; d[p + 10] = d[p + 2];
      const kind = d[p + 7], st = this.state[i];
      d[p + 3] -= dt;
      if (st === 0 || (kind === KIND_CHIP && st === 1)) {
        // Exact linear-drag integration toward terminal velocity g/k.
        const k = DRAG[kind], ek = Math.exp(-k * dt), w = (1 - ek) / k;
        const tY = -GRAVITY[kind] / k;
        let ax = 0, az = 0;
        if (kind === KIND_LEAF && !gate.reducedMotion) {
          // Flutter: a seeded lateral push that turns with the integrated spin.
          ax = Math.cos(d[p + 15]) * FLUTTER / k; az = Math.sin(d[p + 15]) * FLUTTER / k;
        }
        const vx = d[p + 4], vy = d[p + 5], vz = d[p + 6];
        d[p] += ax * dt + (vx - ax) * w;
        d[p + 1] += tY * dt + (vy - tY) * w;
        d[p + 2] += az * dt + (vz - az) * w;
        d[p + 4] = ax + (vx - ax) * ek; d[p + 5] = tY + (vy - tY) * ek; d[p + 6] = az + (vz - az) * ek;
        d[p + 15] += (d[p + 11] - 0.5) * 12 * dt;
        const gy = this.ground.groundMm(Math.round(d[p] * 100) | 0, Math.round(d[p + 2] * 100) | 0) * 0.001;
        if (kind === KIND_LEAF && d[p + 1] <= gy + LEAF_REST_M) {
          d[p + 1] = gy + LEAF_REST_M; d[p + 4] = d[p + 5] = d[p + 6] = 0;
          this.state[i] = 1; d[p + 3] = Math.min(d[p + 3], LEAF_FADE_S);
        } else if (kind === KIND_DROPLET && d[p + 1] <= gy) {
          d[p + 3] = 0;
        } else if (kind === KIND_CHIP && d[p + 1] <= gy) {
          d[p + 1] = gy;
          if (st === 0) {
            // One bounce: normal restitution 0.25, tangential friction.
            d[p + 5] = -d[p + 5] * CHIP_RESTITUTION; d[p + 4] *= 0.5; d[p + 6] *= 0.5;
            this.state[i] = 1;
          } else {
            d[p + 4] = d[p + 5] = d[p + 6] = 0;
            this.state[i] = 2; d[p + 3] = Math.min(d[p + 3], 1);
          }
        } else if (kind === KIND_DUST && d[p + 1] <= gy) {
          d[p + 1] = gy; d[p + 5] = 0;
        }
      }
      if (d[p + 3] > 0) { high = i + 1; live++; } else { d.fill(0, p, p + PARTICLE_FLOATS); this.state[i] = 0; }
    }
    this.highWater = high;
    this.live = live;
  }

  /** Bounce state per slot (0 flying, 1 bounced or settled, 2 resting). */
  phase(slot: number): number { return this.state[slot]; }
}

export interface CanopyInput {
  rain: number;
  daylight: number;
  /** Mean cover around the focus, for steam eligibility. */
  cover: number;
  /** Actual sun visibility at the ground [0,1]: shadow x cloud. Zero under moonlight. */
  sunVisible: number;
}

/** Canopy wetness, drips, bark rivulets and ground steam. */
export class CanopyWeather {
  canopyWet = 0;
  /** Seconds since rain last exceeded 0.05; Infinity before any rain. */
  dryTime = Infinity;
  dripCount = 0;
  dripIntensity = 0;
  rivuletBlend = 0;
  rivuletScroll = 0;
  rivuletDarken = 0;
  steamCount = 0;

  constructor(readonly tier: CascadeTier) {}

  step(gate: EnvGate, input: CanopyInput): void {
    const dt = gate.dt, rain = Math.min(1, Math.max(0, input.rain));
    const tau = rain > this.canopyWet ? WET_CHARGE_S : WET_DISCHARGE_S;
    this.canopyWet += (rain - this.canopyWet) * (1 - Math.exp(-dt / tau));
    this.dryTime = rain > 0.05 ? 0 : this.dryTime + dt;
    const wet = this.canopyWet;
    // smoothstep written out here and below: per-frame code avoids double-argument calls.
    const ft = Math.min(1, Math.max(0, (this.dryTime - DRIP_FADE_START_S) / (DRIP_FADE_END_S - DRIP_FADE_START_S)));
    const fade = 1 - ft * ft * (3 - 2 * ft);
    this.dripIntensity = gate.suppressed || wet < DRIP_GATE ? 0 : Math.min(1, wet) * fade;
    this.dripCount = Math.round(DRIP_CAPACITY[this.tier] * this.dripIntensity);
    const rt = Math.min(1, Math.max(0, (wet - RIVULET_WET) / (0.6 - RIVULET_WET)));
    this.rivuletBlend = wet > RIVULET_WET ? rt * rt * (3 - 2 * rt) : 0;
    this.rivuletScroll = 0.18 + 0.35 * rain;
    this.rivuletDarken = RIVULET_DARKEN * this.rivuletBlend;
    const steamOk = !gate.suppressed && !gate.reducedMotion && wet > 0.20 && rain < 0.25 &&
      input.daylight > 0.18 && input.cover < 0.55 && input.sunVisible > 0;
    this.steamCount = steamOk
      ? Math.round(STEAM_CAPACITY[this.tier] * Math.min(1, (wet - 0.20) / 0.30) * Math.min(1, input.sunVisible))
      : 0;
  }

  /** Bark roughness under rivulets, from the material's dry value. */
  rivuletRoughness(dry: number): number { return dry + (Math.min(dry, RIVULET_ROUGHNESS) - dry) * this.rivuletBlend; }
}
