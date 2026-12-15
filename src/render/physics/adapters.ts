// Zero-allocation adapters bridging E1 environment queries (`win.terrain`, `win.vegetation`, `world.trees`)
// to C4-A visual dynamics (`src/render/physics/**`).
//
// Allocation boundary:
//  - Hot per-frame trunk path (0 GC, < 1 KiB / 10k fills): build a `TrunkSource` once per window mount via
//    `createTrunkSource(win.vegetation, world.trees, win.terrain.height)` (which calls `bakeTrunkCapsules`) and
//    call `fillTrunkCapsulesAt(source, focusBuf, 0, out)` each frame.
//  - Cold / mount-time trunk path: calling `fillTrunkCapsules` / `fillTrunkCapsulesAt` without a baked
//    `TrunkSource` invokes scalar `trunkAt(treeId, y, out, 0)` per candidate and will box `y` in V8; do not use
//    live `trunkAt` sampling in the per-frame render loop.
//  - Contact/fruit query wrappers (`wrapGroundQueries`, `wrapDynamicsQueries`) are compatibility bridges for locked
//    scalar E1 providers; they preserve locked semantics (including `onFruitLost`), but cannot eliminate boxing
//    inside an upstream non-inlinable scalar provider such as `terrain.ts:contactSurface`. Zero-allocation contact
//    and settlement in the frame loop requires native `contactSurfaceAt` / `fruitSettledAt` (via
//    `createPackedGroundQueries` / `createPackedDynamicsQueries` or direct methods).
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

/**
 * Pre-sampled static trunk capsules for one mounted window (zero per-frame callbacks or float boxing).
 * Simulated trees carry their non-negative integer `tree.id` in `ids[i]`; ID-less decorative trunks from
 * `trunkList` carry distinct negative keys `-(listIndex + 1)` so both populations stay cleanly separated.
 */
export interface BakedTrunks {
  readonly count: number;
  /** Number of simulated trees (`ids[i] >= 0`) included in this baked set. */
  readonly simulatedCount: number;
  /** Number of ID-less decorative `trunkList` trunks (`ids[i] < 0`) included in this baked set. */
  readonly decorativeCount: number;
  /** Distinct sort/identity key per entry (`>= 0` simulated `tree.id`, `< 0` decorative `-(listIdx + 1)`). */
  readonly ids: Int32Array;
  /** Canonical base `(x, z)` per entry (`2` doubles each), matching the live path's exact XZ ranking key. */
  readonly rankXZ: Float64Array;
  /** Packed rows (`TRUNK_ROW = 8` floats each): `ax, ay, az, bx, by, bz, radius, 0`. */
  readonly data: Float32Array;
}

/** Structural match for `win.vegetation` (`Vegetation`) or a custom trunk capsule provider. */
export interface TrunkSource {
  readonly trunkAt: TrunkAtFn;
  /** Optional zero-boxing `trunkAt` entry point when querying live without baking. */
  readonly trunkAtAt?: TrunkAtPackedFn;
  readonly trees?: readonly TrunkTreeLike[];
  /** Optional `win.vegetation.trunkList` `(x, z, girth, trunkTop.y)` used to cap tops and include decorative trunks. */
  readonly trunkList?: Float32Array;
  /** Optional ground height query `(x, z) => y` (e.g. `win.terrain.height`). Supply for real windows. */
  readonly groundHeight?: (x: number, z: number) => number;
  /** Max horizontal distance from focus (m). Defaults to `TRUNK_SEARCH_RADIUS`. */
  readonly maxRadius?: number;
  /** Include unmatched ID-less decorative rows from `trunkList` alongside `trees`. Defaults to `true`. */
  readonly includeDecorative?: boolean;
  /** Pre-sampled static window capsules (built once per window mount via `createTrunkSource` / `bakeTrunkCapsules`). */
  readonly baked?: BakedTrunks;
}

