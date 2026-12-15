import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import workingBase from '../../data/presets/M6-W50.json';
import { createWorld, tickWorld } from '../simulation';
import { buildLegalRequest } from '../sim/legal';
import { PACKET_V2_MAX_TOKENS } from '../kernel/packet-v2';
import type { KernelRequest } from '../kernel/types';
import { observeTensor } from './tensor';
import { attachNewbornGuard, checkDecisionRequest, createDecisionBiology, detachNewbornGuard, decisionBioMeta, decisionKey, decisionPacket, decisionSnapshot, observeDecisionBiology, settleDecision, validateSubmissions, type DecisionBiology } from './decision-runtime';
import { TelemetryV12Accumulator } from './telemetry-v12';
import { TICKS_PER_DAY } from './vec-env';
import { recordLadderTick, startLadderReadout } from './ladder-readout';
import { PROFILES, TARGET_FOLLOW } from '../field/config';
import { patrolAccuracy } from '../field/classifiers';
import { derive } from '../field/derive';
import { METRICS, type SeedValue } from '../field/metrics';
import { createObserver, finishObserver, observerStep, type Observer } from '../field/observer';
import { recordsHash } from '../field/records';
import { accuracyOf, encounterAccuracy, type FieldResult } from '../field/run';
import { section18 } from '../field/section18';
import { frozen, protocolHash } from '../../scripts/lib/protocol-hash';
import { loadTargetFile, scorecard } from '../../scripts/lib/scorecard';
import { readCheckpoint, restoreColumns, writeAtomic, writeCheckpoint } from '../../scripts/lib/checkpoint';
import { energyAfter, energyBefore, energyFinish, energyStart, energyTapsOff, energyTapsOn, newEnergyAcc } from '../../scripts/lib/energy-probe';
import { rhythmFinish, rhythmStart, rhythmStep } from '../../scripts/lib/rhythm-probe';
import { truthHooksOff, truthHooksOn, truthStart, truthStep, truthValues } from '../../scripts/lib/truth-rows';
import { viabilityFinish, viabilityStart, viabilityStep } from '../../scripts/lib/viability';
import { publicRow, scoreTruthRow, summarize } from '../field/targets';
import type { World } from '../types';

// Standalone Tier-3 sealed field-observer stdio worker.
// Drives N parallel M6-W50 field worlds under ANY policy (rules, Micro-MLP, or Endor model via batched predict)
// while running the untouched frozen virtual field observers (src/field/) and official scorecard() (scripts/lib/scorecard.ts).
// Never modifies src/field/, src/compare/, data/targets.json, or any protocolHash() file.

const V2_BASE_SWITCHES: Record<string, number> = {
  observeV4: 1,
  observeV5: 1,
  menuParity: 1,
  resourceTargets: 1,
  activityFirst: 2,
  kernelGate: 1,
};

const PARAMS = { ...(workingBase as unknown as Record<string, number>), ...V2_BASE_SWITCHES };
const CHECKPOINT_DAYS = 30;
const digest = (data: string) => createHash('sha256').update(data).digest('hex');

export function truthDigest(truth: Record<string, SeedValue>): string {
  return digest(JSON.stringify(Object.entries(truth).sort(([a], [b]) => a.localeCompare(b))));
}

interface InitCfg {
  seeds: number[];
  burnInDays?: number;
  days: number;
  phaseMenu?: boolean;
  flatMenu?: boolean;
  includeTensor?: boolean;
  includePacket?: boolean;
  includeBioMeta?: boolean;
  v12Disambiguate?: boolean;
  baseMaxTokens?: number;
  includeTelemetryV12?: boolean;
  maxBatchSize?: number;
  batchWindowTicks?: number;
  observerSeed?: number;
  rulesOnly?: boolean;
  /** Minimum age (years) handed to the model. Default 8 preserves apples-to-apples comparability with historical v2-v10 sealed baselines; pass 0 for full-population sealed evaluation. */
  minAge?: number;
  phase?: 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6';
  blindedFile?: string;
  checkpointPrefix?: string;
  checkpointEveryDays?: number;
  ladderReadout?: boolean;
  resume?: string;
  policyCheckpointHash?: string;
}

interface PendingSlot {
  reqId: number;
  worldIdx: number;
  chimpId: number;
  stage: 'kind' | 'target';
  request: KernelRequest;
}

