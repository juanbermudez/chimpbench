// Falling fruit (lock §3 Fruit): 64 one-node slots, owned from release to rest.
//
// Astra issues each release once as a row x, y, z, radius, vx, vy, vz, fruitId. The fruit flies under gravity and
// quadratic air drag, bounces off trunks and the `solidY` ground, and, on crossing a water surface downward, emits one
// water impulse row (kind 3) for the wave pass. Under water it sinks against buoyancy and linear drag to the bed.
// When it has rested for SETTLE_TIME it calls `fruitSettled(id, x, y, z)` exactly once at its final centre and the
// slot is freed. A cut or an epoch change invalidates every outstanding token without a call: Astra drops them too.
//
// Suppression (above 180×) resolves instead of simulating: every flying fruit and every new release settles at
// once on the ground below it, still exactly once, so no token is left hanging and nothing catches up later.
import {
  type DynamicsQueries, type FruitEvents, type GroundQueries, type TrunkCapsules,
  FRUIT_ID_MAX, FRUIT_ROW, NODE_STRIDE, WATER_KIND_FRUIT, WATER_ROW, XPBD, clearSlot, createFruitEvents,
} from './banks';
import { CONTACT_STRIDE, S, type XpbdCore, collideNode, markFresh, restNodes } from './xpbd';

const SLOTS = XPBD.fruit.slots;

export const FRUIT = {
  density: 900, // kg/m³
  airDensity: 1.2, // kg/m³
  dragCoeff: 0.47, // sphere
  restitution: 0.35,
  /** Normal speeds below this (m/s) do not bounce. */
  bounceMin: 0.3,
  friction: 0.25,
  /** Rest speed (m/s) and how long it must hold in contact (s) before the fruit settles. */
  settleSpeed: 0.06,
  settleTime: 0.25,
  /** A fruit that has not touched anything for this long (s) is lost (fell out of the drawn grid). */
  maxFlight: 12,
  /** Share of gravity buoyancy cancels under water, and the linear water drag (1/s). */
  buoyancy: 0.6,
  waterDrag: 4,
  defaultRadius: 0.02,
  /** Water rows a frame can publish. */
  maxWater: 16,
} as const;

export interface FruitStats {
  issued: number;
  settled: number;
  /** Releases that found no free slot and were settled at the release point at once. */
  overflow: number;
  /** Rows with an id outside 0..2^24−1 or non-finite positions. */
  rejected: number;
  /** Rows whose id is already in flight. */
  duplicate: number;
  /** Fruit that never touched anything within maxFlight. */
  lost: number;
  /** Tokens dropped by a cut or epoch change. */
  invalidated: number;
  /** Fruit resolved at once under suppression. */
  flushed: number;
}

export interface FruitState {
  /** Reused buffer filled by `DynamicsQueries.fruitDrops` once per update. */
  readonly drops: FruitEvents;
  /** Fruit id per slot, −1 free. */
  readonly ids: Int32Array;
  readonly rest: Float32Array;
  readonly age: Float32Array;
  readonly sinceContact: Float32Array;
  /** This frame's water rows (WATER_ROW floats each). */
  readonly water: Float32Array;
  waterCount: number;
  waterDropped: number;
  readonly stats: FruitStats;
}

export function createFruit(): FruitState {
  const ids = new Int32Array(SLOTS);
  ids.fill(-1);
  return {
    drops: createFruitEvents(), ids,
    rest: new Float32Array(SLOTS), age: new Float32Array(SLOTS), sinceContact: new Float32Array(SLOTS),
    water: new Float32Array(FRUIT.maxWater * WATER_ROW), waterCount: 0, waterDropped: 0,
    stats: { issued: 0, settled: 0, overflow: 0, rejected: 0, duplicate: 0, lost: 0, invalidated: 0, flushed: 0 },
  };
}

export const fruitSlot = (k: number) => XPBD.fruit.slot0 + k;
export const fruitNode = (k: number) => XPBD.fruit.node0 + k;
const finite = (v: number) => v === v && v !== Infinity && v !== -Infinity;

/** Reads this update's releases from the env into the reused buffer. */
export function readFruit(state: FruitState, queries: DynamicsQueries): void {
  state.drops.count = 0;
  queries.fruitDrops(state.drops);
}

function freeFruit(core: XpbdCore, state: FruitState, k: number): void {
  state.ids[k] = -1;
  clearSlot(core.banks, fruitSlot(k));
  restNodes(core, fruitNode(k), 1);
  core.invMass[fruitNode(k)] = 0;
}

