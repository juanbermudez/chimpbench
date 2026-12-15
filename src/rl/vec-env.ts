import workingBase from '../../data/presets/M6-W50.json';
import type { Action, Candidate, Chimp, World } from '../types';
import type { KernelRequest } from '../kernel/types';
import { buildPacketV2, PACKET_V2_MAX_TOKENS, type EndorDecisionPacket } from '../kernel/packet-v2';
import { createWorld, tickWorld } from '../simulation';
import { rulesChoice } from '../sim/candidates';
import { setModelControl } from '../sim/control';
import { applyDecision, applyRolloutRules, resolveByRules } from '../sim/decide';
import { buildLegalRequest, legalTargetRequest } from '../sim/legal';
import { deficitDrive, energyNeed, ledgerOf, massOf } from '../sim/energy';
import { optionKind, same } from '../sim/menu';
import { paramsOf } from '../sim/params';
import { isTreeId, ix, TICK_HOURS } from '../sim/state';
import {
  computeArousalTension,
  computeBorderStaleness,
  computeDominanceTerm,
  computeEnergyPhysics,
  computeHomeostaticReward,
  computeMaternalSeparation,
  computeProceptiveTension,
  computeSubTension,
  createLocalBioTracker,
  DEFAULT_HOMEOSTATIC_WEIGHTS,
  isInArborealNest,
  snapshotHomeostasis,
  updateLocalTrackers,
  type HomeostaticSnapshot,
  type LocalBioTracker,
  type RewardWeights,
} from './reward';
import { buildBioMeta, buildTerminalBioMeta, type BioDecisionMeta, type BoutIntegralMeta } from './bio-meta';
import { TelemetryV12Accumulator, type WorldTelemetryV12 } from './telemetry-v12';
import { observeTensor, type TensorObservation } from './tensor';

// Vectorized multi-world rollout engine for ChimpBench v2.
// Steps N parallel worlds inside one Node process with zero virtual field observers during training rollouts,
// batching all waiting Stage-1 / Stage-2 decisions into fat batches (64–512 items) for Micro-MLP or Endor run.predict().

export const TICKS_PER_DAY = Math.round(24 / TICK_HOURS); // 5760

export interface VecEnvConfig {
  noEndocrine?: boolean;
  noMemory?: boolean;
  periodicPollingTicks?: number;
  rulesPolicy?: boolean;
  /** Seeds for the N parallel worlds (length determines N). */
  seeds: number[];
  /** Rules burn-in days before handing adults to the learned policy (default 1). */
  burnInDays?: number;
  /** Rollout horizon in simulated days after burn-in (default 3). */
  horizonDays?: number;
  /** Minimum age (years) for model-controlled chimps (default 8). */
  minAge?: number;
  /** Max decisions returned per collectBatch() flush (default 256). */
  maxBatchSize?: number;
  /** Max ticks to advance a world in one collectBatch() sweep before flushing (default 64). */
  maxTicksPerSweep?: number;
  /** Optional extra ticks to accumulate concurrent waiting chimps per world before flushing a fat batch (default 0). */
  batchWindowTicks?: number;
  /** Include numeric tensor observations (default true). */
  includeTensor?: boolean;
  /** Include canonical <= 256-token v2 Endor packets (default false for fast MLP runs). */
  includePacket?: boolean;
  /** Opt-in ChimpBench v8: attach score-blind biological deltas & entity metadata for Ladybug world-model graphs. */
  includeBioMeta?: boolean;
  /** Opt-in ChimpBench v12: permutation-invariant Stage-1 disambiguation, infant/juv mother pin, and grmBy <= 4h. */
  v12Disambiguate?: boolean;
  /** Opt-in ChimpBench v12: reserved base packet token budget before Ladybug memory injection (default 256; v12 uses 216). */
  baseMaxTokens?: number;
  /** Opt-in ChimpBench v12: read-only 6-domain Tier-C ecological telemetry attached to getStats(). */
  includeTelemetryV12?: boolean;
  /** Apply dusk/night phase menu gating (default false in v2 so chimps learn night nesting from light + sleep pressure). */
  phaseMenu?: boolean;
  /** ChimpBench v3 single-stage flat concrete menu (eliminates blind Stage-1 + Stage-2 round-trips). */
  flatMenu?: boolean;
  /** Opt-in DAgger imitation ceiling only: attach rulesChoice index to pending items (default false; NEVER used in RL). */
  includeRulesAction?: boolean;
  /** Optional custom homeostatic reward weights. */
  rewardWeights?: RewardWeights;
  /** Optional extra parameter overrides merged onto M6-W50. */
  paramOverrides?: Record<string, number>;
}

export interface PendingDecisionItem {
  reqId: number;
  worldIdx: number;
  chimpId: number;
  stage: 'kind' | 'target';
  timeH: number;
  isDay: boolean;
  numOptions: number;
  prevReward: number;
  rulesAction?: number;
  tensor?: TensorObservation;
  packet?: EndorDecisionPacket;
  bioMeta?: BioDecisionMeta;
}

export interface ActionSubmission {
  reqId: number;
  index: number;
}

export interface DeathDetail {
  chimpId: number;
  name: string;
  age: number;
  stage: string;
  cause: string;
  timeH: number;
}

export interface WorldEpisodeStats {
  worldIdx: number;
  seed: number;
  daysSimulated: number;
  aliveStart: number;
  aliveEnd: number;
  deaths: number;
  deathDetails: DeathDetail[];
  decisions: number;
  stage2Decisions: number;
  fallbacks: number;
  waitingRestTicks: number;
  waitingRestShare: number;
  meanReward: number;
  meanDailyKm: number;
  pathStraightness: number;
  nightNestShare: number;
  fruitShare: number;
  meanPartySize: number;
  meanEnergyDeficit: number;
  meanWaterDeficit: number;
  tier1Score: number;
  daytimeShares: { forage: number; travel: number; groom: number; restOnly: number; restInclGroom: number };
  actionShares: Record<string, number>;
  /** Opt-in ChimpBench v12 read-only Tier-C 6-domain ecological dashboard (never read by reward/critic/promotion). */
  telemetry?: WorldTelemetryV12;
}

