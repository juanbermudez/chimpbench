import type { Candidate, Chimp, DecisionContext, World } from '../types';
import { candidateMeta, dependentOn, V } from '../sim/candidates';
import { dayPhase } from '../sim/environment';
import { optionKind } from '../sim/menu';
import { bodyPercept } from '../sim/observe-state';
import { paramsOf } from '../sim/params';
import { index, isChimpId, isTreeId, ix, TICK_HOURS } from '../sim/state';
import {
  computeArousalTension,
  computeBorderStaleness,
  computeEnergyPhysics,
  computeMaternalSeparation,
  computeProceptiveTension,
  computeSubTension,
  isInArborealNest,
  type HomeostaticSnapshot,
  type LocalBioTracker,
} from './reward';

// Score-blind biological signal, physiology readout & entity-identity extractor for ChimpBench v11/v12
// (Ladybug per-chimp neurosymbolic world model + lean bio-plasticity layer). Reads strictly conserved
// body state/deltas, factual local perception (x.seen / x.trees / c.memory), and candidate entity IDs;
// NEVER reads candidate.score or candidate.reason, and NEVER leaks unseen entities.

export interface BioDeltaMeta {
  dDrive: number;
  dEnergy: number;
  dEFast: number;
  dAffil: number;
  dWater: number;
  dSleep: number;
  dThermal: number;
  dInjury: number;
  dStress: number;
  dVigilance: number;
  dDominance: number;
  dtH: number;
  movedM: number;
}

/** Per-tick integrated physiological cost over a variable-duration semi-MDP bout. */
export interface BoutIntegralMeta {
  dtH: number;
  ticks: number;
  energyDefH: number;
  deficitH?: number;
  needKcalH?: number;
  cBufH?: number;
  cBulkH?: number;
  cHindH?: number;
  hindFillH: number;
  waterDefH: number;
  sleepDebtH: number;
  thermalDebtH: number;
  injuryH: number;
  lonelinessH: number;
  stressH: number;
  affilDefH?: number;
  vigilanceH: number;
  dominanceH: number;
  subTensionH?: number;
  arousalTensionH?: number;
  proceptiveH?: number;
  borderStalenessH?: number;
  matSepH?: number;
  guardSepH?: number;
  inArborealNestH?: number;
  nightExposedH: number;
  sleepH: number;
}

/** Strictly local visible third-party interaction tuple (both actorId and targetId in focal's x.seen). */
export interface ThirdPartyRelEvent {
  actorId: number;
  actorName: string;
  action: string;
  targetId: number;
  targetName: string;
  relType: 'GROOMED' | 'SUPPORTED' | 'CHARGED' | 'OUTRANKS';
  actorRank?: number;
  targetRank?: number;
}

/** Strictly local visible maternal/carer tree foraging observation for Lonsdorf age < 8 learning. */
export interface ObservedCarerTree {
  treeId: number;
  species: string;
  targetName: string;
  x: number;
  z: number;
}

export interface OptionEntityMeta {
  idx: number;
  kind: string;
  action: string;
  targetId: number;
  targetKind: 'tree' | 'chimp' | 'zone' | 'self';
  targetName: string;
  distM: number;
  groupSize?: number;
  species?: string;
  targetX?: number;
  targetZ?: number;
  kcalH?: number;
  share?: number;
  company?: number;
  cropKcal?: number;
  seenH?: number;
  relation?: string;
  isAlpha?: boolean;
  rankOrder?: number;
  /** V.CALLER pant-hoot caller entity ID (strictly local from candidateMeta.aux / x.cg). */
  callerId?: number;
  /** Permutation-invariant reductions over full Stage-1 groups[idx] (or [c] on Stage-2). */
  allTree?: boolean;
  fruitTreeCount?: number;
  treeIds?: number[];
  peerIds?: number[];
  callerIds?: number[];
  allLeaves?: boolean;
  allBorderPatrol?: boolean;
  allCaller?: boolean;
  minDistM?: number;
}

