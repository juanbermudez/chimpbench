import type { Chimp, World } from '../types';
import { digestaCaps, ledgerOf, massOf } from '../sim/energy';
import { daylightAt } from '../sim/environment';
import { dominates, maternalKin } from '../sim/hierarchy';
import { paramsOf } from '../sim/params';
import { index, ix } from '../sim/state';
import { SECTORS, sectorOf } from '../sim/territory';

// Physiological homeostatic drive-reduction reward (Keramati & Gutkin 2014).
// Reads strictly conserved internal states: energy reserves/gut, water deficit, sleep pressure, thermal load,
// injury, stress, social need (loneliness), affiliation, solitary vigilance, subordination tension, and
// male competitive arousal. Contains ZERO held-out wild targets.

export interface HomeostaticSnapshot {
  drive: number;
  energyDeficit: number;
  waterDeficit: number;
  sleepDebt: number;
  thermalDebt: number;
  injury: number;
  stressTerm: number;
  vigilanceDebt: number;
  dominanceTerm: number;
  fastBufDays: number;
  affil: number;
  alive: boolean;
  timeH: number;
  x: number;
  z: number;
}

/** Strictly local per-chimp tracker (zero troop-omniscient reads) shared by vec-env.ts and decision.ts. */
export interface LocalBioTracker {
  lastSawParousSwollenH: number;
  lastGuardOrConsortH: number;
  lastPatrolH: number;
  ownSectorVisitH: number[];
}

export function createLocalBioTracker(): LocalBioTracker {
  return {
    lastSawParousSwollenH: -1e9,
    lastGuardOrConsortH: -1e9,
    lastPatrolH: -1e9,
    ownSectorVisitH: new Array<number>(SECTORS).fill(0),
  };
}

export interface EnergyPhysicsReadout {
  relReserve: number;
  eDayEff: number;
  fastBufDays: number;
  cBuf: number;
  gutFill: number;
  gutDensity: number;
  cBulk: number;
  hindFill: number;
  cHind: number;
}

export interface ArousalReadout {
  arousalTension: number;
  oestrusLatch: boolean;
  recentMateRelief: boolean;
}

