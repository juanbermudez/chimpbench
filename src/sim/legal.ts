import { isDecisionKind } from '../kernel/resource-contract';
import { decisionContextError, SIM_LIMITS } from './context-check';
import { hiddenFruitTrip, withholdMemory } from './control';
import type { Action, Candidate, Chimp, DecisionContext, SocialPercept, World } from '../types';
import type { Kind } from '../decide/facts';
import type { KernelRequest } from '../kernel/types';
import { candidateMeta, V } from './candidates';
import { copyCandidate, MAX_OPTIONS, optionKind, phaseMenu, same } from './menu';
import { observe, socialPercept } from './observe';
import { withValues } from './observe-state';
import { withAbout } from './own';
import { paramsOf } from './params';
import { historyLines } from './relations';
import { resourceEligibleActions, resourceKind, resourceTargetsFor } from './resources';
import { index, isChimpId, ix } from './state';

const AGO_RE = / (?:(\d+ (?:min|h|days?)) ago|just now)$/;
function collapseRecent(recent: string[]): string[] {
  const groups = new Map<string, { line: string; count: number; latest: string }>();
  for (const line of recent) {
    const base = line.replace(AGO_RE, '');
    const g = groups.get(base);
    if (g) g.count++;
    else { const m = line.match(AGO_RE); groups.set(base, { line, count: 1, latest: m ? (m[1] ? `${m[1]} ago` : 'just now') : '' }); }
  }
  return [...groups].map(([base, g]) => g.count === 1 ? g.line : `${base} ${g.count} times${g.latest ? `, most recently ${g.latest}` : ''}`.slice(0, 160));
}

// Score-blind two-stage legal action builder for ChimpBench v2.
// Unlike legacy boundedCandidates()/kindMenu(), nothing here reads Candidate.score or rulesChoice().

/** Fixed canonical Stage-1 kind order (score-independent). */
export const KIND_ORDER: readonly Kind[] = [
  'rest', 'eat_here', 'go_to_food', 'drink', 'nest', 'groom', 'play', 'keep_with_party', 'go_home',
  'greet_or_appease', 'make_up', 'court', 'share_food', 'call', 'hunt', 'contest', 'back_ally_or_defend',
  'confront_strangers', 'avoid_strangers', 'escape', 'nurse', 'emigrate', 'other',
] as const;

const KIND_INDEX = new Map<Kind, number>(KIND_ORDER.map((k, i) => [k, i]));

const ACTION_TIE_ORDER: readonly Action[] = [
  'rest', 'shelter', 'forage', 'drink', 'travel', 'nest', 'groom', 'play', 'follow', 'climb',
  'pant-grunt', 'submit', 'reconcile', 'console', 'mate', 'guard', 'consort', 'share', 'beg',
  'call', 'hunt', 'patrol', 'display', 'charge', 'attack', 'flee', 'alarm', 'nurse', 'transfer', 'dead',
];
const ACTION_TIE_INDEX = new Map<Action, number>(ACTION_TIE_ORDER.map((a, i) => [a, i]));

export interface LegalRequestOpts {
  /** Apply dusk/night phase menu gating (default true, matching ecological physics). */
  phaseMenu?: boolean;
  /** Optional filter removing options before grouping. */
  drop?: (k: Candidate) => boolean;
  /** Max targets per Stage-2 group (default 8; drink capped at 4 in resourceTargetsFor). */
  maxTargets?: number;
  /**
   * ChimpBench v3 single-stage flat concrete menu (default false to keep v2 two-stage tests unchanged).
   * Eliminates Stage-1 blindness and Stage-2 round-trips/stale fallbacks by presenting concrete
   * score-blind options (distances, crops, peer names) in a single pass.
   */
  flat?: boolean;
}

const FLAT_TARGETS_PER_KIND: Partial<Record<Kind, number>> = {
  go_to_food: 3,
  groom: 2,
  keep_with_party: 2,
};

export function flatLimit(kind: Kind): number {
  return FLAT_TARGETS_PER_KIND[kind] ?? 1;
}