interface BoutAcc {
  ticks: number;
  energyDefH: number;
  deficitH: number;
  needKcalH: number;
  cBufH: number;
  cBulkH: number;
  cHindH: number;
  hindFillH: number;
  waterDefH: number;
  sleepDebtH: number;
  thermalDebtH: number;
  injuryH: number;
  lonelinessH: number;
  stressH: number;
  affilDefH: number;
  vigilanceH: number;
  dominanceH: number;
  subTensionH: number;
  arousalTensionH: number;
  proceptiveH: number;
  borderStalenessH: number;
  matSepH: number;
  guardSepH: number;
  inArborealNestH: number;
  nightExposedH: number;
  sleepH: number;
}

function emptyBoutAcc(): BoutAcc {
  return {
    ticks: 0, energyDefH: 0, deficitH: 0, needKcalH: 0, cBufH: 0, cBulkH: 0, cHindH: 0, hindFillH: 0,
    waterDefH: 0, sleepDebtH: 0, thermalDebtH: 0, injuryH: 0, lonelinessH: 0, stressH: 0, affilDefH: 0,
    vigilanceH: 0, dominanceH: 0, subTensionH: 0, arousalTensionH: 0, proceptiveH: 0, borderStalenessH: 0,
    matSepH: 0, guardSepH: 0, inArborealNestH: 0, nightExposedH: 0, sleepH: 0,
  };
}

function finalizeBoutAcc(acc: BoutAcc | undefined): BoutIntegralMeta | undefined {
  if (!acc || acc.ticks <= 0) return undefined;
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  return {
    dtH: r4(acc.ticks * TICK_HOURS),
    ticks: acc.ticks,
    energyDefH: r4(acc.energyDefH),
    deficitH: r4(acc.deficitH),
    needKcalH: r4(acc.needKcalH),
    cBufH: r4(acc.cBufH),
    cBulkH: r4(acc.cBulkH),
    cHindH: r4(acc.cHindH),
    hindFillH: r4(acc.hindFillH),
    waterDefH: r4(acc.waterDefH),
    sleepDebtH: r4(acc.sleepDebtH),
    thermalDebtH: r4(acc.thermalDebtH),
    injuryH: r4(acc.injuryH),
    lonelinessH: r4(acc.lonelinessH),
    stressH: r4(acc.stressH),
    affilDefH: r4(acc.affilDefH),
    vigilanceH: r4(acc.vigilanceH),
    dominanceH: r4(acc.dominanceH),
    subTensionH: r4(acc.subTensionH),
    arousalTensionH: r4(acc.arousalTensionH),
    proceptiveH: r4(acc.proceptiveH),
    borderStalenessH: r4(acc.borderStalenessH),
    matSepH: r4(acc.matSepH),
    guardSepH: r4(acc.guardSepH),
    inArborealNestH: r4(acc.inArborealNestH),
    nightExposedH: r4(acc.nightExposedH),
    sleepH: r4(acc.sleepH),
  };
}

interface PendingSlot {
  reqId: number;
  worldIdx: number;
  chimpId: number;
  stage: 'kind' | 'target';
  request: KernelRequest;
  /** For Stage-1 slots that may transition to Stage-2. */
  stage1Request?: KernelRequest;
}

interface WorldSlot {
  worldIdx: number;
  seed: number;
  world: World;
  startTick: number;
  endTick: number;
  lastObservedTick: number;
  done: boolean;
  aliveStart: number;
  decisions: number;
  stage2Decisions: number;
  fallbacks: number;
  rewardSum: number;
  rewardNoEndoSum: number;
  lastNoEndo: Map<number, HomeostaticSnapshot>;
  rewardCount: number;
  /** Per-chimp last homeostatic snapshot for bout-level drive-reduction credit assignment. */
  lastSnap: Map<number, HomeostaticSnapshot>;
  /** Per-chimp per-tick physiological bout integral accumulator (semi-MDP critic fix). */
  boutAcc: Map<number, BoutAcc>;
  /** Strictly local per-chimp trackers (oestrus latch, local octant visits, guard/consort/patrol timestamps). */
  localTrackers: Map<number, LocalBioTracker>;
  /** Optional read-only Tier-C 6-domain ecological dashboard accumulator. */
  telemetryV12?: TelemetryV12Accumulator;
  /** Per-chimp cumulative distance moved (metres) across the rollout. */
  distM: Map<number, number>;
  /** Per-chimp last tracked position for cheap ranging readout. */
  lastPos: Map<number, [number, number]>;
  /** Action-tick counts across controlled chimps for cheap activity-budget readout. */
  actionTicks: Map<Action, number>;
  totalControlledTicks: number;
  waitingRestTicks: number;
  /** Daytime-only ticks (daylight >= 0.1) for T-ACT-1..4, T-FOOD-2, T-PTY-1 fitted dev tracking. */
  dayTicks: number;
  dayForageTicks: number;
  dayFruitForageTicks: number;
  dayTravelTicks: number;
  dayGroomTicks: number;
  dayRestOnlyTicks: number;
  dayRestTicks: number;
  dayPartySum: number;
  dayPartyCount: number;
  /** Dark ticks (daylight < 0.1) spent nesting or resting — measures learned nocturnal rhythm without phaseMenu. */
  darkTicks: number;
  darkNestOrRestTicks: number;
  /** 30-min segment straightness tracker (net displacement / path length for segments >= 15 m). */
  segStart: Map<number, [number, number]>;
  segPathM: Map<number, number>;
  straightSum: number;
  straightCount: number;
  /** Pending Stage-2 requests waiting to be batched immediately before ticking this world again. */
  queuedStage2: Array<{ chimpId: number; request: KernelRequest }>;
}

