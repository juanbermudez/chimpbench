import type { Candidate, Chimp, World } from '../types';
import type { KernelRequest } from '../kernel/types';
import { buildPacketV2, PACKET_V2_MAX_TOKENS } from '../kernel/packet-v2';
import { applyDecision } from '../sim/decide';
import { legalTargetRequest } from '../sim/legal';
import { paramsOf } from '../sim/params';
import { ix, TICK_HOURS } from '../sim/state';
import { buildBioMeta, type BoutIntegralMeta } from './bio-meta';
import {
  computeDominanceTerm, createLocalBioTracker, DEFAULT_HOMEOSTATIC_WEIGHTS,
  readV12CostState, snapshotHomeostasis, updateLocalTrackers,
  type HomeostaticSnapshot, type LocalBioTracker, type RewardWeights,
} from './reward';

export interface BoutAcc {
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
  inArborealNestH: number;
  nightExposedH: number;
  sleepH: number;
}

export function emptyBoutAcc(): BoutAcc {
  return {
    ticks: 0, energyDefH: 0, deficitH: 0, needKcalH: 0, cBufH: 0, cBulkH: 0, cHindH: 0, hindFillH: 0,
    waterDefH: 0, sleepDebtH: 0, thermalDebtH: 0, injuryH: 0, lonelinessH: 0, stressH: 0, affilDefH: 0,
    vigilanceH: 0, dominanceH: 0, subTensionH: 0, arousalTensionH: 0, proceptiveH: 0, borderStalenessH: 0,
    inArborealNestH: 0, nightExposedH: 0, sleepH: 0,
  };
}

function finalizeBoutAcc(acc: BoutAcc | undefined): BoutIntegralMeta | undefined {
  if (!acc || acc.ticks <= 0) return undefined;
  return { ...acc, dtH: acc.ticks * TICK_HOURS };
}

export interface DecisionBiology {
  lastSnap: Map<number, HomeostaticSnapshot>;
  localTrackers: Map<number, LocalBioTracker>;
  boutAcc: Map<number, BoutAcc>;
}

export function createDecisionBiology(world?: World): DecisionBiology {
  const state: DecisionBiology = { lastSnap: new Map(), localTrackers: new Map(), boutAcc: new Map() };
  if (world) {
    for (const c of world.chimps) {
      if (c.alive && c.controller === 'model') state.lastSnap.set(c.id, snapshotHomeostasis(world, c, DEFAULT_HOMEOSTATIC_WEIGHTS));
    }
  }
  return state;
}

export function observeDecisionBiology(world: World, c: Chimp, state: DecisionBiology, weights = DEFAULT_HOMEOSTATIC_WEIGHTS) {
  let tracker = state.localTrackers.get(c.id);
  if (!tracker) { tracker = createLocalBioTracker(); state.localTrackers.set(c.id, tracker); }
  updateLocalTrackers(world, c, tracker);

  const cost = readV12CostState(world, c, tracker);
  const { inArborealNest, energyDeficit, waterDeficit } = cost;
  const isDay = cost.daylight >= 0.1;
  let acc = state.boutAcc.get(c.id);
  if (!acc) { acc = emptyBoutAcc(); state.boutAcc.set(c.id, acc); }
  acc.ticks++;
  const dt = TICK_HOURS;
  acc.energyDefH += energyDeficit * dt;
  acc.deficitH += cost.deficit * dt;
  acc.needKcalH += cost.needKcal * dt;
  acc.cBufH += cost.cBuf * dt;
  acc.cBulkH += cost.cBulk * dt;
  acc.cHindH += cost.cHind * dt;
  acc.hindFillH += cost.hindFill * dt;
  acc.waterDefH += waterDeficit * dt;
  acc.sleepDebtH += cost.sleepDebt * dt;
  acc.thermalDebtH += cost.thermalDebt * dt;
  acc.injuryH += cost.injury * dt;
  acc.lonelinessH += cost.lonelinessDeficit * dt;
  acc.stressH += cost.stress * dt;
  acc.affilDefH += cost.affilDef * dt;
  acc.vigilanceH += cost.vigilanceDebt * dt;
  acc.dominanceH += computeDominanceTerm(world, c, weights, isDay, inArborealNest) * dt;
  acc.subTensionH += cost.subTension * dt;
  acc.arousalTensionH += cost.arousalTension * dt;
  acc.proceptiveH += cost.proceptiveTension * dt;
  acc.borderStalenessH += cost.borderStaleness * dt;
  if (inArborealNest) acc.inArborealNestH += dt;
  if (cost.nightExposed) acc.nightExposedH += dt;
  const asleep = inArborealNest && (paramsOf(world).rhythmCircadian === 1 ? ix(c).asl === 1 : !isDay);
  if (asleep) acc.sleepH += dt;
  return { energyDeficit, waterDeficit };
}

