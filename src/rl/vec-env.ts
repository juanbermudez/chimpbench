import workingBase from '../../data/presets/M6-W50.json';
import type { Action, Candidate, Chimp, World } from '../types';
import type { KernelRequest } from '../kernel/types';
import { buildPacketV2, type EndorDecisionPacket } from '../kernel/packet-v2';
import { createWorld, tickWorld } from '../simulation';
import { rulesChoice } from '../sim/candidates';
import { setModelControl } from '../sim/control';
import { applyDecision, applyRolloutRules, resolveByRules } from '../sim/decide';
import { buildLegalRequest, legalTargetRequest } from '../sim/legal';
import { optionKind, same } from '../sim/menu';
import { TICK_HOURS } from '../sim/state';
import { computeHomeostaticReward, DEFAULT_HOMEOSTATIC_WEIGHTS, snapshotHomeostasis, type HomeostaticSnapshot, type RewardWeights } from './reward';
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
}

export interface ActionSubmission {
  reqId: number;
  index: number;
}

export interface WorldEpisodeStats {
  worldIdx: number;
  seed: number;
  daysSimulated: number;
  aliveStart: number;
  aliveEnd: number;
  deaths: number;
  decisions: number;
  stage2Decisions: number;
  fallbacks: number;
  meanReward: number;
  meanDailyKm: number;
  pathStraightness: number;
  nightNestShare: number;
  meanEnergyDeficit: number;
  meanWaterDeficit: number;
  tier1Score: number;
  daytimeShares: { forage: number; travel: number; groom: number; restInclGroom: number };
  actionShares: Record<string, number>;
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
  /** Per-chimp cumulative distance moved (metres) across the rollout. */
  distM: Map<number, number>;
  /** Per-chimp last tracked position for cheap ranging readout. */
  lastPos: Map<number, [number, number]>;
  /** Action-tick counts across controlled adults for cheap activity-budget readout. */
  actionTicks: Map<Action, number>;
  totalControlledTicks: number;
  /** Daytime-only ticks (daylight >= 0.1) for T-ACT-1..4 Tier-1 dev tracking. */
  dayTicks: number;
  dayForageTicks: number;
  dayTravelTicks: number;
  dayGroomTicks: number;
  dayRestTicks: number;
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
    for (const key of ['noEndocrine', 'noMemory', 'rulesPolicy', 'includeRulesAction', 'includeTensor', 'includePacket', 'flatMenu', 'phaseMenu'] as const) {
      if (config[key] !== undefined && typeof config[key] !== 'boolean') throw new Error('Invalid ' + key);
    }
    for (const key of ['maxBatchSize', 'maxTicksPerSweep', 'periodicPollingTicks', 'batchWindowTicks'] as const) {
      const n = config[key];
      if (n !== undefined && (!Number.isSafeInteger(n) || n < (key.startsWith('max') ? 1 : 0))) throw new Error('Invalid ' + key);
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
      burnInDays: config.burnInDays ?? 1,
      horizonDays: config.horizonDays ?? 3,
      minAge: config.minAge ?? 8,
      maxBatchSize: config.maxBatchSize ?? 256,
      maxTicksPerSweep: config.maxTicksPerSweep ?? 64,
      batchWindowTicks: config.batchWindowTicks ?? 0,
      includeTensor: config.includeTensor ?? true,
      includePacket: config.includePacket ?? false,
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
    const lastPos = new Map<number, [number, number]>();
    const distM = new Map<number, number>();
    const segStart = new Map<number, [number, number]>();
    const segPathM = new Map<number, number>();

    for (const c of world.chimps) {
      if (!c.alive || c.controller !== 'model') continue;
      aliveStart++;
      lastSnap.set(c.id, snapshotHomeostasis(world, c, this.cfg.rewardWeights));
      lastNoEndo.set(c.id, snapshotHomeostasis(world, c, this.noEndoWeights));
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
      done: false,
      aliveStart,
      decisions: 0,
      stage2Decisions: 0,
      fallbacks: 0,
      rewardSum: 0,
      rewardNoEndoSum: 0, lastNoEndo,
      rewardCount: 0,
      lastSnap,
      distM,
      lastPos,
      actionTicks: new Map(),
      totalControlledTicks: 0,
      dayTicks: 0,
      dayForageTicks: 0,
      dayTravelTicks: 0,
      dayGroomTicks: 0,
      dayRestTicks: 0,
      darkTicks: 0,
      darkNestOrRestTicks: 0,
      segStart,
      segPathM,
      straightSum: 0,
      straightCount: 0,
      queuedStage2: [],
    };
  }

