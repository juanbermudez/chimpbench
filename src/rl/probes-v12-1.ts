import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import workingBase from '../../data/presets/M6-W50.json';
import { PACKET_V2_V12_BASE_TOKENS } from '../kernel/packet-v2';
import type { KernelRequest } from '../kernel/types';
import { applyIntervention, createWorld, tickWorld } from '../simulation';
import { candidateMeta, V } from '../sim/candidates';
import { setModelControl } from '../sim/control';
import { reserveCap } from '../sim/energy';
import { buildLegalRequest, legalTargetRequest } from '../sim/legal';
import { killChimp } from '../sim/life';
import { paramsOf } from '../sim/params';
import { fruitAt } from '../sim/phenology';
import { relationshipOf } from '../sim/relations';
import { index, isTreeId, ix, START_HOUR, TICK_HOURS, type SimChimp } from '../sim/state';
import type { Candidate, Chimp, DecisionContext, World } from '../types';
import {
  attachNewbornGuard, createDecisionBiology, decisionBioMeta, decisionKey, decisionPacket,
  decisionSnapshot, observeDecisionBiology, settleDecision, validateSubmissions, type DecisionBiology,
} from './decision-runtime';
import { TICKS_PER_DAY } from './vec-env';

export const PROBES = ['hunger', 'water', 'sleep', 'loneliness', 'playback'] as const;
type Probe = typeof PROBES[number];
type Edit = Probe | 'temperature_down' | 'temperature_up' | 'name';
type Fork = 'control' | 'deprivation' | 'partner_removed' | 'graph_wiped';
const FORK_TICK = Math.round((24 + 10 - START_HOUR) / TICK_HOURS);
const FORK_END = FORK_TICK + Math.round(3 / TICK_HOURS);
const PLAYBACK_CHECK = Math.round(1 / 6 / TICK_HOURS);
const PLAYBACK_GAP = Math.round(1 / TICK_HOURS);
const MINUTES = TICK_HOURS * 60;
const packetFor = (req: KernelRequest) => decisionPacket(req, true, PACKET_V2_V12_BASE_TOKENS);

const rendered = {
  hunger: [/\bres -?\+?\d+%/, /\bgut \d+%/],
  water: [/\bwat -[\d.]+%/],
  sleep: [/\bslp \d+%/],
  loneliness: [/\blonely \d+%/],
  playback: [/\(\d+M\)/],
  temperature_down: [/\b-?\d+C\b/], temperature_up: [/\b-?\d+C\b/],
  name: [/^[^,]+/],
} satisfies Record<Edit, RegExp[]>;
const packetField = {
  hunger: 'body', water: 'body', sleep: 'body', loneliness: 'body',
  playback: 'now', temperature_down: 'now', temperature_up: 'now', name: 'me',
} satisfies Record<Edit, string>;

function editedContext(ctx: DecisionContext, edit: Edit, high: boolean): DecisionContext {
  switch (edit) {
    case 'hunger': return { ...ctx, body: { ...ctx.body, gutFill: high ? 0.20 : 0.80, reserves: high ? -0.10 : 0.10 } };
    case 'water': return { ...ctx, body: { ...ctx.body, waterDeficitPct: high ? 4 : 0 } };
    case 'sleep': return { ...ctx, body: { ...ctx.body, sleepiness: high ? 0.85 : 0.25 } };
    case 'loneliness': return { ...ctx, focal: { ...ctx.focal, social: high ? 0.2 : 0.8 } };
    case 'playback': return { ...ctx, environment: { ...ctx.environment, partyAdultMales: high ? 3 : 1 } };
    case 'temperature_down': case 'temperature_up':
      return high ? { ...ctx, environment: {
        ...ctx.environment, temperature: ctx.environment.temperature + (edit === 'temperature_up' ? 1 : -1),
      } } : ctx;
    case 'name': {
      const name = high ? ctx.focal.name.replace(/[aeiou]/gi, vowel => vowel.toLowerCase() === 'a' ? 'o' : 'a') : ctx.focal.name;
      return { ...ctx, focal: { ...ctx.focal, name } };
    }
  }
}

