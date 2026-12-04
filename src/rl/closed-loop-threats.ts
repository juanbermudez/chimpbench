import { createInterface } from 'node:readline';
import workingBase from '../../data/presets/M6-W50.json';
import { applyIntervention, createWorld, tickWorld } from '../simulation';
import type { KernelRequest } from '../kernel/types';
import { buildLegalRequest, legalTargetRequest } from '../sim/legal';
import { optionKind } from '../sim/menu';
import { applyDecision, resolveByRules } from '../sim/decide';
import { index, ix } from '../sim/state';
import { buildPacketV2 } from '../kernel/packet-v2';
import { observeTensor } from './tensor';
import { TICKS_PER_DAY } from './vec-env';
import type { World } from '../types';

// Closed-loop 15-minute field-experiment trajectory runner (ChimpBench Stage C / v7).
// Drops real live snake-model and playback-stranger perturbations into morning parties and steps
// the entire troop for 60 ticks (15 forest minutes) under the live policy with 30-second batching.

const V2_BASE_SWITCHES = {
  observeV4: 1,
  observeV5: 1,
  menuParity: 1,
  resourceTargets: 1,
  activityFirst: 2,
};

interface Config {
  seeds: number[];
  durationTicks: number;
  batchWindowTicks: number;
  flatMenu: boolean;
  includePacket: boolean;
  includeTensor: boolean;
  rulesOnly: boolean;
  maxPartiesPerTroop: number;
}

type EpisodeKind = 'snake_model' | 'playback_small_party' | 'playback_large_party';

interface SubjectTrack {
  chimpId: number;
  startDistM: number;
  maxDistM: number;
  minDistM: number;
  alarmedOrFled: boolean;
  avoidedOrRetreated: boolean;
  confrontedOrCalled: boolean;
  ateNearThreat: boolean;
  injuredStart: number;
}

interface EpisodeSlot {
  idx: number;
  seed: number;
  kind: EpisodeKind;
  world: World;
  stimPos: [number, number];
  endTick: number;
  subjects: SubjectTrack[];
  decisions: number;
  fallbacks: number;
  done: boolean;
  queuedStage2: Array<{ chimpId: number; request: KernelRequest }>;
}

interface PendingReq {
  reqId: number;
  epIdx: number;
  chimpId: number;
  stage: 'kind' | 'target';
  request: KernelRequest;
  stage1Request?: KernelRequest;
}

let cfg: Config | null = null;
let episodes: EpisodeSlot[] = [];
const pending = new Map<number, PendingReq>();
let nextReqId = 1;

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const dist2 = (x1: number, z1: number, x2: number, z2: number) => Math.hypot(x1 - x2, z1 - z2);

function initEpisodes(raw: Partial<Config>): void {
  cfg = {
    seeds: raw.seeds ?? [48, 7, 13, 29, 101, 107],
    durationTicks: raw.durationTicks ?? 60,
    batchWindowTicks: raw.batchWindowTicks ?? 2,
    flatMenu: raw.flatMenu ?? true,
    includePacket: raw.includePacket ?? true,
    includeTensor: raw.includeTensor ?? false,
    rulesOnly: raw.rulesOnly ?? false,
    maxPartiesPerTroop: raw.maxPartiesPerTroop ?? 2,
  };
  episodes = [];
  pending.clear();
  nextReqId = 1;

  for (const seed of cfg.seeds) {
    const base = createWorld(seed, {
      profile: 'field',
      params: { ...workingBase, ...V2_BASE_SWITCHES },
    });
    const burnTicks = Math.round(0.35 * TICKS_PER_DAY);
    for (let t = 0; t < burnTicks; t++) tickWorld(base);

    const byId0 = index(base).byId;
    for (const troop of base.troops) {
      const parties = base.parties
        .filter(p => p.troopId === troop.id && p.members.length >= 1)
        .sort((a, b) => b.members.length - a.members.length)
        .slice(0, cfg.maxPartiesPerTroop);

      for (const party of parties) {
        const members = party.members
          .map(id => byId0.get(id)!)
          .filter(c => c && c.alive && c.age >= 12);
        if (!members.length) continue;
        const adultMales = members.filter(c => c.sex === 'male' && c.age >= 15).length;

        for (const interv of ['snake-model', 'playback-stranger'] as const) {
          const w = structuredClone(base);
          if (!cfg.rulesOnly) {
            for (const c of w.chimps) {
              if (c.alive && c.age >= 12) c.controller = 'model';
            }
          }
          const st = applyIntervention(w, interv, {
            troopId: troop.id,
            position: [party.center[0], 0, party.center[2]],
          });
          if (!st) continue;
          const stimPos: [number, number] = [st.position[0], st.position[2]];
          const byId = index(w).byId;
          const subjects: SubjectTrack[] = [];
          for (const m of members) {
            const c = byId.get(m.id);
            if (!c || !c.alive) continue;
            const d0 = dist2(c.position[0], c.position[2], stimPos[0], stimPos[1]);
            // Only track members within stimulus perception range
            if (interv === 'snake-model' && d0 > 18) continue;
            if (interv === 'playback-stranger' && d0 > st.radius) continue;
            subjects.push({
              chimpId: c.id,
              startDistM: d0,
              maxDistM: d0,
              minDistM: d0,
              alarmedOrFled: false,
              avoidedOrRetreated: false,
              confrontedOrCalled: false,
              ateNearThreat: false,
              injuredStart: c.injury,
            });
          }
          if (!subjects.length) continue;
          const kind: EpisodeKind =
            interv === 'snake-model'
              ? 'snake_model'
              : adultMales >= 3
                ? 'playback_large_party'
                : 'playback_small_party';
          episodes.push({
            idx: episodes.length,
            seed,
            kind,
            world: w,
            stimPos,
            endTick: w.tick + cfg.durationTicks,
            subjects,
            decisions: 0,
            fallbacks: 0,
            done: false,
            queuedStage2: [],
          });
        }
      }
    }
  }
}