interface SealedWorldSlot {
  worldIdx: number;
  seed: number;
  world: World;
  obs: Observer;
  pobs: Observer;
  mobs: Observer;
  startTick: number;
  endTick: number;
  lastObservedTick: number;
  done: boolean;
  decisions: number;
  fallbacks: number;
  waitingRestTicks: number;
  totalControlledTicks: number;
  bio: DecisionBiology;
  truth: ReturnType<typeof truthStart>;
  energy: { state: ReturnType<typeof energyStart>; acc: ReturnType<typeof newEnergyAcc> };
  rhythm: ReturnType<typeof rhythmStart>;
  viability: ReturnType<typeof viabilityStart>;
  lastPos: Map<number, [number, number]>;
  telemetryV12?: TelemetryV12Accumulator;
  ladderReadout?: ReturnType<typeof startLadderReadout>;
  queuedStage2: Array<{ chimpId: number; request: KernelRequest }>;
}

let slots: SealedWorldSlot[] = [];
let cfg: Required<InitCfg> | null = null;
const pending = new Map<number, PendingSlot>();
let nextReqId = 1;
let tStart = 0;
let nextCheckpointDay = CHECKPOINT_DAYS;
let lastBatch: Array<Record<string, unknown>> = [];
let completedScorecard: ReturnType<typeof finishAndScore> | undefined;

function checkpointSettings(c: Required<InitCfg>) {
  const { checkpointPrefix: _prefix, resume: _resume, policyCheckpointHash: _hash, blindedFile: _file,
    checkpointEveryDays, ladderReadout, ...settings } = c;
  return {
    ...settings,
    ...(checkpointEveryDays === CHECKPOINT_DAYS ? {} : { checkpointEveryDays }),
    ...(ladderReadout ? { ladderReadout } : {}),
  };
}

function restoreRun(raw: InitCfg): void {
  const { header, state } = readCheckpoint<{
    slots: SealedWorldSlot[];
    pending: Map<number, PendingSlot>;
    nextReqId: number;
    nextCheckpointDay: number;
    lastBatch: Array<Record<string, unknown>>;
  }>(raw.resume!);
  if (header.tool !== 'sealed-field' || header.version !== 1 || header.protocolHash !== protocolHash()
      || JSON.stringify(header.settings) !== JSON.stringify(checkpointSettings(cfg!))
      || (header.policyCheckpointHash ?? '') !== (raw.policyCheckpointHash ?? '')) {
    throw new Error('Checkpoint and run settings differ');
  }
  slots = state.slots;
  nextReqId = Math.max(nextReqId, state.nextReqId);
  nextCheckpointDay = state.nextCheckpointDay;
  lastBatch = state.lastBatch.filter(item => state.pending.has(item.reqId as number)).map(item => {
    const reqId = nextReqId++;
    pending.set(reqId, { ...state.pending.get(item.reqId as number)!, reqId });
    return { ...item, reqId };
  });
  for (const s of slots) {
    for (const obs of [s.obs, s.pobs, s.mobs]) restoreColumns(obs);
    if (s.telemetryV12) Object.setPrototypeOf(s.telemetryV12, TelemetryV12Accumulator.prototype);
    if (!cfg!.rulesOnly) attachNewbornGuard(s.world, cfg!.minAge);
  }
}

function saveRun(file: string, policyCheckpointHash: string, followingDay: number): void {
  if (!cfg!.rulesOnly && !/^[a-f0-9]{64}$/.test(policyCheckpointHash)) throw new Error('Missing policy checkpoint hash');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  for (const s of slots) detachNewbornGuard(s.world);
  try {
    writeCheckpoint(file, { tool: 'sealed-field', version: 1, protocolHash: protocolHash(), settings: checkpointSettings(cfg!), policyCheckpointHash }, {
      slots, pending, nextReqId, nextCheckpointDay: followingDay, lastBatch,
    });
  } finally {
    if (!cfg!.rulesOnly) for (const s of slots) attachNewbornGuard(s.world, cfg!.minAge);
  }
}

function checkpointDue(): boolean {
  return cfg!.days >= nextCheckpointDay && slots.every(s => s.lastObservedTick - s.startTick >= nextCheckpointDay * TICKS_PER_DAY);
}