const V2_BASE_SWITCHES: Record<string, number> = {
  observeV4: 1,
  observeV5: 1,
  menuParity: 1,
  resourceTargets: 1,
  activityFirst: 2,
  kernelGate: 1,
};

function checkSeeds(seeds: number[]): void {
  if (!Array.isArray(seeds) || !seeds.length || !seeds.every(seed => Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff))
    throw new Error('Expected at least one unsigned 32-bit seed');
}

export class VectorizedChimpEnv {
  private readonly noEndoWeights: RewardWeights;
  private readonly cfg: Required<Omit<VecEnvConfig, 'paramOverrides' | 'rewardWeights'>> & {
    paramOverrides: Record<string, number>;
    rewardWeights: RewardWeights;
  };
  private worlds: WorldSlot[] = [];
  private activePending = new Map<number, PendingSlot>();
  private nextReqId = 1;

  constructor(config: VecEnvConfig) {
    checkSeeds(config.seeds);
    for (const key of ['noEndocrine', 'noMemory', 'rulesPolicy', 'includeRulesAction', 'includeTensor', 'includePacket', 'includeBioMeta', 'v12Disambiguate', 'includeTelemetryV12', 'flatMenu', 'phaseMenu'] as const) {
      if (config[key] !== undefined && typeof config[key] !== 'boolean') throw new Error('Invalid ' + key);
    }
    for (const key of ['maxBatchSize', 'maxTicksPerSweep', 'periodicPollingTicks', 'batchWindowTicks', 'baseMaxTokens'] as const) {
      const n = config[key];
      if (n !== undefined && (!Number.isSafeInteger(n) || n < (key.startsWith('max') || key === 'baseMaxTokens' ? 1 : 0))) throw new Error('Invalid ' + key);
    }
    if (config.baseMaxTokens !== undefined && config.baseMaxTokens > PACKET_V2_MAX_TOKENS) {
      throw new Error('baseMaxTokens cannot exceed ' + PACKET_V2_MAX_TOKENS);
    }
    for (const key of ['burnInDays', 'horizonDays', 'minAge'] as const) {
      const n = config[key];
      if (n !== undefined && (!Number.isFinite(n) || n < 0)) throw new Error('Invalid ' + key);
    }
    const end = Math.round((config.burnInDays ?? 1) * TICKS_PER_DAY) + Math.round((config.horizonDays ?? 3) * TICKS_PER_DAY);
    if (!Number.isSafeInteger(end + (config.periodicPollingTicks ?? 0)) || Math.round((config.horizonDays ?? 3) * TICKS_PER_DAY) < 1)
      throw new Error('Invalid rollout tick range');
    if (config.periodicPollingTicks && config.batchWindowTicks) throw new Error('Periodic polling requires a zero batch window');
    if (config.rulesPolicy && config.includeRulesAction) throw new Error('Rules policy cannot use projected teacher labels');
    this.cfg = {
      noEndocrine: config.noEndocrine ?? false,
      noMemory: config.noMemory ?? false,
      rulesPolicy: config.rulesPolicy ?? false,
      periodicPollingTicks: config.periodicPollingTicks ?? 0,
      seeds: [...config.seeds],
      burnInDays: config.burnInDays ?? 0,
      horizonDays: config.horizonDays ?? 3,
      minAge: config.minAge ?? 0,
      maxBatchSize: config.maxBatchSize ?? 256,
      maxTicksPerSweep: config.maxTicksPerSweep ?? 64,
      batchWindowTicks: 0,
      includeTensor: config.includeTensor ?? true,
      includePacket: config.includePacket ?? false,
      includeBioMeta: config.includeBioMeta ?? false,
      v12Disambiguate: config.v12Disambiguate ?? false,
      baseMaxTokens: config.baseMaxTokens ?? PACKET_V2_MAX_TOKENS,
      includeTelemetryV12: config.includeTelemetryV12 ?? false,
      phaseMenu: config.phaseMenu ?? false,
      flatMenu: config.flatMenu ?? false,
      includeRulesAction: config.includeRulesAction ?? false,
      rewardWeights: config.rewardWeights ?? DEFAULT_HOMEOSTATIC_WEIGHTS,
      paramOverrides: config.paramOverrides ?? {},
    };
    this.noEndoWeights = { ...this.cfg.rewardWeights, affiliation: 0, arousal: 0 };
    this.reset();
  }

  get numWorlds(): number { return this.worlds.length; }
  get allDone(): boolean { return this.worlds.every(w => w.done); }

  /** Reset all N worlds (optionally with fresh seeds) and run rules burn-in. */
  reset(newSeeds?: number[]): void {
    const seeds = newSeeds === undefined ? this.cfg.seeds : newSeeds;
    checkSeeds(seeds);
    this.activePending.clear();
    this.nextReqId = 1;
    this.worlds = seeds.map((seed, worldIdx) => this.initWorld(seed, worldIdx));
  }