export const FLAT_MAX_OPTIONS = KIND_ORDER.reduce((sum, kind) => sum + flatLimit(kind), 0);

export function flatContextError(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'resourceChoice' in value || 'menu' in value
    || !('resourceKinds' in value) || !Object.hasOwn(value, 'resourceKinds')) return 'flat metadata';
  const { resourceKinds: kinds, ...context } = value;
  if (!Array.isArray(kinds) || kinds.length < 2 || kinds.length > FLAT_MAX_OPTIONS
    || !('candidates' in context) || !Array.isArray(context.candidates) || kinds.length !== context.candidates.length) return 'flat option count';
  let last = -1, run = 0;
  for (const kind of kinds) {
    if (!isDecisionKind(kind)) return 'unknown kind';
    const rank = KIND_ORDER.indexOf(kind);
    run = rank === last ? run + 1 : 1;
    if (rank < last || run > flatLimit(kind)) return 'flat kind order or count';
    last = rank;
  }
  return decisionContextError(context, { options: FLAT_MAX_OPTIONS, social: SIM_LIMITS.social });
}

/** Distance from focal chimp to a candidate's target (0 for self/in-place acts, Infinity if unknown). */
function candidateDistance(world: World, c: Chimp, k: Candidate): number {
  if (k.about?.distM !== undefined) return k.about.distM;
  if (k.value?.distM !== undefined) return k.value.distM;
  if (k.targetId < 0) return 0;
  const idx = index(world);
  if (isChimpId(k.targetId)) {
    const o = idx.byId.get(k.targetId);
    return o ? Math.hypot(o.position[0] - c.position[0], o.position[2] - c.position[2]) : Infinity;
  }
  const tree = idx.treeById.get(k.targetId);
  if (tree) return Math.hypot(tree.position[0] - c.position[0], tree.position[2] - c.position[2]);
  const water = idx.waterById.get(k.targetId);
  if (water) return Math.hypot(water.position[0] - c.position[0], water.position[2] - c.position[2]);
  return Infinity;
}

/** Deterministic, score-blind comparator for targets inside a non-resource kind. */
function compareLegalTargets(world: World, c: Chimp, a: Candidate, b: Candidate): number {
  const da = Math.round(candidateDistance(world, c, a) * 10);
  const db = Math.round(candidateDistance(world, c, b) * 10);
  if (da !== db) return da - db;
  const aa = ACTION_TIE_INDEX.get(a.action) ?? 99;
  const ab = ACTION_TIE_INDEX.get(b.action) ?? 99;
  if (aa !== ab) return aa - ab;
  if (a.targetId !== b.targetId) return a.targetId - b.targetId;
  const va = candidateMeta.get(a)?.v ?? 0;
  const vb = candidateMeta.get(b)?.v ?? 0;
  return va - vb;
}

/** Deduplicate candidates by (action, targetId), keeping the first in score-blind order. */
function dedupeLegal(world: World, c: Chimp, list: Candidate[]): Candidate[] {
  const sorted = [...list].sort((a, b) => compareLegalTargets(world, c, a, b));
  const out: Candidate[] = [];
  for (const k of sorted) if (!out.some(o => same(o, k))) out.push(k);
  return out;
}

