import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDecision, createWorld, tickWorld } from '../src/simulation';
import type { Candidate, Chimp, World } from '../src/types';
import type { DecisionTraceView } from '../src/ui/contracts';
import {
  D1_BASE_MODEL,
  RULES_ENGINE,
  SINGLE_OPTION_ENGINE,
  belowTopNote,
  cardFromChimp,
  cardFromTrace,
  modelEngine,
  rowValue,
  targetName,
  traceIsCurrent,
} from '../src/ui/mind-card';
import { ACTIVITY_KIND, DECISION_LOG_MAX, createDecisionLog, timeline, watchDecisions } from '../src/ui/decision-log';

// Pure data behind the Mind tab's decision card (src/ui/mind-card.ts) and the Log tab's activity line
// (src/ui/decision-log.ts), updated for the D1 v11 + Saved Replay stack.

function morning(seed = 48, ticks = 720): World {
  const w = createWorld(seed);
  for (let i = 0; i < ticks; i++) tickWorld(w);
  return w;
}

function fakeTrace(world: World, c: Chimp, over: Partial<DecisionTraceView> = {}): DecisionTraceView {
  const options: Candidate[] = [
    { action: 'forage', targetId: world.trees[0].id, score: 0.66, reason: 'Feed in the fig crown' },
    { action: 'patrol', targetId: -1, score: 0.52, reason: 'Patrol the eastern boundary' },
    { action: 'groom', targetId: world.chimps[1].id, score: 0.49, reason: `Groom ${world.chimps[1].name}` },
    { action: 'rest', targetId: -1, score: 0.3, reason: 'Sit and rest nearby' },
  ];
  return {
    id: 't1',
    chimpId: c.id,
    chimpName: c.name,
    time: world.time,
    context: { social: [], version: c.decisionVersion } as unknown as DecisionTraceView['context'],
    options,
    probabilities: [0.27, 0.48, 0.18, 0.07],
    choiceIndex: 1,
    rulesIndex: 0,
    applied: true,
    discardedReason: '',
    latencyMs: 231,
    inputTokens: 194,
    source: 'model',
    model: D1_BASE_MODEL,
    provider: 'd1',
    memorySummary: 'Remembered ripe figs in Ficus mucuso 40m east',
    ...over,
  };
}

test('every living animal of a baseline world yields a card from its own candidates and reason', () => {
  const w = morning();
  const living = w.chimps.filter(c => c.alive);
  assert.ok(living.length > 20);
  let withPick = 0, offMenu = 0, beaten = 0;
  for (const c of living) {
    const card = cardFromChimp(w, c);
    assert.equal(card.kind, 'live');
    assert.equal(card.by, 'score');
    assert.equal(card.options.length, c.candidates.length, 'every option is listed');
    assert.equal(card.action, c.action);
    assert.equal(card.reason, c.reason, 'the animal’s own reason, in print');
    for (let i = 1; i < card.options.length; i++) assert.ok(card.options[i - 1].score >= card.options[i].score, 'best score first');
    for (const r of card.options) {
      assert.ok(r.bar >= 0 && r.bar <= 1);
      assert.equal(r.probability, null, 'no model answered: no probability');
      assert.ok(c.candidates.some(k => k.action === r.action && k.targetId === r.targetId && k.reason === r.reason && k.score === r.score));
    }
    assert.ok(card.options.filter(r => r.chosen).length <= 1);
    if (card.options.length) {
      assert.equal(card.options.filter(r => r.rulesPick).length, 1);
      assert.equal(card.options[0].bar, card.options[0].score > 0 ? 1 : 0);
    }
    assert.ok(card.over.length <= 2 && card.over.every(r => !r.chosen));
    assert.ok(Math.abs(card.time - (w.time - c.actionTime / 3600)) < 1e-9);
    if (card.pick) {
      withPick++;
      assert.equal(card.pick.action, c.action);
      assert.equal(card.pick.targetId, c.targetId);
      assert.equal(card.offMenu, false);
      assert.deepEqual(card.engine, RULES_ENGINE);
      assert.equal(card.beaten, card.over.length > 0 && card.over[0].score > card.pick.score + 1e-9);
      if (card.beaten) beaten++;
    } else if (c.candidates.length) {
      offMenu++;
      assert.equal(card.offMenu, true);
      assert.equal(card.engine.id, 'none');
    } else {
      assert.equal(card.offMenu, false);
    }
  }
  assert.ok(withPick > living.length / 2, `${withPick} of ${living.length} (${offMenu} off-menu, ${beaten} below top)`);
});