export interface TrunkQueryOptions {
  readonly trees?: readonly TrunkTreeLike[];
  readonly trunkList?: Float32Array;
  readonly groundHeight?: (x: number, z: number) => number;
  readonly maxRadius?: number;
  readonly includeDecorative?: boolean;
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
const TRUNK_RANK_X = new Float32Array(MAX_TRUNKS);
const TRUNK_RANK_Z = new Float32Array(MAX_TRUNKS);
const HASH_F32 = new Float32Array(2);
const HASH_U32 = new Uint32Array(HASH_F32.buffer);
const FOCUS_SCRATCH = new Float64Array(2);
const Y_SCRATCH = new Float64Array(2);

/** Minimum vertical span (m) for a physically valid trunk capsule. */
const MIN_TRUNK_SPAN = 0.05;
/** Tolerance (m) when matching float64 `tree.position` XZ against float32 `win.vegetation.trunkList` XZ. */
const LIST_MATCH_TOL = 1e-3;

// Bounded preallocated deduplication & list-match scratch (O(1) reset per call, zero heap allocations).
const SEEN_CAP = 4096;
const SEEN_MASK = SEEN_CAP - 1;
const SEEN_ID_STAMP = new Int32Array(SEEN_CAP);
const SEEN_ID_KEY = new Int32Array(SEEN_CAP);
let seenIdStamp = 1;

const SEEN_XZ_STAMP = new Int32Array(SEEN_CAP);
const SEEN_XZ_X = new Float32Array(SEEN_CAP);
const SEEN_XZ_Z = new Float32Array(SEEN_CAP);
let seenXzStamp = 1;

const LIST_MATCH_CAP = 4096;
const LIST_MATCH_STAMP = new Int32Array(LIST_MATCH_CAP);
let listMatchStamp = 1;

function resetSeenIds(): void {
  if (++seenIdStamp >= 0x7ffffff0) { SEEN_ID_STAMP.fill(0); seenIdStamp = 1; }
}

/** Returns true if `id` was already seen in the current pass; otherwise records it and returns false. */
function markTreeIdSeen(id: number, retainedCount: number): boolean {
  let slot = (Math.imul(id ^ (id >>> 16), 0x45d9f3b) & SEEN_MASK);
  for (let p = 0; p < 64; p++) {
    if (SEEN_ID_STAMP[slot] !== seenIdStamp) {
      SEEN_ID_STAMP[slot] = seenIdStamp;
      SEEN_ID_KEY[slot] = id;
      return false;
    }
    if (SEEN_ID_KEY[slot] === id) return true;
    slot = (slot + 1) & SEEN_MASK;
  }
  for (let i = 0; i < retainedCount; i++) if (TRUNK_KEY[i] === id) return true;
  return false;
}

function resetSeenXz(): void {
  if (++seenXzStamp >= 0x7ffffff0) { SEEN_XZ_STAMP.fill(0); seenXzStamp = 1; }
}

/**
 * Returns true if float32 `(ftx, ftz)` was already seen in the current cold live pass; otherwise records it.
 * Uses full IEEE-754 float32 bit mixing (immune to 4096-aligned grid collisions) plus a bounded retained-row
 * fallback if the 64-probe chain ever saturates.
 */
function markXzSeen(ftx: number, ftz: number, retainedCount: number): boolean {
  const cx = ftx === 0 ? 0 : ftx;
  const cz = ftz === 0 ? 0 : ftz;
  HASH_F32[0] = cx;
  HASH_F32[1] = cz;
  let h = Math.imul(HASH_U32[0] ^ (HASH_U32[0] >>> 16), 0x85ebca6b)
    ^ Math.imul(HASH_U32[1] ^ (HASH_U32[1] >>> 16), 0xc2b2ae35);
  h ^= h >>> 13;
  h = Math.imul(h, 0x27d4eb2d);
  h ^= h >>> 15;
  let slot = h & SEEN_MASK;
  for (let p = 0; p < 64; p++) {
    if (SEEN_XZ_STAMP[slot] !== seenXzStamp) {
      SEEN_XZ_STAMP[slot] = seenXzStamp;
      SEEN_XZ_X[slot] = cx;
      SEEN_XZ_Z[slot] = cz;
      return false;
    }
    if (SEEN_XZ_X[slot] === cx && SEEN_XZ_Z[slot] === cz) return true;
    slot = (slot + 1) & SEEN_MASK;
  }
  for (let i = 0; i < retainedCount; i++) {
    if (TRUNK_RANK_X[i] === cx && TRUNK_RANK_Z[i] === cz) return true;
  }
  return false;
}

function resetListMatched(): void {
  if (++listMatchStamp >= 0x7ffffff0) { LIST_MATCH_STAMP.fill(0); listMatchStamp = 1; }
}

/** Finds the closest `trunkList` row matching `(tx, tz)` within `LIST_MATCH_TOL`, returning its row index or `-1`. */
function findMatchingListIndex(trunkList: Float32Array, tx: number, tz: number): number {
  const n = (trunkList.length / 4) | 0;
  let bestIdx = -1;
  let bestD2 = LIST_MATCH_TOL * LIST_MATCH_TOL;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const dx = trunkList[o] - tx;
    if (dx > LIST_MATCH_TOL || dx < -LIST_MATCH_TOL) continue;
    const dz = trunkList[o + 1] - tz;
    if (dz > LIST_MATCH_TOL || dz < -LIST_MATCH_TOL) continue;
    const d2 = dx * dx + dz * dz;
    if (d2 <= bestD2) { bestD2 = d2; bestIdx = i; }
  }
  return bestIdx;
}

