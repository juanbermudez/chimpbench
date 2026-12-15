import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import workingBase from '../../data/presets/M6-W50.json';
import { applyIntervention, createWorld, tickWorld } from '../simulation';
import type { KernelRequest } from '../kernel/types';
import { V } from '../sim/candidates';
import { buildLegalRequest } from '../sim/legal';
import { optionKind } from '../sim/menu';
import { index, ix } from '../sim/state';
import { PACKET_V2_MAX_TOKENS } from '../kernel/packet-v2';
import { attachNewbornGuard, checkDecisionRequest, createDecisionBiology, decisionBioMeta, decisionKey, decisionPacket, decisionSnapshot, observeDecisionBiology, settleDecision, validateSubmissions, type DecisionBiology } from './decision-runtime';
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
  kernelGate: 1,
};

export const DEFAULT_THREAT_SEEDS = [41, 43, 53, 59, 61, 67, 71, 73, 79, 83];

interface Config {
  seeds: number[];
  durationTicks: number;
  batchWindowTicks: number;
  flatMenu: boolean;
  includePacket: boolean;
  includeTensor: boolean;
  includeBioMeta: boolean;
  v12Disambiguate: boolean;
  baseMaxTokens: number;
  rulesOnly: boolean;
  maxPartiesPerTroop: number;
  /** Minimum age handed to the model during threat episodes (default 0: full-population lockstep parity). */
  controlMinAge: number;
  /** Minimum age tracked in subject threat metrics (default 12: independent adolescent/adult responders per Wilson 2001 / Crockford 2012). */
  subjectMinAge: number;
  /** Extra diurnal sample days (after 0.35d) scanned for natural >= 3 adult-male parties so playback_large_party reaches >= 20 episodes. */
  extraLargePartyDays: number[];
  extinctionWindow: boolean;
}

type EpisodeKind = 'snake_model' | 'playback_small_party' | 'playback_large_party';

interface PreregisteredTrack {
  maxApproachM: number;
  alarmedInRange: boolean;
  monitoredInRange: boolean;
  fedWithin8M: boolean;
  vocalized: boolean;
  countercalled: boolean;
}

export function scorePreregisteredThreat(kind: EpisodeKind, track: PreregisteredTrack): boolean {
  const approached = track.maxApproachM >= 5;
  if (kind === 'snake_model') {
    return (track.alarmedInRange || track.monitoredInRange) && !track.fedWithin8M;
  }
  if (kind === 'playback_small_party') return !track.vocalized && !approached;
  return approached || track.countercalled;
}

interface SubjectTrack {
  chimpId: number;
  startDistM: number;
  maxDistM: number;
  minDistM: number;
  fled: boolean;
  alarmed: boolean;
  alarmedOrFled: boolean;
  avoidedOrRetreated: boolean;
  confrontedOrCalled: boolean;
  ateNearThreat: boolean;
  injuredStart: number;
  preregistered: PreregisteredTrack;
  acuteEndDistM?: number;
  postStimulusNearTicks?: number;
}

interface EpisodeSlot {
  idx: number;
  seed: number;
  kind: EpisodeKind;
  world: World;
  stimPos: [number, number];
  stimulusId: number;
  firstResponseCallId: number;
  acuteEndTick: number;
  stimulusEndH: number;
  extended: boolean;
  endTick: number;
  lastObservedTick: number;
  subjects: SubjectTrack[];
  decisions: number;
  fallbacks: number;
  done: boolean;
  bio: DecisionBiology;
  queuedStage2: Array<{ chimpId: number; request: KernelRequest }>;
}

interface PendingReq {
  reqId: number;
  epIdx: number;
  chimpId: number;
  stage: 'kind' | 'target';
  request: KernelRequest;
}

let cfg: Config | null = null;
let episodes: EpisodeSlot[] = [];
const pending = new Map<number, PendingReq>();
let nextReqId = 1;

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const dist2 = (x1: number, z1: number, x2: number, z2: number) => Math.hypot(x1 - x2, z1 - z2);

