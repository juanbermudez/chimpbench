import type { Chimp, World } from '../types';
import { ledgerOf, massOf } from '../sim/energy';
import { paramsOf } from '../sim/params';
import { ix } from '../sim/state';

// Physiological homeostatic drive-reduction reward (Keramati & Gutkin 2014).
// Reads strictly conserved internal states: energy reserves/gut, water deficit, sleep pressure, thermal load,
// injury, stress, social need, and affiliation. Contains ZERO held-out wild targets.

export interface HomeostaticSnapshot {
  drive: number;
  energyDeficit: number;
  waterDeficit: number;
  sleepDebt: number;
  thermalDebt: number;
  injury: number;
  stressTerm: number;
  alive: boolean;
  timeH: number;
  x: number;
  z: number;
}

export interface RewardWeights {
  energy: number;
  water: number;
  sleep: number;
  thermal: number;
  injury: number;
  stress: number;
  social: number;
  affiliation: number;
  alivePerHour: number;
  deathPenalty: number;
}

export const DEFAULT_HOMEOSTATIC_WEIGHTS: RewardWeights = {
  energy: 1.6,
  water: 1.2,
  sleep: 1.2,
  thermal: 1.2,
  injury: 2.5,
  stress: 0.8,
  social: 1.4,
  affiliation: 0.9,
  alivePerHour: 0.02,
  deathPenalty: 5.0,
};

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Compute a chimp's instantaneous physiological drive distance D(c) >= 0 from conserved body state. */
export function snapshotHomeostasis(world: World, c: Chimp, w: RewardWeights = DEFAULT_HOMEOSTATIC_WEIGHTS): HomeostaticSnapshot {
  const P = paramsOf(world);
  const x = ix(c);

  // Energy deficit: reserve shortfall below set point + acute hunger only past mild satiation threshold (0.35)
  let energyDeficit = Math.max(0, clamp(c.hunger, 0, 1) - 0.35);
  if (P.energyLedger === 1) {
    const L = ledgerOf(c, P);
    const kg = Math.max(2, massOf(c, P));
    const usable = Math.max(100, kg * P.ledgerReserveKcalPerKg);
    const relRes = clamp(L.res / usable, -1.2, 1.0);
    energyDeficit = Math.max(0, -relRes) + 0.18 * Math.max(0, clamp(c.hunger, 0, 1) - 0.35);
  }

  // Water deficit: % body mass lost (0 at euhydration, ~1 at 3% deficit)
  let waterDeficit = clamp(c.thirst, 0, 1);
  if (P.waterLedger === 1 && x.wat) {
    const kg = Math.max(2, massOf(c, P));
    const pct = Math.max(0, x.wat.def / (kg * 10));
    waterDeficit = clamp(pct / 3.0, 0, 2.0);
  }

  // Sleep debt: smooth pressure above comfortable alert baseline (0.30) + steeper evening buildup
  const slp = x.slp ?? (1 - c.energy);
  const sleepExcess = Math.max(0, (slp - 0.30) / 0.70);
  const sleepDebt = 0.4 * sleepExcess + 0.6 * sleepExcess * sleepExcess;

  // Thermal discomfort: activates gently in midday heat (|heat| > 0.15) to motivate shaded rest/siesta
  const heatExcess = Math.max(0, Math.abs(x.heat ?? 0) - 0.15);
  const thermalDebt = 0.5 * heatExcess + 0.5 * heatExcess * heatExcess;

  const injury = clamp(c.injury, 0, 1);
  const stress = clamp(c.stress, 0, 1);
  // In the simulator (life.ts, urgency.ts, execution.ts), c.social is a fulfillment tank (1 = fulfilled, 0 = lonely;
  // loneliness L = 1 - c.social). Grooming raises c.social, lowering loneliness and yielding positive drive relief.
  const loneliness = 1 - clamp(c.social, 0, 1);
  const socialExcess = Math.max(0, loneliness - 0.15);
  const affil = clamp(x.affil ?? 0, 0, 1);
  const stressTerm = w.stress * stress + w.social * socialExcess - w.affiliation * affil;

  const drive =
    w.energy * energyDeficit
    + w.water * waterDeficit
    + w.sleep * sleepDebt
    + w.thermal * thermalDebt
    + w.injury * injury
    + stressTerm;

  return {
    drive,
    energyDeficit,
    waterDeficit,
    sleepDebt,
    thermalDebt,
    injury,
    stressTerm,
    alive: c.alive,
    timeH: world.time,
    x: c.position[0],
    z: c.position[2],
  };
}

/**
 * Per-bout Keramati & Gutkin drive-reduction reward between consecutive decisions of the same chimp:
 *   r_t = (D(s_{t-1}) - D(s_t)) + alivePerHour * dt_h   (or -deathPenalty on death)
 */
export function computeHomeostaticReward(
  prev: HomeostaticSnapshot,
  curr: HomeostaticSnapshot,
  w: RewardWeights = DEFAULT_HOMEOSTATIC_WEIGHTS,
): number {
  if (!curr.alive) return -w.deathPenalty;
  const dtH = Math.max(0, curr.timeH - prev.timeH);
  const deltaDrive = prev.drive - curr.drive;
  const raw = deltaDrive + w.alivePerHour * dtH;
  return clamp(Number.isFinite(raw) ? raw : 0, -5, 5);
}