/**
 * Mount-time baker: samples every active rendered trunk from `trunkAt` once on window mount into a compact typed
 * array, capping each mapped tree at E1's true rendered `trunkTop.y` from `trunkList` when available and keeping
 * unmatched ID-less decorative trunks from `trunkList` cleanly distinct (`ids[i] < 0`).
 *
 * Per-frame `fillTrunkCapsulesAt` reads directly from `BakedTrunks` with 0 callbacks, 0 float boxing, and 0 GC.
 */
export function bakeTrunkCapsules(
  trunkAt: TrunkAtFn,
  trees: readonly TrunkTreeLike[],
  groundHeight?: (x: number, z: number) => number,
  trunkList?: Float32Array,
  includeDecorative = true,
): BakedTrunks {
  const nList = trunkList && trunkList.length >= 4 ? (trunkList.length / 4) | 0 : 0;
  const maxCap = trees.length + (includeDecorative ? nList : 0);
  const ids = new Int32Array(maxCap);
  const rankXZ = new Float64Array(maxCap * 2);
  const data = new Float32Array(maxCap * TRUNK_ROW);
  const seenIds = new Set<number>();
  const matchedList = nList > 0 ? new Uint8Array(nList) : null;
  let count = 0;
  let simulatedCount = 0;
  let decorativeCount = 0;

  // Pass 1: simulated trees (non-negative integer IDs), lean-sampled via trunkAt and capped at E1 trunkTop.y.
  for (let i = 0; i < trees.length; i++) {
    const tree = trees[i];
    const rawId = tree.id;
    if (rawId - rawId !== 0 || rawId < 0 || rawId > 0x7fffffff || (rawId | 0) !== rawId) continue;
    const id = rawId | 0;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const pos = tree.position;
    const tx = pos[0], tz = pos[2];
    if (tx - tx !== 0 || tz - tz !== 0) continue;
    const rawY = groundHeight ? groundHeight(tx, tz) : pos[1];
    if (rawY - rawY !== 0) continue;
    const yA = rawY;

    let yB: number;
    let listIdx = -1;
    if (trunkList && nList > 0) {
      listIdx = findMatchingListIndex(trunkList, tx, tz);
      if (listIdx >= 0) {
        const listedTop = trunkList[listIdx * 4 + 3];
        if (listedTop - listedTop !== 0 || !(listedTop > yA + MIN_TRUNK_SPAN)) continue;
        yB = listedTop;
      } else {
        const h = tree.height;
        if (h - h !== 0 || !(h > MIN_TRUNK_SPAN)) continue;
        yB = yA + Math.min(h, Math.max(Math.min(h, 2), h * 0.75));
      }
    } else {
      const h = tree.height;
      if (h - h !== 0 || !(h > MIN_TRUNK_SPAN)) continue;
      yB = yA + Math.min(h, Math.max(Math.min(h, 2), h * 0.75));
    }

    if (!trunkAt(id, yA, VEC_A_OUT, 0) || !trunkAt(id, yB, VEC_B_OUT, 0)) continue;
    const a = VEC_A.v, b = VEC_B.v;
    const ax = a[0], ay = a[1], az = a[2], rA = a[3];
    const bx = b[0], by = b[1], bz = b[2], rB = b[3];
    if (ax - ax !== 0 || ay - ay !== 0 || az - az !== 0 || bx - bx !== 0 || by - by !== 0 || bz - bz !== 0) continue;
    if (rA - rA !== 0 || rB - rB !== 0 || !(rA > 0) || !(rB > 0) || !(by > ay + MIN_TRUNK_SPAN)) continue;
    if (listIdx >= 0) matchedList![listIdx] = 1;

    const o = count * TRUNK_ROW;
    ids[count] = id;
    rankXZ[count * 2] = tx;
    rankXZ[count * 2 + 1] = tz;
    data[o] = ax; data[o + 1] = ay; data[o + 2] = az;
    data[o + 3] = bx; data[o + 4] = by; data[o + 5] = bz;
    data[o + 6] = 0.5 * (rA + rB); data[o + 7] = 0;
    count++;
    simulatedCount++;
  }

  // Pass 2: unmatched ID-less decorative trunks from E1 trunkList (keyed negatively: -(listIdx + 1)).
  if (includeDecorative && trunkList && nList > 0) {
    // Mount-time exact collision-free deduplication by canonical float32 (x, z).
    const seenXz = new Set<string>();
    // Seed seen XZ with simulated tree positions so a duplicate list entry at a simulated trunk is never repeated.
    for (let i = 0; i < simulatedCount; i++) {
      const sx = Math.fround(rankXZ[i * 2]) || 0;
      const sz = Math.fround(rankXZ[i * 2 + 1]) || 0;
      seenXz.add(`${sx},${sz}`);
    }
    for (let i = 0; i < nList; i++) {
      if (matchedList![i]) continue;
      const lo = i * 4;
      const tx = trunkList[lo], tz = trunkList[lo + 1], r = trunkList[lo + 2], topY = trunkList[lo + 3];
      if (tx - tx !== 0 || tz - tz !== 0 || r - r !== 0 || topY - topY !== 0 || !(r > 0)) continue;
      // Validate base height and vertical span BEFORE marking XZ seen so an invalid low top never suppresses a later valid row.
      const rawY = groundHeight ? groundHeight(tx, tz) : 0;
      if (rawY - rawY !== 0 || !(topY > rawY + MIN_TRUNK_SPAN)) continue;
      const cx = Math.fround(tx) || 0, cz = Math.fround(tz) || 0;
      const xzKey = `${cx},${cz}`;
      if (seenXz.has(xzKey)) continue;
      seenXz.add(xzKey);
      const o = count * TRUNK_ROW;
      ids[count] = -(i + 1);
      rankXZ[count * 2] = tx;
      rankXZ[count * 2 + 1] = tz;
      data[o] = tx; data[o + 1] = rawY; data[o + 2] = tz;
      data[o + 3] = tx; data[o + 4] = topY; data[o + 5] = tz;
      data[o + 6] = r; data[o + 7] = 0;
      count++;
      decorativeCount++;
    }
  }

  return {
    count,
    simulatedCount,
    decorativeCount,
    ids: count === maxCap ? ids : ids.subarray(0, count),
    rankXZ: count === maxCap ? rankXZ : rankXZ.subarray(0, count * 2),
    data: count === maxCap ? data : data.subarray(0, count * TRUNK_ROW),
  };
}

