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
  FRUIT_ID_MAX, FRUIT_ROW, NODE_STRIDE, WATER_KIND_FRUIT, WATER_ROW, XPBD, createFruitEvents,
} from './banks';
import { CONTACT_STRIDE, S, type XpbdCore, cacheContact, collideNode, queryContactSurface } from './xpbd';

const SLOTS = XPBD.fruit.slots;
const F32_MAX = 3.4028234663852886e38;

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
  /** A fruit that has not touched anything for this long (s) is reconciled and settled at a clamped resting position. */
  maxFlight: 12,
  /** Maximum vertical drop below release height (m) when reconciling a lost fruit with no ground below it. */
  maxLostDrop: 50,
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
  /** Release origin `(x, y, z)` per slot, used to clamp lost-fruit recovery cleanly. */
  readonly origin: Float32Array;
  /** Reusable 3-float buffer handed to `fruitSettledAt` / `onFruitLost` so settling allocates nothing. */
  readonly settlePos: Float32Array;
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
    origin: new Float32Array(SLOTS * 3), settlePos: new Float32Array(4),
    water: new Float32Array(FRUIT.maxWater * WATER_ROW), waterCount: 0, waterDropped: 0,
    stats: { issued: 0, settled: 0, overflow: 0, rejected: 0, duplicate: 0, lost: 0, invalidated: 0, flushed: 0 },
  };
}

export const fruitSlot = (k: number) => XPBD.fruit.slot0 + k;
export const fruitNode = (k: number) => XPBD.fruit.node0 + k;

/** Reads this update's releases from the env into the reused buffer. */
export function readFruit(state: FruitState, queries: DynamicsQueries): void {
  state.drops.count = 0;
  queries.fruitDrops(state.drops);
}

function emitSettled(queries: DynamicsQueries, id: number, sp: Float32Array): void {
  if (queries.fruitSettledAt !== undefined) queries.fruitSettledAt(id, sp, 0);
  else queries.fruitSettled(id, sp[0], sp[1], sp[2]);
}

function settle(core: XpbdCore, state: FruitState, queries: DynamicsQueries, k: number, lost: boolean): void {
  const node = XPBD.fruit.node0 + k, q = node * NODE_STRIDE, o = node * 3;
  const p = core.banks.current, prev = core.banks.previous, id = state.ids[k], sp = state.settlePos;
  sp[0] = p[q]; sp[1] = p[q + 1]; sp[2] = p[q + 2]; sp[3] = p[q + 3];
  state.ids[k] = -1;
  core.banks.active[XPBD.fruit.slot0 + k] = 0;
  p[q] = 0; p[q + 1] = 0; p[q + 2] = 0; p[q + 3] = 0;
  prev[q] = 0; prev[q + 1] = 0; prev[q + 2] = 0; prev[q + 3] = 0;
  core.vel[o] = 0; core.vel[o + 1] = 0; core.vel[o + 2] = 0;
  core.start[o] = 0; core.start[o + 1] = 0; core.start[o + 2] = 0;
  core.contact[node * CONTACT_STRIDE] = 0;
  core.touched[node] = 0;
  core.invMass[node] = 0;
  state.stats.settled++;
  emitSettled(queries, id, sp);
  if (lost && queries.onFruitLost) queries.onFruitLost(id, sp, 0);
}