export interface BioDecisionMeta {
  chimpName: string;
  menuStage?: 'kind' | 'target' | 'flat';
  sex: 'male' | 'female';
  age: number;
  stage: string;
  lactating: boolean;
  hasDependentInfant: boolean;
  swelling: number;
  isAlpha: boolean;
  rankOrder: number;
  currentAction: string;
  phase: 'dawn' | 'day' | 'dusk' | 'night';
  hour: number;
  daylight: number;
  fruitNearby: number;
  x: number;
  z: number;
  zoneKey: string;
  partySize: number;
  partyAdultMales: number;
  nearBorder: boolean;
  strangersSeen: number;
  strangersHeard: number;
  energyDeficit: number;
  relReserve: number;
  hunger: number;
  gutFill: number;
  fastBufDays: number;
  cBuf: number;
  gutDensity: number;
  cBulk: number;
  eDayEff: number;
  hindFill?: number;
  deficit?: number;
  needKcal?: number;
  awakeH?: number;
  feedDrive?: number;
  fullKcalH?: number;
  waterDeficit: number;
  waterDeficitPct?: number;
  sleepDebt: number;
  sleepPressure?: number;
  sleepiness?: number;
  clock?: number;
  clockRising?: boolean;
  thermalDebt: number;
  heat?: number;
  injury: number;
  loneliness: number;
  stress: number;
  arousal?: number;
  affiliation?: number;
  acute?: number;
  vigilanceDebt: number;
  dominanceTerm: number;
  subTension: number;
  arousalTension: number;
  oestrusLatch: boolean;
  recentMateRelief: boolean;
  proceptiveTension: number;
  borderStaleness: number;
  matSep: number;
  guardSep: number;
  inArborealNest: boolean;
  observedCarerTree?: ObservedCarerTree;
  stimuli: string[];
  heardThreat?: { distM: number; zoneKey: string };
  coalitionPeerIds?: number[];
  groomedByPeerIds?: number[];
  peerNames?: Record<number, string>;
  ended?: string;
  endedAction?: string;
  recentAggression?: { hours: number; kind: 'threat' | 'attack'; received: boolean; name: string };
  lastConflict?: { won: boolean; timeH: number; opponentId: number };
  bioDelta?: BioDeltaMeta;
  boutIntegral?: BoutIntegralMeta;
  thirdPartyEvents?: ThirdPartyRelEvent[];
  options: OptionEntityMeta[];
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r1 = (v: number) => Math.round(v * 10) / 10;

/** Quantize (x, z) metres onto a 200 m ecological sector key for spatial hazard & foraging memory. */
export function sectorKeyOf(x: number, z: number): string {
  const gx = Math.floor(x / 200);
  const gz = Math.floor(z / 200);
  return `sec:${gx},${gz}`;
}

export function computeBioDelta(prev: HomeostaticSnapshot, curr: HomeostaticSnapshot): BioDeltaMeta {
  return {
    dDrive: r3(prev.drive - curr.drive),
    dEnergy: r3(prev.energyDeficit - curr.energyDeficit),
    dEFast: r3(curr.fastBufDays - prev.fastBufDays),
    dAffil: r3(curr.affil - prev.affil),
    dWater: r3(prev.waterDeficit - curr.waterDeficit),
    dSleep: r3(prev.sleepDebt - curr.sleepDebt),
    dThermal: r3(prev.thermalDebt - curr.thermalDebt),
    dInjury: r3(prev.injury - curr.injury),
    dStress: r3(prev.stressTerm - curr.stressTerm),
    dVigilance: r3(prev.vigilanceDebt - curr.vigilanceDebt),
    dDominance: r3(prev.dominanceTerm - curr.dominanceTerm),
    dtH: r3(Math.max(0, curr.timeH - prev.timeH)),
    movedM: r1(Math.hypot(curr.x - prev.x, curr.z - prev.z)),
  };
}

/** Strictly local Lonsdorf observational foraging cue (age < 8, carer visibly foraging in a tree). */
export function extractObservedCarerTree(world: World, focal: Chimp): ObservedCarerTree | undefined {
  if (focal.age >= 8) return undefined;
  const x = ix(focal);
  const carerId = x.caretaker > 0 ? x.caretaker : focal.motherId;
  if (carerId <= 0 || !x.seen.includes(carerId)) return undefined;
  const wIdx = index(world);
  const carer = wIdx.byId.get(carerId);
  if (!carer || !carer.alive || carer.action !== 'forage' || !isTreeId(carer.targetId)) return undefined;
  const tree = wIdx.treeById.get(carer.targetId);
  if (!tree) return undefined;
  return {
    treeId: tree.id,
    species: tree.species,
    targetName: `${tree.species}#${tree.id}`,
    x: r1(tree.position[0]),
    z: r1(tree.position[2]),
  };
}

/**
 * Extract strictly local third-party social relations where BOTH actorId and targetId
 * are currently in the focal chimp's vision snapshot (x.seen). Never leaks unseen animals.
 */
export function extractLocalThirdPartyEvents(world: World, focal: Chimp): ThirdPartyRelEvent[] {
  const x = ix(focal);
  if (!x.seen.length) return [];
  const idx = index(world);
  const seenSet = new Set<number>(x.seen);
  const out: ThirdPartyRelEvent[] = [];
  const dedup = new Set<string>();

  const pushEv = (
    actorId: number,
    targetId: number,
    action: string,
    relType: ThirdPartyRelEvent['relType'],
  ) => {
    if (out.length >= 16) return;
    if (actorId === focal.id || targetId === focal.id || actorId === targetId) return;
    if (!seenSet.has(actorId) || !seenSet.has(targetId)) return;
    const actor = idx.byId.get(actorId);
    const target = idx.byId.get(targetId);
    if (!actor || !target || !actor.alive || !target.alive) return;
    const k = `${relType}:${actorId}->${targetId}`;
    if (dedup.has(k)) return;
    dedup.add(k);
    out.push({
      actorId,
      actorName: actor.name,
      action,
      targetId,
      targetName: target.name,
      relType,
      ...(actor.troopId === focal.troopId && actor.rankOrder > 0 ? { actorRank: actor.rankOrder } : {}),
      ...(target.troopId === focal.troopId && target.rankOrder > 0 ? { targetRank: target.rankOrder } : {}),
    });
  };

  // 1. Live dyadic actions currently observed between two visible peers
  for (const sid of x.seen) {
    const actor = idx.byId.get(sid);
    if (!actor || !actor.alive || actor.id === focal.id) continue;
    const tid = actor.targetId;
    if (!isChimpId(tid) || tid === focal.id || !seenSet.has(tid)) continue;
    if (actor.action === 'groom' || actor.action === 'reconcile' || actor.action === 'console') {
      pushEv(actor.id, tid, actor.action, 'GROOMED');
    } else if (actor.action === 'charge' || actor.action === 'attack' || actor.action === 'display') {
      pushEv(actor.id, tid, actor.action, 'CHARGED');
    } else if (actor.action === 'share') {
      pushEv(actor.id, tid, actor.action, 'SUPPORTED');
    } else if (actor.action === 'pant-grunt' || actor.action === 'submit') {
      // Submissive greeting reveals observable dominance: target outranks actor
      pushEv(tid, actor.id, actor.action, 'OUTRANKS');
    }
  }

  // 2. Active or same-tick visible interactions in world.interactions between two seen peers
  //    (strictly <= TICK_HOURS prevents leaking past-ended out-of-sight interactions when peers walk into view later)
  for (const inter of world.interactions) {
    if (inter.end !== null && (world.time - inter.end) > TICK_HOURS + 1e-9) continue;
    if (inter.kind === 'coalition') {
      // In src/sim/execution.ts, coalition interactions carry participants = [actorId, allyId, victimId]
      // where targetId is the victim being attacked and participants[1] is the supported ally!
      if (inter.participants.length >= 3) {
        const allyId = inter.participants[1];
        if (seenSet.has(inter.actorId) && seenSet.has(allyId)) {
          pushEv(inter.actorId, allyId, inter.kind, 'SUPPORTED');
        }
      }
      if (seenSet.has(inter.actorId) && seenSet.has(inter.targetId)) {
        pushEv(inter.actorId, inter.targetId, inter.kind, 'CHARGED');
      }
      continue;
    }
    if (!seenSet.has(inter.actorId) || !seenSet.has(inter.targetId)) continue;
    if (inter.kind === 'share') {
      pushEv(inter.actorId, inter.targetId, inter.kind, 'SUPPORTED');
    } else if (inter.kind === 'groom' || inter.kind === 'reconcile' || inter.kind === 'console') {
      pushEv(inter.actorId, inter.targetId, inter.kind, 'GROOMED');
    } else if (inter.kind === 'charge' || inter.kind === 'fight' || inter.kind === 'chase' || inter.kind === 'display') {
      pushEv(inter.actorId, inter.targetId, inter.kind, 'CHARGED');
    } else if (inter.kind === 'pant-grunt') {
      pushEv(inter.targetId, inter.actorId, inter.kind, 'OUTRANKS');
    }
  }

  return out;
}

function extractCallerId(c: Candidate, ctx: DecisionContext, focal: Chimp): number | undefined {
  const meta = candidateMeta.get(c);
  const isCallerOpt = c.action === 'travel' && (meta?.v === V.CALLER || c.about?.form === 'caller');
  if (!isCallerOpt) return undefined;
  if (meta && meta.v === V.CALLER && isChimpId(meta.aux)) return meta.aux;
  const x = ix(focal);
  if (x.cg && x.cg.length >= 2 && isChimpId(x.cg[1])) return x.cg[1];
  if (c.about?.with) {
    const matched = ctx.social.find(p => p.name === c.about?.with);
    if (matched) return matched.id;
  }
  return undefined;
}

function classifyOption(
  world: World,
  focal: Chimp,
  ctx: DecisionContext,
  c: Candidate,
  idx: number,
  zoneKey: string,
  group?: Candidate[],
): OptionEntityMeta {
  const kind = optionKind(c);
  const peer = ctx.social.find(p => p.id === c.targetId);
  const wIdx = index(world);
  const x = ix(focal);
  let targetKind: OptionEntityMeta['targetKind'] = 'self';
  let targetName = c.about?.place ?? c.about?.with ?? '';
  let targetId = c.targetId;
  let species: string | undefined = undefined;
  let targetX: number | undefined = undefined;
  let targetZ: number | undefined = undefined;

  if (peer) {
    targetKind = 'chimp';
    targetName = peer.name;
    const o = x.seen.includes(peer.id) ? wIdx.byId.get(peer.id) : undefined;
    if (o && o.alive) {
      targetX = r1(o.position[0]);
      targetZ = r1(o.position[2]);
    }
  } else if (isTreeId(c.targetId)) {
    targetKind = 'tree';
    const tree = wIdx.treeById.get(c.targetId);
    const knownLocally = x.trees.includes(c.targetId)
      || focal.memory.some(m => m.kind === 'tree' && m.entityId === c.targetId)
      || c.about?.place !== undefined;
    if (tree && knownLocally) {
      species = tree.species;
      targetX = r1(tree.position[0]);
      targetZ = r1(tree.position[2]);
    } else if (c.about?.place) {
      species = c.about.place;
    }
    targetName = c.about?.place ? `${c.about.place}#${c.targetId}` : (species ? `${species}#${c.targetId}` : `tree#${c.targetId}`);
  } else if (c.action === 'patrol' || c.action === 'travel' || c.action === 'flee' || c.action === 'drink' || c.action === 'nest' || c.action === 'alarm') {
    targetKind = 'zone';
    targetName = c.about?.form ? `${c.action}:${c.about.form}` : zoneKey;
    if (targetId < 0) targetId = 0;
  }

  const distM = r1(
    peer?.distance
    ?? c.about?.distM
    ?? c.value?.distM
    ?? 0,
  );

  // Strictly permutation-invariant reductions over full group (or [c] on Stage-2 / flat menus)
  const grp = group && group.length > 0 ? group : [c];
  const trees = grp.filter(g => (g.action === 'forage' || g.action === 'travel') && (isTreeId(g.targetId) || g.about?.form === 'tree'));
  const allTree = trees.length === grp.length;
  const allLeaves = grp.every(g => g.action === 'forage' && !isTreeId(g.targetId) && g.about?.form !== 'tree');
  const allBorderPatrol = grp.every(g => g.action === 'patrol' && (candidateMeta.get(g)?.v ?? V.NONE) !== V.APPROACH && g.about?.form !== 'approach');
  const allCaller = grp.every(g => g.action === 'travel' && (candidateMeta.get(g)?.v === V.CALLER || g.about?.form === 'caller'));
  let minD = Infinity;
  for (const g of grp) {
    const d = g.about?.distM ?? g.value?.distM;
    if (d !== undefined && Number.isFinite(d) && d < minD) minD = d;
  }
  const minDistM = Number.isFinite(minD) ? r1(minD) : undefined;
  const uniqueIds = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);
  const callerIds = uniqueIds(grp.flatMap(g => extractCallerId(g, ctx, focal) ?? []));
  const callerId = (grp.length === 1 || allCaller) && callerIds.length === 1 ? callerIds[0] : undefined;
  const treeIds = group && group.length > 1 ? uniqueIds(trees.map(g => g.targetId).filter(isTreeId)) : [];
  const peerIds = group && group.length > 1 ? uniqueIds(grp
    .map(g => g.targetId)
    .filter(id => ctx.social.some(p => p.id === id))) : [];