/**
 * Builds a reusable per-window `TrunkSource` from E1's `win.vegetation`, `world.trees`, and `win.terrain.height`.
 * Pre-samples `trunkAt` once into `baked` on window mount so per-frame `fillTrunkCapsulesAt` runs with 0 GC.
 */
export function createTrunkSource(
  vegetation: { readonly trunkAt: TrunkAtFn; readonly trunkList?: Float32Array },
  trees?: readonly TrunkTreeLike[],
  groundHeight?: (x: number, z: number) => number,
  maxRadius?: number,
  includeDecorative = true,
): TrunkSource {
  const boundTrunkAt: TrunkAtFn = (treeId, y, out, angle) => vegetation.trunkAt(treeId, y, out, angle);
  const hasTrees = trees !== undefined && trees.length > 0;
  const hasList = vegetation.trunkList !== undefined && vegetation.trunkList.length >= 4;
  const baked = hasTrees
    ? bakeTrunkCapsules(boundTrunkAt, trees, groundHeight, vegetation.trunkList, includeDecorative)
    : hasList
      ? bakeTrunkCapsules(boundTrunkAt, [], groundHeight, vegetation.trunkList, true)
      : undefined;
  return {
    trunkAt: boundTrunkAt,
    trees,
    trunkList: vegetation.trunkList,
    groundHeight,
    maxRadius,
    includeDecorative,
    baked,
  };
}