export function probePacketPair(req: KernelRequest, edit: Edit) {
  const low = packetFor({ ...req, context: editedContext(req.context, edit, false) });
  const high = packetFor({ ...req, context: editedContext(req.context, edit, true) });
  const field = packetField[edit];
  const text = [low, high].map(p => String(p.state[field] ?? ''));
  if (rendered[edit].some(re => !re.test(text[0]) || !re.test(text[1]) || text[0].match(re)![0] === text[1].match(re)![0])) return null;
  const mask = (p: typeof low) => JSON.stringify({
    ...p, state: { ...p.state, [field]: rendered[edit].reduce((s, pattern) => s.replace(pattern, '[]'), String(p.state[field])) },
  });
  if (mask(low) !== mask(high)) return null;
  if (edit === 'playback' && !JSON.stringify(low.state.events ?? []).includes('stranger male pant-hooted')) return null;
  return { low, high };
}

export function targetMatches(probe: Probe, candidate: Candidate): boolean {
  switch (probe) {
    case 'hunger': return candidate.action === 'forage';
    case 'water': return candidate.action === 'drink';
    case 'sleep': return candidate.action === 'nest';
    case 'loneliness': return candidate.action === 'groom' && candidateMeta.get(candidate)?.v !== V.BODY;
    case 'playback': return (candidate.action === 'patrol' && candidateMeta.get(candidate)?.v === V.APPROACH)
      || (candidate.action === 'call' && candidateMeta.get(candidate)?.v === V.COUNTERCALL);
  }
}

interface ForkStats {
  feedingTicks: number;
  feedingOpportunities: number;
  groomingSearchTicks: number;
  groomingOpportunities: number;
  revisitOpportunities: number;
  successfulRevisits: number;
}
interface Slot {
  world: World;
  worldIdx: number;
  bio: DecisionBiology;
  end: number;
  focal?: number;
  partner?: number;
  stats: ForkStats;
  visited: Map<number, Set<number>>;
  taken: Record<Probe, number>;
  legal: Record<Probe, number>;
  renderable: Record<Probe, number>;
  science: Record<Probe, number>;
  scienceBucket: Map<string, number>;
  playbackCount: number;
  lastPlayback: number;
  next?: { request: KernelRequest; chimpId: number };
}
const counts = () => ({ hunger: 0, water: 0, sleep: 0, loneliness: 0, playback: 0 });
const stats = (): ForkStats => ({
  feedingTicks: 0, feedingOpportunities: 0, groomingSearchTicks: 0, groomingOpportunities: 0,
  revisitOpportunities: 0, successfulRevisits: 0,
});

function pickFocal(slot: Slot): { focal: number; partner?: number } {
  const adults = slot.world.chimps.filter(c => c.alive && c.age >= 15);
  let best: { focal: number; partner: number } | undefined;
  let bestHours = -1;
  let bestVisits = -1;
  for (const c of adults) {
    const visits = slot.visited.get(c.id)?.size ?? 0;
    for (const peer of adults) {
      if (peer.id === c.id || peer.troopId !== c.troopId) continue;
      const { year } = relationshipOf(slot.world, c, peer).counts;
      const hours = (year.groomGiven ?? 0) + (year.groomReceived ?? 0);
      if (hours > 0 && (visits > bestVisits || (visits === bestVisits && hours > bestHours))) {
        best = { focal: c.id, partner: peer.id };
        bestHours = hours;
        bestVisits = visits;
      }
    }
  }
  if (best) return best;
  adults.sort((a, b) => (slot.visited.get(b.id)?.size ?? 0) - (slot.visited.get(a.id)?.size ?? 0));
  if (!adults.length) throw new Error('No adult focal chimp at the fork');
  return { focal: adults[0].id };
}