  private initWorld(seed: number, worldIdx: number): WorldSlot {
    const world = createWorld(seed, {
      profile: 'field',
      params: { ...workingBase, ...V2_BASE_SWITCHES, ...this.cfg.paramOverrides, ...(this.cfg.noEndocrine ? { endoStates: 0 } : {}) },
    });
    const burnTicks = Math.max(0, Math.round(this.cfg.burnInDays * TICKS_PER_DAY));
    for (let t = 0; t < burnTicks; t++) tickWorld(world);

    const every = this.cfg.periodicPollingTicks;
    setModelControl(world, this.cfg.minAge, {
      noMemory: this.cfg.noMemory,
      schedule: every ? { kind: 'periodic', startTick: world.tick, every } : { kind: 'event' },
    });
    const lastNoEndo = new Map<number, HomeostaticSnapshot>();
    let aliveStart = 0;
    const lastSnap = new Map<number, HomeostaticSnapshot>();
    const boutAcc = new Map<number, BoutAcc>();
    const localTrackers = new Map<number, LocalBioTracker>();
    const lastPos = new Map<number, [number, number]>();
    const distM = new Map<number, number>();
    const segStart = new Map<number, [number, number]>();
    const segPathM = new Map<number, number>();

    for (const c of world.chimps) {
      if (!c.alive || c.controller !== 'model') continue;
      aliveStart++;
      lastSnap.set(c.id, snapshotHomeostasis(world, c, this.cfg.rewardWeights));
      lastNoEndo.set(c.id, snapshotHomeostasis(world, c, this.noEndoWeights));
      boutAcc.set(c.id, emptyBoutAcc());
      localTrackers.set(c.id, createLocalBioTracker());
      lastPos.set(c.id, [c.position[0], c.position[2]]);
      distM.set(c.id, 0);
      segStart.set(c.id, [c.position[0], c.position[2]]);
      segPathM.set(c.id, 0);
    }

    const startTick = world.tick;
    const endTick = startTick + Math.max(1, Math.round(this.cfg.horizonDays * TICKS_PER_DAY));
    return {
      worldIdx,
      seed,
      world,
      startTick,
      endTick,
      lastObservedTick: startTick,
      done: false,
      aliveStart,
      decisions: 0,
      stage2Decisions: 0,
      fallbacks: 0,
      rewardSum: 0,
      rewardNoEndoSum: 0, lastNoEndo,
      rewardCount: 0,
      lastSnap,
      boutAcc,
      localTrackers,
      ...(this.cfg.includeTelemetryV12 ? { telemetryV12: new TelemetryV12Accumulator() } : {}),
      distM,
      lastPos,
      actionTicks: new Map(),
      totalControlledTicks: 0,
      waitingRestTicks: 0,
      dayTicks: 0,
      dayForageTicks: 0,
      dayFruitForageTicks: 0,
      dayTravelTicks: 0,
      dayGroomTicks: 0,
      dayRestOnlyTicks: 0,
      dayRestTicks: 0,
      dayPartySum: 0,
      dayPartyCount: 0,
      darkTicks: 0,
      darkNestOrRestTicks: 0,
      segStart,
      segPathM,
      straightSum: 0,
      straightCount: 0,
      queuedStage2: [],
    };
  }

  private syncModelMembership(slot: WorldSlot): void {
    for (const c of slot.world.chimps) {
      if (!c.alive) continue;
      if (c.age >= this.cfg.minAge && c.controller !== 'model') {
        c.controller = 'model';
        if (!slot.lastSnap.has(c.id)) {
          slot.lastSnap.set(c.id, snapshotHomeostasis(slot.world, c, this.cfg.rewardWeights));
        }
        if (!slot.lastNoEndo.has(c.id)) {
          slot.lastNoEndo.set(c.id, snapshotHomeostasis(slot.world, c, this.noEndoWeights));
        }
        if (!slot.boutAcc.has(c.id)) {
          slot.boutAcc.set(c.id, emptyBoutAcc());
        }
        if (!slot.localTrackers.has(c.id)) {
          slot.localTrackers.set(c.id, createLocalBioTracker());
        }
        if (!slot.lastPos.has(c.id)) {
          slot.lastPos.set(c.id, [c.position[0], c.position[2]]);
        }
        if (!slot.distM.has(c.id)) {
          slot.distM.set(c.id, 0);
        }
        if (!slot.segStart.has(c.id)) {
          slot.segStart.set(c.id, [c.position[0], c.position[2]]);
        }
        if (!slot.segPathM.has(c.id)) {
          slot.segPathM.set(c.id, 0);
        }
      }
    }
  }

  private flushTickTelemetry(slot: WorldSlot): void {
    if (slot.lastObservedTick >= slot.world.tick) return;
    slot.lastObservedTick = slot.world.tick;
    this.recordTickTelemetry(slot);
  }

