// Zero-allocation adapters bridging E1 environment queries (`win.terrain`, `win.vegetation`, `world.trees`)
// to C4-A visual dynamics (`src/render/physics/**`) without per-frame heap allocations or float boxing.
import type { Vector4 } from 'three';
import {
  type ContactSurface, type DynamicsQueries, type FruitEvents, type GroundQueries,
  type TrunkCapsules, type VineAnchors, MAX_TRUNKS, TRUNK_ROW,
} from './banks';

/** Default horizontal search radius around focus (m) for static trunk capsules (covers 25 m vine range + margin). */
export const TRUNK_SEARCH_RADIUS = 32;

/** Structural match for `THREE.Vector4` used by `WoodQueries.trunkAt`. */
export interface Vec4Like {
  x: number;
  y: number;
  z: number;
  w: number;
  set(x: number, y: number, z: number, w: number): unknown;
}

export type TrunkAtFn = (treeId: number, y: number, out: Vector4, angle?: number) => boolean;

/** Zero-boxing variant of `trunkAt`: reads height `y` from `yBuf[yOffset]` (Float64Array). */
export type TrunkAtPackedFn = (treeId: number, yBuf: Float64Array, yOffset: number, out: Vector4, angle?: number) => boolean;

/** Minimal tree descriptor matching `Tree` from `src/types.ts`. */
export interface TrunkTreeLike {
  readonly id: number;
  readonly position: ArrayLike<number>;
  readonly height: number;
}

/** Pre-sampled static trunk capsules for one window (zero per-frame callbacks or float boxing). */
export interface BakedTrunks {
  readonly count: number;
  readonly ids: Int32Array;
  /** Packed rows (`TRUNK_ROW = 8` floats each): `ax, ay, az, bx, by, bz, radius, 0`. */
  readonly data: Float32Array;
}

/** Structural match for `win.vegetation` (`Vegetation`) or a custom trunk capsule provider. */
export interface TrunkSource {
  readonly trunkAt: TrunkAtFn;
  /** Optional zero-boxing `trunkAt` entry point when querying live without baking. */
  readonly trunkAtAt?: TrunkAtPackedFn;
  readonly trees?: readonly TrunkTreeLike[];
  /** Optional `win.vegetation.trunkList` fallback `(x, z, baseRadius, topY)` when `trees` is absent. */
  readonly trunkList?: Float32Array;
  /** Optional ground height query `(x, z) => y` (e.g. `win.terrain.height`). */
  readonly groundHeight?: (x: number, z: number) => number;
  /** Max horizontal distance from focus (m). Defaults to `TRUNK_SEARCH_RADIUS`. */
  readonly maxRadius?: number;
  /** Optional pre-sampled static window capsules (built once per window mount via `createTrunkSource` / `bakeTrunkCapsules`). */
  readonly baked?: BakedTrunks;
}

export interface TrunkQueryOptions {
  readonly trees?: readonly TrunkTreeLike[];
  readonly trunkList?: Float32Array;
  readonly groundHeight?: (x: number, z: number) => number;
  readonly maxRadius?: number;
}

/** Backed by a Float64Array so mutating x/y/z/w inside `trunkAt` never allocates HeapNumber fields. */
class ScratchVec4 implements Vec4Like {
  readonly v = new Float64Array(4);
  get x(): number { return this.v[0]; }
  set x(val: number) { this.v[0] = val; }
  get y(): number { return this.v[1]; }
  set y(val: number) { this.v[1] = val; }
  get z(): number { return this.v[2]; }
  set z(val: number) { this.v[2] = val; }
  get w(): number { return this.v[3]; }
  set w(val: number) { this.v[3] = val; }
  set(x: number, y: number, z: number, w: number): this {
    this.v[0] = x; this.v[1] = y; this.v[2] = z; this.v[3] = w;
    return this;
  }
}

const VEC_A = new ScratchVec4();
const VEC_B = new ScratchVec4();
const VEC_A_OUT = VEC_A as unknown as Vector4;
const VEC_B_OUT = VEC_B as unknown as Vector4;
const TRUNK_DIST2 = new Float64Array(MAX_TRUNKS);
const TRUNK_KEY = new Int32Array(MAX_TRUNKS);
const FOCUS_SCRATCH = new Float64Array(2);
const Y_SCRATCH = new Float64Array(2);