  return {
    idx,
    kind,
    action: c.action,
    targetId,
    targetKind,
    targetName,
    distM,
    ...(group !== undefined ? { groupSize: group.length } : {}),
    ...(species ? { species } : {}),
    ...(targetX !== undefined && targetZ !== undefined ? { targetX, targetZ } : {}),
    ...(c.value?.kcalH !== undefined ? { kcalH: Math.round(c.value.kcalH) } : {}),
    ...(c.value?.share !== undefined ? { share: r2(c.value.share) } : {}),
    ...(c.value?.company !== undefined ? { company: r2(c.value.company) } : {}),
    ...(c.value?.cropKcal !== undefined ? { cropKcal: Math.round(c.value.cropKcal) } : {}),
    ...(c.value?.seenH !== undefined ? { seenH: r1(c.value.seenH) } : {}),
    ...(peer ? { relation: peer.relation, isAlpha: peer.isAlpha, rankOrder: peer.rankOrder } : {}),
    ...(callerId !== undefined ? { callerId } : {}),
    ...(kind === 'eat_here' ? { fruitTreeCount: trees.length } : {}),
    ...(treeIds.length ? { treeIds } : {}),
    ...(peerIds.length ? { peerIds } : {}),
    ...(group && group.length > 1 && callerIds.length ? { callerIds } : {}),
    ...(allTree ? { allTree: true } : {}),
    ...(allLeaves ? { allLeaves: true } : {}),
    ...(allBorderPatrol ? { allBorderPatrol: true } : {}),
    ...(allCaller ? { allCaller: true } : {}),
    ...(minDistM !== undefined ? { minDistM } : {}),
  };
}