function initWorlds(raw: InitCfg): void {
  cfg = {
    seeds: raw.seeds,
    burnInDays: raw.burnInDays ?? 0,
    days: raw.days,
    phaseMenu: raw.phaseMenu ?? false,
    flatMenu: raw.flatMenu ?? false,
    includeTensor: raw.includeTensor ?? false,
    includePacket: raw.includePacket ?? true,
    includeBioMeta: raw.includeBioMeta ?? false,
    v12Disambiguate: raw.v12Disambiguate ?? false,
    baseMaxTokens: raw.baseMaxTokens ?? PACKET_V2_MAX_TOKENS,
    includeTelemetryV12: raw.includeTelemetryV12 ?? false,
    maxBatchSize: raw.maxBatchSize ?? 512,
    batchWindowTicks: 0,
    observerSeed: raw.observerSeed ?? 1,
    rulesOnly: raw.rulesOnly ?? false,
    minAge: raw.minAge ?? 0,
    phase: raw.phase ?? 'G1',
    blindedFile: raw.blindedFile ?? '',
    checkpointPrefix: raw.checkpointPrefix ?? '',
    checkpointEveryDays: raw.checkpointEveryDays ?? CHECKPOINT_DAYS,
    ladderReadout: raw.ladderReadout ?? false,
    resume: raw.resume ?? '',
    policyCheckpointHash: raw.policyCheckpointHash ?? '',
  };
  pending.clear();
  tStart = performance.now();

  if (!['G1', 'G2', 'G3', 'G4', 'G5', 'G6'].includes(cfg.phase)) throw new Error('Invalid evaluation phase');
  if (!Array.isArray(cfg.seeds) || !cfg.seeds.length || !Number.isFinite(cfg.days) || cfg.days <= 0) throw new Error('Invalid evaluation seeds or duration');
  if (!Number.isSafeInteger(cfg.checkpointEveryDays) || cfg.checkpointEveryDays < 1) throw new Error('Invalid checkpoint interval');
  if (cfg.days >= cfg.checkpointEveryDays && !cfg.checkpointPrefix) throw new Error('A checkpoint prefix is required');
  lastBatch = [];
  completedScorecard = undefined;
  nextCheckpointDay = cfg.checkpointEveryDays;
  if (raw.resume) {
    restoreRun(raw);
    return;
  }
  const burnTicks = Math.max(0, Math.round(cfg.burnInDays * TICKS_PER_DAY));
  const horizonTicks = Math.max(1, Math.round(cfg.days * TICKS_PER_DAY));

  slots = cfg.seeds.map((seed, worldIdx) => {
    const world = createWorld(seed, { profile: 'field', params: PARAMS });
    for (let t = 0; t < burnTicks; t++) tickWorld(world);

    if (!cfg!.rulesOnly) {
      world.modelPolicy = { ...world.modelPolicy, mode: 'lockstep' };
      attachNewbornGuard(world, cfg!.minAge);
      for (const c of world.chimps) {
        if (!c.alive) continue;
        c.controller = c.age >= cfg!.minAge ? 'model' : 'rules';
      }
    }

    const obsSeed = cfg!.observerSeed;
    const obs = createObserver(world, { seed: obsSeed, profile: PROFILES.field, truth: true, demography: false });
    const pobs = createObserver(world, { seed: obsSeed + 7919, profile: PROFILES.field, truth: true, followMode: 'party-larger', lite: true, pointIntervalMin: 2 });
    const mobs = createObserver(world, { seed: obsSeed + 2 * 7919, profile: PROFILES.field, truth: true, followMode: 'party-males', lite: true, pointIntervalMin: 1 });

    const energyAcc = newEnergyAcc();
    return {
      worldIdx,
      seed,
      world,
      obs,
      pobs,
      mobs,
      startTick: world.tick,
      endTick: world.tick + horizonTicks,
      lastObservedTick: world.tick,
      done: false,
      decisions: 0,
      fallbacks: 0,
      waitingRestTicks: 0,
      totalControlledTicks: 0,
      bio: createDecisionBiology(cfg!.includeBioMeta ? world : undefined),
      truth: truthStart(world),
      energy: { state: energyStart(world, energyAcc, seed, cfg!.days), acc: energyAcc },
      rhythm: rhythmStart(world, seed),
      viability: viabilityStart(world),
      lastPos: new Map(),
      ...(cfg!.includeTelemetryV12 ? { telemetryV12: new TelemetryV12Accumulator(world) } : {}),
      ...(cfg!.ladderReadout ? { ladderReadout: startLadderReadout(world, cfg!.minAge) } : {}),
      queuedStage2: [],
    };
  });
}