/** Build a score-blind list of perceived social individuals: nearest first (never ordered by candidate scores). */
function scoreBlindSocial(world: World, c: Chimp, groups: Candidate[][], observedIds: ReadonlySet<number>): { social: SocialPercept[]; history: string[] } {
  const x = ix(c), idx = index(world);
  const distOf = (id: number): number => {
    const o = idx.byId.get(id);
    return o ? Math.hypot(o.position[0] - c.position[0], o.position[2] - c.position[2]) : Infinity;
  };
  const perceivable = (id: number) =>
    id !== c.id
    && idx.byId.get(id)?.alive === true
    && (x.seen.includes(id) || c.memory.some(m => m.kind === 'chimp' && m.entityId === id) || observedIds.has(id));

  const ids: number[] = [];
  const addId = (id: number) => { if (perceivable(id) && !ids.includes(id)) ids.push(id); };

  const groupTargetIds = [...new Set(groups.flat().map(k => k.targetId).filter(id => isChimpId(id) && perceivable(id)))]
    .sort((a, b) => distOf(a) - distOf(b) || a - b);
  for (const id of groupTargetIds) {
    if (ids.length >= SIM_LIMITS.social) break;
    addId(id);
  }
  const seenSorted = [...x.seen].filter(perceivable).sort((a, b) => distOf(a) - distOf(b) || a - b);
  for (const id of seenSorted) {
    if (ids.length >= SIM_LIMITS.social) break;
    addId(id);
  }
  // Fill remaining slots from remembered chimps nearest-first.
  if (ids.length < SIM_LIMITS.social) {
    const memSorted = [...new Set(c.memory.filter(m => m.kind === 'chimp').map(m => m.entityId))]
      .filter(perceivable)
      .sort((a, b) => distOf(a) - distOf(b) || a - b);
    for (const id of memSorted) {
      if (ids.length >= SIM_LIMITS.social) break;
      addId(id);
    }
  }
  ids.sort((a, b) => distOf(a) - distOf(b) || a - b);
  return {
    social: ids.map(id => socialPercept(world, c, idx.byId.get(id)!)),
    history: historyLines(world, c, ids),
  };
}

/**
 * Score-blind Stage-2 target list for any kind.
 * Resource kinds use score-blind resourceTargetsFor(); all other kinds take current act (if valid) + nearest legal targets.
 */
function targetsForKind(world: World, c: Chimp, kind: Kind, pool: Candidate[], cap: number): Candidate[] {
  const members = pool.filter(k => optionKind(k) === kind);
  if (!members.length) return [];
  if (members.some(resourceKind)) {
    const res = resourceTargetsFor(world, c, kind, pool);
    if (res.length) return res.slice(0, cap);
  }
  const deduped = dedupeLegal(world, c, members);
  const out: Candidate[] = [];
  const add = (k: Candidate | undefined) => {
    if (k && out.length < cap && !out.some(o => same(o, k))) out.push(copyCandidate(k));
  };
  add(deduped.find(k => k.action === c.action && k.targetId === c.targetId));
  for (const k of deduped) add(k);
  return out.sort((a, b) => compareLegalTargets(world, c, a, b));
}

/**
 * Pure core: build a 100% score-blind two-stage KernelRequest from a pre-computed legal pool.
 * Exposed for testing invariance under arbitrary score/order perturbations.
 */