  private recordTickTelemetry(slot: WorldSlot): void {
    const daylight = slot.world.environment.daylight;
    const isDay = daylight >= 0.1;
    const isSegEnd = (slot.world.tick - slot.startTick) % 120 === 0; // 120 * 15s = 30 min
    const P = this.cfg.includeBioMeta ? paramsOf(slot.world) : null;
    const stepDistByChimp = slot.telemetryV12 ? new Map<number, number>() : null;
    for (const c of slot.world.chimps) {
      if (!c.alive || c.controller !== 'model') continue;
      const x = ix(c);
      const prev = slot.lastPos.get(c.id);
      let stepM = 0;
      if (prev) {
        const dx = c.position[0] - prev[0];
        const dz = c.position[2] - prev[1];
        if (dx !== 0 || dz !== 0) {
          stepM = Math.hypot(dx, dz);
          slot.distM.set(c.id, (slot.distM.get(c.id) ?? 0) + stepM);
          if (stepDistByChimp) stepDistByChimp.set(c.id, stepM);
        }
      }
      slot.lastPos.set(c.id, [c.position[0], c.position[2]]);
      const segP = (slot.segPathM.get(c.id) ?? 0) + stepM;
      slot.segPathM.set(c.id, segP);
      if (isSegEnd) {
        const s0 = slot.segStart.get(c.id);
        if (s0 && segP >= 15) {
          const net = Math.hypot(c.position[0] - s0[0], c.position[2] - s0[1]);
          slot.straightSum += Math.min(1, net / segP);
          slot.straightCount++;
        }
        slot.segStart.set(c.id, [c.position[0], c.position[2]]);
        slot.segPathM.set(c.id, 0);
      }

      if (c.action === 'rest' && c.reason === 'Waiting for a decision') {
        slot.waitingRestTicks++;
      }
      slot.actionTicks.set(c.action, (slot.actionTicks.get(c.action) ?? 0) + 1);
      slot.totalControlledTicks++;
      if (isDay) {
        slot.dayTicks++;
        slot.dayPartySum += 1 + Math.max(0, x.visibleOwn);
        slot.dayPartyCount++;
        if (c.action === 'forage') {
          slot.dayForageTicks++;
          if (isTreeId(c.targetId)) slot.dayFruitForageTicks++;
        } else if (c.action === 'travel' || c.action === 'follow' || c.action === 'patrol') {
          slot.dayTravelTicks++;
        } else if (c.action === 'groom') {
          slot.dayGroomTicks++;
          slot.dayRestTicks++;
        } else if (c.action === 'rest' || c.action === 'shelter' || c.action === 'nest') {
          slot.dayRestOnlyTicks++;
          slot.dayRestTicks++;
        }
      } else {
        slot.darkTicks++;
        if (c.action === 'nest' || c.action === 'rest' || c.action === 'shelter') slot.darkNestOrRestTicks++;
      }

      if (P) {
        let tracker = slot.localTrackers.get(c.id);
        if (!tracker) { tracker = createLocalBioTracker(); slot.localTrackers.set(c.id, tracker); }
        updateLocalTrackers(slot.world, c, tracker);

        let acc = slot.boutAcc.get(c.id);
        if (!acc) { acc = emptyBoutAcc(); slot.boutAcc.set(c.id, acc); }
        acc.ticks++;
        const dt = TICK_HOURS;
        const kg = Math.max(2, massOf(c, P));
        const en = computeEnergyPhysics(slot.world, c);
        let enDef = Math.max(0, Math.min(1, c.hunger) - 0.35);
        let defDrv = 0;
        let needKcal = 0;
        if (P.energyLedger === 1) {
          const L = ledgerOf(c, P);
          enDef = Math.max(0, -en.relReserve) + 0.18 * Math.max(0, Math.min(1, c.hunger) - 0.35);
          if (P.ledgerDrive === 1 && L.eAvg !== undefined) {
            const dd = deficitDrive(c, P);
            if (Number.isFinite(dd)) defDrv = Math.max(0, dd);
            const nk = energyNeed(c, P);
            if (Number.isFinite(nk)) needKcal = Math.max(0, nk);
          }
        }
        let watDef = Math.max(0, Math.min(1, c.thirst));
        if (P.waterLedger === 1 && x.wat) {
          watDef = Math.max(0, Math.min(2.0, Math.max(0, x.wat.def) / (kg * 10) / 3.0));
        }
        const slp = x.slp ?? (1 - c.energy);
        const slpEx = Math.max(0, (slp - 0.30) / 0.70);
        const sleepDebt = 0.4 * slpEx + 0.6 * slpEx * slpEx;
        const heatEx = Math.max(0, Math.abs(x.heat ?? 0) - 0.15);
        const thermalDebt = 0.5 * heatEx + 0.5 * heatEx * heatEx;
        const inArborealNest = isInArborealNest(slot.world, c);
        const vig = isDay && !inArborealNest ? Math.exp(-Math.max(0, x.visibleOwn) / 2.5) : 0;
        const lon = Math.max(0, (1 - Math.max(0, Math.min(1, c.social))) - 0.15);
        const affil = Math.max(0, Math.min(1, x.affil ?? 0));
        const affilDef = Math.max(0, 0.35 - affil);
        const domTerm = computeDominanceTerm(slot.world, c, this.cfg.rewardWeights, isDay, inArborealNest);
        const subT = computeSubTension(slot.world, c, isDay, inArborealNest);
        const arous = computeArousalTension(slot.world, c, tracker, isDay, inArborealNest);
        const procT = computeProceptiveTension(slot.world, c, isDay, inArborealNest);
        const brdStale = computeBorderStaleness(slot.world, c, tracker);
        const sep = computeMaternalSeparation(slot.world, c);

        acc.energyDefH += enDef * dt;
        acc.deficitH += defDrv * dt;
        acc.needKcalH += needKcal * dt;
        acc.cBufH += en.cBuf * dt;
        acc.cBulkH += en.cBulk * dt;
        acc.cHindH += en.cHind * dt;
        acc.hindFillH += en.hindFill * dt;
        acc.waterDefH += watDef * dt;
        acc.sleepDebtH += sleepDebt * dt;
        acc.thermalDebtH += thermalDebt * dt;
        acc.injuryH += Math.max(0, Math.min(1, c.injury)) * dt;
        acc.lonelinessH += lon * dt;
        acc.stressH += Math.max(0, Math.min(1, c.stress)) * dt;
        acc.affilDefH += affilDef * dt;
        acc.vigilanceH += vig * dt;
        acc.dominanceH += domTerm * dt;
        acc.subTensionH += subT * dt;
        acc.arousalTensionH += arous.arousalTension * dt;
        acc.proceptiveH += procT * dt;
        acc.borderStalenessH += brdStale * dt;
        acc.matSepH += sep.matSep * dt;
        acc.guardSepH += sep.guardSep * dt;
        const isNight = daylight <= 0.03;
        if (inArborealNest) acc.inArborealNestH += dt;
        if (isNight && !inArborealNest) acc.nightExposedH += dt;
        const asleep = P.rhythmCircadian === 1 ? (x.asl === 1 && inArborealNest) : (!isDay && inArborealNest);
        if (asleep) acc.sleepH += dt;
      }
    }
    if (slot.telemetryV12 && stepDistByChimp) {
      slot.telemetryV12.observeTick(slot.world, stepDistByChimp);
    }
  }

  private settleReward(slot: WorldSlot, c: Chimp): { reward: number; prev?: HomeostaticSnapshot; curr: HomeostaticSnapshot; boutIntegral?: BoutIntegralMeta } {
    const curr = snapshotHomeostasis(slot.world, c, this.cfg.rewardWeights);
    const prev = slot.lastSnap.get(c.id);
    slot.lastSnap.set(c.id, curr);
    const boutIntegral = this.cfg.includeBioMeta ? finalizeBoutAcc(slot.boutAcc.get(c.id)) : undefined;
    if (this.cfg.includeBioMeta) slot.boutAcc.set(c.id, emptyBoutAcc());
    if (!prev) return { reward: 0, curr, boutIntegral };
    const r = computeHomeostaticReward(prev, curr, this.cfg.rewardWeights);
    const noEndo = snapshotHomeostasis(slot.world, c, this.noEndoWeights);
    const prevNoEndo = slot.lastNoEndo.get(c.id);
    if (prevNoEndo) slot.rewardNoEndoSum += computeHomeostaticReward(prevNoEndo, noEndo, this.noEndoWeights);
    slot.lastNoEndo.set(c.id, noEndo);
    slot.rewardSum += r;
    slot.rewardCount++;
    return { reward: r, prev, curr, boutIntegral };
  }

