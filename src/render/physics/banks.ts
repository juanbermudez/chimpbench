// XPBD node banks (plan §3.1) and structural mirrors of the environment hand-off types (contract E/1.1 §3, A9).
//
// One bank holds every node the visual dynamics own: 32 vines × 8 nodes, 16 rods × 5 nodes, 64 fruit × 1 node, slot
// major, 4 floats a node (x, y, z, radius). `current` is this frame's solve, `previous` is exactly last frame's
// `current` (motion vectors), equal to `current` on any node reset this frame. Render-only: nothing here is read by
// src/sim, and nothing here allocates after construction.
//
// The env types below are written to match `src/render/env/env-contract.ts` field for field, so the wiring wave can
// pass Astra's objects straight in. They are declared here because that module does not exist on this branch yet.

export const XPBD = {
  vines: { slot0: 0, slots: 32, nodes: 8, node0: 0 },
  rods: { slot0: 32, slots: 16, nodes: 5, node0: 256 },
  fruit: { slot0: 48, slots: 64, nodes: 1, node0: 336 },
} as const;

/** Floats per node: x, y, z, radius. */
export const NODE_STRIDE = 4;
export const NODE_COUNT = XPBD.fruit.node0 + XPBD.fruit.slots * XPBD.fruit.nodes; // 400
export const SLOT_COUNT = XPBD.fruit.slot0 + XPBD.fruit.slots; // 112

export interface XpbdBanks {
  readonly current: Float32Array;
  readonly previous: Float32Array;
  readonly active: Uint8Array;
  readonly serial: number;
}
/** The writable view the solver holds. Consumers get it typed as XpbdBanks. */
export interface Banks extends XpbdBanks { serial: number }

export function createBanks(): Banks {
  return {
    current: new Float32Array(NODE_COUNT * NODE_STRIDE),
    previous: new Float32Array(NODE_COUNT * NODE_STRIDE),
    active: new Uint8Array(SLOT_COUNT),
    serial: 0,
  };
}

/** First node of a bank slot (0..111). */
export function slotNode0(slot: number): number {
  if (slot < XPBD.rods.slot0) return XPBD.vines.node0 + (slot - XPBD.vines.slot0) * XPBD.vines.nodes;
  if (slot < XPBD.fruit.slot0) return XPBD.rods.node0 + (slot - XPBD.rods.slot0) * XPBD.rods.nodes;
  return XPBD.fruit.node0 + (slot - XPBD.fruit.slot0);
}
/** Nodes in a bank slot: 8, 5 or 1. */
export function slotNodes(slot: number): number {
  return slot < XPBD.rods.slot0 ? XPBD.vines.nodes : slot < XPBD.fruit.slot0 ? XPBD.rods.nodes : XPBD.fruit.nodes;
}

/** Frame start: previous becomes exactly last frame's current. */
export function beginBanks(b: Banks, serial: number): void {
  b.previous.set(b.current);
  b.serial = serial;
}
/** A reset of one slot's nodes: previous = current, so the slot draws with zero motion this frame. */
export function syncSlotPrevious(b: Banks, slot: number): void {
  const a = slotNode0(slot) * NODE_STRIDE, e = a + slotNodes(slot) * NODE_STRIDE;
  for (let k = a; k < e; k++) b.previous[k] = b.current[k];
}
/** Whole-bank reset (cut, jump): previous = current. */
export function syncAllPrevious(b: Banks): void { b.previous.set(b.current); }
/** Frees a slot: inactive and its nodes zeroed in both banks. */
export function clearSlot(b: Banks, slot: number): void {
  const a = slotNode0(slot) * NODE_STRIDE, e = a + slotNodes(slot) * NODE_STRIDE;
  for (let k = a; k < e; k++) { b.current[k] = 0; b.previous[k] = 0; }
  b.active[slot] = 0;
}

// ---------------------------------------------------------------------------
// Structural mirrors of env-contract.ts (E/1 Astra plan "Contacts, load and deflection", lock §3)
// ---------------------------------------------------------------------------
export type SurfaceKind = 0 | 1 | 2 | 3 | 4;
export interface ContactSurface {
  y: number;
  nx: number;
  ny: number;
  nz: number;
  kind: SurfaceKind;
  objectId: number;
  waterY: number;
  solidY: number;
}
export interface GroundQueries {
  contactSurface(x: number, z: number, out: ContactSurface): boolean;
  /** Optional zero-boxing entry point: reads query `(x, z)` from `q[o], q[o + 1]`. */
  contactSurfaceAt?(q: Float64Array, o: number, out: ContactSurface): boolean;
}
export interface VineAnchors {
  serial: number;
  count: number;
  readonly ids: Int32Array;
  readonly ends: Float32Array;
}
export interface FruitEvents {
  count: number;
  readonly data: Float32Array;
}
export interface DynamicsQueries {
  vineAnchors(out: VineAnchors): void;
  fruitDrops(out: FruitEvents): void;
  fruitSettled(fruitId: number, x: number, y: number, z: number): void;
  /** Optional zero-boxing entry point: reads resting `(x, y, z)` from `p[o..o+2]`. */
  fruitSettledAt?(fruitId: number, p: Float32Array, o: number): void;
  /** Optional timeout notification emitted alongside `fruitSettled` when a fruit exceeds `FRUIT.maxFlight`. */
  onFruitLost?(fruitId: number, p: Float32Array, o: number): void;
}

/** Floats per vine anchor row: ax, ay, az, radius, bx, by, bz, restLength (the vine's whole arc length, m). */
export const VINE_ROW = 8;
/** Floats per fruit drop row: x, y, z, radius, vx, vy, vz, fruitId. */
export const FRUIT_ROW = 8;
/** Largest fruit id the contract allows (exact integers 0..2^24−1, unique per epoch). */
export const FRUIT_ID_MAX = 16_777_215;

/** True when `id` is a non-negative integer representable without precision loss in Float32Array (0..16,777,215). */
export function isValidFruitId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id <= FRUIT_ID_MAX && Math.fround(id) === id;
}

export function createContactSurface(): ContactSurface {
  return { y: 0, nx: 0, ny: 1, nz: 0, kind: 0, objectId: -1, waterY: -Infinity, solidY: 0 };
}
export function createVineAnchors(): VineAnchors {
  const ids = new Int32Array(XPBD.vines.slots);
  ids.fill(-1);
  return { serial: 0, count: 0, ids, ends: new Float32Array(XPBD.vines.slots * VINE_ROW) };
}
export function createFruitEvents(): FruitEvents {
  return { count: 0, data: new Float32Array(XPBD.fruit.slots * FRUIT_ROW) };
}

/**
 * Static trunk capsules the nodes collide with, filled by the wiring from `WoodQueries.trunkAt` near the focus.
 * Row: ax, ay, az, bx, by, bz, radius, 0 (m). Trunks are never displaced by the dynamics.
 */
export const TRUNK_ROW = 8;
export const MAX_TRUNKS = 32;
export interface TrunkCapsules {
  count: number;
  readonly data: Float32Array;
}
export function createTrunkCapsules(): TrunkCapsules {
  return { count: 0, data: new Float32Array(MAX_TRUNKS * TRUNK_ROW) };
}

/**
 * Water impulse rows the dynamics publish for Astra's wave pass, in her `water` packed-row layout:
 * x, z, radius (m), surface Y | vx, vz (m/s), signed displacement (m), kind. Kind 3 is fruit.
 */
export const WATER_ROW = 8;
export const WATER_KIND_FRUIT = 3;