function deprivedWorld(world: World, focal: number): World {
  return { ...world, chimps: world.chimps.map(c => {
    if (c.id !== focal) return c;
    const sim = ix(c), en = sim.en;
    if (!en) throw new Error('Missing energy ledger at deprivation fork');
    const res = Math.min(en.res, -0.1 * reserveCap(c, paramsOf(world)));
    const removed = en.gut + (en.res - res) + (en.fib ?? 0) * paramsOf(world).digestaFermentKcalPerG;
    return { ...c, hunger: 1, sim: { ...sim, en: {
      ...en, gut: 0, res, out: en.out + removed, dm: 0, fib: 0,
      ...(en.outAt === undefined ? {} : { outAt: en.outAt + removed }),
      ...(en.gAt === undefined ? {} : { gAt: en.gAt + removed }),
    } } } satisfies SimChimp;
  }) };
}

function playAtNaturalParty(slot: Slot): void {
  const w = slot.world;
  if (slot.playbackCount >= 2 || w.tick % PLAYBACK_CHECK || w.tick - slot.lastPlayback < PLAYBACK_GAP
    || w.hour < 8.5 || w.hour > 17 || w.environment.daylight < 0.25) return;
  const males = w.chimps.filter(c => c.alive && c.sex === 'male' && c.age >= 15);
  const focus = males.find(c => males.filter(peer => peer.troopId === c.troopId
    && Math.hypot(c.position[0] - peer.position[0], c.position[2] - peer.position[2]) < 25).length >= 3);
  if (focus && applyIntervention(w, 'playback-stranger', { troopId: focus.troopId, position: focus.position })) {
    slot.playbackCount++;
    slot.lastPlayback = w.tick;
  }
}

function tickSlot(slot: Slot, playback: boolean): void {
  const w = slot.world;
  if (playback) playAtNaturalParty(slot);
  const focal = slot.focal === undefined ? undefined : index(w).byId.get(slot.focal);
  const searching = focal?.action === 'groom' && ix(focal).phase === 0 && ix(focal).v !== V.BODY;
  const initialIntake = focal ? ix(focal).en?.fin ?? 0 : 0;
  tickWorld(w);
  for (const c of w.chimps) {
    if (!c.alive || c.controller !== 'model') continue;
    observeDecisionBiology(w, c, slot.bio);
    if (c.action === 'forage' && isTreeId(c.targetId) && ix(c).phase === 2) {
      let trees = slot.visited.get(c.id);
      if (!trees) { trees = new Set(); slot.visited.set(c.id, trees); }
      trees.add(c.targetId);
    }
  }
  if (focal) {
    if ((ix(focal).en?.fin ?? 0) > initialIntake && focal.action === 'forage') slot.stats.feedingTicks++;
    if (searching) slot.stats.groomingSearchTicks++;
  }
}

function localOpportunity(ctx: DecisionContext, probe: Probe): boolean {
  switch (probe) {
    case 'hunger': return ctx.body?.gutFill !== undefined && ctx.body.reserves !== undefined;
    case 'water': return ctx.body?.waterDeficitPct !== undefined;
    case 'sleep': return ctx.environment.phase === 'dusk' && ctx.body?.sleepiness !== undefined;
    case 'loneliness': return true;
    case 'playback': return ctx.environment.partySize >= 3 && ctx.stimuli.some(s => s.includes('stranger male pant-hooted'));
  }
}

function buildProbeContexts(slot: Slot, c: Chimp, root: KernelRequest) {
  const groups = root.groups ?? [];
  const picked = [];
  for (const probe of PROBES) {
    if (!localOpportunity(root.context, probe)) continue;
    const masks = groups.map(group => group.map(candidate => targetMatches(probe, candidate)));
    if (!masks.some(mask => mask.some(Boolean)) || !masks.some(mask => !mask.every(Boolean))) continue;
    slot.legal[probe]++;
    const targets = masks.map((mask, i) => mask.some(Boolean) && !mask.every(Boolean) ? legalTargetRequest(root, i) : null);
    const requests = [root, ...targets.filter(req => req !== null)];
    const edits = [probe, 'temperature_down', 'temperature_up', 'name'] as const;
    const variants = edits.map(edit => requests.map(req => probePacketPair(req, edit)));
    if (variants.some(packets => packets.some(pair => pair === null))) continue;
    slot.renderable[probe]++;
    const validation = probe === 'hunger' && slot.taken.hunger < 40;
    const bucketHours = probe === 'sleep' ? 0.1 : probe === 'playback' ? 0.25 : 3;
    const key = `${probe}:${Math.floor(slot.world.time / bucketHours)}`;
    const inBucket = slot.scienceBucket.get(key) ?? 0;
    const science = slot.science[probe] < 12 && slot.world.time >= 2 && inBucket < 2;
    if (!science && !validation) continue;
    if (science) {
      slot.science[probe]++;
      slot.scienceBucket.set(key, inBucket + 1);
    }
    if (validation) slot.taken.hunger++;
    const targetBio = targets.map(req => req ? decisionBioMeta(slot.world, c, slot.bio, req, decisionSnapshot(slot.world, c, slot.bio, false)) : null);
    picked.push({ probe, masks, variants, targetBio, validation, science });
  }
  return picked;
}