function computeSharedV12BioFields(world: World, c: Chimp, tracker?: LocalBioTracker) {
  const en = computeEnergyPhysics(world, c);
  const isDay = world.environment.daylight >= 0.1;
  const inArborealNest = isInArborealNest(world, c);
  const subTension = computeSubTension(world, c, isDay, inArborealNest);
  const arous = computeArousalTension(world, c, tracker, isDay, inArborealNest);
  const proceptiveTension = computeProceptiveTension(world, c, isDay, inArborealNest);
  const borderStaleness = computeBorderStaleness(world, c, tracker);
  const sep = computeMaternalSeparation(world, c);
  const observedCarerTree = extractObservedCarerTree(world, c);
  return {
    relReserve: r3(en.relReserve),
    gutFill: r3(en.gutFill),
    fastBufDays: r3(en.fastBufDays),
    cBuf: r3(en.cBuf),
    gutDensity: r3(en.gutDensity),
    cBulk: r3(en.cBulk),
    eDayEff: Math.round(en.eDayEff),
    subTension: r3(subTension),
    arousalTension: r3(arous.arousalTension),
    oestrusLatch: arous.oestrusLatch,
    recentMateRelief: arous.recentMateRelief,
    proceptiveTension: r3(proceptiveTension),
    borderStaleness: r3(borderStaleness),
    matSep: r3(sep.matSep),
    guardSep: r3(sep.guardSep),
    inArborealNest,
    ...(observedCarerTree ? { observedCarerTree } : {}),
  };
}