  private makeItem(
    slot: WorldSlot,
    c: Chimp,
    stage: 'kind' | 'target',
    req: KernelRequest,
    prevReward: number,
    currSnap?: HomeostaticSnapshot,
    prevSnap?: HomeostaticSnapshot,
    boutIntegral?: BoutIntegralMeta,
  ): PendingDecisionItem {
    const reqId = this.nextReqId++;
    this.activePending.set(reqId, {
      reqId,
      worldIdx: slot.worldIdx,
      chimpId: c.id,
      stage,
      request: req,
      ...(stage === 'kind' ? { stage1Request: req } : {}),
    });
    const item: PendingDecisionItem = {
      reqId,
      worldIdx: slot.worldIdx,
      chimpId: c.id,
      stage,
      timeH: slot.world.time,
      isDay: slot.world.environment.daylight >= 0.1,
      numOptions: req.options.length,
      prevReward,
    };
    if (this.cfg.includeRulesAction) {
      const rc = rulesChoice(slot.world, c);
      let rIdx = rc ? req.options.findIndex(o => same(o, rc)) : -1;
      if (rIdx < 0 && rc) {
        const rk = optionKind(rc);
        rIdx = req.options.findIndex(o => optionKind(o) === rk);
      }
      if (rIdx >= 0) item.rulesAction = rIdx;
    }
    if (this.cfg.includeTensor) item.tensor = observeTensor(req.context);
    if (this.cfg.includePacket) {
      const useV12Opts = this.cfg.v12Disambiguate || this.cfg.baseMaxTokens !== PACKET_V2_MAX_TOKENS;
      item.packet = useV12Opts
        ? buildPacketV2(req.context, PACKET_V2_MAX_TOKENS, {
            groups: req.groups,
            v12Disambiguate: this.cfg.v12Disambiguate,
            baseMaxTokens: this.cfg.baseMaxTokens,
          })
        : buildPacketV2(req.context);
    }
    if (this.cfg.includeBioMeta) {
      let tracker = slot.localTrackers.get(c.id);
      if (!tracker) { tracker = createLocalBioTracker(); slot.localTrackers.set(c.id, tracker); }
      updateLocalTrackers(slot.world, c, tracker);
      const curr = currSnap ?? snapshotHomeostasis(slot.world, c, this.cfg.rewardWeights);
      item.bioMeta = buildBioMeta(slot.world, c, req.context, req.options, curr, prevSnap, boutIntegral, req.groups, tracker);
    }
    return item;
  }

  private waitingChimps(world: World): Chimp[] {
    const out: Chimp[] = [];
    for (const c of world.chimps) {
      if (c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null) out.push(c);
    }
    return out;
  }

  meanRewardNoEndoTerms(): number[] {
    return this.worlds.map(s => s.rewardCount ? Math.round(10000 * s.rewardNoEndoSum / s.rewardCount) / 10000 : 0);
  }

  private fallback(slot: WorldSlot, chimpId: number): void {
    if (!resolveByRules(slot.world, chimpId)) throw new Error('Unsettled decision for chimp ' + chimpId);
    slot.fallbacks++;
  }

  private collectRulesEpisode(): PendingDecisionItem[] {
    for (const slot of this.worlds) {
      while (slot.world.tick < slot.endTick) {
        tickWorld(slot.world);
        this.recordTickTelemetry(slot);
        for (const c of this.waitingChimps(slot.world)) {
          this.settleReward(slot, c);
          if (applyRolloutRules(slot.world, c.id, c.decisionVersion)) slot.decisions++;
          else this.fallback(slot, c.id);
        }
      }
      slot.done = true;
    }
    return [];
  }

  /**
   * Dispatch at most ONE pending inference item for `slot` from its currently waiting chimps
   * (resolving any 1-option waiting chimps immediately with fresh decisionVersions).
   * Returns true if an inference item was pushed into `batch`.
   */
  private dispatchOneWaiting(slot: WorldSlot, batch: PendingDecisionItem[], busyWorlds: Set<number>): boolean {
    let guard = 0;
    while (guard < 64 && batch.length < this.cfg.maxBatchSize) {
      guard++;
      const waiting = this.waitingChimps(slot.world);
      if (!waiting.length) return false;
      const c = waiting[0];
      const req = buildLegalRequest(slot.world, c, { phaseMenu: this.cfg.phaseMenu, flat: this.cfg.flatMenu });
      if (req.options.length === 0) {
        resolveByRules(slot.world, c.id);
        slot.fallbacks++;
        continue;
      }
      if (req.options.length === 1) {
        const stage2 = legalTargetRequest(req, 0);
        if (stage2) {
          const { reward, prev, curr, boutIntegral } = this.settleReward(slot, c);
          batch.push(this.makeItem(slot, c, 'target', stage2, reward, curr, prev, boutIntegral));
          busyWorlds.add(slot.worldIdx);
          return true;
        }
        const ok = applyDecision(slot.world, c.id, req.options[0], 'decide', req.context.version);
        if (!ok) { resolveByRules(slot.world, c.id); slot.fallbacks++; }
        else slot.decisions++;
        continue;
      }
      const { reward, prev, curr, boutIntegral } = this.settleReward(slot, c);
      batch.push(this.makeItem(slot, c, 'kind', req, reward, curr, prev, boutIntegral));
      busyWorlds.add(slot.worldIdx);
      return true;
    }
    return false;
  }

