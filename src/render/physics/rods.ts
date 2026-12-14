// Display and dragged branch rods: 16 slots × 5 nodes (plan §2.4).
//
// Node 0 is the base and is kinematic: a display branch is pinned to its wood and clamped to its growth direction
// (bend stiffness acts at the base too); a dragged branch is pinned to the hand and pivots freely. The other four
// nodes are free, tapered toward the tip, with inextensible links and SI bend stiffness (α = L / EI per joint).
// Impulses from display shakes and drags queue during a frame and are applied on its first substep, scaled by the
// simulation-rate fade (GD-4). A frame with no substep keeps them; suppression clears them.
import { type GroundQueries, type TrunkCapsules, NODE_STRIDE, XPBD, clearSlot } from './banks';
import { S, type XpbdCore, finishChain, markFresh, predictChain, queryGround, restNodes, solveChain } from './xpbd';

const N = XPBD.rods.nodes, LINKS = N - 1, SLOTS = XPBD.rods.slots;

/** Green branch wood, SI. */
export const ROD = {
  density: 650, // kg/m³
  youngs: 4e9, // Pa
  damping: 1.2, // 1/s
  friction: 0.6,
  /** Tip radius as a fraction of the base radius. */
  taper: 0.5,
  maxImpulses: 32,
} as const;

/** Floats per queued impulse: rod, node, jx, jy, jz (N·s). */
const IMPULSE_ROW = 5;
/** Floats per rod spec: base x, y, z, direction x, y, z, length, radius, Young's modulus, clamped. */
const SPEC_ROW = 10;

export interface RodState {
  readonly spec: Float32Array;
  readonly impulses: Float32Array;
  impulseCount: number;
  /** Impulses refused because the queue was full, since creation. */
  impulseDropped: number;
}

export function createRods(): RodState {
  return { spec: new Float32Array(SLOTS * SPEC_ROW), impulses: new Float32Array(ROD.maxImpulses * IMPULSE_ROW), impulseCount: 0, impulseDropped: 0 };
}

export const rodSlot = (i: number) => XPBD.rods.slot0 + i;
export const rodNode0 = (i: number) => XPBD.rods.node0 + i * N;

function placeRod(core: XpbdCore, state: RodState, i: number): void {
  const s = state.spec, o = i * SPEC_ROW, slot = rodSlot(i), node0 = rodNode0(i), p = core.banks.current;
  const bx = s[o], by = s[o + 1], bz = s[o + 2], dx = s[o + 3], dy = s[o + 4], dz = s[o + 5], len = s[o + 6], r = s[o + 7];
  const link = len / LINKS;
  for (let k = 0; k < N; k++) {
    const q = (node0 + k) * NODE_STRIDE, t = k * link;
    p[q] = bx + dx * t; p[q + 1] = by + dy * t; p[q + 2] = bz + dz * t; p[q + 3] = r * (1 - (1 - ROD.taper) * k / LINKS);
  }
  // Lumped masses: each segment's mass split between its two nodes.
  for (let k = 0; k < N; k++) core.invMass[node0 + k] = 0;
  let mPrev = 0;
  for (let k = 0; k < N; k++) {
    let m = mPrev;
    if (k < LINKS) {
      const rm = 0.5 * (p[(node0 + k) * NODE_STRIDE + 3] + p[(node0 + k + 1) * NODE_STRIDE + 3]);
      const seg = ROD.density * Math.PI * rm * rm * link;
      m += 0.5 * seg; mPrev = 0.5 * seg;
    }
    core.invMass[node0 + k] = k === 0 ? 0 : 1 / m;
  }
  const rMid = r * (1 + ROD.taper) * 0.5;
  core.link[slot] = link;
  core.distAlpha[slot] = 0;
  core.bendAlpha[slot] = link / (s[o + 8] * Math.PI * rMid * rMid * rMid * rMid * 0.25); // L / EI, solid round section
  core.damping[slot] = ROD.damping;
  core.friction[slot] = ROD.friction;
  core.clamped[slot] = s[o + 9] > 0 ? 1 : 0;
  core.baseDir[slot * 3] = dx; core.baseDir[slot * 3 + 1] = dy; core.baseDir[slot * 3 + 2] = dz;
  core.banks.active[slot] = 1;
  restNodes(core, node0, N);
  markFresh(core, slot);
}

/**
 * Starts rod i at rest: base (m), growth direction (normalized here), length and base radius (m). `clamped` holds
 * the base direction (a branch on its wood); false lets it pivot (a dragged branch held at the base).
 */
export function setRod(core: XpbdCore, state: RodState, i: number, bx: number, by: number, bz: number, dx: number, dy: number, dz: number,
  length: number, radius: number, clamped = true, youngs: number = ROD.youngs): void {
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1, s = state.spec, o = i * SPEC_ROW;
  s[o] = bx; s[o + 1] = by; s[o + 2] = bz; s[o + 3] = dx / d; s[o + 4] = dy / d; s[o + 5] = dz / d;
  s[o + 6] = length > 0 ? length : 0.01; s[o + 7] = radius > 0 ? radius : 0.005; s[o + 8] = youngs > 0 ? youngs : ROD.youngs; s[o + 9] = clamped ? 1 : 0;
  placeRod(core, state, i);
}

/** Moves the kinematic base (the hand or the bough it grows from). A zero direction keeps the current one. */
export function moveRodBase(core: XpbdCore, state: RodState, i: number, bx: number, by: number, bz: number, dx = 0, dy = 0, dz = 0): void {
  const s = state.spec, o = i * SPEC_ROW, slot = rodSlot(i);
  s[o] = bx; s[o + 1] = by; s[o + 2] = bz;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (d > 1e-9) {
    s[o + 3] = dx / d; s[o + 4] = dy / d; s[o + 5] = dz / d;
    core.baseDir[slot * 3] = s[o + 3]; core.baseDir[slot * 3 + 1] = s[o + 4]; core.baseDir[slot * 3 + 2] = s[o + 5];
  }
}