// Clamps a lost fruit (> maxFlight without contact) onto a finite resting position so E1's dropped-fruit pool
// never leaves a piece permanently hidden: prefer solidY + r under current (x, z), else under release origin,
// else clamp vertical fall within maxLostDrop of release height.
function reconcileLost(core: XpbdCore, state: FruitState, ground: GroundQueries, k: number): void {
  const p = core.banks.current, q = fruitNode(k) * NODE_STRIDE, oo = k * 3;
  const pr = p[q + 3], r = pr - pr === 0 && pr > 0 ? pr : FRUIT.defaultRadius;
  const ox = state.origin[oo], oy = state.origin[oo + 1], oz = state.origin[oo + 2];
  const px = p[q], py = p[q + 1], pz = p[q + 2];
  let x = px - px === 0 ? px : ox;
  let y = py - py === 0 ? py : oy;
  let z = pz - pz === 0 ? pz : oz;
  const sc = core.scratch, out = core.surface;
  sc[S.qx] = x; sc[S.qz] = z;
  const hit1 = queryContactSurface(core, ground);
  const sy1 = out.solidY, n1x = out.nx, n1y = out.ny, n1z = out.nz;
  const n12 = n1x * n1x + n1y * n1y + n1z * n1z;
  if (hit1 && sy1 >= -F32_MAX && sy1 <= F32_MAX && n12 > 1e-12 && n12 <= 1e38 && n1y > 0) {
    y = sy1 + r;
  } else {
    sc[S.qx] = ox; sc[S.qz] = oz;
    const hit2 = queryContactSurface(core, ground);
    const sy2 = out.solidY, n2x = out.nx, n2y = out.ny, n2z = out.nz;
    const n22 = n2x * n2x + n2y * n2y + n2z * n2z;
    if (hit2 && sy2 >= -F32_MAX && sy2 <= F32_MAX && n22 > 1e-12 && n22 <= 1e38 && n2y > 0) {
      x = ox; y = sy2 + r; z = oz;
    } else {
      const minY = oy - FRUIT.maxLostDrop;
      if (y < minY) y = minY;
      if (y > oy) y = oy;
    }
  }
  p[q] = x; p[q + 1] = y; p[q + 2] = z;
}

/** Drops every outstanding token without a settle call (cut, epoch change). */
export function invalidateFruit(core: XpbdCore, state: FruitState): void {
  const p = core.banks.current, prev = core.banks.previous;
  for (let k = 0; k < SLOTS; k++) {
    if (state.ids[k] < 0) continue;
    const node = XPBD.fruit.node0 + k, q = node * NODE_STRIDE, o = node * 3;
    state.ids[k] = -1;
    core.banks.active[XPBD.fruit.slot0 + k] = 0;
    p[q] = 0; p[q + 1] = 0; p[q + 2] = 0; p[q + 3] = 0;
    prev[q] = 0; prev[q + 1] = 0; prev[q + 2] = 0; prev[q + 3] = 0;
    core.vel[o] = 0; core.vel[o + 1] = 0; core.vel[o + 2] = 0;
    core.start[o] = 0; core.start[o + 1] = 0; core.start[o + 2] = 0;
    core.contact[node * CONTACT_STRIDE] = 0;
    core.touched[node] = 0;
    core.invMass[node] = 0;
    state.stats.invalidated++;
  }
}

/** Starts this update's releases in free slots. */
export function spawnFruit(core: XpbdCore, state: FruitState, queries: DynamicsQueries): void {
  const d = state.drops.data, n = state.drops.count < SLOTS ? state.drops.count : SLOTS, p = core.banks.current;
  for (let e = 0; e < n; e++) {
    const o = e * FRUIT_ROW;
    const x = d[o], y = d[o + 1], z = d[o + 2], rawId = d[o + 7];
    if (!(x - x === 0 && y - y === 0 && z - z === 0 && rawId >= 0 && rawId <= FRUIT_ID_MAX && (rawId | 0) === rawId)) { state.stats.rejected++; continue; }
    const id = rawId | 0;
    let dup = false, free = -1;
    for (let k = 0; k < SLOTS; k++) { if (state.ids[k] === id) { dup = true; break; } if (free < 0 && state.ids[k] < 0) free = k; }
    if (dup) { state.stats.duplicate++; continue; }
    if (free < 0) {
      state.stats.overflow++;
      if (queries.fruitSettledAt) queries.fruitSettledAt(id, d, o);
      else queries.fruitSettled(id, d[o], d[o + 1], d[o + 2]);
      continue;
    }
    const dr = d[o + 3], r = dr - dr === 0 && dr > 0 ? dr : FRUIT.defaultRadius;
    const slot = XPBD.fruit.slot0 + free, node = XPBD.fruit.node0 + free, q = node * NODE_STRIDE, v = node * 3;
    p[q] = x; p[q + 1] = y; p[q + 2] = z; p[q + 3] = r;
    const oo = free * 3;
    state.origin[oo] = x; state.origin[oo + 1] = y; state.origin[oo + 2] = z;
    core.start[v] = x; core.start[v + 1] = y; core.start[v + 2] = z;
    core.contact[node * CONTACT_STRIDE] = 0;
    core.touched[node] = 0;
    const vx = d[o + 4], vy = d[o + 5], vz = d[o + 6];
    core.vel[v] = vx - vx === 0 ? vx : 0; core.vel[v + 1] = vy - vy === 0 ? vy : 0; core.vel[v + 2] = vz - vz === 0 ? vz : 0;
    core.invMass[node] = 1 / (FRUIT.density * (4 / 3) * Math.PI * r * r * r);
    state.ids[free] = id; state.rest[free] = 0; state.age[free] = 0; state.sinceContact[free] = 0;
    core.banks.active[slot] = 1;
    core.fresh[slot] = 1;
    state.stats.issued++;
  }
  state.drops.count = 0;
}