function syncModelMembership(s: SealedWorldSlot): void {
  if (!cfg || cfg.rulesOnly) return;
  for (const c of s.world.chimps) {
    if (c.alive && c.age >= cfg.minAge && c.controller !== 'model') {
      c.controller = 'model';
    }
  }
}

function withTruthHooks<T>(s: SealedWorldSlot, run: () => T): T {
  energyTapsOn(s.energy.state, s.energy.acc, s.world);
  truthHooksOn(s.truth, s.world);
  try { return run(); }
  finally { truthHooksOff(); energyTapsOff(); }
}

function tickObservedWorld(s: SealedWorldSlot): void {
  energyBefore(s.energy.state, s.world, s.world.tick - s.startTick);
  withTruthHooks(s, () => tickWorld(s.world));
}

function flushObservedTick(s: SealedWorldSlot): void {
  if (s.lastObservedTick >= s.world.tick) return;
  s.lastObservedTick = s.world.tick;
  observerStep(s.obs, s.world);
  observerStep(s.pobs, s.world);
  observerStep(s.mobs, s.world);
  const tick = s.world.tick - s.startTick - 1;
  viabilityStep(s.viability, s.world, tick);
  truthStep(s.truth, s.world, s.energy.state.milkTick);
  energyAfter(s.energy.state, s.energy.acc, s.world, tick);
  rhythmStep(s.rhythm, s.world, tick);
  if (s.ladderReadout) recordLadderTick(s.ladderReadout, s.world, tick + 1);
  const stepDist = s.telemetryV12 ? new Map<number, number>() : null;
  for (const c of s.world.chimps) {
    if (!c.alive || c.controller !== 'model') continue;
    s.totalControlledTicks++;
    if (c.action === 'rest' && c.reason === 'Waiting for a decision') s.waitingRestTicks++;
    if (cfg!.includeBioMeta) observeDecisionBiology(s.world, c, s.bio);
    if (stepDist) {
      const prev = s.lastPos.get(c.id);
      if (prev) {
        const d = Math.hypot(c.position[0] - prev[0], c.position[2] - prev[1]);
        if (d > 0) stepDist.set(c.id, d);
      }
      s.lastPos.set(c.id, [c.position[0], c.position[2]]);
    }
  }
  if (s.telemetryV12 && stepDist) s.telemetryV12.observeTick(s.world, stepDist);
}

function emitSealedItem(
  s: SealedWorldSlot,
  c: World['chimps'][number],
  stage: 'kind' | 'target',
  req: KernelRequest,
  settleDelta: boolean,
  out: Array<Record<string, unknown>>,
): void {
  const reqId = nextReqId++;
  pending.set(reqId, {
    reqId,
    worldIdx: s.worldIdx,
    chimpId: c.id,
    stage,
    request: req,
  });
  const bioMeta = cfg!.includeBioMeta
    ? decisionBioMeta(s.world, c, s.bio, req, decisionSnapshot(s.world, c, s.bio, settleDelta))
    : undefined;
  out.push({
    reqId,
    worldSeed: s.world.seed,
    decisionKey: decisionKey(s.world, c, req, stage),
    worldIdx: s.worldIdx,
    chimpId: c.id,
    stage,
    timeH: s.world.time,
    numOptions: req.options.length,
    ...(cfg!.includeTensor ? { tensor: observeTensor(req.context) } : {}),
    ...(cfg!.includePacket ? { packet: decisionPacket(req, cfg!.v12Disambiguate, cfg!.baseMaxTokens) } : {}),
    ...(bioMeta ? { bioMeta } : {}),
  });
}

