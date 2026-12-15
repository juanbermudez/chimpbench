import type { Candidate, Chimp, World } from '../types';
import type { KernelRequest } from '../kernel/types';
import { buildPacketV2, PACKET_V2_MAX_TOKENS } from '../kernel/packet-v2';
import { applyDecision } from '../sim/decide';
import { deficitDrive, energyNeed, ledgerOf, massOf } from '../sim/energy';
import { legalTargetRequest } from '../sim/legal';
import { paramsOf } from '../sim/params';
import { ix, TICK_HOURS } from '../sim/state';
import { buildBioMeta, type BoutIntegralMeta } from './bio-meta';
import {
  computeArousalTension, computeBorderStaleness, computeDominanceTerm, computeEnergyPhysics,
  computeMaternalSeparation, computeProceptiveTension, computeSubTension, createLocalBioTracker,
  DEFAULT_HOMEOSTATIC_WEIGHTS, isInArborealNest, snapshotHomeostasis, updateLocalTrackers,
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
  matSepH: number;
  guardSepH: number;
  inArborealNestH: number;
  nightExposedH: number;
  sleepH: number;
}

export function emptyBoutAcc(): BoutAcc {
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

export function observeDecisionBiology(world: World, c: Chimp, state: DecisionBiology, weights = DEFAULT_HOMEOSTATIC_WEIGHTS): void {
  const P = paramsOf(world), x = ix(c);
  const daylight = world.environment.daylight, isDay = daylight >= 0.1;
  let tracker = state.localTrackers.get(c.id);
  if (!tracker) { tracker = createLocalBioTracker(); state.localTrackers.set(c.id, tracker); }
  updateLocalTrackers(world, c, tracker);

  let acc = state.boutAcc.get(c.id);
  if (!acc) { acc = emptyBoutAcc(); state.boutAcc.set(c.id, acc); }
  acc.ticks++;
  const dt = TICK_HOURS;
  const kg = Math.max(2, massOf(c, P));
  const en = computeEnergyPhysics(world, c);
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
  const inArborealNest = isInArborealNest(world, c);
  const vig = isDay && !inArborealNest ? Math.exp(-Math.max(0, x.visibleOwn) / 2.5) : 0;
  const lon = Math.max(0, (1 - Math.max(0, Math.min(1, c.social))) - 0.15);
  const affil = Math.max(0, Math.min(1, x.affil ?? 0));
  const affilDef = Math.max(0, 0.35 - affil);
  const domTerm = computeDominanceTerm(world, c, weights, isDay, inArborealNest);
  const subT = computeSubTension(world, c, isDay, inArborealNest);
  const arous = computeArousalTension(world, c, tracker, isDay, inArborealNest);
  const procT = computeProceptiveTension(world, c, isDay, inArborealNest);
  const brdStale = computeBorderStaleness(world, c, tracker);
  const sep = computeMaternalSeparation(world, c);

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