export function decisionSnapshot(world: World, c: Chimp, state: DecisionBiology, settle: boolean, weights: RewardWeights = DEFAULT_HOMEOSTATIC_WEIGHTS) {
  const curr = snapshotHomeostasis(world, c, weights);
  if (!settle) return { curr };
  const prev = state.lastSnap.get(c.id);
  const boutIntegral = finalizeBoutAcc(state.boutAcc.get(c.id));
  state.lastSnap.set(c.id, curr);
  state.boutAcc.delete(c.id);
  return { curr, prev, boutIntegral };
}

export function decisionBioMeta(world: World, c: Chimp, state: DecisionBiology, req: KernelRequest, snapshot: ReturnType<typeof decisionSnapshot>) {
  let tracker = state.localTrackers.get(c.id);
  if (!tracker) { tracker = createLocalBioTracker(); state.localTrackers.set(c.id, tracker); }
  updateLocalTrackers(world, c, tracker);
  return buildBioMeta(world, c, req.context, req.options, snapshot.curr, snapshot.prev, snapshot.boutIntegral, req.groups, tracker);
}

export function decisionPacket(req: KernelRequest, v12Disambiguate: boolean, baseMaxTokens: number) {
  return v12Disambiguate || baseMaxTokens !== PACKET_V2_MAX_TOKENS
    ? buildPacketV2(req.context, PACKET_V2_MAX_TOKENS, { groups: req.groups, v12Disambiguate, baseMaxTokens })
    : buildPacketV2(req.context);
}

export type DecisionStage = 'kind' | 'target' | 'flat';

export function decisionKey(world: World, c: Chimp, req: KernelRequest, stage: DecisionStage): string {
  return `${world.seed}:${world.tick}:${c.id}:${req.context.version}:${stage}`;
}

export function checkDecisionRequest(world: World, chimpId: number, req: KernelRequest): void {
  if (!req.options.length) throw new Error(`No legal options for chimp ${chimpId}`);
  const c = world.chimps.find(ch => ch.id === chimpId);
  if (!c?.alive || c.controller !== 'model' || c.awaitingDecisionSince === null || c.decisionVersion !== req.context.version) {
    throw new Error(`Stale decision for chimp ${chimpId}`);
  }
}

export function validateSubmissions<T extends { request: KernelRequest }>(pending: Map<number, T>, actions: Array<{ reqId: number; index: number }>): void {
  const seen = new Set<number>();
  for (const { reqId, index } of actions) {
    const item = pending.get(reqId);
    if (!item || seen.has(reqId)) throw new Error(`Unknown or duplicate reqId ${reqId}`);
    if (!Number.isInteger(index) || index < 0 || index >= item.request.options.length) throw new Error('Invalid option index');
    seen.add(reqId);
  }
  if (seen.size !== pending.size) throw new Error(`${pending.size - seen.size} pending decisions were not answered`);
}

export function settleDecision(world: World, chimpId: number, req: KernelRequest, index: number, stage: DecisionStage):
  { target: KernelRequest; chosen?: never } | { chosen: Candidate; target?: never } {
  checkDecisionRequest(world, chimpId, req);
  if (!Number.isInteger(index) || index < 0 || index >= req.options.length) throw new Error('Invalid option index');
  const target = stage === 'kind' ? legalTargetRequest(req, index) : null;
  if (target) return { target };
  const chosen = req.options[index];
  if (!applyDecision(world, chimpId, chosen, 'decide', req.context.version)) throw new Error(`Engine rejected decision for chimp ${chimpId}`);
  return { chosen };
}

const newbornGuards = new WeakMap<World, Chimp[]>();

export function detachNewbornGuard(world: World): void {
  const guarded = newbornGuards.get(world);
  if (guarded) Reflect.deleteProperty(guarded, 'push');
  newbornGuards.delete(world);
}

export function attachNewbornGuard(world: World, minAge: number): void {
  if (newbornGuards.get(world) === world.chimps) return;
  if (paramsOf(world).menuPossible !== 0) throw new Error('Model control requires menuPossible = 0');
  detachNewbornGuard(world);
  Object.defineProperty(world.chimps, 'push', {
    configurable: true,
    value(this: Chimp[], ...incoming: Chimp[]) {
      if (world.modelPolicy.mode === 'lockstep') {
        for (const c of incoming) if (c.alive && c.age >= minAge) c.controller = 'model';
      }
      return Array.prototype.push.apply(this, incoming);
    },
  });
  newbornGuards.set(world, world.chimps);
}