function localHeardThreat(world: World, c: Chimp): BioDecisionMeta['heardThreat'] {
  const p = ix(c);
  const playback = world.stimuli.find(s => s.kind === 'playback-stranger' && s.end > world.time
    && (p.stims.includes(s.id) || p.heardStim === s.id));
  if (!playback && (p.heardStim >= 0 || p.heardN <= 0 || world.time - p.heardAt >= 0.25)) return;
  const [x, , z] = playback?.position ?? [p.heardX, 0, p.heardZ];
  return { distM: Math.hypot(x - c.position[0], z - c.position[2]), zoneKey: sectorKeyOf(x, z) };
}

export function buildBioMeta(
  world: World,
  c: Chimp,
  ctx: DecisionContext,
  options: Candidate[],
  curr: HomeostaticSnapshot,
  prev?: HomeostaticSnapshot,
  boutIntegral?: BoutIntegralMeta,
  groups?: Candidate[][],
  tracker?: LocalBioTracker,
): BioDecisionMeta {
  const e = ctx.environment;
  const f = ctx.focal;
  const b = ctx.body;
  const zoneKey = sectorKeyOf(curr.x, curr.z);
  const lc = c.lastConflict;
  const recentConflict = lc && (world.time - lc.time) < 2.0
    ? { won: lc.won, timeH: r3(lc.time), opponentId: lc.opponentId }
    : undefined;

  const shared = computeSharedV12BioFields(world, c, tracker);
  const thirdParty = extractLocalThirdPartyEvents(world, c);
  const menuStage: BioDecisionMeta['menuStage'] = ctx.resourceChoice === 'kind'
    ? 'kind'
    : ctx.resourceChoice === 'target'
      ? 'target'
      : 'flat';
  // Preserve actual prior/ongoing action before decide.ts setRest('Waiting for a decision') overwrote c.action
  const priorAction = ctx.own?.doing?.action ?? f.currentAction;
  const perception = ix(c);
  const visible = index(world).byId;
  const priorTargetId = perception.own?.ask ? perception.own.was?.[1] ?? c.targetId : c.targetId;
  const joint = new Set<number>();
  if (priorAction === 'patrol' || priorAction === 'hunt') {
    for (const inter of world.interactions) {
      if (inter.kind === priorAction && (inter.end === null || world.time - inter.end <= TICK_HOURS)
          && inter.participants.includes(c.id)) {
        for (const id of inter.participants) joint.add(id);
      }
    }
  }
  const coalitionPeerIds = priorAction === 'patrol' || priorAction === 'hunt'
    ? [...new Set(perception.seen)].filter(id => {
      const p = visible.get(id);
      return p && p.id !== c.id && p.alive && p.troopId === c.troopId
        && (joint.has(id) || (p.action === priorAction && (priorAction === 'patrol' || p.targetId === priorTargetId)));
    }).sort((a, b) => a - b)
    : [];
  const groomedByPeerIds = ctx.social
    .filter(p => p.relation !== 'stranger' && p.groomedByH !== undefined && p.groomedByH <= 1)
    .map(p => p.id).sort((a, b) => a - b);
  const groomerNames = new Map(ctx.social.filter(p => groomedByPeerIds.includes(p.id)).map(p => [p.id, p.name]));
  const peerNames = Object.fromEntries([
    ...coalitionPeerIds.map(id => [id, visible.get(id)!.name] as const),
    ...groomerNames,
  ]);
  const heardThreat = localHeardThreat(world, c);

  return {
    chimpName: f.name,
    menuStage,
    sex: f.sex,
    age: r1(f.ageYears),
    stage: f.stage,
    lactating: f.lactating,
    hasDependentInfant: f.hasDependentInfant,
    swelling: r2(f.swelling),
    isAlpha: f.isAlpha,
    rankOrder: f.rankOrder,
    currentAction: priorAction,
    phase: e.phase,
    hour: r1(e.hour),
    daylight: r3(world.environment.daylight),
    fruitNearby: e.fruitNearby,
    x: r1(curr.x),
    z: r1(curr.z),
    zoneKey,
    partySize: e.partySize,
    partyAdultMales: e.partyAdultMales,
    nearBorder: e.nearTerritoryEdge,
    strangersSeen: e.strangersSeen,
    strangersHeard: e.strangersHeard,
    energyDeficit: r3(curr.energyDeficit),
    hunger: r3(Math.max(0, Math.min(1, c.hunger))),
    ...shared,
    ...(b?.hindFill !== undefined ? { hindFill: r3(b.hindFill) } : {}),
    ...(b?.deficit !== undefined ? { deficit: r3(b.deficit) } : {}),
    ...(b?.needKcal !== undefined ? { needKcal: Math.round(b.needKcal) } : {}),
    ...(b?.awakeH !== undefined ? { awakeH: r1(b.awakeH) } : {}),
    ...(b?.feedDrive !== undefined ? { feedDrive: r2(b.feedDrive) } : {}),
    ...(b?.fullKcalH !== undefined ? { fullKcalH: Math.round(b.fullKcalH) } : {}),
    waterDeficit: r3(curr.waterDeficit),
    ...(b?.waterDeficitPct !== undefined ? { waterDeficitPct: r2(b.waterDeficitPct) } : {}),
    sleepDebt: r3(curr.sleepDebt),
    ...(b?.sleepPressure !== undefined ? { sleepPressure: r3(b.sleepPressure) } : {}),
    ...(b?.sleepiness !== undefined ? { sleepiness: r3(b.sleepiness) } : {}),
    ...(b?.clock !== undefined ? { clock: r3(b.clock) } : {}),
    ...(b?.clockRising !== undefined ? { clockRising: b.clockRising } : {}),
    thermalDebt: r3(curr.thermalDebt),
    ...(b?.heat !== undefined ? { heat: r3(b.heat) } : {}),
    injury: r3(curr.injury),
    loneliness: r3(1 - Math.max(0, Math.min(1, f.social))),
    stress: r3(b?.stress ?? f.stress),
    ...(b?.arousal !== undefined ? { arousal: r3(b.arousal) } : {}),
    ...(b?.affiliation !== undefined ? { affiliation: r3(b.affiliation) } : {}),
    ...(b?.acute !== undefined ? { acute: r3(b.acute) } : {}),
    vigilanceDebt: r3(curr.vigilanceDebt),
    dominanceTerm: r3(curr.dominanceTerm),
    stimuli: ctx.stimuli.slice(0, 3),
    ...(heardThreat ? { heardThreat } : {}),
    coalitionPeerIds,
    groomedByPeerIds,
    ...(Object.keys(peerNames).length ? { peerNames } : {}),
    endedAction: priorAction,
    ...(ctx.own?.doing?.ended ? { ended: ctx.own.doing.ended } : {}),
    ...(ctx.own?.aggression ? { recentAggression: ctx.own.aggression } : {}),
    ...(recentConflict ? { lastConflict: recentConflict } : {}),
    ...(prev ? { bioDelta: computeBioDelta(prev, curr) } : {}),
    ...(boutIntegral ? { boutIntegral } : {}),
    ...(thirdParty.length ? { thirdPartyEvents: thirdParty } : {}),
    options: options.map((o, idx) => classifyOption(world, c, ctx, o, idx, zoneKey, groups?.[idx])),
  };
}