/**
 * Cold / mount-time live trunk collector: invokes scalar `trunkAt(treeId, y, out, 0)` per nearby candidate.
 * Matches the baked path's exact XZ distance key, E1 `trunkTop.y` capping, deduplication, and decorative handling,
 * but is NOT zero-boxing when calling scalar `trunkAt`; use a baked `TrunkSource` (`createTrunkSource`) per frame.
 */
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
  const includeDecorative = options?.includeDecorative ?? srcObj?.includeDecorative ?? true;
  if (fx - fx !== 0 || fz - fz !== 0 || !(maxRadius > 0)) {
    out.count = 0;
    return 0;
  }
  const maxR2 = maxRadius * maxRadius;
  const outData = out.data;
  const nList = trunkList && trunkList.length >= 4 ? (trunkList.length / 4) | 0 : 0;
  let count = 0;

  resetSeenIds();
  resetSeenXz();
  resetListMatched();

  if (trees && trees.length > 0) {
    const packedAt = srcObj?.trunkAtAt;
    for (let i = 0; i < trees.length; i++) {
      const tree = trees[i];
      const rawId = tree.id;
      if (rawId - rawId !== 0 || rawId < 0 || rawId > 0x7fffffff || (rawId | 0) !== rawId) continue;
      const key = rawId | 0;
      if (markTreeIdSeen(key, count)) continue;

      const pos = tree.position;
      const tx = pos[0], tz = pos[2];
      if (tx - tx !== 0 || tz - tz !== 0) continue;

      const dx = tx - fx, dz = tz - fz, d2 = dx * dx + dz * dz;
      if (d2 > maxR2) continue;
      const listIdx = trunkList && nList > 0 ? findMatchingListIndex(trunkList, tx, tz) : -1;
      if (count === MAX_TRUNKS) {
        const worst = TRUNK_DIST2[MAX_TRUNKS - 1];
        if (d2 > worst || (d2 === worst && key >= TRUNK_KEY[MAX_TRUNKS - 1])) {
          // Even when farther than the 32nd retained trunk, mark its matched list entry so Pass 2 won't treat it as decorative.
          if (listIdx >= 0 && listIdx < LIST_MATCH_CAP) LIST_MATCH_STAMP[listIdx] = listMatchStamp;
          continue;
        }
      }

      const rawY = groundHeight ? groundHeight(tx, tz) : pos[1];
      if (rawY - rawY !== 0) continue;
      const yA = rawY;
      let yB: number;
      if (listIdx >= 0 && trunkList) {
        const listedTop = trunkList[listIdx * 4 + 3];
        if (listedTop - listedTop !== 0 || !(listedTop > yA + MIN_TRUNK_SPAN)) continue;
        yB = listedTop;
      } else {
        const h = tree.height;
        if (h - h !== 0 || !(h > MIN_TRUNK_SPAN)) continue;
        yB = yA + Math.min(h, Math.max(Math.min(h, 2), h * 0.75));
      }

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
      if (rA - rA !== 0 || rB - rB !== 0 || !(rA > 0) || !(rB > 0) || !(by > ay + MIN_TRUNK_SPAN)) continue;
      if (listIdx >= 0 && listIdx < LIST_MATCH_CAP) LIST_MATCH_STAMP[listIdx] = listMatchStamp;
      const rankX = Math.fround(tx) || 0, rankZ = Math.fround(tz) || 0;
      markXzSeen(rankX, rankZ, count);

      let j = count;
      while (j > 0 && (TRUNK_DIST2[j - 1] > d2 || (TRUNK_DIST2[j - 1] === d2 && TRUNK_KEY[j - 1] > key))) {
        if (j < MAX_TRUNKS) {
          TRUNK_DIST2[j] = TRUNK_DIST2[j - 1];
          TRUNK_KEY[j] = TRUNK_KEY[j - 1];
          TRUNK_RANK_X[j] = TRUNK_RANK_X[j - 1];
          TRUNK_RANK_Z[j] = TRUNK_RANK_Z[j - 1];
          const src = (j - 1) * TRUNK_ROW, dst = j * TRUNK_ROW;
          for (let k = 0; k < TRUNK_ROW; k++) outData[dst + k] = outData[src + k];
        }
        j--;
      }
      if (j < MAX_TRUNKS) {
        TRUNK_DIST2[j] = d2;
        TRUNK_KEY[j] = key;
        TRUNK_RANK_X[j] = rankX;
        TRUNK_RANK_Z[j] = rankZ;
        const dst = j * TRUNK_ROW;
        outData[dst] = ax; outData[dst + 1] = ay; outData[dst + 2] = az;
        outData[dst + 3] = bx; outData[dst + 4] = by; outData[dst + 5] = bz;
        outData[dst + 6] = 0.5 * (rA + rB); outData[dst + 7] = 0;
        if (count < MAX_TRUNKS) count++;
      }
    }
  }

  // Unmatched ID-less decorative rows (or list-only fallback when `trees` is absent).
  if (trunkList && nList > 0 && (!trees || trees.length === 0 || includeDecorative)) {
    for (let i = 0; i < nList; i++) {
      if (i < LIST_MATCH_CAP && LIST_MATCH_STAMP[i] === listMatchStamp) continue;
      const o = i * 4;
      const tx = trunkList[o], tz = trunkList[o + 1], r = trunkList[o + 2], topY = trunkList[o + 3];
      if (tx - tx !== 0 || tz - tz !== 0 || r - r !== 0 || topY - topY !== 0 || !(r > 0)) continue;
      const dx = tx - fx, dz = tz - fz, d2 = dx * dx + dz * dz;
      if (d2 > maxR2) continue;
      const key = -(i + 1);
      if (count === MAX_TRUNKS) {
        const worst = TRUNK_DIST2[MAX_TRUNKS - 1];
        if (d2 > worst || (d2 === worst && key >= TRUNK_KEY[MAX_TRUNKS - 1])) continue;
      }
      // Validate base height and vertical span BEFORE marking XZ seen so an invalid low top never suppresses a later valid row.
      const rawY = groundHeight ? groundHeight(tx, tz) : 0;
      if (rawY - rawY !== 0 || !(topY > rawY + MIN_TRUNK_SPAN)) continue;
      const rankX = Math.fround(tx) || 0, rankZ = Math.fround(tz) || 0;
      if (markXzSeen(rankX, rankZ, count)) continue;
      let j = count;
      while (j > 0 && (TRUNK_DIST2[j - 1] > d2 || (TRUNK_DIST2[j - 1] === d2 && TRUNK_KEY[j - 1] > key))) {
        if (j < MAX_TRUNKS) {
          TRUNK_DIST2[j] = TRUNK_DIST2[j - 1];
          TRUNK_KEY[j] = TRUNK_KEY[j - 1];
          TRUNK_RANK_X[j] = TRUNK_RANK_X[j - 1];
          TRUNK_RANK_Z[j] = TRUNK_RANK_Z[j - 1];
          const src = (j - 1) * TRUNK_ROW, dst = j * TRUNK_ROW;
          for (let k = 0; k < TRUNK_ROW; k++) outData[dst + k] = outData[src + k];
        }
        j--;
      }
      if (j < MAX_TRUNKS) {
        TRUNK_DIST2[j] = d2;
        TRUNK_KEY[j] = key;
        TRUNK_RANK_X[j] = rankX;
        TRUNK_RANK_Z[j] = rankZ;
        const dst = j * TRUNK_ROW;
        outData[dst] = tx; outData[dst + 1] = rawY; outData[dst + 2] = tz;
        outData[dst + 3] = tx; outData[dst + 4] = topY; outData[dst + 5] = tz;
        outData[dst + 6] = r; outData[dst + 7] = 0;
        if (count < MAX_TRUNKS) count++;
      }
    }
  }

  out.count = count;
  return count;
}