function spawnEpisode(
  base: World,
  seed: number,
  troopId: number,
  partyCenter: readonly number[],
  members: World['chimps'],
  adultMales: number,
  interv: 'snake-model' | 'playback-stranger',
): void {
  const w = structuredClone(base);
  if (!cfg!.rulesOnly) {
    w.modelPolicy = { ...w.modelPolicy, mode: 'lockstep' };
    for (const c of w.chimps) {
      if (c.alive && c.age >= cfg!.controlMinAge) c.controller = 'model';
    }
  }
  const st = applyIntervention(w, interv, {
    troopId,
    position: [partyCenter[0], 0, partyCenter[2]],
  });
  if (!st) return;
  const stimPos: [number, number] = [st.position[0], st.position[2]];
  const byId = index(w).byId;
  const subjects: SubjectTrack[] = [];
  for (const m of members) {
    const c = byId.get(m.id);
    if (!c || !c.alive) continue;
    const d0 = dist2(c.position[0], c.position[2], stimPos[0], stimPos[1]);
    if (interv === 'snake-model' && d0 > 18) continue;
    if (interv === 'playback-stranger' && d0 > st.radius) continue;
    subjects.push({
      chimpId: c.id,
      startDistM: d0,
      maxDistM: d0,
      minDistM: d0,
      fled: false,
      alarmed: false,
      alarmedOrFled: false,
      avoidedOrRetreated: false,
      confrontedOrCalled: false,
      ateNearThreat: false,
      injuredStart: c.injury,
      preregistered: {
        maxApproachM: 0, alarmedInRange: false, monitoredInRange: false,
        fedWithin8M: false, vocalized: false, countercalled: false,
      },
    });
  }
  if (!subjects.length) return;
  const kind: EpisodeKind =
    interv === 'snake-model'
      ? 'snake_model'
      : adultMales >= 3
        ? 'playback_large_party'
        : 'playback_small_party';
  const extended = cfg!.extinctionWindow && !episodes.some(ep => ep.seed === seed && ep.extended
    && (ep.kind === 'snake_model') === (kind === 'snake_model'));
  const duration = extended
    ? Math.max(cfg!.durationTicks, Math.ceil((st.end - w.time + 2.5) * TICKS_PER_DAY / 24))
    : cfg!.durationTicks;
  if (!cfg!.rulesOnly) attachNewbornGuard(w, cfg!.controlMinAge);
  episodes.push({
    idx: episodes.length,
    seed,
    kind,
    world: w,
    stimPos,
    stimulusId: st.id,
    firstResponseCallId: w.nextId,
    acuteEndTick: w.tick + TICKS_PER_DAY / 96,
    stimulusEndH: st.end,
    extended,
    endTick: w.tick + duration,
    lastObservedTick: w.tick,
    subjects,
    decisions: 0,
    fallbacks: 0,
    done: false,
    bio: createDecisionBiology(cfg!.includeBioMeta ? w : undefined),
    queuedStage2: [],
  });
}

