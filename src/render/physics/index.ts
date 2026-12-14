// Visual dynamics entry point (plan §2.4 C4-A). One `Dynamics` per renderer; `updateDynamics` runs once per frame
// inside the creature layer's update, after Astra's `begin` (lock §3 order), and is the only writer of the banks.
//
// Frame: previous ← current, epoch and cut handling, read the vine anchors and fruit releases once into reused
// buffers, advance the 120 Hz clock (at most 2 substeps, never scaled by the simulation rate), then either resolve
// everything at once (suppressed, above 180×) or step vines, rods and fruit. Slots placed or reset this frame end
// with previous = current.
import {
  type Banks, type DynamicsQueries, type GroundQueries, type TrunkCapsules,
  XPBD, beginBanks, createBanks, syncAllPrevious,
} from './banks';
import { type FruitState, createFruit, flushFruit, invalidateFruit, readFruit, spawnFruit, stepFruit } from './fruit';
import { type RodState, createRods, flushRodImpulses, resetRods, stepRods } from './rods';
import { type VineState, createVines, readVines, stepVines, syncVines } from './vines';
import {
  type SubstepClock, type XpbdCore, CLOCK, FADE_RATE, S, SUBSTEP, SUPPRESS_RATE, createClock, createCore, resetClock, restNodes, settleFresh, tickClock,
} from './xpbd';

export * from './banks';
export * from './xpbd';
export * from './vines';
export * from './rods';
export * from './fruit';
export * from './springs';
export * from './adapters';

export interface DynamicsFrame {
  /** Real frame time (s). */
  dt: number;
  /** Simulation speed multiplier; gates and fades, never scales time. */
  simRate: number;
  serial: number;
  /** Env window epoch. A change invalidates fruit tokens. */
  epoch: number;
  /** Camera cut or time jump: everything restarts at rest with previous = current. */
  cut: boolean;
}

export interface DynamicsEnv {
  ground: GroundQueries;
  queries: DynamicsQueries;
  trunks: TrunkCapsules;
}

export interface Dynamics {
  readonly banks: Banks;
  readonly core: XpbdCore;
  readonly clock: SubstepClock;
  readonly vines: VineState;
  readonly rods: RodState;
  readonly fruit: FruitState;
  /** Last epoch seen, −1 before the first update. */
  epoch: number;
  /** Substeps run by the last update. */
  substeps: number;
}

export function createDynamics(): Dynamics {
  const banks = createBanks();
  return { banks, core: createCore(banks), clock: createClock(), vines: createVines(), rods: createRods(), fruit: createFruit(), epoch: -1, substeps: 0 };
}

/** Runs one frame. Returns the substeps taken (0..2). */
export function updateDynamics(d: Dynamics, frame: DynamicsFrame, env: DynamicsEnv): number {
  const core = d.core;
  beginBanks(d.banks, frame.serial);
  d.fruit.waterCount = 0;
  if (frame.epoch !== d.epoch) { if (d.epoch !== -1) invalidateFruit(core, d.fruit); d.epoch = frame.epoch; }
  if (frame.cut) {
    invalidateFruit(core, d.fruit);
    resetClock(d.clock);
    d.rods.impulseCount = 0;
    resetRods(core, d.rods);
  }
  readVines(d.vines, env.queries);
  syncVines(core, d.vines, frame.cut, env.ground);
  readFruit(d.fruit, env.queries);

  d.clock.time[CLOCK.dt] = frame.dt; d.clock.time[CLOCK.rate] = frame.simRate;
  const n = tickClock(d.clock);
  d.substeps = n;
  if (d.clock.suppressed) {
    d.rods.impulseCount = 0;
    flushFruit(core, d.fruit, env.ground, env.queries);
    // Nothing stepped: chains carry no velocity into the return to a lower rate.
    restNodes(core, XPBD.vines.node0, XPBD.fruit.node0 - XPBD.vines.node0);
  } else {
    spawnFruit(core, d.fruit, env.queries);
    // impulseScale(simRate), written out so no double crosses a call.
    const t = (frame.simRate - FADE_RATE) / (SUPPRESS_RATE - FADE_RATE), u = t < 0 ? 0 : t > 1 ? 1 : t;
    core.scratch[S.gain] = 1 - u * u * (3 - 2 * u);
    for (let s = 0; s < n; s++) {
      if (s === 0) flushRodImpulses(core, d.rods);
      stepVines(core, d.vines, env.ground, env.trunks, SUBSTEP);
      stepRods(core, d.rods, env.ground, env.trunks, SUBSTEP);
      stepFruit(core, d.fruit, env.ground, env.trunks, env.queries, SUBSTEP);
    }
  }
  if (frame.cut) syncAllPrevious(d.banks);
  settleFresh(core);
  return n;
}