function settle(core: XpbdCore, state: FruitState, queries: DynamicsQueries, k: number): void {
  const q = fruitNode(k) * NODE_STRIDE, p = core.banks.current, id = state.ids[k];
  const x = p[q], y = p[q + 1], z = p[q + 2];
  freeFruit(core, state, k);
  state.stats.settled++;
  queries.fruitSettled(id, x, y, z);
}

// Height of an instant settle for a fruit at (x, y, z) of radius r, read from `d[o..]` (x, y, z, r): solidY + r
// below it, or y itself off the grid. Written to scratch[S.out].
function groundBelow(core: XpbdCore, ground: GroundQueries, d: Float32Array, o: number): void {
  const out = core.surface, x = d[o], y = d[o + 1], z = d[o + 2], r = d[o + 3];
  core.scratch[S.out] = ground.contactSurface(x, z, out) && finite(out.solidY) && out.solidY + r < y ? out.solidY + r : y;
}

/** Drops every outstanding token without a settle call (cut, epoch change). */
export function invalidateFruit(core: XpbdCore, state: FruitState): void {
  for (let k = 0; k < SLOTS; k++) if (state.ids[k] >= 0) { freeFruit(core, state, k); state.stats.invalidated++; }
}

function validRow(d: Float32Array, o: number): boolean {
  const id = d[o + 7];
  return finite(d[o]) && finite(d[o + 1]) && finite(d[o + 2]) && Number.isInteger(id) && id >= 0 && id <= FRUIT_ID_MAX;
}

/** Starts this update's releases in free slots. */
export function spawnFruit(core: XpbdCore, state: FruitState, queries: DynamicsQueries): void {
  const d = state.drops.data, n = state.drops.count < SLOTS ? state.drops.count : SLOTS, p = core.banks.current;
  for (let e = 0; e < n; e++) {
    const o = e * FRUIT_ROW;
    if (!validRow(d, o)) { state.stats.rejected++; continue; }
    const id = d[o + 7];
    let dup = false, free = -1;
    for (let k = 0; k < SLOTS; k++) { if (state.ids[k] === id) { dup = true; break; } if (free < 0 && state.ids[k] < 0) free = k; }
    if (dup) { state.stats.duplicate++; continue; }
    if (free < 0) { state.stats.overflow++; queries.fruitSettled(id, d[o], d[o + 1], d[o + 2]); continue; }
    const r = finite(d[o + 3]) && d[o + 3] > 0 ? d[o + 3] : FRUIT.defaultRadius, node = fruitNode(free), q = node * NODE_STRIDE;
    p[q] = d[o]; p[q + 1] = d[o + 1]; p[q + 2] = d[o + 2]; p[q + 3] = r;
    restNodes(core, node, 1);
    const v = node * 3;
    core.vel[v] = finite(d[o + 4]) ? d[o + 4] : 0; core.vel[v + 1] = finite(d[o + 5]) ? d[o + 5] : 0; core.vel[v + 2] = finite(d[o + 6]) ? d[o + 6] : 0;
    core.invMass[node] = 1 / (FRUIT.density * (4 / 3) * Math.PI * r * r * r);
    state.ids[free] = id; state.rest[free] = 0; state.age[free] = 0; state.sinceContact[free] = 0;
    core.banks.active[fruitSlot(free)] = 1;
    markFresh(core, fruitSlot(free));
    state.stats.issued++;
  }
  state.drops.count = 0;
}

/** Suppression: this update's releases and every fruit in flight settle at once on the ground below them. */
export function flushFruit(core: XpbdCore, state: FruitState, ground: GroundQueries, queries: DynamicsQueries): void {
  const d = state.drops.data, n = state.drops.count < SLOTS ? state.drops.count : SLOTS, p = core.banks.current;
  for (let e = 0; e < n; e++) {
    const o = e * FRUIT_ROW;
    if (!validRow(d, o)) { state.stats.rejected++; continue; }
    const id = d[o + 7];
    let dup = false;
    for (let k = 0; k < SLOTS; k++) if (state.ids[k] === id) { dup = true; break; }
    if (dup) { state.stats.duplicate++; continue; }
    if (!(finite(d[o + 3]) && d[o + 3] > 0)) d[o + 3] = FRUIT.defaultRadius;
    state.stats.flushed++; state.stats.issued++; state.stats.settled++;
    groundBelow(core, ground, d, o);
    queries.fruitSettled(id, d[o], core.scratch[S.out], d[o + 2]);
  }
  state.drops.count = 0;
  for (let k = 0; k < SLOTS; k++) {
    if (state.ids[k] < 0) continue;
    const q = fruitNode(k) * NODE_STRIDE;
    groundBelow(core, ground, p, q);
    p[q + 1] = core.scratch[S.out];
    state.stats.flushed++;
    settle(core, state, queries, k);
  }
}