/**
 * Hot per-frame zero-allocation trunk collector reading `(focusX, focusZ)` from `focus[offset..offset+1]`.
 * Uses the mount-time `source.baked` typed arrays with 0 callbacks, 0 GC, and exact XZ ranking parity with the
 * cold live path. Falls back to cold live sampling only when `source` is a bare function, unbaked, or overridden
 * by `options.trees` / `options.trunkList` / `options.groundHeight`.
 */
export function fillTrunkCapsulesAt(
  source: TrunkSource | TrunkAtFn,
  focus: Float64Array | Float32Array,
  offset: number,
  out: TrunkCapsules,
  options?: TrunkQueryOptions,
): number {
  if (
    typeof source === 'function'
    || source.baked === undefined
    || (options !== undefined && (
      options.trees !== undefined
      || options.trunkList !== undefined
      || options.groundHeight !== undefined
      || options.includeDecorative !== undefined
    ))
  ) {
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
  const baked = source.baked, bData = baked.data, bIds = baked.ids, bRank = baked.rankXZ, n = baked.count, outData = out.data;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const ro = i * 2;
    const dx = bRank[ro] - fx, dz = bRank[ro + 1] - fz, d2 = dx * dx + dz * dz;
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
      const bo = i * TRUNK_ROW, dst = j * TRUNK_ROW;
      for (let k = 0; k < TRUNK_ROW; k++) outData[dst + k] = bData[bo + k];
      if (count < MAX_TRUNKS) count++;
    }
  }
  out.count = count;
  return count | 0;
}