export function clearRod(core: XpbdCore, i: number): void {
  const slot = rodSlot(i), node0 = rodNode0(i);
  clearSlot(core.banks, slot);
  restNodes(core, node0, N);
  for (let k = 0; k < N; k++) core.invMass[node0 + k] = 0;
}

/** Re-places every live rod at rest from its spec (cut). */
export function resetRods(core: XpbdCore, state: RodState): void {
  for (let i = 0; i < SLOTS; i++) if (core.banks.active[rodSlot(i)]) placeRod(core, state, i);
}

function rejectFull(state: RodState, jx: number, jy: number, jz: number): false {
  const s = Math.fround(jx) + Math.fround(jy) + Math.fround(jz);
  if (s - s === 0) state.impulseDropped++;
  return false;
}

function rejectFullAt(state: RodState, j: Float32Array | Float64Array, offset: number): false {
  if (offset + 3 <= j.length) {
    const s = Math.fround(j[offset]) + Math.fround(j[offset + 1]) + Math.fround(j[offset + 2]);
    if (s - s === 0) state.impulseDropped++;
  }
  return false;
}

/** Queues an impulse (N·s) on a rod node from a display shake or a drag. False when invalid or full. */
export function rodImpulse(state: RodState, i: number, node: number, jx: number, jy: number, jz: number): boolean {
  if (i !== (i & 15) || node !== (node >>> 0)) return false;
  const n = state.impulseCount;
  if (n >= 32) return rejectFull(state, jx, jy, jz);
  const im = state.impulses, o = n * 5;
  im[o] = i; im[o + 1] = node > 4 ? 4 : node;
  im[o + 2] = jx; im[o + 3] = jy; im[o + 4] = jz;
  const s = im[o + 2] + im[o + 3] + im[o + 4];
  if (s - s !== 0) return false;
  state.impulseCount = n + 1;
  return true;
}

/** Zero-boxing variant of `rodImpulse`: reads `(jx, jy, jz)` from `j[offset..offset+2]`. */
export function rodImpulseAt(state: RodState, i: number, node: number, j: Float32Array | Float64Array, offset: number): boolean {
  if (i !== (i & 15) || node !== (node >>> 0) || offset !== (offset >>> 0)) return false;
  const n = state.impulseCount;
  if (n >= 32) return rejectFullAt(state, j, offset);
  const im = state.impulses, o = n * 5 + 2;
  im[o - 2] = i; im[o - 1] = node > 4 ? 4 : node;
  let s = 0;
  for (let k = 0; k < 3; k++) { im[o + k] = j[offset + k]; s += im[o + k]; }
  if (s - s !== 0) return false;
  state.impulseCount = n + 1;
  return true;
}

/** Applies and clears the queue with the simulation-rate gain in `core.scratch[S.gain]`. */
export function flushRodImpulses(core: XpbdCore, state: RodState): void {
  const im = state.impulses, gain = core.scratch[S.gain];
  if (gain > 0) {
    for (let k = 0; k < state.impulseCount; k++) {
      const o = k * IMPULSE_ROW, rawI = im[o], rawN = im[o + 1];
      if ((rawI | 0) !== rawI || rawI < 0 || rawI >= SLOTS) continue;
      if ((rawN | 0) !== rawN || rawN < 0 || rawN >= N) continue;
      const i = rawI | 0, ni = rawN | 0;
      if (!core.banks.active[rodSlot(i)]) continue;
      const jx = im[o + 2], jy = im[o + 3], jz = im[o + 4];
      if (jx - jx !== 0 || jy - jy !== 0 || jz - jz !== 0) continue;
      const node = rodNode0(i) + ni, w = core.invMass[node] * gain, v = node * 3;
      if (w <= 0) continue;
      core.vel[v] += jx * w; core.vel[v + 1] += jy * w; core.vel[v + 2] += jz * w;
    }
  }
  state.impulseCount = 0;
}

/** One substep of every live rod. */
export function stepRods(core: XpbdCore, state: RodState, ground: GroundQueries, trunks: TrunkCapsules, h: number): void {
  const p = core.banks.current, s = state.spec;
  for (let i = 0; i < SLOTS; i++) {
    const slot = rodSlot(i);
    if (!core.banks.active[slot]) continue;
    const node0 = rodNode0(i), q = node0 * NODE_STRIDE, o = i * SPEC_ROW;
    p[q] = s[o]; p[q + 1] = s[o + 1]; p[q + 2] = s[o + 2];
    predictChain(core, slot, node0, N, h);
    queryGround(core, ground, node0, N);
    solveChain(core, trunks, slot, node0, N, h);
    finishChain(core, slot, node0, N, h);
  }
}

/** Largest relative link length error over the live rods. */
export function rodStretch(core: XpbdCore): number {
  const p = core.banks.current;
  let worst = 0;
  for (let i = 0; i < SLOTS; i++) {
    const slot = rodSlot(i);
    if (!core.banks.active[slot]) continue;
    const node0 = rodNode0(i), L = core.link[slot];
    for (let k = 0; k < LINKS; k++) {
      const a = (node0 + k) * NODE_STRIDE, c = a + NODE_STRIDE;
      const dx = p[c] - p[a], dy = p[c + 1] - p[a + 1], dz = p[c + 2] - p[a + 2];
      const err = Math.abs(Math.sqrt(dx * dx + dy * dy + dz * dz) - L) / L;
      if (err > worst) worst = err;
    }
  }
  return worst;
}
