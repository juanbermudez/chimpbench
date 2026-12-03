import { createInterface } from 'node:readline';
import workingBase from '../../data/presets/M6-W50.json';
import { createWorld, tickWorld } from '../simulation';
import { applyDecision, resolveByRules } from '../sim/decide';
import { buildLegalRequest, legalTargetRequest } from '../sim/legal';
import { optionKind } from '../sim/menu';
import { buildPacketV2 } from '../kernel/packet-v2';
import type { KernelRequest } from '../kernel/types';
import { observeTensor } from './tensor';
import { TICKS_PER_DAY } from './vec-env';
import { PROFILES, TARGET_FOLLOW } from '../field/config';
import { patrolAccuracy } from '../field/classifiers';
import { derive } from '../field/derive';
import { METRICS, type SeedValue } from '../field/metrics';
import { createObserver, finishObserver, observerStep, type Observer } from '../field/observer';
import { recordsHash } from '../field/records';
import { accuracyOf, encounterAccuracy, type FieldResult } from '../field/run';
import { section18 } from '../field/section18';
import { frozen, protocolHash } from '../../scripts/lib/protocol-hash';
import { scorecard } from '../../scripts/lib/scorecard';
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

interface InitCfg {
  seeds: number[];
  burnInDays?: number;
  days: number;
  phaseMenu?: boolean;
  flatMenu?: boolean;
  includeTensor?: boolean;
  includePacket?: boolean;
  maxBatchSize?: number;
  batchWindowTicks?: number;
  observerSeed?: number;
  rulesOnly?: boolean;
}

interface PendingSlot {
  reqId: number;
  worldIdx: number;
  chimpId: number;
  stage: 'kind' | 'target';
  request: KernelRequest;
  stage1Request?: KernelRequest;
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
  done: boolean;
  decisions: number;
  fallbacks: number;
  queuedStage2: Array<{ chimpId: number; request: KernelRequest }>;
}

let slots: SealedWorldSlot[] = [];
let cfg: Required<InitCfg> | null = null;
const pending = new Map<number, PendingSlot>();
let nextReqId = 1;
let tStart = 0;

function initWorlds(raw: InitCfg): void {
  cfg = {
    seeds: raw.seeds,
    burnInDays: raw.burnInDays ?? 0.5,
    days: raw.days,
    phaseMenu: raw.phaseMenu ?? false,
    flatMenu: raw.flatMenu ?? false,
    includeTensor: raw.includeTensor ?? false,
    includePacket: raw.includePacket ?? true,
    maxBatchSize: raw.maxBatchSize ?? 512,
    batchWindowTicks: raw.batchWindowTicks ?? 40,
    observerSeed: raw.observerSeed ?? 1,
    rulesOnly: raw.rulesOnly ?? false,
  };
  pending.clear();
  nextReqId = 1;
  tStart = performance.now();

  const params = { ...(workingBase as unknown as Record<string, number>), ...V2_BASE_SWITCHES };
  const burnTicks = Math.max(0, Math.round(cfg.burnInDays * TICKS_PER_DAY));
  const horizonTicks = Math.max(1, Math.round(cfg.days * TICKS_PER_DAY));

  slots = cfg.seeds.map((seed, worldIdx) => {
    const world = createWorld(seed, { profile: 'field', params });
    for (let t = 0; t < burnTicks; t++) tickWorld(world);

    if (!cfg!.rulesOnly) {
      world.modelPolicy = { ...world.modelPolicy, mode: 'lockstep' };
      for (const c of world.chimps) {
        if (!c.alive) continue;
        c.controller = c.age >= 8 ? 'model' : 'rules';
      }
    }

    const obsSeed = cfg!.observerSeed;
    const obs = createObserver(world, { seed: obsSeed, profile: PROFILES.field, truth: true, demography: false });
    const pobs = createObserver(world, { seed: obsSeed + 7919, profile: PROFILES.field, truth: true, followMode: 'party-larger', lite: true, pointIntervalMin: 2 });
    const mobs = createObserver(world, { seed: obsSeed + 2 * 7919, profile: PROFILES.field, truth: true, followMode: 'party-males', lite: true, pointIntervalMin: 1 });

    return {
      worldIdx,
      seed,
      world,
      obs,
      pobs,
      mobs,
      startTick: world.tick,
      endTick: world.tick + horizonTicks,
      done: false,
      decisions: 0,
      fallbacks: 0,
      queuedStage2: [],
    };
  });
}