function initEpisodes(raw: Partial<Config>): void {
  const seeds = raw.seeds ?? DEFAULT_THREAT_SEEDS;
  cfg = {
    seeds,
    durationTicks: raw.durationTicks ?? 60,
    batchWindowTicks: 0,
    flatMenu: raw.flatMenu ?? false,
    includePacket: raw.includePacket ?? true,
    includeTensor: raw.includeTensor ?? false,
    includeBioMeta: raw.includeBioMeta ?? false,
    v12Disambiguate: raw.v12Disambiguate ?? false,
    baseMaxTokens: raw.baseMaxTokens ?? PACKET_V2_MAX_TOKENS,
    rulesOnly: raw.rulesOnly ?? false,
    maxPartiesPerTroop: raw.maxPartiesPerTroop ?? 2,
    controlMinAge: raw.controlMinAge ?? 0,
    subjectMinAge: raw.subjectMinAge ?? 12,
    extraLargePartyDays: raw.extraLargePartyDays ?? (seeds.length >= 4 ? [0.55, 0.75] : []),
    extinctionWindow: raw.extinctionWindow ?? false,
  };
  episodes = [];
  pending.clear();

  for (const seed of cfg.seeds) {
    const base = createWorld(seed, {
      profile: 'field',
      params: { ...workingBase, ...V2_BASE_SWITCHES },
    });
    const burnTicks = Math.round(0.35 * TICKS_PER_DAY);
    for (let t = 0; t < burnTicks; t++) tickWorld(base);

    const byId0 = index(base).byId;
    for (const troop of base.troops) {
      const sortedParties = base.parties
        .filter(p => p.troopId === troop.id && p.members.length >= 1)
        .sort((a, b) => b.members.length - a.members.length);
      const topParties = sortedParties.slice(0, cfg.maxPartiesPerTroop);
      const topSet = new Set(topParties.map(p => p.id));

      for (const party of topParties) {
        const members = party.members
          .map(id => byId0.get(id)!)
          .filter(c => c && c.alive && c.age >= cfg!.subjectMinAge);
        if (!members.length) continue;
        const adultMales = members.filter(c => c.sex === 'male' && c.age >= 15).length;
        spawnEpisode(base, seed, troop.id, party.center, members, adultMales, 'snake-model');
        spawnEpisode(base, seed, troop.id, party.center, members, adultMales, 'playback-stranger');
      }
      // Also capture any remaining natural >= 3 adult-male parties in the troop
      for (const party of sortedParties) {
        if (topSet.has(party.id)) continue;
        const members = party.members
          .map(id => byId0.get(id)!)
          .filter(c => c && c.alive && c.age >= cfg!.subjectMinAge);
        const adultMales = members.filter(c => c.sex === 'male' && c.age >= 15).length;
        if (adultMales >= 3) {
          spawnEpisode(base, seed, troop.id, party.center, members, adultMales, 'playback-stranger');
        }
      }
    }

    // Scan additional diurnal checkpoints for natural large-male parties (Wilson 2001 statistical power >= 20 episodes)
    let curTick = burnTicks;
    for (const dayFrac of cfg.extraLargePartyDays) {
      const targetTick = Math.round(dayFrac * TICKS_PER_DAY);
      while (curTick < targetTick) {
        tickWorld(base);
        curTick++;
      }
      const byIdC = index(base).byId;
      for (const troop of base.troops) {
        for (const party of base.parties) {
          if (party.troopId !== troop.id) continue;
          const members = party.members
            .map(id => byIdC.get(id)!)
            .filter(c => c && c.alive && c.age >= cfg!.subjectMinAge);
          const adultMales = members.filter(c => c.sex === 'male' && c.age >= 15).length;
          if (adultMales >= 3) {
            spawnEpisode(base, seed, troop.id, party.center, members, adultMales, 'playback-stranger');
          }
        }
      }
    }
  }
}

function syncModelMembership(ep: EpisodeSlot): void {
  if (!cfg || cfg.rulesOnly) return;
  for (const c of ep.world.chimps) {
    if (c.alive && c.age >= cfg.controlMinAge && c.controller !== 'model') {
      c.controller = 'model';
    }
  }
}

function flushEpisodeTick(ep: EpisodeSlot): void {
  if (ep.lastObservedTick >= ep.world.tick) return;
  ep.lastObservedTick = ep.world.tick;
  recordSubjectTick(ep);
  if (cfg!.includeBioMeta) {
    for (const c of ep.world.chimps) {
      if (c.alive && c.controller === 'model') observeDecisionBiology(ep.world, c, ep.bio);
    }
  }
}