/**
 * Samples every active rendered trunk from `trunkAt` once on window mount into a compact typed array.
 * Because window trunks are static for the window's epoch, per-frame `fillTrunkCapsules` / `fillTrunkCapsulesAt`
 * reads directly from `BakedTrunks` with 0 callbacks, 0 float boxing, and 0 B heap growth.
 */
export function bakeTrunkCapsules(
  trunkAt: TrunkAtFn,
  trees: readonly TrunkTreeLike[],
  groundHeight?: (x: number, z: number) => number,
): BakedTrunks {
  const cap = trees.length;
  const ids = new Int32Array(cap);
  const data = new Float32Array(cap * TRUNK_ROW);
  let count = 0;
  for (let i = 0; i < cap; i++) {
    const tree = trees[i], pos = tree.position;
    const tx = pos[0], tz = pos[2];
    if (tx - tx !== 0 || tz - tz !== 0) continue;
    const rawY = groundHeight ? groundHeight(tx, tz) : pos[1];
    const yA = rawY - rawY === 0 ? rawY : 0;
    const h = tree.height - tree.height === 0 && tree.height > 0.5 ? tree.height : 5;
    const yB = yA + Math.max(2, h * 0.75);
    const id = tree.id | 0;
    if (!trunkAt(id, yA, VEC_A_OUT, 0) || !trunkAt(id, yB, VEC_B_OUT, 0)) continue;
    const a = VEC_A.v, b = VEC_B.v;
    const ax = a[0], ay = a[1], az = a[2], rA = a[3];
    const bx = b[0], by = b[1], bz = b[2], rB = b[3];
    if (ax - ax !== 0 || ay - ay !== 0 || az - az !== 0 || bx - bx !== 0 || by - by !== 0 || bz - bz !== 0) continue;
    if (rA - rA !== 0 || rB - rB !== 0 || !(rA > 0) || !(rB > 0)) continue;
    const o = count * TRUNK_ROW;
    ids[count] = id;
    data[o] = ax; data[o + 1] = ay; data[o + 2] = az;
    data[o + 3] = bx; data[o + 4] = by; data[o + 5] = bz;
    data[o + 6] = 0.5 * (rA + rB); data[o + 7] = 0;
    count++;
  }
  return {
    count,
    ids: count === cap ? ids : ids.subarray(0, count),
    data: count === cap ? data : data.subarray(0, count * TRUNK_ROW),
  };
}

/**
 * Builds a reusable per-window `TrunkSource` from E1's `win.vegetation`, `world.trees`, and `win.terrain.height`.
 * Pre-samples `trunkAt` once into `baked` when `trees` is provided so per-frame `fillTrunkCapsules` is 0-alloc.
 */
export function createTrunkSource(
  vegetation: { readonly trunkAt: TrunkAtFn; readonly trunkList?: Float32Array },
  trees?: readonly TrunkTreeLike[],
  groundHeight?: (x: number, z: number) => number,
  maxRadius?: number,
): TrunkSource {
  const boundTrunkAt: TrunkAtFn = (treeId, y, out, angle) => vegetation.trunkAt(treeId, y, out, angle);
  const baked = trees && trees.length > 0 ? bakeTrunkCapsules(boundTrunkAt, trees, groundHeight) : undefined;
  return {
    trunkAt: boundTrunkAt,
    trees,
    trunkList: vegetation.trunkList,
    groundHeight,
    maxRadius,
    baked,
  };
}