function dispatchOneSealedWaiting(
  s: SealedWorldSlot,
  out: Array<Record<string, unknown>>,
  busyWorlds: Set<number>,
): boolean {
  while (out.length < cfg!.maxBatchSize) {
    const c = s.world.chimps.find(ch => ch.alive && ch.controller === 'model' && ch.awaitingDecisionSince !== null);
    if (!c) return false;
    const req = buildLegalRequest(s.world, c, { phaseMenu: cfg!.phaseMenu, flat: cfg!.flatMenu });
    checkDecisionRequest(s.world, c.id, req);
    if (req.options.length === 1) {
      const { target } = withTruthHooks(s, () => settleDecision(s.world, c.id, req, 0, 'kind'));
      if (target) {
        emitSealedItem(s, c, 'target', target, true, out);
        busyWorlds.add(s.worldIdx);
        return true;
      }
      s.decisions++;
      continue;
    }
    emitSealedItem(s, c, 'kind', req, true, out);
    busyWorlds.add(s.worldIdx);
    return true;
  }
  return false;
}

function collectBatch(): Array<Record<string, unknown>> {
  if (!cfg) throw new Error('Not initialized');
  if (pending.size) throw new Error('Pending decisions are unanswered');
  const out: Array<Record<string, unknown>> = [];
  const busyWorlds = new Set<number>();

  // 1. Drain at most one queued Stage-2 per world first
  for (const s of slots) {
    if (s.done || !s.queuedStage2.length) continue;
    busyWorlds.add(s.worldIdx);
    if (out.length >= cfg.maxBatchSize) continue;
    const q = s.queuedStage2.shift()!;
    const c = s.world.chimps.find(ch => ch.id === q.chimpId);
    if (!c) throw new Error(`Missing chimp ${q.chimpId} for target decision`);
    checkDecisionRequest(s.world, c.id, q.request);
    emitSealedItem(s, c, 'target', q.request, false, out);
  }
  if (out.length >= cfg.maxBatchSize) return out;

  // 2. Unconditionally step every non-busy active world to its next decision (preserves cross-world batching
  //    even when other worlds emitted queued Stage-2 items in step 1).
  const stepOneWorld = (s: SealedWorldSlot): void => {
    const checkpointTick = s.startTick + nextCheckpointDay * TICKS_PER_DAY;
    if (s.lastObservedTick >= checkpointTick) return;
    if (cfg!.rulesOnly) {
      while (s.world.tick < Math.min(s.endTick, checkpointTick)) {
        tickObservedWorld(s);
        flushObservedTick(s);
      }
      s.done = s.world.tick >= s.endTick;
      return;
    }

    let emitted = false;
    while (!emitted && out.length < cfg!.maxBatchSize) {
      if (s.world.chimps.some(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null)) {
        if (dispatchOneSealedWaiting(s, out, busyWorlds)) {
          emitted = true;
          break;
        }
      }
      flushObservedTick(s);
      if (s.world.tick >= s.endTick) {
        s.done = true;
        break;
      }
      if (s.world.tick >= checkpointTick) break;
      tickObservedWorld(s);
      syncModelMembership(s);
      if (!s.world.chimps.some(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null)) {
        flushObservedTick(s);
      } else if (dispatchOneSealedWaiting(s, out, busyWorlds)) {
        emitted = true;
        break;
      }
    }
  };

  for (const s of slots) {
    if (s.done || busyWorlds.has(s.worldIdx) || s.queuedStage2.length || out.length >= cfg.maxBatchSize) continue;
    stepOneWorld(s);
  }

  let pass = 0;
  while (out.length === 0 && slots.some(s => !s.done && !busyWorlds.has(s.worldIdx) && s.lastObservedTick < s.startTick + nextCheckpointDay * TICKS_PER_DAY) && pass < 2000) {
    pass++;
    for (const s of slots) {
      if (s.done || busyWorlds.has(s.worldIdx) || s.queuedStage2.length || out.length >= cfg.maxBatchSize) continue;
      stepOneWorld(s);
    }
  }
  return out;
}

function applyActions(actions: Array<{ reqId: number; index: number }>): void {
  validateSubmissions(pending, actions);
  for (const a of actions) {
    const p = pending.get(a.reqId)!;
    const s = slots[p.worldIdx];
    const { target, chosen } = withTruthHooks(s, () => settleDecision(s.world, p.chimpId, p.request, a.index, p.stage));
    pending.delete(a.reqId);
    if (target) s.queuedStage2.push({ chimpId: p.chimpId, request: target });
    else {
      s.decisions++;
      s.telemetryV12?.recordChoice(chosen);
    }
  }
}

