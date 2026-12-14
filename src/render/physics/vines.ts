// Near vines (lock §3 Vines): 32 slots × 8 nodes, 7 equal links, both ends pinned to Astra's authored endpoints.
//
// Astra owns the slot assignment: `ids[i]` is the vine in slot i, −1 when free, and slot i is bank nodes 8i..8i+7.
// A vine keeps its slot across a continuous recenter. If its id shows up in a different slot anyway, its state moves
// with it, so the swing never restarts. A slot that takes a new id is placed fresh with previous = current.
// `restLength` is the vine's whole authored arc length; the seven links share it equally.
import {
  type DynamicsQueries, type GroundQueries, type TrunkCapsules, type VineAnchors,
  NODE_STRIDE, VINE_ROW, XPBD, clearSlot, createTrunkCapsules, createVineAnchors,
} from './banks';
import { S, SUBSTEP, type XpbdCore, finishChain, markFresh, predictChain, queryContactSurface, queryGround, restNodes, solveChain } from './xpbd';

const N = XPBD.vines.nodes, LINKS = N - 1, SLOTS = XPBD.vines.slots;

/**
 * Liana material, SI. The modulus is an effective one for a fibrous, twisted stem: a solid-wood value would give a
 * bending length (EI / ρAg)^⅓ near a metre, longer than a link, and the vine would spring straight instead of
 * hanging. At 5 MPa a 12 mm liana bends over about 0.17 m and hangs like the rope it looks like.
 */
export const VINE = {
  density: 700, // kg/m³
  youngs: 5e6, // Pa
  damping: 0.35, // 1/s
  friction: 0.5,
  minRadius: 0.004, // m
} as const;

export interface VineState {
  /** Reused buffer filled by `DynamicsQueries.vineAnchors` once per update. */
  readonly anchors: VineAnchors;
  /** Id held by each slot after the last sync, −1 free. */
  readonly slotId: Int32Array;
  readonly priorId: Int32Array;
  readonly scratchPos: Float32Array;
  readonly scratchPrev: Float32Array;
  readonly scratchVel: Float32Array;
  /** Slots holding a vine after the last sync. */
  occupied: number;
  /** Slots placed fresh (new id or reuse) since creation. */
  placed: number;
  /** Vines whose state followed their id to another slot since creation. */
  migrated: number;
}

export function createVines(): VineState {
  const slotId = new Int32Array(SLOTS), priorId = new Int32Array(SLOTS);
  slotId.fill(-1); priorId.fill(-1);
  return {
    anchors: createVineAnchors(), slotId, priorId,
    scratchPos: new Float32Array(SLOTS * N * NODE_STRIDE),
    scratchPrev: new Float32Array(SLOTS * N * NODE_STRIDE),
    scratchVel: new Float32Array(SLOTS * N * 3),
    occupied: 0, placed: 0, migrated: 0,
  };
}

/** Reads the anchors from the env into the reused buffer. */
export function readVines(state: VineState, queries: DynamicsQueries): void { queries.vineAnchors(state.anchors); }

// Positions-only passes that settle a freshly placed vine onto its links and out of the ground before it goes live,
// so placement error never turns into velocity on the first substep.
const RELAX_PASSES = 4;
const NO_TRUNKS = createTrunkCapsules();

/**
 * Places the vine of anchor row `e[o..]` at rest: a parabolic sag below the chord whose 7-link polyline matches the
 * arc length (scratch S.arc), lifted above `solidY`, then relaxed onto its constraints. Expects the slot's material
 * and pins to be set and the radius in scratch S.r.
 */