function fillTrunkCapsulesLive(
  source: TrunkSource | TrunkAtFn,
  focus: Float64Array | Float32Array,
  offset: number,
  out: TrunkCapsules,
  options?: TrunkQueryOptions,
): number {
  const fx = focus[offset], fz = focus[offset + 1];
  const srcObj = typeof source === 'function' ? null : source;
  const trunkAtFn = typeof source === 'function' ? source : null;
  const trees = options?.trees ?? srcObj?.trees;
  const trunkList = options?.trunkList ?? srcObj?.trunkList;
  const groundHeight = options?.groundHeight ?? srcObj?.groundHeight;
  const maxRadius = options?.maxRadius ?? srcObj?.maxRadius ?? TRUNK_SEARCH_RADIUS;
  if (fx - fx !== 0 || fz - fz !== 0 || !(maxRadius > 0)) {
    out.count = 0;
    return 0;
  }
  const maxR2 = maxRadius * maxRadius;
  const outData = out.data;
  let count = 0;

  if (trees && trees.length > 0) {
    const packedAt = srcObj?.trunkAtAt;
    for (let i = 0; i < trees.length; i++) {
      const tree = trees[i];
      const pos = tree.position;
      const tx = pos[0], tz = pos[2];
      if (tx - tx !== 0 || tz - tz !== 0) continue;
      const dx = tx - fx, dz = tz - fz, d2 = dx * dx + dz * dz;
      if (d2 > maxR2) continue;
      const key = tree.id | 0;
      if (count === MAX_TRUNKS) {
        const worst = TRUNK_DIST2[MAX_TRUNKS - 1];
        if (d2 > worst || (d2 === worst && key >= TRUNK_KEY[MAX_TRUNKS - 1])) continue;
      }
      const rawY = groundHeight ? groundHeight(tx, tz) : pos[1];
      const yA = rawY - rawY === 0 ? rawY : 0;
      const h = tree.height - tree.height === 0 && tree.height > 0.5 ? tree.height : 5;
      const yB = yA + Math.max(2, h * 0.75);
      let okA: boolean, okB: boolean;
      if (packedAt !== undefined) {
        Y_SCRATCH[0] = yA; Y_SCRATCH[1] = yB;
        okA = srcObj!.trunkAtAt!(key, Y_SCRATCH, 0, VEC_A_OUT, 0);
        okB = okA && srcObj!.trunkAtAt!(key, Y_SCRATCH, 1, VEC_B_OUT, 0);
      } else if (srcObj !== null) {
        okA = srcObj.trunkAt(key, yA, VEC_A_OUT, 0);
        okB = okA && srcObj.trunkAt(key, yB, VEC_B_OUT, 0);
      } else {
        okA = trunkAtFn!(key, yA, VEC_A_OUT, 0);
        okB = okA && trunkAtFn!(key, yB, VEC_B_OUT, 0);
      }
      if (!okB) continue;
      const a = VEC_A.v, b = VEC_B.v;
      const ax = a[0], ay = a[1], az = a[2], rA = a[3];
      const bx = b[0], by = b[1], bz = b[2], rB = b[3];
      if (ax - ax !== 0 || ay - ay !== 0 || az - az !== 0 || bx - bx !== 0 || by - by !== 0 || bz - bz !== 0) continue;
      if (rA - rA !== 0 || rB - rB !== 0 || !(rA > 0) || !(rB > 0)) continue;
      let j = count;
      while (j > 0 && (TRUNK_DIST2[j - 1] > d2 || (TRUNK_DIST2[j - 1] === d2 && TRUNK_KEY[j - 1] > key))) {
        if (j < MAX_TRUNKS) {
          TRUNK_DIST2[j] = TRUNK_DIST2[j - 1];
          TRUNK_KEY[j] = TRUNK_KEY[j - 1];
          const src = (j - 1) * TRUNK_ROW, dst = j * TRUNK_ROW;
          for (let k = 0; k < TRUNK_ROW; k++) outData[dst + k] = outData[src + k];
        }
        j--;
      }
      if (j < MAX_TRUNKS) {
        TRUNK_DIST2[j] = d2;
        TRUNK_KEY[j] = key;
        const dst = j * TRUNK_ROW;
        outData[dst] = ax; outData[dst + 1] = ay; outData[dst + 2] = az;
        outData[dst + 3] = bx; outData[dst + 4] = by; outData[dst + 5] = bz;
        outData[dst + 6] = 0.5 * (rA + rB); outData[dst + 7] = 0;
        if (count < MAX_TRUNKS) count++;
      }
    }
  } else if (trunkList && trunkList.length >= 4) {
    const n = (trunkList.length / 4) | 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const tx = trunkList[o], tz = trunkList[o + 1], r = trunkList[o + 2], topY = trunkList[o + 3];
      if (tx - tx !== 0 || tz - tz !== 0 || r - r !== 0 || !(r > 0)) continue;
      const dx = tx - fx, dz = tz - fz, d2 = dx * dx + dz * dz;
      if (d2 > maxR2) continue;
      if (count === MAX_TRUNKS) {
        const worst = TRUNK_DIST2[MAX_TRUNKS - 1];
        if (d2 > worst || (d2 === worst && i >= TRUNK_KEY[MAX_TRUNKS - 1])) continue;
      }
      const rawY = groundHeight ? groundHeight(tx, tz) : 0;
      const yA = rawY - rawY === 0 ? rawY : 0;
      const yB = topY - topY === 0 && topY > yA + 0.25 ? topY : yA + 6;
      let j = count;
      while (j > 0 && (TRUNK_DIST2[j - 1] > d2 || (TRUNK_DIST2[j - 1] === d2 && TRUNK_KEY[j - 1] > i))) {
        if (j < MAX_TRUNKS) {
          TRUNK_DIST2[j] = TRUNK_DIST2[j - 1];
          TRUNK_KEY[j] = TRUNK_KEY[j - 1];
          const src = (j - 1) * TRUNK_ROW, dst = j * TRUNK_ROW;
          for (let k = 0; k < TRUNK_ROW; k++) outData[dst + k] = outData[src + k];
        }
        j--;
      }
      if (j < MAX_TRUNKS) {
        TRUNK_DIST2[j] = d2;
        TRUNK_KEY[j] = i;
        const dst = j * TRUNK_ROW;
        outData[dst] = tx; outData[dst + 1] = yA; outData[dst + 2] = tz;
        outData[dst + 3] = tx; outData[dst + 4] = yB; outData[dst + 5] = tz;
        outData[dst + 6] = r; outData[dst + 7] = 0;
        if (count < MAX_TRUNKS) count++;
      }
    }
  }

  out.count = count;
  return count;
}

