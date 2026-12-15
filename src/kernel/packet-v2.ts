import type { Candidate, DecisionContext, SocialPercept } from '../types';
import type { Kind } from '../decide/facts';
import { candidateMeta, V } from '../sim/candidates';
import { isTreeId } from '../sim/state';
import { RESOURCE_KIND_LABELS } from './resource-contract';
import { actLabel, askedWords, doingWords, targetName } from './packet-own';

// Canonical compact neutral packet for ChimpBench v2 & Endor >= 0.9.0.
// Guarantees <= 256 conservative tokens on every Stage-1 and Stage-2 decision (including 8-tree go_to_food),
// with zero rules wording, zero score leakage, and identical JSON shape across Node, Python, and Endor /v1/systemone.

export const PACKET_V2_VERSION = 'chimp-v2';
export const PACKET_V2_MAX_TOKENS = 256;
export const PACKET_V2_V12_BASE_TOKENS = 216;

export interface BuildPacketV2Options {
  /** Unordered Stage-1 candidate groups aligned with ctx.resourceKinds (used for permutation-invariant reductions). */
  groups?: Candidate[][];
  /** Enable v12 permutation-invariant Stage-1 disambiguation, infant/juv mother pin, and grmBy <= 4h. */
  v12Disambiguate?: boolean;
  /** Optional base token budget before external graph memory injection (e.g. 216 to reserve 40 tokens for LadybugDB). */
  baseMaxTokens?: number;
}

export const V2_KIND_INSTRUCTION = 'Choose the chimpanzee activity next.';
export const V2_TARGET_INSTRUCTION = 'Choose the target for this activity.';

export interface EndorDecisionPacket {
  version: typeof PACKET_V2_VERSION;
  state: Record<string, unknown>;
  questions: {
    action: {
      type: 'choice';
      instructions: string;
      criteria: Record<string, string>;
    };
  };
}

/**
 * Conservative token estimator designed to upper-bound DeBERTa / SentencePiece / BPE token counts
 * across Endor base models (especially fastino/gliner2.5-decide's 512-token hard cap).
 */