export function buildLegalRequestFromPool(
  world: World,
  chimp: Chimp,
  rawPool: Candidate[],
  opts: LegalRequestOpts = {},
): KernelRequest {
  const P = paramsOf(world);
  const cap = opts.maxTargets ?? MAX_OPTIONS;
  const noMemory = withholdMemory(world, chimp);
  const drop = noMemory ? (k: Candidate) => hiddenFruitTrip(chimp, k.action, k.targetId) || !!opts.drop?.(k) : opts.drop;
  const baseCtx = observe(world, chimp, drop);
  if (noMemory) {
    baseCtx.recent = [];
    const own = ix(chimp).own, doing = baseCtx.own?.doing;
    const target = own?.ask && own.was ? own.was[1] : chimp.targetId;
    if (doing && hiddenFruitTrip(chimp, doing.action, target)) delete doing.about;
  }
  let legal = rawPool.filter(k => k.action !== 'dead' && !drop?.(k));
  if (noMemory) {
    for (let i = 0; i < legal.length; i++) {
      const k = legal[i], meta = candidateMeta.get(k);
      if (meta?.v !== V.CALLER || !meta.bel || ix(chimp).trees.includes(meta.bel[0])) continue;
      const call = copyCandidate(k);
      delete call.value;
      candidateMeta.set(call, { ...meta, bel: undefined });
      legal[i] = call;
    }
  }
  if (opts.phaseMenu !== false) {
    const phased = phaseMenu(legal, baseCtx.environment.phase);
    if (phased.length) legal = phased;
  }
  // Decorate legal pool with individual beliefs and neutral descriptions (zero score reads).
  const decorated = withAbout(world, chimp, withValues(world, chimp, legal, P, copyCandidate, true), copyCandidate);

  // Group strictly by canonical KIND_ORDER — never drops kinds by rule score.
  const presentKinds = [...new Set(decorated.map(optionKind))].sort(
    (a, b) => (KIND_INDEX.get(a) ?? 99) - (KIND_INDEX.get(b) ?? 99),
  );

  const options: Candidate[] = [];
  const groups: Candidate[][] = [];
  const targetSocialList: ({ social: SocialPercept[]; history: string[] } | null)[] = [];

  const observedIds = new Set(baseCtx.social.map(p => p.id));

  if (opts.flat) {
    const flatOpts: Candidate[] = [];
    const flatGroups: Candidate[][] = [];
    for (const kind of presentKinds) {
      const kCap = Math.min(cap, flatLimit(kind));
      const group = targetsForKind(world, chimp, kind, decorated, kCap);
      if (!group.length) continue;
      for (const item of group) {
        if (!flatOpts.some(o => same(o, item))) flatOpts.push(copyCandidate(item));
      }
      flatGroups.push(group);
    }
    const around = scoreBlindSocial(world, chimp, flatGroups, observedIds);
    const { history: _oldHist, ...restCtx } = baseCtx;
    const context: DecisionContext = {
      ...restCtx,
      social: around.social,
      ...(around.history.length ? { history: around.history } : {}),
      recent: collapseRecent(baseCtx.recent),
      candidates: flatOpts,
      resourceKinds: flatOpts.map(optionKind),
    };
    return {
      context,
      options: flatOpts,
      rulesIndex: -1,
    };
  }

  for (const kind of presentKinds) {
    const group = targetsForKind(world, chimp, kind, decorated, cap);
    if (!group.length) continue;
    options.push(copyCandidate(group[0]));
    groups.push(group);
    if (group.length > 1 && group.some(k => isChimpId(k.targetId))) {
      targetSocialList.push(scoreBlindSocial(world, chimp, [group], observedIds));
    } else {
      targetSocialList.push(null);
    }
  }

  const around = scoreBlindSocial(world, chimp, groups, observedIds);
  const { history: _oldHist, ...restCtx } = baseCtx;
  const context: DecisionContext = {
    ...restCtx,
    social: around.social,
    ...(around.history.length ? { history: around.history } : {}),
    recent: collapseRecent(baseCtx.recent),
    candidates: options,
    resourceChoice: 'kind',
    resourceKinds: options.map(optionKind),
  };

  return {
    context,
    options,
    groups,
    rulesIndex: -1,
    targetSocial: targetSocialList,
  };
}

/**
 * Build a score-blind two-stage KernelRequest for a chimp.
 * Uses the wide legality pool (all visible/remembered resources + legal social/movement acts) with zero rules-score ranking.
 */
export function buildLegalRequest(world: World, chimp: Chimp, opts: LegalRequestOpts = {}): KernelRequest {
  const pool = resourceEligibleActions(world, chimp, chimp.decisionVersion);
  return buildLegalRequestFromPool(world, chimp, pool, opts);
}

/** Convenience: build the Stage-2 target KernelRequest for a chosen Stage-1 kind index (null if single target). */
export function legalTargetRequest(request: KernelRequest, kindIndex: number): KernelRequest | null {
  const group = request.groups?.[kindIndex];
  if (!group || group.length < 2) return null;
  const kind = request.context.resourceKinds?.[kindIndex] ?? optionKind(group[0]);
  const around = request.targetSocial?.[kindIndex];
  const { history: _oldHist, ...rest } = request.context;
  const context: DecisionContext = {
    ...(around ? { ...rest, social: around.social, ...(around.history.length ? { history: around.history } : {}) } : request.context),
    candidates: group.map(copyCandidate),
    resourceChoice: 'target',
    resourceKinds: group.map(() => kind),
  };
  return {
    context,
    options: context.candidates,
    rulesIndex: -1,
  };
}