/**
 * Zero-allocation variant reading `(focusX, focusZ)` from `focus[offset..offset+1]`.
 * Collects up to 32 (`MAX_TRUNKS`) active nearby trunk capsules (`ax, ay, az, bx, by, bz, radius, 0`),
 * sorted nearest-first around focus, from pre-baked `trunkAt` capsules, live `trunkAt`, or `trunkList`.
 */
export function fillTrunkCapsulesAt(
  source: TrunkSource | TrunkAtFn,
  focus: Float64Array | Float32Array,
  offset: number,
  out: TrunkCapsules,
  options?: TrunkQueryOptions,
): number {
  if (typeof source === 'function' || source.baked === undefined || (options !== undefined && options.trees !== undefined)) {
    return fillTrunkCapsulesLive(source, focus, offset, out, options);
  }
  const fx = focus[offset], fz = focus[offset + 1];
  const mr = options !== undefined && options.maxRadius !== undefined ? options.maxRadius
    : source.maxRadius !== undefined ? source.maxRadius : TRUNK_SEARCH_RADIUS;
  if (fx - fx !== 0 || fz - fz !== 0 || !(mr > 0)) {
    out.count = 0;
    return 0;
  }
  const maxR2 = mr * mr;
  const baked = source.baked, bData = baked.data, bIds = baked.ids, n = baked.count, outData = out.data;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const bo = i * TRUNK_ROW;
    const dx = bData[bo] - fx, dz = bData[bo + 2] - fz, d2 = dx * dx + dz * dz;
    if (d2 > maxR2) continue;
    const key = bIds[i];
    if (count === MAX_TRUNKS) {
      const worst = TRUNK_DIST2[MAX_TRUNKS - 1];
      if (d2 > worst || (d2 === worst && key >= TRUNK_KEY[MAX_TRUNKS - 1])) continue;
    }
    let j = count;
    while (j > 0 && (TRUNK_DIST2[j - 1] > d2 || (TRUNK_DIST2[j - 1] === d2 && TRUNK_KEY[j - 1] > key))) {
      if (j < MAX_TRUNKS) {
        TRUNK_DIST2[j] = TRUNK_DIST2[j - 1];
        TRUNK_KEY[j] = TRUNK_KEY[j - 1];
        const src = (j - 1) * TRUNK_ROW, dst = j * TRUNK_ROW;
        for (let k = 0; k < TRUNK_ROW; k++) outData[dst + k] = outData[src + k];
      }
      j--;
    }
    if (j < MAX_TRUNKS) {
      TRUNK_DIST2[j] = d2;
      TRUNK_KEY[j] = key;
      const dst = j * TRUNK_ROW;
      for (let k = 0; k < TRUNK_ROW; k++) outData[dst + k] = bData[bo + k];
      if (count < MAX_TRUNKS) count++;
    }
  }
  out.count = count;
  return count | 0;
}