export function estimateTokensV2(packet: Pick<EndorDecisionPacket, 'state' | 'questions'>): number {
  const json = JSON.stringify({ state: packet.state, questions: packet.questions });
  const byChars = Math.ceil(json.length / 3.2);
  const byWords = Math.ceil(json.split(/[\s,.:;{}[\]"()]+/).filter(Boolean).length * 1.35);
  return Math.max(byChars, byWords);
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const r1 = (v: number) => `${Math.round(v * 10) / 10}`;
const trim = (s: string, max: number) => (s.length <= max ? s : (max <= 1 ? s.slice(0, Math.max(1, max)) : `${s.slice(0, max - 1)}…`));

function compactBody(ctx: DecisionContext, v12 = false): string {
  const f = ctx.focal, b = ctx.body;
  const parts: string[] = v12 ? [`aff ${pct(b?.affiliation ?? 0)}`, `str ${pct(b?.stress ?? f.stress)}`] : [];
  if (b?.reserves !== undefined) parts.push(`res ${b.reserves >= 0 ? '+' : ''}${pct(b.reserves)}`);
  if (b?.gutFill !== undefined) parts.push(`gut ${pct(b.gutFill)}`);
  else parts.push(`hung ${pct(f.hunger)}`);
  if (b?.hindFill !== undefined) parts.push(`hind ${pct(b.hindFill)}`);
  if (b?.waterDeficitPct !== undefined) parts.push(`wat -${r1(b.waterDeficitPct)}%`);
  else if (f.thirst >= 0.2) parts.push(`thirst ${pct(f.thirst)}`);
  if (b?.sleepiness !== undefined) parts.push(`slp ${pct(b.sleepiness)}`);
  else if (f.energy <= 0.6) parts.push(`en ${pct(f.energy)}`);
  if (b?.awakeH !== undefined) parts.push(`awk ${r1(b.awakeH)}h`);
  if (b?.clock !== undefined) parts.push(`clk ${r1(b.clock)}${b.clockRising ? '+' : '-'}`);
  if (b?.heat !== undefined && Math.abs(b.heat) >= 0.25) parts.push(`heat ${b.heat > 0 ? '+' : ''}${r1(b.heat)}`);
  parts.push(`lonely ${pct(1 - f.social)}`);
  if (!v12 && (b?.stress ?? f.stress) >= 0.2) parts.push(`str ${pct(b?.stress ?? f.stress)}`);
  if (!v12 && b?.affiliation !== undefined && b.affiliation >= 0.2) parts.push(`aff ${pct(b.affiliation)}`);
  const arous = Math.max(b?.acute ?? 0, b?.arousal ?? 0);
  if (arous >= 0.2) parts.push(`arous ${pct(arous)}`);
  if (f.injury >= 0.15) parts.push(`inj ${pct(f.injury)}`);
  return parts.join(', ');
}

function compactNow(ctx: DecisionContext): string {
  const e = ctx.environment;
  const h = Math.floor(e.hour), m = Math.floor((e.hour - h) * 60);
  const hhmm = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const parts: string[] = [
    `${e.phase} ${hhmm}`,
    e.weather === 'storm' ? 'storm' : e.weather === 'rain' ? (e.rain >= 0.6 ? 'heavy rain' : 'rain') : e.weather,
    `${Math.round(e.temperature)}C`,
    e.partySize <= 1 ? 'alone' : `party ${e.partySize}(${e.partyAdultMales}M)`,
  ];
  if (e.fruitNearby > 0) parts.push(e.fruitNearby >= 4 ? 'fruit high' : 'fruit near');
  if (e.nearTerritoryEdge) parts.push('border');
  if (e.strangersSeen || e.strangersHeard) parts.push(`strangers ${e.strangersSeen}s/${e.strangersHeard}h`);
  return parts.join(', ');
}

function compactPeer(p: SocialPercept, v12Disambiguate = false): string {
  const tags: string[] = [];
  if (p.relation === 'stranger') {
    tags.push('stranger');
  } else {
    if (p.relation !== 'community') tags.push(p.relation);
    if (p.bond >= 0.6 && p.relation !== 'ally') tags.push('ally');
    else if (p.bond < 0 && p.relation !== 'rival') tags.push('rival');
  }
  tags.push(p.sex === 'male' ? 'M' : 'F');
  if (p.isAlpha) tags.push('alpha');
  else if (p.rankOrder > 0) tags.push(`r${p.rankOrder}`);
  tags.push(`${Math.round(p.distance)}m`, p.action);
  if (p.away) tags.push('leaving');
  else if (p.toMe) tags.push('toMe');
  if ((p.tension ?? 0) >= 0.3) tags.push('tense');
  if (p.sex === 'female' && p.swelling >= 0.8) tags.push('swollen');
  if (p.hasMeat) tags.push('meat');
  if (v12Disambiguate && p.groomedByH !== undefined && p.groomedByH <= 4.0) tags.push('grmBy');
  return `${p.name}(${tags.join(',')})`;
}

/**
 * Permutation-invariant Stage-1 kind label over the FULL unordered group `groups[i]` (v12 §3.4A / M3 fix).
 * NEVER reads `ctx.candidates[i]` alone so zero rules `argmax score` information can leak.
 */
function stage1LabelV12(kind: Kind, group?: Candidate[]): string {
  if (!group || group.length === 0) return RESOURCE_KIND_LABELS[kind];
  if (kind === 'eat_here') {
    const trees = group.filter(c => isTreeId(c.targetId) || c.about?.form === 'tree');
    const leaves = group.filter(c => !isTreeId(c.targetId) && c.about?.form !== 'tree');
    const best = (options: Candidate[]) => {
      const rate = Math.max(...options.map(c => c.value?.kcalH ?? -Infinity));
      return Number.isFinite(rate) ? ` ${Math.round(rate)}` : '';
    };
    const foods = [];
    if (trees.length) foods.push(`${trees.length} fruit tree${trees.length === 1 ? '' : 's'}${best(trees)}`);
    if (leaves.length) foods.push(`${trees.length ? 'leaves' : 'Feed on leaves/pith'}${best(leaves)}`);
    return `${foods.join(' vs ')}${group.some(c => Number.isFinite(c.value?.kcalH)) ? ' k/h' : ''}`;
  }
  if (kind === 'go_to_food') {
    let minDist = Infinity;
    for (const c of group) {
      const d = c.about?.distM ?? c.value?.distM;
      if (d !== undefined && Number.isFinite(d) && d < minDist) minDist = d;
    }
    const n = group.length;
    const unit = n === 1 ? 'tree' : 'trees';
    return Number.isFinite(minDist)
      ? `Go to fruit tree (${n} ${unit}, ${Math.round(minDist)}m)`
      : `Go to fruit tree (${n} ${unit})`;
  }
  if (kind === 'confront_strangers') {
    const allBorderPatrol = group.every(c => {
      const v = candidateMeta.get(c)?.v ?? V.NONE;
      return c.action === 'patrol' && v !== V.APPROACH && c.about?.form !== 'approach';
    });
    return allBorderPatrol ? 'Border patrol' : RESOURCE_KIND_LABELS[kind];
  }
  if (kind === 'keep_with_party') {
    const allCaller = group.every(c => {
      const v = candidateMeta.get(c)?.v ?? V.NONE;
      return c.action === 'travel' && (v === V.CALLER || c.about?.form === 'caller');
    });
    return allCaller ? 'Go to caller' : RESOURCE_KIND_LABELS[kind];
  }
  return RESOURCE_KIND_LABELS[kind];
}

/** Compact neutral target description: act + target + short physical beliefs (zero rule valuation). */
function compactTargetOption(ctx: DecisionContext, c: Candidate, brief = false, v12 = false): string {
  const base = actLabel(c.action, c.about, targetName(ctx, c.targetId));
  if (!c.value) return trim(base, brief ? 32 : 46);
  const rate = v12 && c.value.kcalH !== undefined ? `${Math.round(c.value.kcalH)}k/h ` : '';
  if (brief) {
    // Strip verbose filler ("Go to the ", "Feed in the ") in tight Stage-2 menus so distance, kcal/h, share, and company stay intact
    const shortBase = base
      .replace(/^Go to the /i, '')
      .replace(/^Feed in the /i, 'Feed ')
      .replace(/^Go with /i, 'w/')
      .replace(/ (north|south|east|west|northeast|northwest|southeast|southwest)\b/gi, '');
    const bbits: string[] = [];
    if (c.about?.distM === undefined && c.value.distM !== undefined && c.value.distM > 0) {
      bbits.push(`${Math.round(c.value.distM)}m`);
    }
    if (!v12 && c.value.kcalH !== undefined) bbits.push(`${Math.round(c.value.kcalH)}k/h`);
    if (c.value.share !== undefined) bbits.push(`${Math.round(c.value.share * 100)}%r`);
    if (c.value.company !== undefined && c.value.company > 0) bbits.push(`co+${r1(c.value.company)}`);
    return trim(rate + (bbits.length ? `${shortBase} (${bbits.join(',')})` : shortBase), 42);
  }
  const bits: string[] = [];
  if (c.about?.distM === undefined && c.value.distM !== undefined && c.value.distM > 0) {
    bits.push(`${Math.round(c.value.distM)}m`);
  }
  if (!v12 && c.value.kcalH !== undefined) bits.push(`${Math.round(c.value.kcalH)}kcal/h`);
  if (c.value.share !== undefined) bits.push(`${Math.round(c.value.share * 100)}%r`);
  if (c.value.cropKcal !== undefined) bits.push(`${Math.round(c.value.cropKcal)}kcal`);
  if (c.value.company !== undefined && c.value.company > 0) bits.push(`co+${r1(c.value.company)}`);
  if (c.value.feeders && c.value.seenH === 0) bits.push(`${c.value.feeders}f`);
  if (c.value.seenH !== undefined && c.value.seenH > 0) bits.push(c.value.seenH < 24 ? `${Math.round(c.value.seenH)}h ago` : `${Math.round(c.value.seenH / 24)}d ago`);
  if (c.value.odds !== undefined) bits.push(`odds ${Math.round(c.value.odds * 100)}%`);
  const full = bits.length ? `${base} (${bits.join(', ')})` : base;
  return trim(rate + full, 68);
}

/**
 * Render a canonical v2 Endor decision packet from a DecisionContext.
 * Strictly neutral (never reads candidate.score or candidate.reason) and guaranteed <= 256 conservative tokens.
 */
export function buildPacketV2(
  ctx: DecisionContext,
  maxTokens = PACKET_V2_MAX_TOKENS,
  opts?: BuildPacketV2Options,
): EndorDecisionPacket {
  const v12 = opts?.v12Disambiguate === true;
  const budget = opts?.baseMaxTokens !== undefined ? Math.min(maxTokens, opts.baseMaxTokens) : maxTokens;
  const f = ctx.focal;
  const rank = f.isAlpha ? `alpha 1/${f.rankOf}` : `r${f.rankOrder}/${f.rankOf}`;
  const meParts = [`${f.name}`, `${f.stage} ${f.sex}`, rank];
  if (f.mood !== 'calm') meParts.push(f.mood);
  if (f.hasDependentInfant) meParts.push('w/infant');
  if (f.lactating) meParts.push('lact');
  if (f.carryingMeat > 0.05) meParts.push('meat');

  const state: Record<string, unknown> = {
    me: meParts.join(', '),
    body: compactBody(ctx, v12),
    now: compactNow(ctx),
  };

  const isKindStage = ctx.resourceChoice === 'kind';
  const isTarget = ctx.resourceChoice === 'target';
  const kinds = ctx.resourceKinds;
  if (isTarget && kinds?.[0]) state.act = RESOURCE_KIND_LABELS[kinds[0]];
  if (ctx.own?.doing) state.doing = trim(doingWords(ctx.own.doing), 42);
  // Drop redundant `why: "my act ended"` when `doing` already states how the bout ended.
  if (ctx.own?.asked && !(ctx.own.doing?.ended && ctx.own.asked.ended)) {
    state.why = trim(askedWords(ctx.own.asked, ctx.body?.sleepiness !== undefined, !!ctx.own.doing), 52);
  }
  if (ctx.stimuli.length) state.events = ctx.stimuli.slice(0, 2).map(s => trim(s, 64));

  // Peers strictly sorted nearest-first (never by rule score).
  // Under v12, pin mother to near[0] strictly for infant/juvenile (M3 fix: never displace alpha/rival for adults).
  const pinMother = v12 && (f.stage === 'infant' || f.stage === 'juvenile');
  const peers = [...ctx.social].sort((a, b) => {
    if (pinMother) {
      const am = a.relation === 'mother' ? 0 : 1;
      const bm = b.relation === 'mother' ? 0 : 1;
      if (am !== bm) return am - bm;
    }
    return a.distance - b.distance || a.id - b.id;
  });
  if (peers.length) state.near = peers.slice(0, 4).map(p => compactPeer(p, v12));
  if (ctx.recent.length) state.mem = ctx.recent.slice(0, 1).map(s => trim(s, 44));

  const groups = opts?.groups;
  const buildCriteria = (brief: boolean): Record<string, string> => {
    const out: Record<string, string> = {};
    if (isKindStage && kinds && kinds.length === ctx.candidates.length) {
      kinds.forEach((k, i) => {
        out[`c${i}`] = v12 ? stage1LabelV12(k, groups?.[i]) : RESOURCE_KIND_LABELS[k];
      });
    } else {
      ctx.candidates.forEach((c, i) => { out[`c${i}`] = compactTargetOption(ctx, c, brief, v12 && isTarget); });
    }
    return out;
  };

  const questions: EndorDecisionPacket['questions'] = {
    action: {
      type: 'choice',
      instructions: isTarget ? V2_TARGET_INSTRUCTION : V2_KIND_INSTRUCTION,
      criteria: buildCriteria(false),
    },
  };

  const pkt: EndorDecisionPacket = { version: PACKET_V2_VERSION, state, questions };

  // Deterministic progressive trimming to enforce <= budget while preserving `near` peers as long as possible!
  const shrinkSteps: Array<() => boolean> = [
    () => { if ('mem' in state) { delete state.mem; return true; } return false; },
    () => { if ('why' in state) { delete state.why; return true; } return false; },
    () => { if ('doing' in state) { delete state.doing; return true; } return false; },
    () => { if (v12 && isTarget && 'act' in state) { delete state.act; return true; } return false; },
    () => {
      if (!isKindStage) {
        questions.action.criteria = buildCriteria(true);
        return true;
      }
      return false;
    },
    () => { if (Array.isArray(state.near) && state.near.length > 3) { state.near = state.near.slice(0, 3); return true; } return false; },
    () => { if (Array.isArray(state.near) && state.near.length > 2) { state.near = state.near.slice(0, 2); return true; } return false; },
    () => { if (Array.isArray(state.near) && state.near.length > 1) { state.near = state.near.slice(0, 1); return true; } return false; },
    () => { if ('near' in state) { delete state.near; return true; } return false; },
    () => { if (Array.isArray(state.events) && state.events.length > 1) { state.events = state.events.slice(0, 1); return true; } return false; },
  ];

  if (v12) {
    const crit = () => questions.action.criteria;
    const shortenTargets = (length: number) => () => {
      if (isKindStage) return;
      for (const k of Object.keys(crit())) {
        const label = crit()[k];
        const rate = label.match(/^\d+k\/h /)?.[0] ?? '';
        crit()[k] = rate + trim(label.slice(rate.length), length);
      }
    };
    const shortenKinds = (length: number) => () => {
      if (!isKindStage || kinds?.length !== ctx.candidates.length) return;
      kinds.forEach((kind, i) => {
        if (kind !== 'eat_here') crit()[`c${i}`] = trim(crit()[`c${i}`], length);
      });
    };
    const body = (state.body as string).split(', ');
    const now = (state.now as string).split(', ');
    for (const step of [
      ...shrinkSteps,
      () => { delete state.events; },
      shortenTargets(24),
      () => { state.body = body.filter(part => !/^(awk|clk|hind|arous) /.test(part)).join(', '); },
      () => { questions.action.instructions = isTarget ? 'Pick target.' : 'Pick activity.'; },
      shortenTargets(16),
      () => { state.now = now.slice(0, 4).join(', '); },
      () => { state.me = meParts.slice(0, 2).join(', '); },
      () => { state.body = body.slice(0, 2).join(', '); },
      shortenTargets(8),
      shortenKinds(16),
      shortenKinds(8),
    ]) {
      if (estimateTokensV2(pkt) <= budget) break;
      step();
    }
    return pkt;
  }

  shrinkSteps.push(
    () => {
      for (const k of Object.keys(questions.action.criteria)) {
        questions.action.criteria[k] = trim(questions.action.criteria[k], 28);
      }
      return true;
    },
    () => {
      for (const k of Object.keys(questions.action.criteria)) {
        questions.action.criteria[k] = trim(questions.action.criteria[k], 20);
      }
      return true;
    },
    ...terminalFallbackSteps(pkt),
  );

  for (const step of shrinkSteps) {
    if (estimateTokensV2(pkt) <= budget) break;
    step();
  }

  return pkt;
}

/** Terminal fallback trims for dense menus (preserving all option keys, never dropping options). */
function terminalFallbackSteps(pkt: EndorDecisionPacket): Array<() => boolean> {
  const state = pkt.state;
  const actionQ = pkt.questions.action;
  const trimCrit = (maxLen: number) => () => {
    // Always read actionQ.criteria dynamically (buildPacketV2 replaces it during buildCriteria(true)!)
    const crit = actionQ.criteria;
    for (const k of Object.keys(crit)) crit[k] = trim(crit[k], maxLen);
    return true;
  };
  return [
    () => { if ('act' in state) { delete state.act; return true; } return false; },
    () => { if ('events' in state) { delete state.events; return true; } return false; },
    trimCrit(14),
    () => {
      if (actionQ.instructions.length > 10) {
        actionQ.instructions = 'Pick next.';
        return true;
      }
      return false;
    },
    () => {
      let changed = false;
      if (typeof state.body === 'string' && state.body.length > 48) { state.body = trim(state.body, 48); changed = true; }
      if (typeof state.now === 'string' && state.now.length > 28) { state.now = trim(state.now, 28); changed = true; }
      if (typeof state.me === 'string' && state.me.length > 24) { state.me = trim(state.me, 24); changed = true; }
      return changed;
    },
    trimCrit(10),
    trimCrit(6),
    () => {
      let changed = false;
      if (typeof state.body === 'string' && state.body.length > 24) { state.body = trim(state.body, 24); changed = true; }
      if (typeof state.now === 'string' && state.now.length > 16) { state.now = trim(state.now, 16); changed = true; }
      if (typeof state.me === 'string' && state.me.length > 14) { state.me = trim(state.me, 14); changed = true; }
      return changed;
    },
    () => {
      if (actionQ.instructions.length > 4) {
        actionQ.instructions = 'Pick';
        return true;
      }
      return false;
    },
    trimCrit(3),
    () => {
      let changed = false;
      for (const k of ['now', 'body', 'me'] as const) {
        if (typeof state[k] === 'string' && (state[k] as string).length > 8) {
          state[k] = trim(state[k] as string, 8);
          changed = true;
        }
      }
      return changed;
    },
    trimCrit(2),
  ];
}

/**
 * Enforce the <= maxTokens cap AFTER external context injection (e.g., LadybugDB graph memory).
 * v12 §3.4B reordered priority queue: drops secondary metadata (mem, why, doing, redundant Stage-2 act),
 * trims `near` 4->2->1 (preserving near[0]), and compacts body circadian suffixes BEFORE touching
 * `graph_mem` or option outcome tags, preserving 100% of option keys.
 */
export function enforcePacketTokenBudget(pkt: EndorDecisionPacket, maxTokens = PACKET_V2_MAX_TOKENS): EndorDecisionPacket {
  const state = pkt.state;
  const crit = pkt.questions.action.criteria;
  const steps: Array<() => boolean> = [
    () => { if ('mem' in state) { delete state.mem; return true; } return false; },
    () => { if ('why' in state) { delete state.why; return true; } return false; },
    () => { if ('doing' in state) { delete state.doing; return true; } return false; },
    () => { if ('act' in state) { delete state.act; return true; } return false; },
    () => { if (Array.isArray(state.near) && state.near.length > 2) { state.near = state.near.slice(0, 2); return true; } return false; },
    () => { if (Array.isArray(state.near) && state.near.length > 1) { state.near = state.near.slice(0, 1); return true; } return false; },
    () => {
      if (typeof state.body === 'string') {
        const compact = state.body
          .replace(/,\s*awk\s+[^,]+/g, '')
          .replace(/,\s*clk\s+[^,]+/g, '')
          .replace(/^,\s*/, '');
        if (compact !== state.body) { state.body = compact; return true; }
      }
      return false;
    },
    () => {
      if (typeof state.graph_mem === 'string') {
        const clauses = state.graph_mem.split(/\s*;\s*/).filter(Boolean);
        const top = clauses.length > 1 ? trim(clauses[0], 44) : trim(state.graph_mem, 44);
        if (top !== state.graph_mem) { state.graph_mem = top; return true; }
      }
      return false;
    },
    () => { if ('near' in state) { delete state.near; return true; } return false; },
    () => { if (Array.isArray(state.events) && state.events.length > 1) { state.events = state.events.slice(0, 1); return true; } return false; },
    () => { if ('graph_mem' in state) { delete state.graph_mem; return true; } return false; },
    () => {
      let changed = false;
      for (const k of Object.keys(crit)) {
        const stripped = crit[k].replace(/\s*\[[^\]]*\]$/, '');
        if (stripped !== crit[k]) { crit[k] = stripped; changed = true; }
      }
      return changed;
    },
    () => {
      for (const k of Object.keys(crit)) crit[k] = trim(crit[k], 20);
      return true;
    },
    ...terminalFallbackSteps(pkt),
  ];
  for (const step of steps) {
    if (estimateTokensV2(pkt) <= maxTokens) break;
    step();
  }
  return pkt;
}