function finishAndScore() {
  if (!cfg) throw new Error('Not initialized');
  const readouts = slots.map(s => {
    energyFinish(s.energy.state, s.energy.acc, s.world);
    const rhythm = rhythmFinish(s.rhythm, s.world);
    const rec = finishObserver(s.obs, s.world);
    const prec = finishObserver(s.pobs, s.world);
    const mrec = finishObserver(s.mobs, s.world);
    const d = derive(rec), pd = derive(prec), md = derive(mrec);
    const values: Record<string, SeedValue> = {};
    for (const m of METRICS) {
      if (m.compute && !m.sealed) {
        const mode = TARGET_FOLLOW[m.id];
        values[m.id] = m.compute(mode === 'party-larger' ? pd : mode === 'party-males' ? md : d);
      }
    }
    const pat1 = METRICS.find(m => m.id === 'T-PAT-1');
    if (pat1?.compute && values['T-PAT-1']) {
      values['T-PAT-1'].parts = { ...values['T-PAT-1'].parts, maleParties: pat1.compute(md).value };
    }
    const s18 = section18(d);
    const accuracy = accuracyOf(rec, d);
    accuracy.patrolMales = patrolAccuracy(mrec, md.followPts, md.patrols);
    const counts = {
      points: rec.points.t.n, scans: rec.scans.t.n, follows: rec.follows.length,
      completeFollows: rec.follows.filter(f => f.complete).length,
      lostFollows: rec.follows.filter(f => f.lost).length,
      events: rec.events.length, conflicts: rec.conflicts.length,
      detectedConflicts: rec.conflicts.filter(c => c.detected).length,
      encounters: rec.encounters.length, hunts: rec.hunts.length,
      detectedHunts: rec.hunts.filter(h => h.detected).length,
      patrols: d.patrols.length, truthPatrols: rec.truth.patrols.length,
      calls: rec.calls.length, visits: rec.visits.length,
      births: rec.births.length, deaths: rec.deaths.length,
      transfers: rec.transfers.length, experiments: rec.experiments.length,
    };
    const field: FieldResult = {
      seed: s.seed, days: cfg!.days, profile: 'field',
      hash: `${recordsHash(rec)}/${recordsHash(prec)}/${recordsHash(mrec)}`,
      wallMs: performance.now() - tStart, simMs: 0, observerMs: 0, experimentMs: 0, metricsMs: 0,
      values, s18, accuracy, encounterParty: encounterAccuracy(prec), counts,
    };
    const truth = truthValues({ seed: s.seed, days: cfg!.days, field, truth: s.truth, params: PARAMS,
      viability: viabilityFinish(s.viability, s.world, s.seed, 0), energy: s.energy.acc, rhythm, rhythmState: s.rhythm });
    return { field, truth };
  });
  const targets = loadTargetFile();
  const results = readouts.map(s => s.field);

  const card = scorecard(results, {
    profile: 'field', days: cfg.days, seeds: cfg.seeds, params: PARAMS, targets,
    burnInDays: cfg.burnInDays, experimentsEvery: 0, truth: true,
    observerSeed: cfg.observerSeed, workers: 1, noPool: true, t0: tStart, poolMs: performance.now() - tStart,
  });

  const truthRows = new Map(targets.targets.filter(t => t.scoredOn === 'truth' && readouts.every(r => r.truth[t.id]))
    .map(t => [t.id, scoreTruthRow(t, readouts.map(r => r.truth[t.id]))]));
  const rows = card.rows.map(row => truthRows.get(row.id) ?? row);
  const summary = summarize(rows);
  const reveal = cfg.phase === 'G5' || cfg.phase === 'G6';
  const blindIds = new Set(targets.targets.filter(t => t.role === 'held-out' && !t.compromised).map(t => t.id));
  let blinded: { file: string; sha256: string; rowCount: number } | undefined;
  if (!reveal) {
    const file = cfg.blindedFile || join(mkdtempSync(join(tmpdir(), 'chimpbench-blinded-')), 'held-out.json');
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const data = JSON.stringify({
      phase: cfg.phase,
      rows: rows.filter(r => blindIds.has(r.id)).map(publicRow),
      heldOut: summary['held-out'],
      readouts: readouts.map(r => ({
        seed: r.field.seed,
        truth: Object.fromEntries(Object.entries(r.truth).filter(([id]) => blindIds.has(id))),
      })),
    });
    const privateDir = mkdtempSync(join(dirname(file), '.blinded-'));
    try {
      const temporary = join(privateDir, 'held-out.json');
      writeAtomic(temporary, data);
      chmodSync(temporary, 0o600);
      renameSync(temporary, file);
    } finally { rmSync(privateDir, { recursive: true, force: true }); }
    const sha256 = digest(data);
    writeAtomic(`${file}.sha256`, `${sha256}
`);
    blinded = { file, sha256, rowCount: blindIds.size };
  }

  const fz = frozen();
  const curHash = protocolHash();
  const totalWait = slots.reduce((a, s) => a + s.waitingRestTicks, 0);
  const totalCtrl = slots.reduce((a, s) => a + s.totalControlledTicks, 0);
  return {
    protocolHash: curHash,
    frozenProtocolHash: fz.hash,
    protocolHashMatch: curHash === fz.hash,
    summary: reveal ? summary : { fitted: summary.fitted },
    worldDigests: slots.map(s => ({ seed: s.seed, sha256: digest(JSON.stringify(s.world, (_key, value) =>
      value instanceof Map ? [...value.entries()] : value instanceof Set ? [...value] : value)) })),
    truthResolved: truthRows.size,
    truthDigests: readouts.map(r => ({ seed: r.field.seed, sha256: truthDigest(r.truth) })),
    ...(blinded ? { blinded } : {}),
    decisions: slots.reduce((a, s) => a + s.decisions, 0),
    fallbacks: slots.reduce((a, s) => a + s.fallbacks, 0),
    waitingRestTicks: totalWait,
    waitingRestShare: totalCtrl > 0 ? Math.round((totalWait / totalCtrl) * 10000) / 10000 : 0,
    deaths: results.reduce((a, r) => a + (r.counts.deaths ?? 0), 0),
    rows: rows.filter(r => reveal || !blindIds.has(r.id)).map(publicRow),
    ...(cfg.ladderReadout ? { dailyBySeed: slots.map(s => ({ seed: s.seed, days: s.ladderReadout!.days })) } : {}),
    ...(cfg.includeTelemetryV12
      ? {
          telemetryBySeed: slots.map(s => ({
            seed: s.seed,
            telemetry: s.telemetryV12!.finalize(s.world, Math.max(1e-6, (s.world.tick - s.startTick) / TICKS_PER_DAY)),
          })),
        }
      : {}),
  };
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendBatch(restoring = false): void {
  const batch = restoring && lastBatch.length ? lastBatch : collectBatch();
  lastBatch = batch;
  if (!batch.length && !pending.size && checkpointDue()) {
    send({ ok: true, done: false, batch, checkpointDay: nextCheckpointDay,
      checkpointFile: `${cfg!.checkpointPrefix}.ckpt-d${nextCheckpointDay}.v8.gz` });
    return;
  }
  const done = batch.length === 0 && pending.size === 0 && slots.every(s => s.done);
  if (done) completedScorecard ??= finishAndScore();
  send({ ok: true, done, batch, ...(done ? { scorecard: completedScorecard } : {}) });
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line) as { cmd: string; config?: InitCfg; actions?: Array<{ reqId: number; index: number }>;
        file?: string; policyCheckpointHash?: string };
      if (msg.cmd === 'init') {
        initWorlds(msg.config!);
        sendBatch(!!msg.config?.resume);
      } else if (msg.cmd === 'step') {
        applyActions(msg.actions ?? []);
        sendBatch();
      } else if (msg.cmd === 'checkpoint') {
        if (!cfg || completedScorecard) throw new Error('No active run to checkpoint');
        const due = checkpointDue();
        const file = msg.file ?? (due ? `${cfg.checkpointPrefix}.ckpt-d${nextCheckpointDay}.v8.gz` : '');
        if (!file) throw new Error('Missing checkpoint file');
        saveRun(file, msg.policyCheckpointHash ?? '', due ? nextCheckpointDay + cfg.checkpointEveryDays : nextCheckpointDay);
        if (due) {
          nextCheckpointDay += cfg.checkpointEveryDays;
          sendBatch();
        } else send({ ok: true, checkpointFile: file });
      } else if (msg.cmd === 'close') {
        send({ ok: true, closed: true });
        process.exit(0);
      } else throw new Error(`Unknown command: ${msg.cmd}`);
    } catch (err) {
      send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
