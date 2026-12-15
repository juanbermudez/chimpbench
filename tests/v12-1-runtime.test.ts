import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deserialize, serialize } from 'node:v8';
import workingBase from '../data/presets/M6-W50.json';
import { runBenchSeed } from '../scripts/lib/bench-run';
import { protocolHash } from '../scripts/lib/protocol-hash';
import { createDecisionController, enforcePopulationModel, observeDecisionTick, pumpDecisions, type D1V12DecidePayload } from '../src/decision';
import type { ProviderAnswer } from '../src/providers/types';
import { attachNewbornGuard, detachNewbornGuard, settleDecision } from '../src/rl/decision-runtime';
import { truthDigest } from '../src/rl/sealed-field';
import { TICKS_PER_DAY, VectorizedChimpEnv } from '../src/rl/vec-env';
import { createWorld, tickWorld } from '../src/simulation';
import { loopTap, rulesTap } from '../src/sim/decide';
import { buildLegalRequest } from '../src/sim/legal';
import { ix } from '../src/sim/state';
import type { World } from '../src/types';

const params = { ...workingBase, observeV4: 1, observeV5: 1, menuParity: 1, resourceTargets: 1, activityFirst: 2, kernelGate: 1 };

function withRuleCounters(run: () => void): [number, number] {
  let rules = 0, dice = 0;
  rulesTap.fn = () => { rules++; };
  loopTap.dice = () => { dice++; };
  try { run(); } finally { rulesTap.fn = null; loopTap.dice = null; }
  return [rules, dice];
}

test('row 2: 100 forced births including restores, zero rules or dice calls', () => {
  let births = 0, restoredBirths = 0, firstDecisions = 0;
  const counts = withRuleCounters(() => {
    for (let i = 0; i < 10; i++) {
      const w = createWorld(9001 + i, { profile: 'field', params: { ...params, popCap: 500 } });
      w.modelPolicy.mode = 'lockstep';
      for (const c of w.chimps) if (c.alive) c.controller = 'model';
      const mothers = w.chimps.filter(c => c.alive && c.sex === 'female' && c.age >= 12).slice(0, 10);
      assert.equal(mothers.length, 10);
      for (const m of mothers) m.pregnancy = ix(m).gestation + 1;
      attachNewbornGuard(w, 0);
      if (i % 2) detachNewbornGuard(w);
      const world: World = i % 2 ? deserialize(serialize(w)) : w;
      attachNewbornGuard(world, 0);
      const initial = world.chimps.length;
      const initialIds = new Set(world.chimps.map(c => c.id));
      loopTap.point = c => {
        if (initialIds.has(c.id)) return;
        initialIds.add(c.id);
        firstDecisions++;
        assert.equal(c.controller, 'model');
      };
      try {
        while (world.chimps.length === initial && world.tick < 40) tickWorld(world);
      } finally { loopTap.point = null; }
      assert.equal(world.chimps.length - initial, 10);
      births += world.chimps.length - initial;
      if (i % 2) restoredBirths += world.chimps.length - initial;
    }
  });
  assert.equal(births, 100);
  assert.equal(restoredBirths, 50);
  assert.equal(firstDecisions, 100);
  assert.deepEqual(counts, [0, 0]);
});

test('row 2: 100 invalid, empty or unapplied requests rejected with zero rules calls', () => {
  const env = new VectorizedChimpEnv({ seeds: [9001], burnInDays: 0, minAge: 0, horizonDays: 0.1 });
  const [item] = env.collectBatch();
  const w = createWorld(9001, { profile: 'field', params });
  const c = w.chimps.find(c => c.alive)!;
  w.modelPolicy.mode = 'lockstep';
  c.controller = 'model';
  c.awaitingDecisionSince = w.time;
  const req = buildLegalRequest(w, c);
  const counts = withRuleCounters(() => {
    for (let i = 0; i < 50; i++) {
      assert.throws(() => env.applyActions([{ reqId: item.reqId, index: i % 2 ? -1 : 0.5 }]), /Invalid option index/);
    }
    for (let i = 0; i < 25; i++) {
      assert.throws(() => settleDecision(w, c.id, { ...req, options: [] }, 0, 'kind'), /No legal options/);
      const options = [{ ...req.options[0], action: 'groom' as const, targetId: -98765 }];
      assert.throws(() => settleDecision(w, c.id, { ...req, options }, 0, 'target'), /Engine rejected/);
    }
  });
  assert.deepEqual(counts, [0, 0]);
  env.reset();
  const [fresh] = env.collectBatch();
  assert.notEqual(item.reqId, fresh.reqId);
  assert.throws(() => env.applyActions([{ reqId: item.reqId, index: 0 }]), /Unknown or duplicate/);
  env.applyActions([{ reqId: fresh.reqId, index: 0 }]);
  assert.throws(() => env.applyActions([{ reqId: fresh.reqId, index: 0 }]), /Unknown or duplicate/);
});