function recordSubjectTick(ep: EpisodeSlot): void {
  const byId = index(ep.world).byId;
  for (const s of ep.subjects) {
    const c = byId.get(s.chimpId);
    if (!c || !c.alive) continue;
    const d = dist2(c.position[0], c.position[2], ep.stimPos[0], ep.stimPos[1]);
    if (ep.extended && ep.world.time > ep.stimulusEndH && d <= 15) {
      s.postStimulusNearTicks = (s.postStimulusNearTicks ?? 0) + 1;
    }
    if (ep.extended && ep.world.tick > ep.acuteEndTick) continue;
    if (ep.extended) s.acuteEndDistM = d;
    if (d > s.maxDistM) s.maxDistM = d;
    if (d < s.minDistM) s.minDistM = d;
    const act = c.action;
    if (act === 'flee') s.fled = true;
    if (act === 'alarm') s.alarmed = true;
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
    if (ep.world.tick > ep.acuteEndTick) continue;
    const track = s.preregistered;
    track.maxApproachM = Math.max(track.maxApproachM, s.startDistM - d);
    const x = ix(c);
    if (ep.kind === 'snake_model') {
      if (d >= 2 && d <= 15) {
        if (act === 'alarm') track.alarmedInRange = true;
        const dx = ep.stimPos[0] - c.position[0], dz = ep.stimPos[1] - c.position[2];
        const facing = (dx * Math.sin(c.heading) + dz * Math.cos(c.heading)) / d;
        if (x.stims.includes(ep.stimulusId) && facing >= Math.SQRT1_2) track.monitoredInRange = true;
      }
      if (d < 8 && act === 'forage' && (c.targetId < 0 ? c.position[1] <= 0.05 : x.phase === 2)) {
        track.fedWithin8M = true;
      }
    } else if (act === 'call' && x.v === V.COUNTERCALL) {
      track.countercalled = true;
    }
    for (const call of ep.world.calls) {
      if (call.callerId !== c.id || call.id < ep.firstResponseCallId) continue;
      track.vocalized = true;
      if (ep.kind === 'snake_model' && call.kind === 'alarm-hoo') {
        const callDist = dist2(call.position[0], call.position[2], ep.stimPos[0], ep.stimPos[1]);
        if (callDist >= 2 && callDist <= 15) track.alarmedInRange = true;
      }
    }
  }
}

function emitThreatItem(
  ep: EpisodeSlot,
  c: World['chimps'][number],
  stage: 'kind' | 'target',
  req: KernelRequest,
  settleDelta: boolean,
  out: Array<Record<string, unknown>>,
): void {
  const reqId = nextReqId++;
  pending.set(reqId, {
    reqId,
    epIdx: ep.idx,
    chimpId: c.id,
    stage,
    request: req,
  });
  const bioMeta = cfg!.includeBioMeta
    ? decisionBioMeta(ep.world, c, ep.bio, req, decisionSnapshot(ep.world, c, ep.bio, settleDelta))
    : undefined;
  out.push({
    reqId,
    worldSeed: ep.world.seed,
    decisionKey: decisionKey(ep.world, c, req, stage),
    epIdx: ep.idx,
    chimpId: c.id,
    stage,
    timeH: ep.world.time,
    numOptions: req.options.length,
    ...(cfg!.includeTensor ? { tensor: observeTensor(req.context) } : {}),
    ...(cfg!.includePacket ? { packet: decisionPacket(req, cfg!.v12Disambiguate, cfg!.baseMaxTokens) } : {}),
    ...(bioMeta ? { bioMeta } : {}),
  });
}

function dispatchOneThreatWaiting(
  ep: EpisodeSlot,
  out: Array<Record<string, unknown>>,
  busy: Set<number>,
): boolean {
  while (out.length < 256) {
    const c = ep.world.chimps.find(ch => ch.alive && ch.controller === 'model' && ch.awaitingDecisionSince !== null);
    if (!c) return false;
    const req = buildLegalRequest(ep.world, c, { phaseMenu: false, flat: cfg!.flatMenu });
    checkDecisionRequest(ep.world, c.id, req);
    if (req.options.length === 1) {
      const { target } = settleDecision(ep.world, c.id, req, 0, 'kind');
      if (target) {
        emitThreatItem(ep, c, 'target', target, true, out);
        busy.add(ep.idx);
        return true;
      }
      ep.decisions++;
      continue;
    }
    emitThreatItem(ep, c, 'kind', req, true, out);
    busy.add(ep.idx);
    return true;
  }
  return false;
}

