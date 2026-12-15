import type { Action, Candidate, Chimp, World } from '../types';
import type { DecisionTraceView } from './contracts';

// The Mind tab's decision card as data (pure, no DOM). Every living animal runs
// on LiquidAI/d1-Omni-2B + LadybugDB v11 (live or deterministically replayed).

/** Canonical ChimpBench v11 D1 base model identifier. */
export const D1_BASE_MODEL = 'LiquidAI/d1-Omni-2B';

export interface Engine {
  id: 'rules' | 'single-option' | 'd1-live' | 'd1-replay' | 'other-model' | 'none';
  label: string;
  note: string;
}

export const RULES_ENGINE: Engine = {
  id: 'rules',
  label: 'Rules',
  note: 'Simulation baseline policy (never invoked as a fallback in Live D1 or Saved Replay mode).',
};

export const SINGLE_OPTION_ENGINE: Engine = {
  id: 'single-option',
  label: 'Single legal option',
  note: 'Only one legal option was available at this decision point; applied directly without a model call or rules fallback.',
};

/** Names the D1 engine (live or recorded replay) that produced a decision trace. */
export function modelEngine(model?: string, provider?: string): Engine {
  if (provider === 'd1-v12') return { id: 'other-model', label: `D1 v12 ${model ?? 'Neurosymbolic'}`, note: 'ChimpBench v12 state-based neurosymbolic policy (d1-Omni-2B + LadybugDB predictive outcome memory + lean bio-plasticity in mode="context").' };
  if (provider === 'replay') {
    return {
      id: 'd1-replay',
      label: 'Recorded D1 · v11-hc3',
      note: 'Pre-recorded LiquidAI/d1-Omni-2B + v11-hc3 LoRA + per-chimp LadybugDB memory decision replayed deterministically in lockstep.',
    };
  }
  if (provider === 'd1' || !model || model === D1_BASE_MODEL || /d1-omni/i.test(model)) {
    return {
      id: 'd1-live',
      label: 'Live D1 · d1-Omni-2B + v11',
      note: 'LiquidAI/d1-Omni-2B + ChimpBench v11 LoRA + per-chimp LadybugDB memory chose over the score-blind legal action menu.',
    };
  }
  return {
    id: 'other-model',
    label: `D1 (${model})`,
    note: 'A local D1 decision model chose over the score-blind legal action menu.',
  };
}

export interface OptionRow {
  action: Action;
  targetId: number;
  target: string;
  score: number;
  bar: number;
  probability: number | null;
  reason: string;
  chosen: boolean;
  rulesPick: boolean;
}

export interface DecisionCard {
  kind: 'live' | 'trace';
  engine: Engine;
  time: number;
  pick: OptionRow | null;
  over: OptionRow[];
  beaten: boolean;
  by: 'score' | 'probability';
  options: OptionRow[];
  action: Action;
  reason: string;
  offMenu: boolean;
  waiting: boolean;
}

export function targetName(world: World, cand: Pick<Candidate, 'targetId'>, trace?: DecisionTraceView): string {
  if (cand.targetId < 0) return '';
  const seen = trace?.context.social.find(s => s.id === cand.targetId);
  if (seen) return seen.name;
  const c = world.chimps.find(x => x.id === cand.targetId); if (c) return c.name;
  const t = world.trees.find(x => x.id === cand.targetId); if (t) return t.species || t.common;
  if (world.water.some(x => x.id === cand.targetId)) return 'water';
  const p = world.prey.find(x => x.id === cand.targetId); if (p) return p.species;
  return '';
}

function rows(world: World, options: Candidate[], chosen: number, rulesPick: number, probabilities: number[] | null, trace?: DecisionTraceView): OptionRow[] {
  let top = 1e-6;
  for (const o of options) if (o.score > top) top = o.score;
  return options.map((o, i) => ({
    action: o.action, targetId: o.targetId, target: targetName(world, o, trace), score: o.score, bar: Math.max(0, Math.min(1, o.score / top)),
    probability: probabilities ? probabilities[i] : null, reason: o.reason ?? '', chosen: i === chosen, rulesPick: i === rulesPick,
  }));
}

export function belowTopNote(card: DecisionCard): string {
  return card.engine.id === 'd1-live' || card.engine.id === 'd1-replay' || card.engine.id === 'other-model'
    ? 'D1 sampled this act from its own softmax probabilities over the score-blind legal menu.'
    : 'Not the top baseline score on this list; sampled probabilistically.';
}

export const rowValue = (r: OptionRow, by: 'score' | 'probability') => by === 'probability' ? r.probability ?? 0 : r.score;
const value = rowValue;
const beats = (pick: OptionRow | null, over: OptionRow[], by: 'score' | 'probability') => !!pick && over.length > 0 && value(over[0], by) > value(pick, by) + 1e-9;

function rank(list: OptionRow[], by: 'score' | 'probability'): OptionRow[] {
  return list.map((r, i) => ({ r, i })).sort((a, b) => value(b.r, by) - value(a.r, by) || a.i - b.i).map(x => x.r);
}

export function cardFromChimp(world: World, c: Chimp, decided: Engine = modelEngine()): DecisionCard {
  const list = c.candidates ?? [];
  const waiting = c.awaitingDecisionSince !== null && c.awaitingDecisionSince !== undefined;
  let best = -1;
  for (let i = 0; i < list.length; i++) if (best < 0 || list[i].score > list[best].score) best = i;
  const at = waiting ? -1 : list.findIndex(o => o.action === c.action && o.targetId === c.targetId);
  const options = rank(rows(world, list, at, best, null), 'score');
  const pick = options.find(r => r.chosen) ?? null, over = options.filter(r => !r.chosen).slice(0, 2);
  const offMenu = !waiting && !pick && list.length > 0;
  return {
    kind: 'live',
    engine: offMenu || waiting
      ? { id: 'none', label: waiting ? 'Waiting for D1' : 'Not a choice', note: waiting ? 'Parked at a decision point: waiting for the D1 lockstep pass.' : 'The act under way was set directly by physics or reaction rather than a menu pick.' }
      : c.decisionSource === 'decide' ? decided : RULES_ENGINE,
    time: world.time - (c.actionTime ?? 0) / 3600, pick, over, beaten: beats(pick, over, 'score'), by: 'score', options,
    action: c.action, reason: c.reason ?? '', offMenu, waiting,
  };
}

export function cardFromTrace(world: World, tr: DecisionTraceView): DecisionCard {
  const model = tr.source === 'model';
  const single = tr.source === 'single-legal-option';
  const probs = model && tr.probabilities.length === tr.options.length ? tr.probabilities : null;
  const by = probs ? 'probability' : 'score';
  const options = rank(rows(world, tr.options, tr.choiceIndex, tr.rulesIndex, probs, tr), by);
  const pick = options.find(r => r.chosen) ?? null, over = options.filter(r => !r.chosen).slice(0, 2);
  return {
    kind: 'trace',
    engine: single ? SINGLE_OPTION_ENGINE : modelEngine(tr.model, tr.provider),
    time: tr.time, pick, over, beaten: beats(pick, over, by), by, options,
    action: pick?.action ?? 'rest', reason: pick?.reason ?? '', offMenu: false, waiting: false,
  };
}

const TICK_HOURS = 15 / 3600;

export function traceIsCurrent(world: World, c: Chimp, tr: DecisionTraceView): boolean {
  const pick = tr.options[tr.choiceIndex];
  if (!tr.applied || !pick || pick.action !== c.action || pick.targetId !== c.targetId) return false;
  return tr.time >= world.time - (c.actionTime ?? 0) / 3600 - 2 * TICK_HOURS;
}