test('row 3: browser and training match every packet, bout and action across 1,000 dawn decisions', async () => {
  const seed = 9001, burnInDays = 0.95;
  const world = createWorld(seed, { profile: 'field', params });
  for (let i = 0; i < Math.round(burnInDays * TICKS_PER_DAY); i++) tickWorld(world);
  const env = new VectorizedChimpEnv({ seeds: [seed], burnInDays, minAge: 0, horizonDays: 1.5,
    includePacket: true, includeBioMeta: true, v12Disambiguate: true, baseMaxTokens: 216 });
  const calls: Array<{ payload: D1V12DecidePayload; answer: (answer: ProviderAnswer) => void }> = [];
  const ctrl = createDecisionController({
    id: 'd1-v12', label: 'CPU replay',
    status: async () => ({ ready: true, phase: 'ready', ok: true, model: 'CPU replay' }),
    start: async () => {},
    decide: async () => { throw new Error('Expected d1 payload'); },
    decidePayload: async (payload) => new Promise(resolve => { calls.push({ payload: payload as D1V12DecidePayload, answer: resolve }); }),
  });
  ctrl.ready = true;
  enforcePopulationModel(ctrl, world);
  const yieldAnswer = () => new Promise<void>(resolve => setImmediate(resolve));
  let sawDark = false, sawDay = false, sleepH = 0, targets = 0;
  const keys = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const [item] = env.collectBatch();
    assert.ok(item);
    while (!calls.length) {
      assert.ok(world.time <= item.timeH, `Browser advanced past request ${item.decisionKey}`);
      pumpDecisions(ctrl, world, -1);
      await yieldAnswer();
      assert.equal(ctrl.pausedReason, '');
      if (!calls.length) assert.equal(ctrl.busy, false, 'Browser waited without issuing a request');
      if (!calls.length && ctrl.waiting === 0) {
        tickWorld(world);
        enforcePopulationModel(ctrl, world);
        observeDecisionTick(ctrl, world);
      }
    }
    const { payload, answer } = calls.shift()!;
    assert.equal(payload.decisionKey, item.decisionKey);
    assert.equal(JSON.stringify(payload.packet), JSON.stringify(item.packet));
    assert.deepEqual(payload.bioMeta, item.bioMeta);
    assert.equal(keys.has(payload.decisionKey), false);
    keys.add(payload.decisionKey);
    sawDark ||= !item.isDay;
    sawDay ||= item.isDay;
    sleepH += payload.bioMeta.boutIntegral?.sleepH ?? 0;
    if (item.stage === 'target') targets++;
    const preferred = !item.isDay && item.stage === 'kind' ? payload.bioMeta.options.findIndex(o => o.kind === 'nest') : -1;
    const draw = createHash('sha256').update(payload.decisionKey).digest().readUInt32BE(0);
    const index = preferred >= 0 ? preferred : draw % item.numOptions;
    env.applyActions([{ reqId: item.reqId, index }]);
    const probabilities = Array.from({ length: item.numOptions }, (_, indexOfOption) => Number(indexOfOption === index));
    answer({ index, choice: `c${index}`, probabilities });
    await yieldAnswer();
    assert.equal(ctrl.pausedReason, '');
  }
  assert.ok(sawDark && sawDay && sleepH > 0 && targets > 0);
  assert.equal(keys.size, 1000);
});

function sealedWorker(messages: unknown[]) {
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/rl/sealed-field.ts'], {
    input: messages.map(m => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split('\n').map(line => JSON.parse(line));
}

test('row 9: seed 1001 RULES matches bench-run on 26 truth rows by hash and blinds all 104 clean held-out rows', () => {
  assert.equal(protocolHash(), '215ed6ab282a57de');
  const days = 1.5;
  const bench = runBenchSeed({ seed: 1001, days, burnInDays: 0, profile: 'field', params,
    observerSeed: 1, experimentEveryDays: 0, truth: true, energy: true, rhythm: true,
    checkpointDays: [], stopDay: null, checkpointPrefix: null, resume: null, identity: {} });
  assert.equal(bench.kind, 'part');
  if (bench.kind !== 'part') return;
  const dir = mkdtempSync(join(tmpdir(), 'v12-1-sealed-'));
  try {
    const [result] = sealedWorker([{ cmd: 'init', config: { seeds: [1001], days, rulesOnly: true, blindedFile: join(dir, 'blinded.json') } }]);
    assert.equal(result.ok, true, result.error);
    const card = result.scorecard;
    assert.equal(card.truthResolved, 26);
    assert.equal(Object.keys(bench.part.truth).length, 26);
    assert.equal(card.truthDigests[0].sha256, truthDigest(bench.part.truth));
    assert.equal(card.blinded.rowCount, 104);
    assert.deepEqual(Object.keys(card.summary), ['fitted']);
    const hidden = card.rows.filter((r: { role: string; flags: string[] }) => r.role === 'held-out' && !r.flags?.includes('compromised'));
    assert.equal(hidden.length, 0);
    assert.equal(card.rows.filter((r: { id: string }) => r.id === 'T-ENE-2').length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