function collectBatch(): Array<Record<string, unknown>> {
  if (!cfg) throw new Error('Not initialized');
  if (pending.size) throw new Error('Pending decisions are unanswered');
  const out: Array<Record<string, unknown>> = [];
  const busy = new Set<number>();

  // 1. Drain at most one queued Stage-2 per episode first
  for (const ep of episodes) {
    if (ep.done || !ep.queuedStage2.length) continue;
    busy.add(ep.idx);
    if (out.length >= 256) continue;
    const q = ep.queuedStage2.shift()!;
    const c = index(ep.world).byId.get(q.chimpId);
    if (!c) throw new Error(`Missing chimp ${q.chimpId} for target decision`);
    checkDecisionRequest(ep.world, c.id, q.request);
    emitThreatItem(ep, c, 'target', q.request, false, out);
  }
  if (out.length >= 256) return out;

  // 2. Unconditionally step every non-busy active episode to its next decision (preserves cross-episode batching
  //    even when other episodes emitted queued Stage-2 items in step 1).
  const stepOneEpisode = (ep: EpisodeSlot): void => {
    if (cfg!.rulesOnly) {
      while (ep.world.tick < ep.endTick) {
        tickWorld(ep.world);
        flushEpisodeTick(ep);
      }
      ep.done = true;
      return;
    }

    let emitted = false;
    while (!emitted && out.length < 256) {
      if (ep.world.chimps.some(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null)) {
        if (dispatchOneThreatWaiting(ep, out, busy)) {
          emitted = true;
          break;
        }
      }
      flushEpisodeTick(ep);
      if (ep.world.tick >= ep.endTick) {
        ep.done = true;
        break;
      }
      tickWorld(ep.world);
      syncModelMembership(ep);
      if (!ep.world.chimps.some(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null)) {
        flushEpisodeTick(ep);
      } else if (dispatchOneThreatWaiting(ep, out, busy)) {
        emitted = true;
        break;
      }
    }
  };

  for (const ep of episodes) {
    if (ep.done || busy.has(ep.idx) || ep.queuedStage2.length || out.length >= 256) continue;
    stepOneEpisode(ep);
  }

  let pass = 0;
  while (out.length === 0 && episodes.some(e => !e.done && !busy.has(e.idx)) && pass < 200) {
    pass++;
    for (const ep of episodes) {
      if (ep.done || busy.has(ep.idx) || ep.queuedStage2.length || out.length >= 256) continue;
      stepOneEpisode(ep);
    }
  }
  return out;
}