  /**
   * Advance all non-done worlds until each active world has at most ONE waiting inference decision
   * (batching strictly across parallel worlds to eliminate wait-rest inflation and intra-batch
   * decisionVersion collisions), maxBatchSize is reached, or all worlds complete their horizon.
   */
  collectBatch(): PendingDecisionItem[] {
    if (this.activePending.size > 0) {
      throw new Error(`Cannot collectBatch while ${this.activePending.size} pending decisions are unanswered`);
    }
    if (this.cfg.rulesPolicy) return this.collectRulesEpisode();
    const batch: PendingDecisionItem[] = [];
    const busyWorlds = new Set<number>();

    // 1. Drain at most one queued Stage-2 request per world first (marking those worlds busy so they do not tick!).
    for (const slot of this.worlds) {
      if (slot.done || !slot.queuedStage2.length) continue;
      busyWorlds.add(slot.worldIdx);
      if (batch.length >= this.cfg.maxBatchSize) continue;
      const q = slot.queuedStage2.shift()!;
      const c = slot.world.chimps.find(ch => ch.id === q.chimpId);
      if (!c || !c.alive) continue;
      batch.push(this.makeItem(slot, c, 'target', q.request, 0));
    }
    if (batch.length >= this.cfg.maxBatchSize) return batch;

    // 2. Sweep worlds forward until each active world emits at most one decision or completes.
    const stepWorldForOneDecision = (slot: WorldSlot): boolean => {
      let progressed = false;
      let ticks = 0;
      while (ticks < this.cfg.maxTicksPerSweep && batch.length < this.cfg.maxBatchSize) {
        // First drain any already-waiting chimps on the current tick BEFORE advancing the clock!
        if (this.waitingChimps(slot.world).length > 0) {
          if (this.dispatchOneWaiting(slot, batch, busyWorlds)) return true;
          // All waiting chimps on this tick resolved immediately (single-option)
        }
        // Current tick now has zero waiting chimps -> record telemetry for this resolved tick
        this.flushTickTelemetry(slot);
        if (slot.world.tick >= slot.endTick) {
          slot.done = true;
          return progressed;
        }
        tickWorld(slot.world);
        this.syncModelMembership(slot);
        ticks++;
        progressed = true;
        if (this.waitingChimps(slot.world).length === 0) {
          this.flushTickTelemetry(slot);
        } else if (this.dispatchOneWaiting(slot, batch, busyWorlds)) {
          return true;
        }
      }
      if (slot.world.tick >= slot.endTick && this.waitingChimps(slot.world).length === 0 && slot.queuedStage2.length === 0 && !busyWorlds.has(slot.worldIdx)) {
        this.flushTickTelemetry(slot);
        slot.done = true;
      }
      return progressed;
    };

    for (const slot of this.worlds) {
      if (slot.done || batch.length >= this.cfg.maxBatchSize) continue;
      if (busyWorlds.has(slot.worldIdx) || slot.queuedStage2.length) continue;
      stepWorldForOneDecision(slot);
    }

    // If sweep hit maxTicksPerSweep before any world parked, keep stepping active worlds until a decision or completion.
    while (batch.length === 0 && !this.allDone) {
      let progressed = false;
      for (const slot of this.worlds) {
        if (slot.done || busyWorlds.has(slot.worldIdx) || slot.queuedStage2.length) continue;
        if (stepWorldForOneDecision(slot)) progressed = true;
      }
      if (!progressed) break;
    }
    return batch;
  }

  /** Apply chosen option indices for every reqId returned by collectBatch(). */
  applyActions(actions: ActionSubmission[]): void {
    for (const act of actions) {
      const pending = this.activePending.get(act.reqId);
      if (!pending) throw new Error(`Unknown or duplicate reqId ${act.reqId}`);
      this.activePending.delete(act.reqId);

      const slot = this.worlds[pending.worldIdx];
      const idx = act.index;
      if (!Number.isInteger(idx) || idx < 0 || idx >= pending.request.options.length) throw new Error('Invalid option index');

      if (pending.stage === 'kind' && pending.stage1Request) {
        const stage2 = legalTargetRequest(pending.stage1Request, idx);
        if (stage2) {
          slot.queuedStage2.push({ chimpId: pending.chimpId, request: stage2 });
          continue;
        }
      }

      const chosen: Candidate = pending.request.options[idx];
      const ok = applyDecision(slot.world, pending.chimpId, chosen, 'decide', pending.request.context.version);
      if (!ok) {
        this.fallback(slot, pending.chimpId);
      } else {
        slot.decisions++;
        if (pending.stage === 'target') slot.stage2Decisions++;
        slot.telemetryV12?.recordChoice(chosen);
      }
    }

    if (this.activePending.size > 0) {
      throw new Error(`${this.activePending.size} pending decisions were not answered in applyActions()`);
    }
  }

  /** Settle terminal bout rewards for every model-controlled chimp once worlds complete their horizon. */
  collectTerminalRewards(): Array<{ worldIdx: number; chimpId: number; reward: number; alive: boolean; boutIntegral?: BoutIntegralMeta; bioMeta?: BioDecisionMeta; timeH: number }> {
    const out: Array<{ worldIdx: number; chimpId: number; reward: number; alive: boolean; boutIntegral?: BoutIntegralMeta; bioMeta?: BioDecisionMeta; timeH: number }> = [];
    for (const slot of this.worlds) {
      for (const c of slot.world.chimps) {
        if (c.controller !== 'model') continue;
        const { reward, curr, boutIntegral } = this.settleReward(slot, c);
        const tracker = slot.localTrackers.get(c.id);
        const bioMeta = (this.cfg.includeBioMeta && c.alive) ? buildTerminalBioMeta(slot.world, c, curr, tracker) : undefined;
        out.push({
          worldIdx: slot.worldIdx,
          chimpId: c.id,
          reward,
          alive: c.alive,
          timeH: c.alive ? slot.world.time : (c.deathTime ?? slot.world.time),
          ...(boutIntegral ? { boutIntegral } : {}),
          ...(bioMeta ? { bioMeta } : {}),
        });
      }
    }
    return out;
  }