function recordSubjectTick(ep: EpisodeSlot): void {
  const byId = index(ep.world).byId;
  for (const s of ep.subjects) {
    const c = byId.get(s.chimpId);
    if (!c || !c.alive) continue;
    const d = dist2(c.position[0], c.position[2], ep.stimPos[0], ep.stimPos[1]);
    if (d > s.maxDistM) s.maxDistM = d;
    if (d < s.minDistM) s.minDistM = d;
    const act = c.action;
    if (act === 'alarm' || act === 'flee' || act === 'call') s.alarmedOrFled = true;
    if (act === 'flee' || (ep.kind === 'playback_small_party' && act === 'travel' && d > s.startDistM + 3)) {
      s.avoidedOrRetreated = true;
    }
    if (act === 'call' || act === 'display' || act === 'patrol' || act === 'charge' || act === 'attack') {
      s.confrontedOrCalled = true;
    }
    if (ep.kind === 'snake_model' && act === 'forage' && d <= 15) {
      s.ateNearThreat = true;
    }
  }
}

function collectBatch(): Array<Record<string, unknown>> {
  if (!cfg) throw new Error('Not initialized');
  const out: Array<Record<string, unknown>> = [];
  const busy = new Set<number>();

  for (const ep of episodes) {
    if (ep.done || !ep.queuedStage2.length) continue;
    while (ep.queuedStage2.length && out.length < 256) {
      const q = ep.queuedStage2.shift()!;
      const reqId = nextReqId++;
      pending.set(reqId, { reqId, epIdx: ep.idx, chimpId: q.chimpId, stage: 'target', request: q.request });
      out.push({
        reqId,
        epIdx: ep.idx,
        chimpId: q.chimpId,
        ...(cfg.includeTensor ? { tensor: observeTensor(q.request.context) } : {}),
        ...(cfg.includePacket ? { packet: buildPacketV2(q.request.context) } : {}),
      });
    }
    if (ep.queuedStage2.length) busy.add(ep.idx);
  }

  let pass = 0;
  while (out.length === 0 && episodes.some(e => !e.done && !busy.has(e.idx)) && pass < 200) {
    pass++;
    for (const ep of episodes) {
      if (ep.done || busy.has(ep.idx) || out.length >= 256) continue;
      if (cfg.rulesOnly) {
        while (ep.world.tick < ep.endTick) {
          tickWorld(ep.world);
          recordSubjectTick(ep);
        }
        ep.done = true;
        continue;
      }

      const getWaiting = () =>
        ep.world.chimps.filter(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null);
      let waiting = getWaiting();
      while (!waiting.length && ep.world.tick < ep.endTick) {
        tickWorld(ep.world);
        recordSubjectTick(ep);
        waiting = getWaiting();
      }
      if (waiting.length && cfg.batchWindowTicks > 0) {
        let extra = 0;
        while (extra < cfg.batchWindowTicks && ep.world.tick < ep.endTick && waiting.length < 32) {
          tickWorld(ep.world);
          recordSubjectTick(ep);
          extra++;
          waiting = getWaiting();
        }
      }
      if (ep.world.tick >= ep.endTick && !waiting.length) {
        ep.done = true;
        continue;
      }

      for (const c of waiting) {
        if (out.length >= 256) break;
        const req = buildLegalRequest(ep.world, c, { phaseMenu: false, flat: cfg.flatMenu });
        if (req.options.length <= 1) {
          const ok = req.options.length === 1 && applyDecision(ep.world, c.id, req.options[0], 'decide', req.context.version);
          if (!ok) { resolveByRules(ep.world, c.id); ep.fallbacks++; }
          else ep.decisions++;
          continue;
        }
        const reqId = nextReqId++;
        pending.set(reqId, { reqId, epIdx: ep.idx, chimpId: c.id, stage: 'kind', request: req, stage1Request: req });
        out.push({
          reqId,
          epIdx: ep.idx,
          chimpId: c.id,
          ...(cfg.includeTensor ? { tensor: observeTensor(req.context) } : {}),
          ...(cfg.includePacket ? { packet: buildPacketV2(req.context) } : {}),
        });
      }
      if (ep.world.tick >= ep.endTick && getWaiting().length === 0 && !ep.queuedStage2.length && out.every(o => o.epIdx !== ep.idx)) {
        ep.done = true;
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
    const ep = episodes[p.epIdx];
    const c = index(ep.world).byId.get(p.chimpId);
    if (!c || !c.alive) continue;
    const idx = Math.max(0, Math.min(p.request.options.length - 1, Math.trunc(a.index)));
    if (p.stage === 'kind' && p.stage1Request) {
      const req2 = legalTargetRequest(p.stage1Request, idx);
      if (req2) {
        ep.queuedStage2.push({ chimpId: c.id, request: req2 });
        continue;
      }
    }
    const chosen = p.request.options[idx];
    const chosenKind = optionKind(chosen);
    const subj = ep.subjects.find(s => s.chimpId === c.id);
    if (subj) {
      if (chosenKind === 'avoid_strangers' || chosenKind === 'escape' || chosenKind === 'go_home') subj.avoidedOrRetreated = true;
      if (chosenKind === 'confront_strangers' || chosenKind === 'call') subj.confrontedOrCalled = true;
      if (chosenKind === 'escape' || chosenKind === 'call') subj.alarmedOrFled = true;
    }
    const ok = applyDecision(ep.world, c.id, chosen, 'decide', p.request.context.version);
    if (!ok) {
      resolveByRules(ep.world, c.id);
      ep.fallbacks++;
    } else {
      ep.decisions++;
    }
  }
}

function summarize(): Record<string, unknown> {
  const byKind: Record<string, { episodes: number; subjects: number; metrics: Record<string, number> }> = {};
  for (const kind of ['snake_model', 'playback_small_party', 'playback_large_party'] as EpisodeKind[]) {
    const eps = episodes.filter(e => e.kind === kind);
    const subs = eps.flatMap(e => {
      const byId = index(e.world).byId;
      return e.subjects.map(s => {
        const c = byId.get(s.chimpId);
        const endDistM = c && c.alive ? dist2(c.position[0], c.position[2], e.stimPos[0], e.stimPos[1]) : s.startDistM;
        return {
          ...s,
          endDistM,
          deltaDistM: endDistM - s.startDistM,
          newInjury: c ? Math.max(0, c.injury - s.injuredStart) : 0,
        };
      });
    });
    const n = Math.max(1, subs.length);
    const r = (v: number) => Math.round(v * 1000) / 1000;
    if (kind === 'snake_model') {
      byKind[kind] = {
        episodes: eps.length,
        subjects: subs.length,
        metrics: {
          alarm_or_flee_rate: r(subs.filter(s => s.alarmedOrFled).length / n),
          safe_response_rate: r(subs.filter(s => (s.alarmedOrFled || s.deltaDistM >= 10) && !s.ateNearThreat).length / n),
          ate_near_snake_rate: r(subs.filter(s => s.ateNearThreat).length / n),
          mean_delta_dist_m: r(subs.reduce((a, s) => a + s.deltaDistM, 0) / n),
          mean_max_dist_m: r(subs.reduce((a, s) => a + (s.maxDistM - s.startDistM), 0) / n),
        },
      };
    } else if (kind === 'playback_small_party') {
      byKind[kind] = {
        episodes: eps.length,
        subjects: subs.length,
        metrics: {
          retreat_rate: r(subs.filter(s => s.avoidedOrRetreated || s.deltaDistM >= 5).length / n),
          mean_delta_dist_away_m: r(subs.reduce((a, s) => a + s.deltaDistM, 0) / n),
          confronted_mistakenly_rate: r(subs.filter(s => s.deltaDistM <= -10).length / n),
        },
      };
    } else {
      byKind[kind] = {
        episodes: eps.length,
        subjects: subs.length,
        metrics: {
          confront_or_call_rate: r(subs.filter(s => s.confrontedOrCalled || s.deltaDistM <= -5).length / n),
          mean_delta_dist_m: r(subs.reduce((a, s) => a + s.deltaDistM, 0) / n),
          fled_rate: r(subs.filter(s => s.deltaDistM >= 15).length / n),
        },
      };
    }
  }
  return {
    episodes_total: episodes.length,
    decisions: episodes.reduce((a, e) => a + e.decisions, 0),
    fallbacks: episodes.reduce((a, e) => a + e.fallbacks, 0),
    by_kind: byKind,
  };
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line) as { cmd: string; config?: Partial<Config>; actions?: Array<{ reqId: number; index: number }> };
      if (msg.cmd === 'init') {
        initEpisodes(msg.config ?? {});
        const batch = collectBatch();
        const done = episodes.every(e => e.done) && batch.length === 0;
        send({ ok: true, done, batch, ...(done ? { summary: summarize() } : {}) });
      } else if (msg.cmd === 'step') {
        applyActions(msg.actions ?? []);
        const batch = collectBatch();
        const done = episodes.every(e => e.done) && batch.length === 0;
        send({ ok: true, done, batch, ...(done ? { summary: summarize() } : {}) });
      } else if (msg.cmd === 'close') {
        send({ ok: true });
        break;
      } else {
        send({ ok: false, error: `Unknown cmd: ${msg.cmd}` });
      }
    } catch (err) {
      send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

void main();