export interface MaternalSepReadout {
  matSep: number;
  guardSep: number;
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
  vigilance: number;
  subTension: number;
  arousal: number;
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
  vigilance: 0.55,
  subTension: 0.45,
  arousal: 0.35,
  alivePerHour: 0.02,
  deathPenalty: 5.0,
};

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Unified arboreal nest check (exempts infant night nursing inside mother's finished nest). */
export function isInArborealNest(world: World, c: Chimp): boolean {
  const x = ix(c);
  if (c.action === 'nest' && (x.phase >= 2 || x.v !== 0)) return true;
  if (c.action === 'nurse' && c.motherId > 0) {
    const mother = index(world).byId.get(c.motherId);
    if (mother && mother.alive && mother.action === 'nest' && ix(mother).phase >= 2) return true;
  }
  return false;
}

/** Conserved fast-glycemic buffer, foregut bulk density, and hindgut congestion physics (v12 §3.1A). */
export function computeEnergyPhysics(world: World, c: Chimp): EnergyPhysicsReadout {
  const P = paramsOf(world);
  const kg = Math.max(2, massOf(c, P));
  const eAvgFallback = P.ledgerRmrCoef / 24 * Math.pow(kg, P.ledgerRmrExp) * P.ledgerActRest * P.ledgerWildCostMult;
  if (P.energyLedger === 1) {
    const L = ledgerOf(c, P);
    const usable = Math.max(100, kg * P.ledgerReserveKcalPerKg);
    const relReserve = clamp(L.res / usable, -1.2, 1.0);
    const eAvg = (L.eAvg !== undefined && Number.isFinite(L.eAvg) && L.eAvg > 0) ? L.eAvg : eAvgFallback;
    const eDayEff = Math.max(300, 24 * eAvg);
    const fastBufDays = (L.res + L.gut) / eDayEff;
    const cBuf = Math.pow(Math.max(0, 1.25 - fastBufDays), 2);
    let gutFill = clamp(L.gut / Math.max(1, kg * 18), 0, 1);
    let gutDensity = 1.80;
    let hindFill = 0;
    if (P.ledgerDigesta === 1) {
      const [capF, capH] = digestaCaps(c, P);
      if (L.dm !== undefined && capF > 0) gutFill = clamp(L.dm / capF, 0, 1);
      if (L.dm !== undefined && L.dm > 1e-3) gutDensity = Math.max(0, L.gut / L.dm);
      if (L.hind !== undefined && capH > 0) hindFill = clamp(L.hind / capH, 0, 1);
    }
    const cBulk = Math.max(0, gutFill - 0.50) * Math.max(0, 1 - gutDensity / 1.25);
    const cHind = Math.max(0, hindFill - 0.70);
    return { relReserve, eDayEff, fastBufDays, cBuf, gutFill, gutDensity, cBulk, hindFill, cHind };
  }
  const relReserve = clamp(1 - c.hunger, -1.2, 1.0);
  const eDayEff = Math.max(300, 24 * eAvgFallback);
  const fastBufDays = relReserve;
  const cBuf = Math.pow(Math.max(0, 1.25 - fastBufDays), 2);
  const gutFill = clamp(1 - c.hunger, 0, 1);
  return { relReserve, eDayEff, fastBufDays, cBuf, gutFill, gutDensity: 1.80, cBulk: 0, hindFill: 0, cHind: 0 };
}

/** Update strictly local per-chimp trackers (oestrus latch, guard/consort/patrol timestamps, local octant visits). */
export function updateLocalTrackers(world: World, c: Chimp, tracker: LocalBioTracker): void {
  if (!c.alive) return;
  const P = paramsOf(world);
  const x = ix(c);
  const idx = index(world);
  const byId = idx.byId;

  if (c.sex === 'male' && c.age >= 10) {
    if (c.action === 'guard' || c.action === 'consort') tracker.lastGuardOrConsortH = world.time;
    if (c.action === 'patrol') tracker.lastPatrolH = world.time;
    if (!isInArborealNest(world, c) && x.seen.length > 0) {
      for (let i = 0; i < x.seen.length; i++) {
        const o = byId.get(x.seen[i]);
        if (!o || !o.alive || o.troopId !== c.troopId || o.sex !== 'female' || o.swelling < 0.75) continue;
        const isParous = o.age >= P.endoParousAgeY || ix(o).amenUntil > 0;
        if (!isParous || maternalKin(c, o)) continue;
        tracker.lastSawParousSwollenH = world.time;
        break;
      }
    }
  }

  if (c.sex === 'male' && c.age >= 13) {
    const troop = idx.troopById.get(c.troopId);
    if (troop && troop.radius > 0) {
      const dSelf = Math.hypot(c.position[0] - troop.center[0], c.position[2] - troop.center[2]);
      if (dSelf > 0.75 * troop.radius) {
        tracker.ownSectorVisitH[sectorOf(troop, c.position[0], c.position[2])] = world.time;
      }
      for (let i = 0; i < x.seen.length; i++) {
        const o = byId.get(x.seen[i]);
        if (!o || !o.alive || o.troopId !== c.troopId || o.action !== 'patrol') continue;
        const dPeer = Math.hypot(o.position[0] - troop.center[0], o.position[2] - troop.center[2]);
        const party = world.parties.find(p => p.id === o.partyId);
        if (dPeer > 0.75 * troop.radius || party?.patrolPhase === 'return') {
          const sec = dPeer > 0.25 * troop.radius
            ? sectorOf(troop, o.position[0], o.position[2])
            : sectorOf(troop, troop.center[0] - Math.sin(o.heading) * troop.radius, troop.center[2] - Math.cos(o.heading) * troop.radius);
          if (world.time > tracker.ownSectorVisitH[sec]) tracker.ownSectorVisitH[sec] = world.time;
        }
      }
    }
  }
}

/** Unacknowledged dominant male subordination tension (v12 §3.1A, split cleanly from arousal). */
export function computeSubTension(
  world: World,
  c: Chimp,
  isDay?: boolean,
  sleeping?: boolean,
): number {
  const P = paramsOf(world);
  const x = ix(c);
  const day = isDay ?? (daylightAt(world, world.time) >= 0.1);
  const slp = sleeping ?? isInArborealNest(world, c);
  let subTension = 0;
  if (day && !slp && x.seen.length > 0) {
    const idx = index(world);
    const byId = idx.byId;
    const troop = idx.troopById.get(c.troopId);
    for (let i = 0; i < x.seen.length; i++) {
      const o = byId.get(x.seen[i]);
      if (!o || !o.alive || o.troopId !== c.troopId || o.sex !== 'male' || o.age < 12) continue;
      if (!dominates(o, c)) continue;
      const d = Math.hypot(o.position[0] - c.position[0], o.position[2] - c.position[2]);
      if (d > 25) continue;
      const greetedRecently = x.greet[o.id] !== undefined && (world.time - x.greet[o.id]) < P.pantGruntRepeatH;
      if (greetedRecently) continue;
      const urgent = troop?.alphaId === o.id || o.action === 'display' || o.action === 'charge';
      subTension = Math.max(subTension, urgent ? 1.0 : 0.5);
    }
  }
  return subTension;
}

/**
 * Sticky 2-hour oestrusLatch male competitive arousal tension (v12 §3.1A / C2 fix).
 * Fixed pre-relief amplitude rawArousal + 2 h non-fleeable latch eliminates flee-from-female exploits.
 */
export function computeArousalTension(
  world: World,
  c: Chimp,
  tracker?: LocalBioTracker,
  isDay?: boolean,
  sleeping?: boolean,
): ArousalReadout {
  const P = paramsOf(world);
  const x = ix(c);
  const isRankedMale = c.sex === 'male' && c.age >= 10;
  if (!isRankedMale) return { arousalTension: 0, oestrusLatch: false, recentMateRelief: false };
  const day = isDay ?? (daylightAt(world, world.time) >= 0.1);
  const slp = sleeping ?? isInArborealNest(world, c);
  const rawArousal = day && !slp ? clamp(x.arousal ?? 0, 0, 1) : 0;
  const lastSwollen = tracker ? tracker.lastSawParousSwollenH : -1e9;
  const oestrusLatch = (world.time - lastSwollen) < 2.0;
  const wm = Math.max(2.0, P.mateIntervalH);
  const recentMateGuardConsort =
    (world.time - x.lastMate) < wm
    || (tracker !== undefined && (world.time - tracker.lastGuardOrConsortH) < wm)
    || c.action === 'mate'
    || c.action === 'guard'
    || c.action === 'consort'
    || x.consortId > 0;
  const recentDisplayWinPatrol =
    (world.time - x.lastAgg) < 2.0
    || (world.time - x.lastDisplay) < 2.0
    || (c.lastConflict?.won === true && (world.time - c.lastConflict.time) < 2.0)
    || (tracker !== undefined && (world.time - tracker.lastPatrolH) < 2.0)
    || c.action === 'patrol';
  const recentMateRelief = oestrusLatch ? recentMateGuardConsort : recentDisplayWinPatrol;
  const arousalTension = rawArousal > 0.15
    ? rawArousal * (oestrusLatch ? (recentMateGuardConsort ? 0.15 : 1.0) : (recentDisplayWinPatrol ? 0.20 : 1.0))
    : 0;
  return { arousalTension, oestrusLatch, recentMateRelief };
}

/** Swollen adult female proceptive tension (v12 §3.1A). */
export function computeProceptiveTension(
  world: World,
  c: Chimp,
  isDay?: boolean,
  sleeping?: boolean,
): number {
  if (c.sex !== 'female' || c.age < 10 || c.swelling < 0.75) return 0;
  const day = isDay ?? (daylightAt(world, world.time) >= 0.1);
  const slp = sleeping ?? isInArborealNest(world, c);
  if (!day || slp) return 0;
  const P = paramsOf(world);
  const x = ix(c);
  const wm = Math.max(2.0, P.mateIntervalH);
  const recentMate = (world.time - x.lastMate) < wm || c.action === 'mate';
  return clamp(c.swelling, 0, 1) * (recentMate ? 0.15 : 1.0);
}

/** Strictly individual local ungated adult-male border staleness (v12 §3.1A / C1 fix). */
export function computeBorderStaleness(
  world: World,
  c: Chimp,
  tracker?: LocalBioTracker,
): number {
  if (c.sex !== 'male' || c.age < 13 || !tracker) return 0;
  let maxStale = 0;
  for (let k = 0; k < SECTORS; k++) {
    const staleDays = Math.max(0, (world.time - (tracker.ownSectorVisitH[k] ?? 0)) / 24);
    const val = 1 - Math.exp(-staleDays / 7);
    if (val > maxStale) maxStale = val;
  }
  return maxStale;
}

/** Infant/juvenile maternal separation & lactating-mother guard separation (v12 §3.1A). */
export function computeMaternalSeparation(world: World, c: Chimp): MaternalSepReadout {
  const x = ix(c);
  const idx = index(world);
  const byId = idx.byId;
  let matSep = 0;
  if (!isInArborealNest(world, c)) {
    if (!x.weaned && c.motherId > 0) {
      const mother = byId.get(c.motherId);
      if (mother && mother.alive) {
        const d = Math.hypot(c.position[0] - mother.position[0], c.position[2] - mother.position[2]);
        matSep = Math.pow(clamp((d - 5) / 30, 0, 1), 2);
      }
    } else if (c.age < 7) {
      const carerId = x.caretaker > 0 ? x.caretaker : c.motherId;
      const carer = carerId > 0 ? byId.get(carerId) : undefined;
      if (carer && carer.alive) {
        const d = Math.hypot(c.position[0] - carer.position[0], c.position[2] - carer.position[2]);
        matSep = Math.pow(clamp((d - 15) / 30, 0, 1), 2);
      }
    }
  }
  let guardSep = 0;
  if (c.lactating) {
    for (const k of world.chimps) {
      if (!k.alive || k.motherId !== c.id || ix(k).weaned) continue;
      const d = Math.hypot(c.position[0] - k.position[0], c.position[2] - k.position[2]);
      const g = Math.pow(clamp((d - 12) / 35, 0, 1), 2);
      if (g > guardSep) guardSep = g;
    }
  }
  return { matSep, guardSep };
}

/** Live per-tick dominance tension (unacknowledged superior + adult male competitive arousal). */
export function computeDominanceTerm(
  world: World,
  c: Chimp,
  w: RewardWeights = DEFAULT_HOMEOSTATIC_WEIGHTS,
  isDay?: boolean,
  sleeping?: boolean,
): number {
  const x = ix(c);
  const day = isDay ?? (daylightAt(world, world.time) >= 0.1);
  const slp = sleeping ?? (c.action === 'nest' && (x.phase >= 2 || x.v !== 0));
  const subTension = computeSubTension(world, c, day, slp);
  const isRankedMale = c.sex === 'male' && c.age >= 10;
  const rawArousal = isRankedMale && day && !slp ? clamp(x.arousal ?? 0, 0, 1) : 0;
  const recentDisplayOrWin = (world.time - x.lastAgg) < 2.0 || (c.lastConflict?.won === true && (world.time - c.lastConflict.time) < 2.0);
  const arousalTension = rawArousal > 0.15 ? rawArousal * (recentDisplayOrWin ? 0.2 : 1.0) : 0;
  return w.subTension * subTension + w.arousal * arousalTension;
}

/** Compute a chimp's instantaneous physiological drive distance D(c) >= 0 from conserved body state. */
export function snapshotHomeostasis(world: World, c: Chimp, w: RewardWeights = DEFAULT_HOMEOSTATIC_WEIGHTS): HomeostaticSnapshot {
  const P = paramsOf(world);
  const x = ix(c);
  const enPhys = computeEnergyPhysics(world, c);

  // Energy deficit: reserve shortfall below set point + acute hunger only past mild satiation threshold (0.35)
  let energyDeficit = Math.max(0, clamp(c.hunger, 0, 1) - 0.35);
  if (P.energyLedger === 1) {
    energyDeficit = Math.max(0, -enPhys.relReserve) + 0.18 * Math.max(0, clamp(c.hunger, 0, 1) - 0.35);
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

  // v5 Biological Signal 1: Solitary vigilance load during waking daylight (Hamilton's selfish herd / primate safety).
  // Alone (visibleOwn = 0) carries full vigilance load (1.0); joining companions buffers it smoothly (exp(-n / 2.5)).
  const isDay = daylightAt(world, world.time) >= 0.1;
  const sleeping = c.action === 'nest' && (x.phase >= 2 || x.v !== 0);
  const vigilanceDebt = isDay && !sleeping ? Math.exp(-Math.max(0, x.visibleOwn) / 2.5) : 0;

  const dominanceTerm = computeDominanceTerm(world, c, w, isDay, sleeping);

  const drive =
    w.energy * energyDeficit
    + w.water * waterDeficit
    + w.sleep * sleepDebt
    + w.thermal * thermalDebt
    + w.injury * injury
    + stressTerm
    + w.vigilance * vigilanceDebt
    + dominanceTerm;

  return {
    drive,
    energyDeficit,
    waterDeficit,
    sleepDebt,
    thermalDebt,
    injury,
    stressTerm,
    vigilanceDebt,
    dominanceTerm,
    fastBufDays: enPhys.fastBufDays,
    affil,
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