function collectBatch(): Array<Record<string, unknown>> {
  if (!cfg) throw new Error('Not initialized');
  const out: Array<Record<string, unknown>> = [];
  const busyWorlds = new Set<number>();

  // 1. Drain Stage-2 first
  for (const s of slots) {
    if (s.done) continue;
    while (s.queuedStage2.length > 0 && out.length < cfg.maxBatchSize) {
      const q = s.queuedStage2.shift()!;
      const reqId = nextReqId++;
      pending.set(reqId, { reqId, worldIdx: s.worldIdx, chimpId: q.chimpId, stage: 'target', request: q.request });
      busyWorlds.add(s.worldIdx);
      out.push({
        reqId,
        worldIdx: s.worldIdx,
        chimpId: q.chimpId,
        stage: 'target',
        numOptions: q.request.options.length,
        ...(cfg.includeTensor ? { tensor: observeTensor(q.request.context) } : {}),
        ...(cfg.includePacket ? { packet: buildPacketV2(q.request.context) } : {}),
      });
    }
    if (s.queuedStage2.length > 0) busyWorlds.add(s.worldIdx);
  }

  // 2. Step worlds forward until we have a batch or all worlds reach endTick
  let pass = 0;
  while (out.length === 0 && slots.some(s => !s.done && !busyWorlds.has(s.worldIdx)) && pass < 2000) {
    pass++;
    for (const s of slots) {
      if (s.done || busyWorlds.has(s.worldIdx) || out.length >= cfg.maxBatchSize) continue;
      if (cfg.rulesOnly) {
        while (s.world.tick < s.endTick) {
          tickWorld(s.world);
          observerStep(s.obs, s.world);
          observerStep(s.pobs, s.world);
          observerStep(s.mobs, s.world);
        }
        s.done = true;
        continue;
      }

      const getWaiting = () => s.world.chimps.filter(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null);
      let waiting = getWaiting();
      while (!waiting.length && s.world.tick < s.endTick) {
        tickWorld(s.world);
        observerStep(s.obs, s.world);
        observerStep(s.pobs, s.world);
        observerStep(s.mobs, s.world);
        waiting = getWaiting();
      }
      if (waiting.length > 0 && cfg.batchWindowTicks > 0) {
        let extra = 0;
        while (extra < cfg.batchWindowTicks && s.world.tick < s.endTick && waiting.length < 48) {
          tickWorld(s.world);
          observerStep(s.obs, s.world);
          observerStep(s.pobs, s.world);
          observerStep(s.mobs, s.world);
          extra++;
          waiting = getWaiting();
        }
      }
      if (s.world.tick >= s.endTick && !waiting.length) { s.done = true; continue; }

      for (const c of waiting) {
        if (out.length >= cfg.maxBatchSize) break;
        const req = buildLegalRequest(s.world, c, { phaseMenu: cfg.phaseMenu, flat: cfg.flatMenu });
        if (req.options.length <= 1) {
          const ok = req.options.length === 1 && applyDecision(s.world, c.id, req.options[0], 'decide', req.context.version);
          if (!ok) { resolveByRules(s.world, c.id); s.fallbacks++; }
          else s.decisions++;
          continue;
        }
        const reqId = nextReqId++;
        pending.set(reqId, { reqId, worldIdx: s.worldIdx, chimpId: c.id, stage: 'kind', request: req, stage1Request: req });
        out.push({
          reqId,
          worldIdx: s.worldIdx,
          chimpId: c.id,
          stage: 'kind',
          numOptions: req.options.length,
          ...(cfg.includeTensor ? { tensor: observeTensor(req.context) } : {}),
          ...(cfg.includePacket ? { packet: buildPacketV2(req.context) } : {}),
        });
      }
      if (s.world.tick >= s.endTick && getWaiting().length === 0 && s.queuedStage2.length === 0 && out.every(o => o.worldIdx !== s.worldIdx)) {
        s.done = true;
      }
    }
  }
  return out;
}