/**
 * Pure read-only post-bout terminal BioDecisionMeta snapshot for horizon-end semi-MDP critic bootstrapping
 * (avoids bootstrapping the final decision on its own pre-bout state; 100% field parity with buildBioMeta).
 */
export function buildTerminalBioMeta(
  world: World,
  c: Chimp,
  curr: HomeostaticSnapshot,
  tracker?: LocalBioTracker,
): BioDecisionMeta {
  const P = paramsOf(world);
  const x = ix(c);
  const idx = index(world);
  const troop = idx.troopById.get(c.troopId);
  const v5 = P.observeV5 === 1;
  const v4 = v5 || P.observeV4 === 1;
  const b = (v4 || P.observeState === 1) ? bodyPercept(world, c, P, v4) : undefined;
  const zoneKey = sectorKeyOf(curr.x, curr.z);

  const shared = computeSharedV12BioFields(world, c, tracker);
  const fromCenter = troop ? Math.hypot(curr.x - troop.center[0], curr.z - troop.center[2]) : 0;
  const heard = world.time - x.heardAt < 0.25 ? x.heardN : 0;
  const heardThreat = localHeardThreat(world, c);
  const hasDependentInfant = world.chimps.some(k => k.alive && k.motherId === c.id && dependentOn(world, k) === c);

  return {
    chimpName: c.name,
    sex: c.sex,
    age: r1(c.age),
    stage: c.stage,
    lactating: c.lactating,
    hasDependentInfant,
    swelling: r2(c.swelling),
    isAlpha: troop?.alphaId === c.id,
    rankOrder: c.rankOrder,
    currentAction: c.action,
    endedAction: c.action,
    phase: dayPhase(world),
    hour: r1(world.hour),
    daylight: r3(world.environment.daylight),
    fruitNearby: r2(x.fruitNear),
    x: r1(curr.x),
    z: r1(curr.z),
    zoneKey,
    partySize: 1 + Math.max(0, x.visibleOwn),
    partyAdultMales: x.ownMales,
    nearBorder: !!troop && fromCenter > troop.radius * 0.8,
    strangersSeen: x.strangers,
    strangersHeard: heard,
    ...(heardThreat ? { heardThreat } : {}),
    energyDeficit: r3(curr.energyDeficit),
    hunger: r3(Math.max(0, Math.min(1, c.hunger))),
    ...shared,
    ...(b?.hindFill !== undefined ? { hindFill: r3(b.hindFill) } : {}),
    ...(b?.deficit !== undefined ? { deficit: r3(b.deficit) } : {}),
    ...(b?.needKcal !== undefined ? { needKcal: Math.round(b.needKcal) } : {}),
    ...(b?.awakeH !== undefined ? { awakeH: r1(b.awakeH) } : {}),
    ...(b?.feedDrive !== undefined ? { feedDrive: r2(b.feedDrive) } : {}),
    ...(b?.fullKcalH !== undefined ? { fullKcalH: Math.round(b.fullKcalH) } : {}),
    waterDeficit: r3(curr.waterDeficit),
    ...(b?.waterDeficitPct !== undefined ? { waterDeficitPct: r2(b.waterDeficitPct) } : {}),
    sleepDebt: r3(curr.sleepDebt),
    ...(b?.sleepPressure !== undefined ? { sleepPressure: r3(b.sleepPressure) } : {}),
    ...(b?.sleepiness !== undefined ? { sleepiness: r3(b.sleepiness) } : {}),
    ...(b?.clock !== undefined ? { clock: r3(b.clock) } : {}),
    ...(b?.clockRising !== undefined ? { clockRising: b.clockRising } : {}),
    thermalDebt: r3(curr.thermalDebt),
    ...(b?.heat !== undefined ? { heat: r3(b.heat) } : {}),
    injury: r3(curr.injury),
    loneliness: r3(1 - Math.max(0, Math.min(1, c.social))),
    stress: r3(b?.stress ?? c.stress),
    ...(b?.arousal !== undefined ? { arousal: r3(b.arousal) } : {}),
    ...(b?.affiliation !== undefined ? { affiliation: r3(b.affiliation) } : {}),
    ...(b?.acute !== undefined ? { acute: r3(b.acute) } : {}),
    vigilanceDebt: r3(curr.vigilanceDebt),
    dominanceTerm: r3(curr.dominanceTerm),
    stimuli: [],
    options: [],
  };
}