  private recordTickTelemetry(slot: WorldSlot): void {
    const daylight = slot.world.environment.daylight;
    const isDay = daylight >= 0.1;
    const isSegEnd = (slot.world.tick - slot.startTick) % 120 === 0; // 120 * 15s = 30 min
    for (const c of slot.world.chimps) {
      if (!c.alive || c.controller !== 'model') continue;
      const prev = slot.lastPos.get(c.id);
      let stepM = 0;
      if (prev) {
        const dx = c.position[0] - prev[0];
        const dz = c.position[2] - prev[1];
        if (dx !== 0 || dz !== 0) {
          stepM = Math.hypot(dx, dz);
          slot.distM.set(c.id, (slot.distM.get(c.id) ?? 0) + stepM);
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

      slot.actionTicks.set(c.action, (slot.actionTicks.get(c.action) ?? 0) + 1);
      slot.totalControlledTicks++;
      if (isDay) {
        slot.dayTicks++;
        if (c.action === 'forage') slot.dayForageTicks++;
        else if (c.action === 'travel' || c.action === 'follow' || c.action === 'patrol') slot.dayTravelTicks++;
        else if (c.action === 'groom') { slot.dayGroomTicks++; slot.dayRestTicks++; }
        else if (c.action === 'rest' || c.action === 'shelter' || c.action === 'nest') slot.dayRestTicks++;
      } else {
        slot.darkTicks++;
        if (c.action === 'nest' || c.action === 'rest' || c.action === 'shelter') slot.darkNestOrRestTicks++;
      }
    }
  }

  private settleReward(slot: WorldSlot, c: Chimp): number {
    const curr = snapshotHomeostasis(slot.world, c, this.cfg.rewardWeights);
    const prev = slot.lastSnap.get(c.id);
    slot.lastSnap.set(c.id, curr);
    if (!prev) return 0;
    const r = computeHomeostaticReward(prev, curr, this.cfg.rewardWeights);
    const noEndo = snapshotHomeostasis(slot.world, c, this.noEndoWeights);
    slot.rewardNoEndoSum += computeHomeostaticReward(slot.lastNoEndo.get(c.id)!, noEndo, this.noEndoWeights);
    slot.lastNoEndo.set(c.id, noEndo);
    slot.rewardSum += r;
    slot.rewardCount++;
    return r;
  }

  private makeItem(slot: WorldSlot, c: Chimp, stage: 'kind' | 'target', req: KernelRequest, prevReward: number): PendingDecisionItem {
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
    if (this.cfg.includePacket) item.packet = buildPacketV2(req.context);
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

  private enqueue(slot: WorldSlot, c: Chimp, batch: PendingDecisionItem[]): void {
    const req = buildLegalRequest(slot.world, c, { phaseMenu: this.cfg.phaseMenu, flat: this.cfg.flatMenu });
    if (!req.options.length) return this.fallback(slot, c.id);
    if (req.options.length === 1) {
      const target = legalTargetRequest(req, 0);
      if (target) batch.push(this.makeItem(slot, c, 'target', target, this.settleReward(slot, c)));
      else if (applyDecision(slot.world, c.id, req.options[0], 'decide', req.context.version)) slot.decisions++;
      else this.fallback(slot, c.id);
      return;
    }
    batch.push(this.makeItem(slot, c, 'kind', req, this.settleReward(slot, c)));
  }

  /**
   * Advance all non-done worlds until either every active world has waiting decision(s),
   * maxBatchSize is reached, or all worlds complete their horizon.
   */
  collectBatch(): PendingDecisionItem[] {
    if (this.activePending.size > 0) {
      throw new Error(`Cannot collectBatch while ${this.activePending.size} pending decisions are unanswered`);
    }
    if (this.cfg.rulesPolicy) return this.collectRulesEpisode();
    const batch: PendingDecisionItem[] = [];
    const busyWorlds = new Set<number>();

    // 1. Drain any immediately queued Stage-2 requests first (and mark those worlds busy so they do not tick!).
    for (const slot of this.worlds) {
      if (slot.done || !slot.queuedStage2.length) continue;
      busyWorlds.add(slot.worldIdx);
      while (slot.queuedStage2.length && batch.length < this.cfg.maxBatchSize) {
        const q = slot.queuedStage2.shift()!;
        const c = slot.world.chimps.find(ch => ch.id === q.chimpId);
        if (!c || !c.alive) continue;
        batch.push(this.makeItem(slot, c, 'target', q.request, 0));
      }
    }
    if (batch.length >= this.cfg.maxBatchSize) return batch;

    let firstSweep = true;
    do {
      for (const slot of this.worlds) {
        if (slot.done || busyWorlds.has(slot.worldIdx)) continue;
        if (firstSweep && batch.length >= this.cfg.maxBatchSize) break;
        let waiting = this.waitingChimps(slot.world);
        for (let ticks = 0; !waiting.length && slot.world.tick < slot.endTick && ticks < this.cfg.maxTicksPerSweep; ticks++) {
          tickWorld(slot.world);
          this.recordTickTelemetry(slot);
          waiting = this.waitingChimps(slot.world);
        }
        if (firstSweep && waiting.length) {
          for (let extra = 0; extra < this.cfg.batchWindowTicks && slot.world.tick < slot.endTick && waiting.length < 32; extra++) {
            tickWorld(slot.world);
            this.recordTickTelemetry(slot);
            waiting = this.waitingChimps(slot.world);
          }
        }
        if (slot.world.tick >= slot.endTick && !waiting.length) slot.done = true;
        for (const c of waiting) {
          if (batch.length >= this.cfg.maxBatchSize) break;
          this.enqueue(slot, c, batch);
        }
      }
      firstSweep = false;
    } while (!batch.length && !this.allDone);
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
      }
    }

    if (this.activePending.size > 0) {
      throw new Error(`${this.activePending.size} pending decisions were not answered in applyActions()`);
    }
  }

  /** Settle terminal bout rewards for every model-controlled chimp once worlds complete their horizon. */
  collectTerminalRewards(): Array<{ worldIdx: number; chimpId: number; reward: number; alive: boolean }> {
    const out: Array<{ worldIdx: number; chimpId: number; reward: number; alive: boolean }> = [];
    for (const slot of this.worlds) {
      for (const c of slot.world.chimps) {
        if (c.controller !== 'model') continue;
        const reward = this.settleReward(slot, c);
        out.push({ worldIdx: slot.worldIdx, chimpId: c.id, reward, alive: c.alive });
      }
    }
    return out;
  }

  /** Fast physiological & behavioral rollout stats (no field-observer overhead). */
  getStats(): WorldEpisodeStats[] {
    return this.worlds.map(slot => {
      const daysSimulated = Math.max(1e-6, (slot.world.tick - slot.startTick) / TICKS_PER_DAY);
      let aliveEnd = 0, enSum = 0, watSum = 0, kmSum = 0, kmCount = 0;
      for (const c of slot.world.chimps) {
        if (c.controller !== 'model') continue;
        if (c.alive) {
          aliveEnd++;
          const snap = snapshotHomeostasis(slot.world, c, this.cfg.rewardWeights);
          enSum += snap.energyDeficit;
          watSum += snap.waterDeficit;
          kmSum += (slot.distM.get(c.id) ?? 0) / 1000 / daysSimulated;
          kmCount++;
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
      const dt = Math.max(1, slot.dayTicks);
      const dayForage = slot.dayForageTicks / dt;
      const dayTravel = slot.dayTravelTicks / dt;
      const dayGroom = slot.dayGroomTicks / dt;
      const dayRestIncl = slot.dayRestTicks / dt;

      // Tier-1 composite Dev Score S_dev (strictly over fast fitted targets T-ACT-1..4 + T-RNG-4 + physiology; zero held-out targets)
      const bandDist = (v: number, lo: number, hi: number) => (v < lo ? (lo - v) / (hi - lo) : v > hi ? (v - hi) / (hi - lo) : 0);
      const weightedBand = (
        1.5 * bandDist(dayForage, 0.33, 0.50)
        + 1.2 * bandDist(dayTravel, 0.12, 0.25)
        + 1.2 * bandDist(dayGroom, 0.08, 0.18)
        + 1.0 * bandDist(dayRestIncl, 0.30, 0.47)
        + 1.5 * bandDist(meanDailyKm, 1.5, 3.5)
      ) / 6.4;
      const tier1Score = -weightedBand - 0.5 * meanEnergyDeficit - 0.5 * meanWaterDeficit - (slot.aliveStart - aliveEnd) * 2.0;

      return {
        worldIdx: slot.worldIdx,
        seed: slot.seed,
        daysSimulated: Math.round(daysSimulated * 1000) / 1000,
        aliveStart: slot.aliveStart,
        aliveEnd,
        deaths: Math.max(0, slot.aliveStart - aliveEnd),
        decisions: slot.decisions,
        stage2Decisions: slot.stage2Decisions,
        fallbacks: slot.fallbacks,
        meanReward: slot.rewardCount > 0 ? Math.round((slot.rewardSum / slot.rewardCount) * 10000) / 10000 : 0,
        meanDailyKm: Math.round(meanDailyKm * 1000) / 1000,
        pathStraightness: Math.round(pathStraightness * 1000) / 1000,
        nightNestShare: Math.round(nightNestShare * 1000) / 1000,
        meanEnergyDeficit: Math.round(meanEnergyDeficit * 1000) / 1000,
        meanWaterDeficit: Math.round(meanWaterDeficit * 1000) / 1000,
        tier1Score: Math.round(tier1Score * 10000) / 10000,
        daytimeShares: {
          forage: Math.round(dayForage * 1000) / 1000,
          travel: Math.round(dayTravel * 1000) / 1000,
          groom: Math.round(dayGroom * 1000) / 1000,
          restInclGroom: Math.round(dayRestIncl * 1000) / 1000,
        },
        actionShares,
      };
    });
  }
}