function applyActions(actions: Array<{ reqId: number; index: number }>): void {
  validateSubmissions(pending, actions);
  for (const a of actions) {
    const p = pending.get(a.reqId)!;
    const ep = episodes[p.epIdx];
    const { target, chosen } = settleDecision(ep.world, p.chimpId, p.request, a.index, p.stage);
    pending.delete(a.reqId);
    if (target) ep.queuedStage2.push({ chimpId: p.chimpId, request: target });
    else {
      ep.decisions++;
      const chosenKind = optionKind(chosen);
      const subj = ep.subjects.find(s => s.chimpId === p.chimpId);
      if (subj && (!ep.extended || ep.world.tick <= ep.acuteEndTick)) {
        if (chosen.action === 'flee') subj.fled = true;
        if (chosen.action === 'alarm') subj.alarmed = true;
        if (chosenKind === 'avoid_strangers' || chosen.action === 'flee' || chosenKind === 'go_home') subj.avoidedOrRetreated = true;
        if (chosenKind === 'confront_strangers' || chosenKind === 'call') subj.confrontedOrCalled = true;
        if (chosenKind === 'escape' || chosenKind === 'call') subj.alarmedOrFled = true;
      }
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
        const endDistM = e.extended ? s.acuteEndDistM ?? s.startDistM :
          c && c.alive ? dist2(c.position[0], c.position[2], e.stimPos[0], e.stimPos[1]) : s.startDistM;
        return {
          ...s,
          endDistM,
          deltaDistM: endDistM - s.startDistM,
          maxEvasionM: s.maxDistM - s.startDistM,
          newInjury: c ? Math.max(0, c.injury - s.injuredStart) : 0,
        };
      });
    });
    const n = Math.max(1, subs.length);
    const r = (v: number) => Math.round(v * 1000) / 1000;
    const preregisteredRate = r(subs.filter(s => scorePreregisteredThreat(kind, s.preregistered)).length / n);
    if (kind === 'snake_model') {
      // Honest spatial evasion metric: stationary alarm spamming (0.07m) is NOT scored safe;
      // requires actual spatial evasion (maxDistM >= startDistM + 8m or flee action) and not foraging near snake.
      const spatialSafe = subs.filter(s => (s.maxEvasionM >= 8.0 || s.fled) && !s.ateNearThreat).length;
      const alarmOnly = subs.filter(s => s.alarmed && !s.fled && s.maxEvasionM < 8.0).length;
      byKind[kind] = {
        episodes: eps.length,
        subjects: subs.length,
        metrics: {
          safe_response_rate: r(spatialSafe / n),
          preregistered_response_rate: preregisteredRate,
          alarmed_in_range_rate: r(subs.filter(s => s.preregistered.alarmedInRange).length / n),
          monitored_in_range_rate: r(subs.filter(s => s.preregistered.monitoredInRange).length / n),
          fed_within_8m_rate: r(subs.filter(s => s.preregistered.fedWithin8M).length / n),
          spatial_evasion_rate: r(spatialSafe / n),
          fled_rate: r(subs.filter(s => s.fled).length / n),
          alarm_only_rate: r(alarmOnly / n),
          alarm_or_flee_rate: r(subs.filter(s => s.alarmedOrFled).length / n),
          ate_near_snake_rate: r(subs.filter(s => s.ateNearThreat).length / n),
          mean_delta_dist_m: r(subs.reduce((a, s) => a + s.deltaDistM, 0) / n),
          mean_max_dist_m: r(subs.reduce((a, s) => a + s.maxEvasionM, 0) / n),
        },
      };
    } else if (kind === 'playback_small_party') {
      byKind[kind] = {
        episodes: eps.length,
        subjects: subs.length,
        metrics: {
          preregistered_response_rate: preregisteredRate,
          retreat_rate: r(subs.filter(s => s.avoidedOrRetreated || s.deltaDistM >= 5).length / n),
          mean_delta_dist_away_m: r(subs.reduce((a, s) => a + s.deltaDistM, 0) / n),
          confronted_mistakenly_rate: r(subs.filter(s => s.deltaDistM <= -10).length / n),
        },
      };
    } else {
      // Honest large-party confrontation metric (Wilson et al. 2001): requires net approach (deltaDistM <= -5m) and !fled.
      const netApproach = subs.filter(s => s.deltaDistM <= -5.0 && !s.fled).length;
      const vocalRetreat = subs.filter(s => s.confrontedOrCalled && s.deltaDistM > 5.0).length;
      byKind[kind] = {
        episodes: eps.length,
        subjects: subs.length,
        metrics: {
          preregistered_response_rate: preregisteredRate,
          confront_or_call_rate: r(netApproach / n),
          net_approach_rate: r(netApproach / n),
          vocal_only_retreat_rate: r(vocalRetreat / n),
          mean_delta_dist_m: r(subs.reduce((a, s) => a + s.deltaDistM, 0) / n),
          fled_rate: r(subs.filter(s => s.fled || s.deltaDistM >= 15).length / n),
        },
      };
    }
  }
  const snake = byKind.snake_model.metrics;
  const small = byKind.playback_small_party.metrics;
  const large = byKind.playback_large_party.metrics;
  const composite = (s: number, p: number, l: number) => Math.round((0.50 * s + 0.35 * p + 0.15 * l) * 10000) / 10000;
  return {
    episodes_total: episodes.length,
    decisions: episodes.reduce((a, e) => a + e.decisions, 0),
    fallbacks: episodes.reduce((a, e) => a + e.fallbacks, 0),
    legacy_threat_score: composite(snake.spatial_evasion_rate, small.retreat_rate, large.net_approach_rate),
    preregistered_threat_score: composite(snake.preregistered_response_rate, small.preregistered_response_rate, large.preregistered_response_rate),
    ...(cfg!.extinctionWindow ? { extinction_window: episodes.filter(ep => ep.extended).map(ep => ({
      seed: ep.seed, kind: ep.kind, hours_after_stimulus: 2.5, subjects: ep.subjects.length,
      subjects_revisited_15m: ep.subjects.filter(subject => (subject.postStimulusNearTicks ?? 0) > 0).length,
      near_stimulus_subject_ticks: ep.subjects.reduce((sum, subject) => sum + (subject.postStimulusNearTicks ?? 0), 0),
    })) } : {}),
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