/**
 * Collects up to 32 (`MAX_TRUNKS`) active nearby trunk capsules (`ax, ay, az, bx, by, bz, radius, 0`)
 * from `win.vegetation.trunkAt(...)` around `(focusX, focusZ)` into `out` with zero allocations.
 */
export function fillTrunkCapsules(
  trunkAt: TrunkSource | TrunkAtFn,
  focusX: number,
  focusZ: number,
  out: TrunkCapsules,
  options?: TrunkQueryOptions,
): number {
  FOCUS_SCRATCH[0] = focusX;
  FOCUS_SCRATCH[1] = focusZ;
  return fillTrunkCapsulesAt(trunkAt, FOCUS_SCRATCH, 0, out, options);
}

// ---------------------------------------------------------------------------
// Zero-boxing typed-array query wrappers alongside locked scalar methods
// ---------------------------------------------------------------------------

export interface FastGroundQueries extends GroundQueries {
  contactSurfaceAt(q: Float64Array, o: number, out: ContactSurface): boolean;
}

export interface FastDynamicsQueries extends DynamicsQueries {
  fruitSettledAt(fruitId: number, p: Float32Array, o: number): void;
}

/** Ensures a `GroundQueries` provider exposes `contactSurfaceAt` alongside its locked scalar `contactSurface`. */
export function wrapGroundQueries(ground: GroundQueries): FastGroundQueries {
  if (ground.contactSurfaceAt) return ground as FastGroundQueries;
  return {
    contactSurface(x: number, z: number, out: ContactSurface): boolean {
      return ground.contactSurface(x, z, out);
    },
    contactSurfaceAt(q: Float64Array, o: number, out: ContactSurface): boolean {
      return ground.contactSurface(q[o], q[o + 1], out);
    },
  };
}

/**
 * Builds a `GroundQueries` backed by a native zero-boxing `contactSurfaceAt(q, o, out)` callback.
 * Scalar `contactSurface(x, z, out)` forwards through a private 2-double scratch buffer.
 */
export function createPackedGroundQueries(
  contactSurfaceAt: (q: Float64Array, o: number, out: ContactSurface) => boolean,
): FastGroundQueries {
  const scratch = new Float64Array(2);
  return {
    contactSurface(x: number, z: number, out: ContactSurface): boolean {
      scratch[0] = x; scratch[1] = z;
      return contactSurfaceAt(scratch, 0, out);
    },
    contactSurfaceAt,
  };
}

/** Ensures a `DynamicsQueries` provider exposes `fruitSettledAt` alongside its locked scalar `fruitSettled`. */
export function wrapDynamicsQueries(queries: DynamicsQueries): FastDynamicsQueries {
  if (queries.fruitSettledAt) return queries as FastDynamicsQueries;
  return {
    vineAnchors(out: VineAnchors): void { queries.vineAnchors(out); },
    fruitDrops(out: FruitEvents): void { queries.fruitDrops(out); },
    fruitSettled(fruitId: number, x: number, y: number, z: number): void {
      queries.fruitSettled(fruitId, x, y, z);
    },
    fruitSettledAt(fruitId: number, p: Float32Array, o: number): void {
      queries.fruitSettled(fruitId, p[o], p[o + 1], p[o + 2]);
    },
  };
}

/**
 * Builds a `DynamicsQueries` backed by a native zero-boxing `fruitSettledAt(id, p, o)` callback.
 * Scalar `fruitSettled(id, x, y, z)` forwards through a private 3-float scratch buffer.
 */
export function createPackedDynamicsQueries(handlers: {
  readonly vineAnchors: (out: VineAnchors) => void;
  readonly fruitDrops: (out: FruitEvents) => void;
  readonly fruitSettledAt: (fruitId: number, p: Float32Array, o: number) => void;
  readonly onFruitLost?: (fruitId: number, p: Float32Array, o: number) => void;
}): FastDynamicsQueries {
  const scratch = new Float32Array(3);
  return {
    vineAnchors: handlers.vineAnchors,
    fruitDrops: handlers.fruitDrops,
    fruitSettled(fruitId: number, x: number, y: number, z: number): void {
      scratch[0] = x; scratch[1] = y; scratch[2] = z;
      handlers.fruitSettledAt(fruitId, scratch, 0);
    },
    fruitSettledAt: handlers.fruitSettledAt,
    onFruitLost: handlers.onFruitLost,
  };
}