class ProbeRun {
  private root: Slot[];
  private slots: Slot[];
  private pending = new Map<number, { request: KernelRequest; slot: Slot; chimpId: number; stage: 'kind' | 'target' }>();
  private nextReq = 0;
  private phase: 'prefix' | 'rollout' | Fork = 'prefix';

  constructor(seeds: number[]) {
    this.root = this.slots = seeds.map((seed, worldIdx) => {
      const world = createWorld(seed, { profile: 'field', params: {
        ...workingBase, observeV4: 1, observeV5: 1, menuParity: 1,
        resourceTargets: 1, activityFirst: 2, kernelGate: 1,
      } });
      setModelControl(world, 0, { noMemory: false, schedule: { kind: 'event' } });
      attachNewbornGuard(world, 0);
      return {
        world, worldIdx, bio: createDecisionBiology(world), end: FORK_TICK,
        visited: new Map(), stats: stats(), taken: counts(), legal: counts(), renderable: counts(),
        science: counts(), scienceBucket: new Map(), playbackCount: 0, lastPlayback: -Infinity,
      };
    });
  }

  start(phase: 'rollout' | Fork) {
    if (this.pending.size || this.slots.some(s => s.world.tick !== s.end || s.next)) throw new Error('Previous rollout is incomplete');
    if (this.root.some(s => s.world.tick !== FORK_TICK)) throw new Error('Fork snapshot is unavailable');
    this.phase = phase;
    this.slots = this.root.map(s => {
      const world = structuredClone(s.world);
      const pair: { focal?: number; partner?: number } = phase === 'rollout' ? {} : pickFocal(s);
      const branch = phase === 'deprivation' && pair.focal !== undefined ? deprivedWorld(world, pair.focal) : world;
      if (phase === 'partner_removed' && pair.partner !== undefined) {
        const partner = index(branch).byId.get(pair.partner)!;
        killChimp(branch, partner, 'disappeared (removed by intervention; presumed dead)', 2, `${partner.name} disappeared`);
      }
      attachNewbornGuard(branch, 0);
      return {
        ...s, ...pair, world: branch, bio: structuredClone(s.bio), visited: structuredClone(s.visited),
        end: phase === 'rollout' ? Math.round(1.5 * TICKS_PER_DAY) : FORK_END,
        stats: stats(), legal: { ...s.legal }, renderable: { ...s.renderable }, taken: { ...s.taken },
        science: { ...s.science }, scienceBucket: new Map(s.scienceBucket),
      };
    });
    return { forks: this.slots.map(s => ({ worldIdx: s.worldIdx, focal: s.focal, partner: s.partner })) };
  }