function placeVine(core: XpbdCore, ground: GroundQueries | null, slot: number, node0: number, e: Float32Array, o: number): void {
  const ax = e[o], ay = e[o + 1], az = e[o + 2], bx = e[o + 4], by = e[o + 5], bz = e[o + 6];
  const arc = core.scratch[S.arc], r = core.scratch[S.r];
  let lo = 0, hi = arc, s = 0;
  for (let it = 0; it <= 48; it++) {
    // it 0 measures the straight chord; a taut vine keeps s = 0.
    const trial = it === 0 ? 0 : 0.5 * (lo + hi);
    let len = 0, px = ax, py = ay, pz = az;
    for (let k = 1; k <= LINKS; k++) {
      const t = k / LINKS, x = ax + (bx - ax) * t, z = az + (bz - az) * t, y = ay + (by - ay) * t - 4 * trial * t * (1 - t);
      const dx = x - px, dy = y - py, dz = z - pz;
      len += Math.sqrt(dx * dx + dy * dy + dz * dz);
      px = x; py = y; pz = z;
    }
    if (it === 0) { if (len >= arc) break; continue; }
    s = trial;
    if (len < arc) lo = trial; else hi = trial;
  }
  const p = core.banks.current, sc = core.scratch;
  for (let k = 0; k < N; k++) {
    const t = k / LINKS, q = (node0 + k) * NODE_STRIDE;
    p[q] = ax + (bx - ax) * t; p[q + 1] = ay + (by - ay) * t - 4 * s * t * (1 - t); p[q + 2] = az + (bz - az) * t; p[q + 3] = r;
    if (ground && k > 0 && k < LINKS) {
      sc[S.qx] = p[q]; sc[S.qz] = p[q + 2];
      if (queryContactSurface(core, ground)) {
        const sy = core.surface.solidY, nx = core.surface.nx, ny = core.surface.ny, nz = core.surface.nz;
        const n2 = nx * nx + ny * ny + nz * nz;
        if (sy >= -3.4028234663852886e38 && sy <= 3.4028234663852886e38 && n2 > 1e-12 && n2 <= 1e38 && ny > 0) {
          const floor = sy + r;
          if (p[q + 1] < floor) p[q + 1] = floor;
        }
      }
    }
  }
  restNodes(core, node0, N);
  if (ground) queryGround(core, ground, node0, N);
  for (let pass = 0; pass < RELAX_PASSES; pass++) {
    for (let k = node0 * 2; k < (node0 + N) * 2; k++) core.lambda[k] = 0;
    solveChain(core, NO_TRUNKS, slot, node0, N, SUBSTEP);
  }
  restNodes(core, node0, N);
}

/**
 * Applies the anchors to the bank: frees vacated slots, moves state with an id that changed slot, places new ids
 * fresh, and re-pins every live vine's ends. `force` re-places every vine (cut). `ground` lifts new vines out of it.
 */
