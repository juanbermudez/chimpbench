import type { Candidate, DecisionContext, SocialPercept } from '../types';
import { RESOURCE_KIND_LABELS } from './resource-contract';
import { actLabel, askedWords, doingWords, targetName } from './packet-own';

// Canonical compact neutral packet for ChimpBench v2 & Endor >= 0.9.0.
// Guarantees <= 256 conservative tokens on every Stage-1 and Stage-2 decision (including 8-tree go_to_food),
// with zero rules wording, zero score leakage, and identical JSON shape across Node, Python, and Endor /v1/systemone.

export const PACKET_V2_VERSION = 'chimp-v2';
export const PACKET_V2_MAX_TOKENS = 256;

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

function compactBody(ctx: DecisionContext): string {
  const f = ctx.focal, b = ctx.body;
  const parts: string[] = [];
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
  if ((b?.stress ?? f.stress) >= 0.2) parts.push(`str ${pct(b?.stress ?? f.stress)}`);
  if (b?.affiliation !== undefined && b.affiliation >= 0.2) parts.push(`aff ${pct(b.affiliation)}`);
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

function compactPeer(p: SocialPercept): string {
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
  return `${p.name}(${tags.join(',')})`;
}

/** Compact neutral target description: act + target + short physical beliefs (zero rule valuation). */
function compactTargetOption(ctx: DecisionContext, c: Candidate, brief = false): string {
  const base = actLabel(c.action, c.about, targetName(ctx, c.targetId));
  if (!c.value) return trim(base, brief ? 32 : 46);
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
    if (c.value.kcalH !== undefined) bbits.push(`${Math.round(c.value.kcalH)}k/h`);
    if (c.value.share !== undefined) bbits.push(`${Math.round(c.value.share * 100)}%r`);
    if (c.value.company !== undefined && c.value.company > 0) bbits.push(`co+${r1(c.value.company)}`);
    return trim(bbits.length ? `${shortBase} (${bbits.join(',')})` : shortBase, 42);
  }
  const bits: string[] = [];
  if (c.about?.distM === undefined && c.value.distM !== undefined && c.value.distM > 0) {
    bits.push(`${Math.round(c.value.distM)}m`);
  }
  if (c.value.kcalH !== undefined) bits.push(`${Math.round(c.value.kcalH)}kcal/h`);
  if (c.value.share !== undefined) bits.push(`${Math.round(c.value.share * 100)}%r`);
  if (c.value.cropKcal !== undefined) bits.push(`${Math.round(c.value.cropKcal)}kcal`);
  if (c.value.company !== undefined && c.value.company > 0) bits.push(`co+${r1(c.value.company)}`);
  if (c.value.feeders && c.value.seenH === 0) bits.push(`${c.value.feeders}f`);
  if (c.value.seenH !== undefined && c.value.seenH > 0) bits.push(c.value.seenH < 24 ? `${Math.round(c.value.seenH)}h ago` : `${Math.round(c.value.seenH / 24)}d ago`);
  if (c.value.odds !== undefined) bits.push(`odds ${Math.round(c.value.odds * 100)}%`);
  const full = bits.length ? `${base} (${bits.join(', ')})` : base;
  return trim(full, 68);
}

/**
 * Render a canonical v2 Endor decision packet from a DecisionContext.
 * Strictly neutral (never reads candidate.score or candidate.reason) and guaranteed <= 256 conservative tokens.
 */
export function buildPacketV2(ctx: DecisionContext, maxTokens = PACKET_V2_MAX_TOKENS): EndorDecisionPacket {
  const f = ctx.focal;
  const rank = f.isAlpha ? `alpha 1/${f.rankOf}` : `r${f.rankOrder}/${f.rankOf}`;
  const meParts = [`${f.name}`, `${f.stage} ${f.sex}`, rank];
  if (f.mood !== 'calm') meParts.push(f.mood);
  if (f.hasDependentInfant) meParts.push('w/infant');
  if (f.lactating) meParts.push('lact');
  if (f.carryingMeat > 0.05) meParts.push('meat');

  const state: Record<string, unknown> = {
    me: meParts.join(', '),
    body: compactBody(ctx),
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
  const peers = [...ctx.social].sort((a, b) => a.distance - b.distance || a.id - b.id);
  if (peers.length) state.near = peers.slice(0, 4).map(compactPeer);
  if (ctx.recent.length) state.mem = ctx.recent.slice(0, 1).map(s => trim(s, 44));

  const buildCriteria = (brief: boolean): Record<string, string> => {
    const out: Record<string, string> = {};
    if (isKindStage && kinds && kinds.length === ctx.candidates.length) {
      kinds.forEach((k, i) => { out[`c${i}`] = RESOURCE_KIND_LABELS[k]; });
    } else {
      ctx.candidates.forEach((c, i) => { out[`c${i}`] = compactTargetOption(ctx, c, brief); });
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

  // Deterministic progressive trimming to enforce <= maxTokens while preserving `near` peers as long as possible!
  const shrinkSteps: Array<() => boolean> = [
    () => { if ('mem' in state) { delete state.mem; return true; } return false; },
    () => { if ('why' in state) { delete state.why; return true; } return false; },
    () => { if ('doing' in state) { delete state.doing; return true; } return false; },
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
  ];

  for (const step of shrinkSteps) {
    if (estimateTokensV2(pkt) <= maxTokens) break;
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
 * Deterministically trims optional memory tags and secondary state fields without dropping options.
 */
export function enforcePacketTokenBudget(pkt: EndorDecisionPacket, maxTokens = PACKET_V2_MAX_TOKENS): EndorDecisionPacket {
  const state = pkt.state;
  const crit = pkt.questions.action.criteria;
  const steps: Array<() => boolean> = [
    () => { if ('mem' in state) { delete state.mem; return true; } return false; },
    () => { if ('why' in state) { delete state.why; return true; } return false; },
    () => { if ('doing' in state) { delete state.doing; return true; } return false; },
    () => {
      if (typeof state.graph_mem === 'string' && state.graph_mem.length > 48) {
        state.graph_mem = trim(state.graph_mem, 48);
        return true;
      }
      return false;
    },
    () => {
      let changed = false;
      for (const k of Object.keys(crit)) {
        const stripped = crit[k].replace(/\s*\[mem:[^\]]*\]$/, '');
        if (stripped !== crit[k]) { crit[k] = stripped; changed = true; }
      }
      return changed;
    },
    () => { if ('graph_mem' in state) { delete state.graph_mem; return true; } return false; },
    () => { if (Array.isArray(state.near) && state.near.length > 2) { state.near = state.near.slice(0, 2); return true; } return false; },
    () => { if (Array.isArray(state.near) && state.near.length > 1) { state.near = state.near.slice(0, 1); return true; } return false; },
    () => { if ('near' in state) { delete state.near; return true; } return false; },
    () => { if (Array.isArray(state.events) && state.events.length > 1) { state.events = state.events.slice(0, 1); return true; } return false; },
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