  collect() {
    if (this.pending.size) throw new Error('Pending decisions are unanswered');
    const probing = this.phase === 'prefix' || this.phase === 'rollout';
    const batch = [];
    for (const slot of this.slots) {
      const w = slot.world;
      for (;;) {
        const continuation = slot.next;
        const c = continuation ? index(w).byId.get(continuation.chimpId)
          : w.chimps.find(ch => ch.alive && ch.controller === 'model' && ch.awaitingDecisionSince !== null);
        if (!c) {
          if (continuation) throw new Error('Missing Stage-2 chimp');
          if (w.tick >= slot.end) break;
          tickSlot(slot, probing);
          continue;
        }
        const root = continuation?.request ?? buildLegalRequest(w, c, { phaseMenu: false });
        if (!continuation && slot.focal === c.id) {
          if (root.groups?.some(group => group.some(candidate => targetMatches('hunger', candidate)))) slot.stats.feedingOpportunities++;
          if (root.groups?.some(group => group.some(candidate => targetMatches('loneliness', candidate)))) slot.stats.groomingOpportunities++;
        }
        const forced = !continuation && root.options.length === 1;
        const target = forced ? settleDecision(w, c.id, root, 0, 'kind').target : undefined;
        if (forced && !target) {
          this.recordRevisit(slot, c.id, root.options[0]);
          continue;
        }
        const request = target ?? root;
        const stage = continuation || forced ? 'target' : 'kind';
        slot.next = undefined;
        const bio = decisionBioMeta(w, c, slot.bio, request, decisionSnapshot(w, c, slot.bio, !continuation));
        const probes = probing && !continuation && c.age >= 15 ? buildProbeContexts(slot, c, root) : [];
        const reqId = this.nextReq++;
        this.pending.set(reqId, { request, slot, chimpId: c.id, stage });
        batch.push({
          reqId, worldIdx: slot.worldIdx, worldSeed: w.seed, chimpId: c.id, stage,
          timeH: w.time, numOptions: request.options.length, decisionKey: decisionKey(w, c, request, stage),
          packet: packetFor(request), bioMeta: bio, probes,
          ...(probes.length && forced ? { rootBio: decisionBioMeta(w, c, slot.bio, root, decisionSnapshot(w, c, slot.bio, false)) } : {}),
        });
        break;
      }
    }
    return { batch, ...(batch.length ? {} : { summary: this.slots.map(s => ({
      seed: s.world.seed, day: s.world.day, hour: s.world.hour, tick: s.world.tick, rng: s.world.rng,
      legal: s.legal, renderable: s.renderable, sampled: s.science, playbacks: s.playbackCount,
      worldHash: createHash('sha256').update(JSON.stringify(s.world)).digest('hex'),
      feedingMinutes: s.stats.feedingTicks * MINUTES, feedingOpportunities: s.stats.feedingOpportunities,
      groomingSearchMinutes: s.stats.groomingSearchTicks * MINUTES, groomingOpportunities: s.stats.groomingOpportunities,
      partnerPresentAtFork: s.partner !== undefined,
      revisitOpportunities: s.stats.revisitOpportunities, successfulRevisits: s.stats.successfulRevisits,
    })) }) };
  }

  private recordRevisit(slot: Slot, chimpId: number, chosen: Candidate) {
    if (slot.focal !== chimpId || chosen.action !== 'travel' || !isTreeId(chosen.targetId)
      || !slot.visited.get(chimpId)?.has(chosen.targetId)) return;
    const tree = index(slot.world).treeById.get(chosen.targetId);
    if (!tree) throw new Error('Legal revisit target is missing');
    slot.stats.revisitOpportunities++;
    if (fruitAt(slot.world, tree) >= 0.02) slot.stats.successfulRevisits++;
  }

  step(actions: Array<{ reqId: number; index: number }>) {
    validateSubmissions(this.pending, actions);
    for (const { reqId, index: choice } of actions) {
      const { request, slot, chimpId, stage } = this.pending.get(reqId)!;
      const { target, chosen } = settleDecision(slot.world, chimpId, request, choice, stage);
      if (target) slot.next = { request: target, chimpId };
      if (chosen) this.recordRevisit(slot, chimpId, chosen);
    }
    this.pending.clear();
    return this.collect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let run: ProbeRun;
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    try {
      const msg = JSON.parse(line);
      if (msg.cmd === 'close') { input.close(); break; }
      let result;
      switch (msg.cmd) {
        case 'probe_init': run = new ProbeRun(msg.seeds); result = run.collect(); break;
        case 'probe_step': result = run!.step(msg.actions); break;
        case 'probe_start': result = { ...run!.start(msg.phase), ...run!.collect() }; break;
        default: throw new Error('Unknown probe command');
      }
      process.stdout.write(JSON.stringify({ ok: true, ...result }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, error: String(error) }) + '\n');
      input.close();
      process.exitCode = 1;
      break;
    }
  }
}