test('reading the card changes nothing in the world', () => {
  const w = morning(48, 400), before = JSON.stringify(w);
  for (const c of w.chimps) if (c.alive) { cardFromChimp(w, c); watchDecisions(createDecisionLog(), w, c); }
  assert.equal(JSON.stringify(w), before);
});

test('a parked animal shows Waiting for D1; a decided animal names the D1 engine', () => {
  const w = morning(48, 600), c = w.chimps.find(x => x.alive && x.candidates.length >= 2)!;
  const parked = cardFromChimp(w, { ...c, awaitingDecisionSince: w.time });
  assert.equal(parked.waiting, true);
  assert.equal(parked.pick, null);
  assert.equal(parked.offMenu, false);
  assert.equal(parked.engine.id, 'none');
  assert.equal(parked.engine.label, 'Waiting for D1');
  assert.equal(parked.over.length, 2);

  const on = c.candidates.findIndex(k => k.action === c.action && k.targetId === c.targetId);
  if (on >= 0) {
    assert.equal(cardFromChimp(w, { ...c, decisionSource: 'decide' }).engine.label, 'Live D1 · d1-Omni-2B + v11');
  }
  const off = cardFromChimp(w, { ...c, action: 'attack', targetId: 99999, reason: 'Fight back' });
  assert.equal(off.offMenu, true);
  assert.equal(off.pick, null);
  assert.equal(off.reason, 'Fight back');

  const none = cardFromChimp(w, { ...c, candidates: [] });
  assert.equal(none.offMenu, false);
  assert.equal(none.options.length, 0);
  assert.deepEqual(none.engine, RULES_ENGINE);
});

test('modelEngine clearly distinguishes Live D1 and Recorded D1 Replay', () => {
  assert.equal(modelEngine(D1_BASE_MODEL, 'd1').id, 'd1-live');
  assert.equal(modelEngine(D1_BASE_MODEL, 'd1').label, 'Live D1 · d1-Omni-2B + v11');
  assert.equal(modelEngine(undefined).id, 'd1-live');
  assert.equal(modelEngine(D1_BASE_MODEL, 'replay').id, 'd1-replay');
  assert.equal(modelEngine(D1_BASE_MODEL, 'replay').label, 'Recorded D1 · v11-hc3');
  assert.equal(modelEngine('custom/local-model', 'custom').id, 'other-model');
  assert.equal(modelEngine('custom/local-model', 'custom').label, 'D1 (custom/local-model)');
  assert.equal(RULES_ENGINE.label, 'Rules');
});

test('a D1 trace ranks by probability, marks picks, and supports both live and replay modes', () => {
  const w = morning(48, 300), c = w.chimps.find(x => x.alive)!;
  const tr = fakeTrace(w, c), card = cardFromTrace(w, tr);
  assert.equal(card.kind, 'trace');
  assert.equal(card.by, 'probability');
  assert.equal(card.engine.label, 'Live D1 · d1-Omni-2B + v11');
  assert.deepEqual(card.options.map(r => r.action), ['patrol', 'forage', 'groom', 'rest'], 'by probability, best first');
  assert.equal(card.pick?.action, 'patrol');
  assert.equal(card.pick?.probability, 0.48);
  assert.deepEqual(card.over.map(r => r.action), ['forage', 'groom']);
  assert.equal(card.beaten, false);
  assert.equal(card.options.find(r => r.rulesPick)?.action, 'forage');
  assert.equal(card.reason, 'Patrol the eastern boundary');
  assert.ok(card.options.every(r => r.reason.length > 0));
  assert.equal(card.options.find(r => r.action === 'forage')!.bar, 1);
  assert.equal(card.options.find(r => r.action === 'groom')!.target, w.chimps[1].name);
  assert.equal(rowValue(card.pick!, 'probability'), 0.48);
  assert.equal(rowValue(card.pick!, 'score'), 0.52);
  assert.equal(cardFromTrace(w, { ...tr, choiceIndex: 2 }).beaten, true);

  const replayCard = cardFromTrace(w, fakeTrace(w, c, { provider: 'replay' }));
  assert.equal(replayCard.engine.id, 'd1-replay');
  assert.equal(replayCard.engine.label, 'Recorded D1 · v11-hc3');
});

test('a forced single-legal-option trace is headed Single legal option (never rules fallback)', () => {
  const w = morning(48, 300), c = w.chimps.find(x => x.alive)!;
  const sole: Candidate[] = [{ action: 'rest', targetId: -1, score: 0.3, reason: 'Sit and rest nearby' }];
  const card = cardFromTrace(w, fakeTrace(w, c, {
    source: 'single-legal-option',
    options: sole,
    probabilities: [1],
    choiceIndex: 0,
    rulesIndex: 0,
    note: 'only one legal option',
  }));
  assert.equal(card.by, 'score');
  assert.deepEqual(card.engine, SINGLE_OPTION_ENGINE);
  assert.equal(card.pick?.action, 'rest');
  assert.equal(card.options.length, 1);
});