/** Suppression: this update's releases and every fruit in flight settle at once on the ground below them. */
export function flushFruit(core: XpbdCore, state: FruitState, ground: GroundQueries, queries: DynamicsQueries): void {
  const d = state.drops.data, n = state.drops.count < SLOTS ? state.drops.count : SLOTS, p = core.banks.current, prev = core.banks.previous, sp = state.settlePos;
  const out = core.surface, sc = core.scratch, useAt = ground.contactSurfaceAt !== undefined;
  for (let e = 0; e < n; e++) {
    const o = e * FRUIT_ROW;
    const x = d[o], y = d[o + 1], z = d[o + 2], rawId = d[o + 7];
    if (!(x - x === 0 && y - y === 0 && z - z === 0 && rawId >= 0 && rawId <= FRUIT_ID_MAX && (rawId | 0) === rawId)) { state.stats.rejected++; continue; }
    const id = rawId | 0;
    let dup = false;
    for (let k = 0; k < SLOTS; k++) if (state.ids[k] === id) { dup = true; break; }
    if (dup) { state.stats.duplicate++; continue; }
    const dr = d[o + 3], r = dr - dr === 0 && dr > 0 ? dr : FRUIT.defaultRadius;
    d[o + 3] = r;
    state.stats.flushed++; state.stats.issued++; state.stats.settled++;
    let hit: boolean;
    if (useAt) { sc[S.qx] = x; sc[S.qz] = z; hit = ground.contactSurfaceAt!(sc, S.qx, out); }
    else hit = ground.contactSurface(x, z, out);
    const fsy = out.solidY, fnx = out.nx, fny = out.ny, fnz = out.nz;
    const fn2 = fnx * fnx + fny * fny + fnz * fnz;
    const sy = hit && fsy >= -F32_MAX && fsy <= F32_MAX && fn2 > 1e-12 && fn2 <= 1e38 && fny > 0 && fsy + r < y ? fsy + r : y;
    sp[0] = x; sp[1] = sy; sp[2] = z; sp[3] = r;
    emitSettled(queries, id, sp);
  }
  state.drops.count = 0;
  for (let k = 0; k < SLOTS; k++) {
    const id = state.ids[k];
    if (id < 0) continue;
    const node = XPBD.fruit.node0 + k, q = node * NODE_STRIDE, vo = node * 3;
    const x = p[q], y = p[q + 1], z = p[q + 2], r = p[q + 3];
    let hit: boolean;
    if (useAt) { sc[S.qx] = x; sc[S.qz] = z; hit = ground.contactSurfaceAt!(sc, S.qx, out); }
    else hit = ground.contactSurface(x, z, out);
    const fsy = out.solidY, fnx = out.nx, fny = out.ny, fnz = out.nz;
    const fn2 = fnx * fnx + fny * fny + fnz * fnz;
    const sy = hit && fsy >= -F32_MAX && fsy <= F32_MAX && fn2 > 1e-12 && fn2 <= 1e38 && fny > 0 && fsy + r < y ? fsy + r : y;
    sp[0] = x; sp[1] = sy; sp[2] = z; sp[3] = r;
    state.ids[k] = -1;
    core.banks.active[XPBD.fruit.slot0 + k] = 0;
    p[q] = 0; p[q + 1] = 0; p[q + 2] = 0; p[q + 3] = 0;
    prev[q] = 0; prev[q + 1] = 0; prev[q + 2] = 0; prev[q + 3] = 0;
    core.vel[vo] = 0; core.vel[vo + 1] = 0; core.vel[vo + 2] = 0;
    core.start[vo] = 0; core.start[vo + 1] = 0; core.start[vo + 2] = 0;
    core.contact[node * CONTACT_STRIDE] = 0;
    core.touched[node] = 0;
    core.invMass[node] = 0;
    state.stats.flushed++;
    state.stats.settled++;
    emitSettled(queries, id, sp);
  }
}