export function syncVines(core: XpbdCore, state: VineState, force = false, ground: GroundQueries | null = null): void {
  const b = core.banks, a = state.anchors, e = a.ends;
  const v0 = XPBD.vines.node0 * NODE_STRIDE, vEnd = (XPBD.vines.node0 + SLOTS * N) * NODE_STRIDE;
  for (let s = 0; s < SLOTS; s++) state.priorId[s] = state.slotId[s];
  for (let k = v0; k < vEnd; k++) { state.scratchPos[k - v0] = b.current[k]; state.scratchPrev[k - v0] = b.previous[k]; }
  for (let k = 0; k < SLOTS * N * 3; k++) state.scratchVel[k] = core.vel[XPBD.vines.node0 * 3 + k];
  let occupied = 0;
  for (let s = 0; s < SLOTS; s++) {
    const slot = XPBD.vines.slot0 + s, node0 = XPBD.vines.node0 + s * N, o = s * VINE_ROW;
    const id = a.ids[s];
    const ax = e[o], ay = e[o + 1], az = e[o + 2], bx = e[o + 4], by = e[o + 5], bz = e[o + 6];
    const ok = id >= 0 && ax - ax === 0 && ay - ay === 0 && az - az === 0 && bx - bx === 0 && by - by === 0 && bz - bz === 0;
    if (!ok) {
      if (state.slotId[s] >= 0 || b.active[slot]) { clearSlot(b, slot); restNodes(core, node0, N); for (let k = 0; k < N; k++) core.invMass[node0 + k] = 0; }
      state.slotId[s] = -1;
      continue;
    }
    occupied++;
    const er = e[o + 3], r = er - er === 0 ? Math.max(er, VINE.minRadius) : VINE.minRadius;
    const cx = bx - ax, cy = by - ay, cz = bz - az, chord = Math.sqrt(cx * cx + cy * cy + cz * cz);
    const ea = e[o + 7], arc = ea - ea === 0 && ea > 0 ? ea : chord;
    // Material and pins, refreshed every frame from the authored row.
    const link = arc / LINKS, m = VINE.density * Math.PI * r * r * link;
    core.link[slot] = link;
    core.distAlpha[slot] = 0;
    core.bendAlpha[slot] = link / (VINE.youngs * Math.PI * r * r * r * r * 0.25); // L / EI, solid round section
    core.damping[slot] = VINE.damping;
    core.friction[slot] = VINE.friction;
    core.clamped[slot] = 0;
    for (let k = 0; k < N; k++) core.invMass[node0 + k] = k === 0 || k === LINKS ? 0 : 1 / m;
    if (force || id !== state.priorId[s]) {
      let from = -1;
      if (!force) for (let t = 0; t < SLOTS; t++) if (t !== s && state.priorId[t] === id) { from = t; break; }
      if (from >= 0) {
        const src = from * N * NODE_STRIDE, dst = node0 * NODE_STRIDE;
        for (let k = 0; k < N * NODE_STRIDE; k++) { b.current[dst + k] = state.scratchPos[src + k]; b.previous[dst + k] = state.scratchPrev[src + k]; }
        for (let k = 0; k < N * 3; k++) core.vel[node0 * 3 + k] = state.scratchVel[from * N * 3 + k];
        state.migrated++;
      } else {
        core.scratch[S.r] = r; core.scratch[S.arc] = arc;
        placeVine(core, ground, slot, node0, e, o);
        markFresh(core, slot);
        state.placed++;
      }
    }
    state.slotId[s] = id;
    b.active[slot] = 1;
    const p = b.current;
    for (let k = 0; k < N; k++) p[(node0 + k) * NODE_STRIDE + 3] = r;
    const q0 = node0 * NODE_STRIDE, q7 = (node0 + LINKS) * NODE_STRIDE;
    p[q0] = ax; p[q0 + 1] = ay; p[q0 + 2] = az;
    p[q7] = bx; p[q7 + 1] = by; p[q7 + 2] = bz;
  }
  state.occupied = occupied;
}

/** One substep of every live vine. */
export function stepVines(core: XpbdCore, state: VineState, ground: GroundQueries, trunks: TrunkCapsules, h: number): void {
  for (let s = 0; s < SLOTS; s++) {
    if (state.slotId[s] < 0) continue;
    const slot = XPBD.vines.slot0 + s, node0 = XPBD.vines.node0 + s * N;
    predictChain(core, slot, node0, N, h);
    queryGround(core, ground, node0, N);
    solveChain(core, trunks, slot, node0, N, h);
    finishChain(core, slot, node0, N, h);
  }
}

/** Largest relative link length error over the live vines, for the inextensibility gate. */
export function vineStretch(core: XpbdCore, state: VineState): number {
  const p = core.banks.current;
  let worst = 0;
  for (let s = 0; s < SLOTS; s++) {
    if (state.slotId[s] < 0) continue;
    const slot = XPBD.vines.slot0 + s, node0 = XPBD.vines.node0 + s * N, L = core.link[slot];
    for (let k = 0; k < LINKS; k++) {
      const a = (node0 + k) * NODE_STRIDE, c = a + NODE_STRIDE;
      const dx = p[c] - p[a], dy = p[c + 1] - p[a + 1], dz = p[c + 2] - p[a + 2];
      const err = Math.abs(Math.sqrt(dx * dx + dy * dy + dz * dz) - L) / L;
      if (err > worst) worst = err;
    }
  }
  return worst;
}