test('targets are named: a chimp, a tree by its species, water', () => {
  const w = morning(48, 10);
  assert.equal(targetName(w, { targetId: -1 }), '');
  assert.equal(targetName(w, { targetId: w.chimps[3].id }), w.chimps[3].name);
  assert.equal(targetName(w, { targetId: w.trees[0].id }), w.trees[0].species);
  assert.equal(targetName(w, { targetId: w.water[0].id }), 'water');
});

test('a trace is the first view only while it describes the act under way', () => {
  const w = morning(48, 300), c0 = w.chimps.find(x => x.alive)!;
  const tr = fakeTrace(w, c0);
  const c = { ...c0, action: 'patrol' as const, targetId: -1, actionTime: 0 };
  assert.equal(traceIsCurrent(w, c, tr), true);
  assert.equal(traceIsCurrent(w, { ...c, action: 'rest' }, tr), false);
  assert.equal(traceIsCurrent(w, c, { ...tr, applied: false }), false);
  assert.equal(traceIsCurrent(w, c, { ...tr, time: w.time - 2 }), false);
  assert.equal(traceIsCurrent(w, { ...c, actionTime: 3 * 3600 }, { ...tr, time: w.time - 2 }), true);
});

test('the act record: starts at selection with the act under way, adds an entry per change of act, counts what it could not see', () => {
  const w = createWorld(48), log = createDecisionLog();
  const c = w.chimps.find(x => x.alive && x.stage === 'adult')!;
  assert.equal(watchDecisions(log, w, c), true);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].before, true);
  assert.equal(log.entries[0].action, c.action);
  assert.equal(watchDecisions(log, w, c), false);
  let changes = 0, prevA = c.action, prevT = c.targetId;
  for (let i = 0; i < 1400; i++) {
    tickWorld(w);
    if (c.action !== prevA || c.targetId !== prevT) { changes++; prevA = c.action; prevT = c.targetId; }
    watchDecisions(log, w, c);
  }
  assert.ok(changes >= 3);
  assert.equal(log.entries.length, Math.min(DECISION_LOG_MAX, changes + 1));
  for (let i = 1; i < log.entries.length; i++) {
    const a = log.entries[i - 1], b = log.entries[i];
    assert.ok(b.time >= a.time);
    assert.ok(a.action !== b.action || a.targetId !== b.targetId);
    assert.ok(b.reason.length > 0);
  }
  const last = log.entries[log.entries.length - 1];
  assert.equal(last.action, c.action);
  assert.equal(last.targetId, c.targetId);
  const other = w.chimps.find(x => x.alive && x.id !== c.id)!;
  watchDecisions(log, w, other);
  assert.equal(log.chimpId, other.id);
  assert.equal(log.entries.length, 1);
  watchDecisions(log, createWorld(7), other);
  assert.equal(log.entries.length, 1);
  assert.equal(log.missed, 0);
});

test('looks that are far apart count the decisions they could not see instead of inventing them', () => {
  const w = createWorld(48), log = createDecisionLog();
  const c = w.chimps.find(x => x.alive && x.stage === 'adult')!;
  watchDecisions(log, w, c);
  const v0 = c.decisionVersion;
  for (let i = 0; i < 2400; i++) tickWorld(w);
  watchDecisions(log, w, c);
  assert.ok(c.decisionVersion - v0 > 2);
  assert.ok(log.entries.length <= 2);
  assert.ok(log.missed > 0);
});

test('the activity line covers exactly the span, oldest first, with the unseen time marked', () => {
  const w = createWorld(48), log = createDecisionLog();
  const c = w.chimps.find(x => x.alive && x.stage === 'adult')!;
  for (let i = 0; i < 480; i++) tickWorld(w);
  watchDecisions(log, w, c);
  for (let i = 0; i < 480; i++) { tickWorld(w); watchDecisions(log, w, c); }
  const tl = timeline(log, w.time, 3);
  assert.equal(tl.to, w.time);
  assert.ok(Math.abs(tl.from - (w.time - 3)) < 1e-12);
  assert.ok(Math.abs(tl.segments[0].start - tl.from) < 1e-9);
  assert.ok(Math.abs(tl.segments[tl.segments.length - 1].end - tl.to) < 1e-9);
  for (let i = 1; i < tl.segments.length; i++) {
    assert.ok(Math.abs(tl.segments[i].start - tl.segments[i - 1].end) < 1e-9);
    assert.notEqual(tl.segments[i].kind, tl.segments[i - 1].kind);
  }
  assert.ok(tl.segments.every(s => s.end > s.start));
  if (log.entries[0].time > tl.from) assert.equal(tl.segments[0].kind, 'none');
  assert.equal(tl.segments[tl.segments.length - 1].kind, ACTIVITY_KIND[c.action]);
  assert.deepEqual(timeline(createDecisionLog(), 10, 3).segments.map(s => s.kind), ['none']);
});