/**
 * Convenience wrapper around `fillTrunkCapsulesAt` taking scalar `(focusX, focusZ)`.
 * For the zero-allocation frame loop, pass a mount-time `createTrunkSource(...)` to `fillTrunkCapsulesAt`.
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
// Compatibility wrappers and native packed query constructors
// ---------------------------------------------------------------------------

export interface FastGroundQueries extends GroundQueries {
  contactSurfaceAt(q: Float64Array, o: number, out: ContactSurface): boolean;
}

export interface FastDynamicsQueries extends DynamicsQueries {
  fruitSettledAt(fruitId: number, p: Float32Array, o: number): void;
}

/**
 * Compatibility adapter: exposes `contactSurfaceAt` on a locked scalar `GroundQueries` provider.
 * Note: forwarding to a non-inlinable scalar `contactSurface(x, z, out)` still boxes at that scalar boundary;
 * use `createPackedGroundQueries` (or a native `contactSurfaceAt` provider) for zero-boxing hot paths.
 */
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

/**
 * Compatibility adapter: exposes `fruitSettledAt` on a locked scalar `DynamicsQueries` provider while
 * preserving any optional `onFruitLost` timeout handler bound to the original receiver.
 * Note: forwarding to a non-inlinable scalar `fruitSettled` still boxes at that scalar boundary; use
 * `createPackedDynamicsQueries` (or a native `fruitSettledAt` provider) for zero-boxing hot paths.
 */
export function wrapDynamicsQueries(queries: DynamicsQueries): FastDynamicsQueries {
  if (queries.fruitSettledAt) return queries as FastDynamicsQueries;
  const onFruitLost = queries.onFruitLost
    ? (fruitId: number, p: Float32Array, o: number): void => {
      queries.onFruitLost!(fruitId, p, o);
    }
    : undefined;
  return {
    vineAnchors(out: VineAnchors): void { queries.vineAnchors(out); },
    fruitDrops(out: FruitEvents): void { queries.fruitDrops(out); },
    fruitSettled(fruitId: number, x: number, y: number, z: number): void {
      queries.fruitSettled(fruitId, x, y, z);
    },
    fruitSettledAt(fruitId: number, p: Float32Array, o: number): void {
      queries.fruitSettled(fruitId, p[o], p[o + 1], p[o + 2]);
    },
    onFruitLost,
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