/** One substep of every fruit in flight. Water rows take the simulation-rate fade in `core.scratch[S.gain]`. */
export function stepFruit(core: XpbdCore, state: FruitState, ground: GroundQueries, trunks: TrunkCapsules, queries: DynamicsQueries, h: number): void {
  const p = core.banks.current, prev = core.banks.previous, vel = core.vel, c = core.contact, out = core.surface, sc = core.scratch, sp = state.settlePos;
  const useAt = ground.contactSurfaceAt !== undefined;
  for (let k = 0; k < SLOTS; k++) {
    const id = state.ids[k];
    if (id < 0) continue;
    const i = XPBD.fruit.node0 + k, q = i * NODE_STRIDE, o = i * 3, co = i * CONTACT_STRIDE;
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
    let hit: boolean;
    if (useAt) { sc[S.qx] = p[q]; sc[S.qz] = p[q + 2]; hit = ground.contactSurfaceAt!(sc, S.qx, out); }
    else hit = ground.contactSurface(p[q], p[q + 2], out);
    if (hit && cacheContact(c, co, p[q], p[q + 2], out)) {
      const wy = c[co + 7];
      if (y0 > wy && p[q + 1] <= wy) {
        vel[o] = vx; vel[o + 1] = vy; vel[o + 2] = vz;
        if (state.waterCount >= FRUIT.maxWater) {
          state.waterDropped++;
        } else {
          const wo = state.waterCount++ * WATER_ROW, wb = state.water, down = vy < 0 ? -vy : 0;
          const mag = 0.012 + 0.010 * down, rad = 8 * r;
          wb[wo] = p[q]; wb[wo + 1] = p[q + 2]; wb[wo + 2] = rad < 0.18 ? 0.18 : rad > 0.32 ? 0.32 : rad; wb[wo + 3] = wy;
          wb[wo + 4] = vx; wb[wo + 5] = vz; wb[wo + 6] = -(mag < 0.008 ? 0.008 : mag > 0.045 ? 0.045 : mag) * sc[S.gain];
          wb[wo + 7] = WATER_KIND_FRUIT;
        }
      }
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
    const spd = Math.sqrt(vx * vx + vy * vy + vz * vz);
    state.rest[k] = core.touched[i] && spd < FRUIT.settleSpeed ? state.rest[k] + h : 0;
    if (state.rest[k] >= FRUIT.settleTime - 1e-6) {
      sp[0] = p[q]; sp[1] = p[q + 1]; sp[2] = p[q + 2]; sp[3] = p[q + 3];
      state.ids[k] = -1;
      core.banks.active[XPBD.fruit.slot0 + k] = 0;
      p[q] = 0; p[q + 1] = 0; p[q + 2] = 0; p[q + 3] = 0;
      prev[q] = 0; prev[q + 1] = 0; prev[q + 2] = 0; prev[q + 3] = 0;
      vel[o] = 0; vel[o + 1] = 0; vel[o + 2] = 0;
      core.start[o] = 0; core.start[o + 1] = 0; core.start[o + 2] = 0;
      c[co] = 0;
      core.touched[i] = 0;
      core.invMass[i] = 0;
      state.stats.settled++;
      emitSettled(queries, id, sp);
      continue;
    }
    if (state.sinceContact[k] >= FRUIT.maxFlight - 1e-6) {
      vel[o] = 0; vel[o + 1] = 0; vel[o + 2] = 0;
      reconcileLost(core, state, ground, k);
      state.stats.lost++;
      settle(core, state, queries, k, true);
    }
  }
}

/** Fruit in flight. */
export function fruitInFlight(state: FruitState): number {
  let n = 0;
  for (let k = 0; k < SLOTS; k++) if (state.ids[k] >= 0) n++;
  return n;
}