// One water row for node i crossing the surface just queried into core.surface, with its velocity in core.vel.
function emitWater(core: XpbdCore, state: FruitState, i: number): void {
  if (state.waterCount >= FRUIT.maxWater) { state.waterDropped++; return; }
  const p = core.banks.current, q = i * NODE_STRIDE, v = i * 3, vy = core.vel[v + 1];
  const o = state.waterCount++ * WATER_ROW, w = state.water, down = vy < 0 ? -vy : 0;
  const mag = 0.012 + 0.010 * down, rad = 8 * p[q + 3];
  w[o] = p[q]; w[o + 1] = p[q + 2]; w[o + 2] = rad < 0.18 ? 0.18 : rad > 0.32 ? 0.32 : rad; w[o + 3] = core.surface.waterY;
  w[o + 4] = core.vel[v]; w[o + 5] = core.vel[v + 2]; w[o + 6] = -(mag < 0.008 ? 0.008 : mag > 0.045 ? 0.045 : mag) * core.scratch[S.gain];
  w[o + 7] = WATER_KIND_FRUIT;
}

/** One substep of every fruit in flight. Water rows take the simulation-rate fade in `core.scratch[S.gain]`. */
export function stepFruit(core: XpbdCore, state: FruitState, ground: GroundQueries, trunks: TrunkCapsules, queries: DynamicsQueries, h: number): void {
  const p = core.banks.current, vel = core.vel, c = core.contact, out = core.surface;
  for (let k = 0; k < SLOTS; k++) {
    if (state.ids[k] < 0) continue;
    const i = fruitNode(k), q = i * NODE_STRIDE, o = i * 3, co = i * CONTACT_STRIDE;
    const r = p[q + 3], w = core.invMass[i];
    const y0 = p[q + 1];
    // Water level where the fruit was, for buoyancy this substep.
    const wasWet = c[co] > 0 && y0 < c[co + 7];
    let vx = vel[o], vy = vel[o + 1] - core.gravity * (wasWet ? 1 - FRUIT.buoyancy : 1) * h, vz = vel[o + 2];
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
    const kq = 0.5 * FRUIT.airDensity * FRUIT.dragCoeff * Math.PI * r * r * w;
    const f = 1 / (1 + kq * speed * h + (wasWet ? FRUIT.waterDrag * h : 0));
    vx *= f; vy *= f; vz *= f;
    p[q] += vx * h; p[q + 1] += vy * h; p[q + 2] += vz * h;
    core.touched[i] = 0;
    if (ground.contactSurface(p[q], p[q + 2], out) && finite(out.solidY) && out.ny > 0) {
      c[co] = 1; c[co + 1] = p[q]; c[co + 2] = out.solidY; c[co + 3] = p[q + 2];
      c[co + 4] = out.nx; c[co + 5] = out.ny; c[co + 6] = out.nz; c[co + 7] = out.waterY;
      if (y0 > out.waterY && p[q + 1] <= out.waterY) { vel[o] = vx; vel[o + 1] = vy; vel[o + 2] = vz; emitWater(core, state, i); }
    } else c[co] = 0;
    collideNode(core, trunks, i);
    if (core.touched[i]) {
      const nx = core.normal[o], ny = core.normal[o + 1], nz = core.normal[o + 2];
      const vn = vx * nx + vy * ny + vz * nz;
      if (vn < 0) {
        const e = -vn > FRUIT.bounceMin ? FRUIT.restitution : 0, keep = 1 - FRUIT.friction;
        const tx = vx - vn * nx, ty = vy - vn * ny, tz = vz - vn * nz, vr = -e * vn;
        vx = tx * keep + vr * nx; vy = ty * keep + vr * ny; vz = tz * keep + vr * nz;
      }
      state.sinceContact[k] = 0;
    } else state.sinceContact[k] += h;
    vel[o] = vx; vel[o + 1] = vy; vel[o + 2] = vz;
    state.age[k] += h;
    const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
    state.rest[k] = core.touched[i] && sp < FRUIT.settleSpeed ? state.rest[k] + h : 0;
    if (state.rest[k] >= FRUIT.settleTime - 1e-6) { vel[o] = 0; vel[o + 1] = 0; vel[o + 2] = 0; settle(core, state, queries, k); continue; }
    if (state.sinceContact[k] >= FRUIT.maxFlight) { freeFruit(core, state, k); state.stats.lost++; }
  }
}

/** Fruit in flight. */
export function fruitInFlight(state: FruitState): number {
  let n = 0;
  for (let k = 0; k < SLOTS; k++) if (state.ids[k] >= 0) n++;
  return n;
}