function applyActions(actions: Array<{ reqId: number; index: number }>): void {
  for (const a of actions) {
    const p = pending.get(a.reqId);
    if (!p) throw new Error(`Unknown reqId ${a.reqId}`);
    pending.delete(a.reqId);
    const s = slots[p.worldIdx];
    const c = s.world.chimps.find(ch => ch.id === p.chimpId);
    if (!c || !c.alive) continue;
    const idx = Math.max(0, Math.min(p.request.options.length - 1, Math.trunc(a.index)));

    if (p.stage === 'kind' && p.stage1Request) {
      const req2 = legalTargetRequest(p.stage1Request, idx);
      if (req2) {
        s.queuedStage2.push({ chimpId: c.id, request: req2 });
        continue;
      }
    }
    const chosen = p.request.options[idx];
    const ok = applyDecision(s.world, c.id, chosen, 'decide', p.request.context.version);
    if (!ok) {
      resolveByRules(s.world, c.id);
      s.fallbacks++;
    } else {
      s.decisions++;
    }
  }
}

function finishAndScore() {
  if (!cfg) throw new Error('Not initialized');
  const results: FieldResult[] = slots.map(s => {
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
    return {
      seed: s.seed, days: cfg!.days, profile: 'field',
      hash: `${recordsHash(rec)}/${recordsHash(prec)}/${recordsHash(mrec)}`,
      wallMs: performance.now() - tStart, simMs: 0, observerMs: 0, experimentMs: 0, metricsMs: 0,
      values, s18, accuracy, encounterParty: encounterAccuracy(prec), counts,
    };
  });

  const params = { ...(workingBase as unknown as Record<string, number>), ...V2_BASE_SWITCHES };
  const card = scorecard(results, {
    profile: 'field', days: cfg.days, seeds: cfg.seeds, params,
    burnInDays: cfg.burnInDays, experimentsEvery: 0, truth: true,
    observerSeed: cfg.observerSeed, workers: 1, noPool: true, t0: tStart, poolMs: performance.now() - tStart,
  });

  const fz = frozen();
  const curHash = protocolHash();
  return {
    protocolHash: curHash,
    frozenProtocolHash: fz.hash,
    protocolHashMatch: curHash === fz.hash,
    summary: card.json.summary,
    decisions: slots.reduce((a, s) => a + s.decisions, 0),
    fallbacks: slots.reduce((a, s) => a + s.fallbacks, 0),
    deaths: results.reduce((a, r) => a + (r.counts.deaths ?? 0), 0),
    rows: card.json.rows,
  };
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line) as { cmd: string; config?: InitCfg; actions?: Array<{ reqId: number; index: number }> };
      if (msg.cmd === 'init') {
        initWorlds(msg.config!);
        const batch = collectBatch();
        const done = batch.length === 0 && pending.size === 0 && slots.every(s => s.done);
        send({ ok: true, done, batch, ...(done ? { scorecard: finishAndScore() } : {}) });
      } else if (msg.cmd === 'step') {
        applyActions(msg.actions ?? []);
        const batch = collectBatch();
        const done = batch.length === 0 && pending.size === 0 && slots.every(s => s.done);
        send({ ok: true, done, batch, ...(done ? { scorecard: finishAndScore() } : {}) });
      } else if (msg.cmd === 'close') {
        send({ ok: true, closed: true });
        process.exit(0);
      } else {
        throw new Error(`Unknown command: ${msg.cmd}`);
      }
    } catch (err) {
      send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

void main();