test('an act the simulation set without a decision is not credited to the animal\'s last decision', () => {
  const w = createWorld(48);
  for (let i = 0; i < 400; i++) tickWorld(w);
  const c = w.chimps.find(x => x.alive && x.stage === 'adult')!;
  w.modelPolicy.mode = 'lockstep';
  c.controller = 'model';
  for (let i = 0; i < 4000 && c.awaitingDecisionSince === null; i++) tickWorld(w);
  assert.ok(c.awaitingDecisionSince !== null);
  const parked = createDecisionLog();
  watchDecisions(parked, w, c);
  assert.equal(parked.entries[0].source, 'set');
  const pick = c.candidates.find(k => k.action !== 'rest' && k.action !== c.action) ?? c.candidates.find(k => k.action !== 'rest')!;
  assert.equal(applyDecision(w, c.id, pick, 'decide'), true);
  assert.equal(c.decisionSource, 'decide');
  const log = createDecisionLog();
  watchDecisions(log, w, c);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].source, 'decide');
  for (let i = 0; i < 6000 && c.alive && c.reason !== 'Waiting for a decision'; i++) {
    tickWorld(w);
    watchDecisions(log, w, c);
  }
  assert.equal(c.reason, 'Waiting for a decision');
  assert.equal(c.action, 'rest');
  assert.equal(c.decisionSource, 'decide');
  const last = log.entries[log.entries.length - 1];
  assert.equal(last.action, 'rest');
  assert.equal(last.reason, 'Waiting for a decision');
  assert.equal(last.source, 'set');
  assert.ok(log.entries.some(e => e.source === 'decide'));
});

test('the act record names who chose: the rules, a model through the loop, or nobody', () => {
  const w = morning(48, 600);
  const c = w.chimps.find(x => x.alive && x.candidates.length >= 2 && x.candidates.some(k => k.action === x.action && k.targetId === x.targetId))!;
  const log = createDecisionLog();
  watchDecisions(log, w, c);
  assert.equal(log.entries[0].source, 'rules');
  const other = c.candidates.find(k => !(k.action === c.action && k.targetId === c.targetId))!;
  const viaLoop = { ...c, action: other.action, targetId: other.targetId, reason: other.reason, decisionVersion: c.decisionVersion + 1, decisionSource: 'decide' as const };
  watchDecisions(log, w, viaLoop);
  assert.equal(log.entries.at(-1)!.source, 'decide');
  watchDecisions(log, w, { ...viaLoop, action: 'attack', targetId: 99999, reason: 'Fight back' });
  assert.equal(log.entries.at(-1)!.action, 'attack');
  assert.equal(log.entries.at(-1)!.source, 'set');
  const fresh = createDecisionLog();
  watchDecisions(fresh, w, { ...c, action: 'attack', targetId: 99999, reason: 'Fight back', decisionSource: 'decide' });
  assert.equal(fresh.entries[0].source, 'set');
  watchDecisions(log, w, { ...viaLoop, alive: false, action: 'dead', targetId: -1, causeOfDeath: 'injury' });
  assert.equal(log.entries.at(-1)!.action, 'dead');
  assert.equal(log.entries.at(-1)!.source, 'set');
});

test('a pick below the top score is explained by who chose: D1 softmax or baseline rules', () => {
  const w = morning(48, 600), c = w.chimps.find(x => x.alive && x.candidates.length >= 2)!;
  const low = c.candidates[c.candidates.length - 1];
  const below = { ...c, action: low.action, targetId: low.targetId, awaitingDecisionSince: null };
  const byRules = cardFromChimp(w, { ...below, decisionSource: 'rules' });
  assert.equal(byRules.beaten, c.candidates[0].score > low.score + 1e-9);
  assert.deepEqual(byRules.engine, RULES_ENGINE);
  assert.match(belowTopNote(byRules), /baseline score/);

  const byModel = cardFromChimp(w, { ...below, decisionSource: 'decide' });
  assert.equal(byModel.engine.id, 'd1-live');
  assert.match(belowTopNote(byModel), /D1 sampled this act/);
  assert.doesNotMatch(belowTopNote(byModel), /baseline score/);
});