  /** Fast physiological & behavioral rollout stats (no field-observer overhead). */
  getStats(): WorldEpisodeStats[] {
    return this.worlds.map(slot => {
      const daysSimulated = Math.max(1e-6, (slot.world.tick - slot.startTick) / TICKS_PER_DAY);
      let aliveEnd = 0, enSum = 0, watSum = 0, kmSum = 0, kmCount = 0;
      const deathDetails: DeathDetail[] = [];
      for (const c of slot.world.chimps) {
        if (c.controller !== 'model') continue;
        if (c.alive) {
          aliveEnd++;
          const snap = snapshotHomeostasis(slot.world, c, this.cfg.rewardWeights);
          enSum += snap.energyDeficit;
          watSum += snap.waterDeficit;
          kmSum += (slot.distM.get(c.id) ?? 0) / 1000 / daysSimulated;
          kmCount++;
        } else {
          deathDetails.push({
            chimpId: c.id,
            name: c.name,
            age: Math.round(c.age * 10) / 10,
            stage: c.stage,
            cause: c.causeOfDeath ?? 'unknown',
            timeH: Math.round((c.deathTime ?? slot.world.time) * 100) / 100,
          });
        }
      }
      const actionShares: Record<string, number> = {};
      if (slot.totalControlledTicks > 0) {
        for (const [act, n] of slot.actionTicks) {
          actionShares[act] = Math.round((n / slot.totalControlledTicks) * 10000) / 10000;
        }
      }
      const meanDailyKm = kmCount > 0 ? kmSum / kmCount : 0;
      const meanEnergyDeficit = aliveEnd > 0 ? enSum / aliveEnd : 1;
      const meanWaterDeficit = aliveEnd > 0 ? watSum / aliveEnd : 1;
      const pathStraightness = slot.straightCount > 0 ? slot.straightSum / slot.straightCount : 0;
      const nightNestShare = slot.darkTicks > 0 ? slot.darkNestOrRestTicks / slot.darkTicks : 1;
      const waitingRestShare = slot.totalControlledTicks > 0 ? slot.waitingRestTicks / slot.totalControlledTicks : 0;
      const dt = Math.max(1, slot.dayTicks);
      const dayForage = slot.dayForageTicks / dt;
      const dayTravel = slot.dayTravelTicks / dt;
      const dayGroom = slot.dayGroomTicks / dt;
      const dayRestOnly = slot.dayRestOnlyTicks / dt;
      const dayRestIncl = slot.dayRestTicks / dt;
      const fruitShare = slot.dayForageTicks > 0 ? slot.dayFruitForageTicks / slot.dayForageTicks : 0;
      const meanPartySize = slot.dayPartyCount > 0 ? slot.dayPartySum / slot.dayPartyCount : 1;

      // Tier-1 composite Dev Score S_dev (strictly over fast fitted targets T-ACT-1..4 [non-double-counted],
      // T-RNG-4, T-FOOD-2, T-PTY-1 + physiology; zero held-out targets)
      const bandDist = (v: number, lo: number, hi: number) => (v < lo ? (lo - v) / (hi - lo) : v > hi ? (v - hi) / (hi - lo) : 0);
      const weightedBand = (
        1.5 * bandDist(dayForage, 0.33, 0.50)
        + 1.2 * bandDist(dayTravel, 0.12, 0.25)
        + 1.2 * bandDist(dayGroom, 0.08, 0.18)
        + 1.0 * bandDist(dayRestOnly, 0.18, 0.34)
        + 1.5 * bandDist(meanDailyKm, 1.5, 3.5)
        + 1.5 * bandDist(fruitShare, 0.60, 0.78)
        + 1.2 * bandDist(meanPartySize, 4.5, 9.2)
      ) / 9.1;
      const deaths = deathDetails.length;
      const tier1Score = -weightedBand - 0.5 * meanEnergyDeficit - 0.5 * meanWaterDeficit - deaths * 2.0;

      return {
        worldIdx: slot.worldIdx,
        seed: slot.seed,
        daysSimulated: Math.round(daysSimulated * 1000) / 1000,
        aliveStart: slot.aliveStart,
        aliveEnd,
        deaths,
        deathDetails,
        decisions: slot.decisions,
        stage2Decisions: slot.stage2Decisions,
        fallbacks: slot.fallbacks,
        waitingRestTicks: slot.waitingRestTicks,
        waitingRestShare: Math.round(waitingRestShare * 10000) / 10000,
        meanReward: slot.rewardCount > 0 ? Math.round((slot.rewardSum / slot.rewardCount) * 10000) / 10000 : 0,
        meanDailyKm: Math.round(meanDailyKm * 1000) / 1000,
        pathStraightness: Math.round(pathStraightness * 1000) / 1000,
        nightNestShare: Math.round(nightNestShare * 1000) / 1000,
        fruitShare: Math.round(fruitShare * 1000) / 1000,
        meanPartySize: Math.round(meanPartySize * 1000) / 1000,
        meanEnergyDeficit: Math.round(meanEnergyDeficit * 1000) / 1000,
        meanWaterDeficit: Math.round(meanWaterDeficit * 1000) / 1000,
        tier1Score: Math.round(tier1Score * 10000) / 10000,
        daytimeShares: {
          forage: Math.round(dayForage * 1000) / 1000,
          travel: Math.round(dayTravel * 1000) / 1000,
          groom: Math.round(dayGroom * 1000) / 1000,
          restOnly: Math.round(dayRestOnly * 1000) / 1000,
          restInclGroom: Math.round(dayRestIncl * 1000) / 1000,
        },
        actionShares,
        ...(slot.telemetryV12 ? { telemetry: slot.telemetryV12.finalize(slot.world, daysSimulated) } : {}),
      };
    });
  }
}
