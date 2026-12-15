import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { VectorizedChimpEnv, type VecEnvConfig } from '../src/rl/vec-env';
import { buildPacketV2, estimateTokensV2, PACKET_V2_MAX_TOKENS } from '../src/kernel/packet-v2';
import { OBS_DIM, OPT_DIM, observeTensor } from '../src/rl/tensor';
import { createHash } from 'node:crypto';
import { createWorld, tickWorld } from '../src/simulation';
import { ix, TICK_HOURS } from '../src/sim/state';
import { rolloutControl, setModelControl, withholdMemory, hiddenFruitTrip } from '../src/sim/control';
import { applyDecision, applyRolloutRules, resolveByRules } from '../src/sim/decide';
import { interrupt } from '../src/sim/events';
import { paramsOf } from '../src/sim/params';
import { buildLegalRequest, buildLegalRequestFromPool, legalTargetRequest } from '../src/sim/legal';
import { resourceEligibleActions } from '../src/sim/resources';
import { candidateMeta, computeCandidates, rulesChoice } from '../src/sim/candidates';
import { copyCandidate } from '../src/sim/menu';

test('VectorizedChimpEnv steps N parallel worlds with batched decisions, finite homeostatic rewards, and zero fallback drift', () => {
  const env = new VectorizedChimpEnv({
    seeds: [48, 7, 13, 29],
    burnInDays: 0.05,
    horizonDays: 0.2,
    maxBatchSize: 256,
    includeTensor: true,
    includePacket: true,
  });

  let batches = 0;
  let totalItems = 0;
  let stage1Seen = 0;
  let stage2Seen = 0;
  let maxTokens = 0;

  while (!env.allDone) {
    const batch = env.collectBatch();
    if (!batch.length) break;
    batches++;
    totalItems += batch.length;
    for (const item of batch) {
      assert.ok(item.numOptions >= 2, `decision item has >= 2 options (got ${item.numOptions})`);
      assert.ok(Number.isFinite(item.prevReward), 'prevReward finite');
      assert.ok(item.tensor && item.tensor.obs.length === OBS_DIM && item.tensor.options.length === item.numOptions);
      assert.equal(item.tensor.options[0].length, OPT_DIM);
      assert.ok(item.packet, 'packet included');
      const tok = estimateTokensV2(item.packet);
      if (tok > maxTokens) maxTokens = tok;
      assert.ok(tok <= PACKET_V2_MAX_TOKENS, `packet token estimate ${tok} <= ${PACKET_V2_MAX_TOKENS}`);
      if (item.stage === 'kind') stage1Seen++; else stage2Seen++;
    }
    env.applyActions(batch.map(it => ({ reqId: it.reqId, index: it.reqId % it.numOptions })));
  }

  const terminal = env.collectTerminalRewards();
  const stats = env.getStats();

  assert.equal(env.allDone, true);
  assert.equal(stats.length, 4);
  assert.ok(batches >= 5 && totalItems >= 50, `collected ${totalItems} decisions across ${batches} batches`);
  assert.ok(stage1Seen > 0 && stage2Seen > 0, `saw both Stage-1 (${stage1Seen}) and Stage-2 (${stage2Seen}) decisions`);
  assert.ok(terminal.length >= 20, `terminal rewards collected for ${terminal.length} controlled chimps`);
  assert.ok(terminal.every(r => Number.isFinite(r.reward)));
  for (const w of stats) {
    assert.ok(w.daysSimulated >= 0.19, `world ${w.seed} simulated ${w.daysSimulated} days`);
    assert.ok(w.fallbacks / Math.max(1, w.decisions) < 0.02, `fallback rate < 2% on legal menu for seed ${w.seed} (got ${w.fallbacks}/${w.decisions})`);
    assert.ok(w.decisions > 0, `world ${w.seed} applied ${w.decisions} decisions`);
  }
});

test('src/rl/worker.ts stdio JSONL bridge executes init -> step -> stats -> close cleanly', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/rl/worker.ts'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const rpc = async (payload: unknown) => {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    const next = await lines.next();
    assert.ok(!next.done, 'worker responded');
    return JSON.parse(next.value) as Record<string, unknown>;
  };

  try {
    const init = await rpc({
      cmd: 'init',
      config: { seeds: [48, 7], burnInDays: 0.02, horizonDays: 0.06, includeTensor: true, includePacket: true },
    });
    assert.equal(init.ok, true);
    assert.equal(init.obsDim, OBS_DIM);
    assert.equal(init.optDim, OPT_DIM);
    assert.equal(init.numWorlds, 2);

    let batch = init.batch as Array<{ reqId: number; numOptions: number }>;
    let done = Boolean(init.done);
    let steps = 0;

    while (!done && steps < 200) {
      const resp = await rpc({
        cmd: 'step',
        actions: batch.map(b => ({ reqId: b.reqId, index: 0 })),
      });
      assert.equal(resp.ok, true);
      done = Boolean(resp.done);
      batch = resp.batch as Array<{ reqId: number; numOptions: number }>;
      steps++;
    }

    assert.equal(done, true, `finished rollout in ${steps} batched steps`);
    const st = await rpc({ cmd: 'stats' });
    assert.equal(st.ok, true);
    assert.equal((st.stats as unknown[]).length, 2);
    const terminal = await rpc({ cmd: 'init', config: { ...short, periodicPollingTicks: 11 } });
    assert.equal(terminal.node, process.version);
    for (const response of [terminal, await rpc({ cmd: 'reset' })]) {
      assert.equal(response.done, true);
      assert.deepEqual(response.batch, []);
      assert.ok(Array.isArray(response.terminalRewards) && response.terminalRewards.length);
      assert.deepEqual((await rpc({ cmd: 'stats' })).stats, response.stats);
      assert.equal((await rpc({ cmd: 'step', actions: [] })).ok, false);
    }
    const closed = await rpc({ cmd: 'close' });
    assert.equal(closed.ok, true);
  } finally {
    child.kill();
  }
});

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const defaults = { noEndocrine: false, noMemory: false, periodicPollingTicks: 0, rulesPolicy: false };

function rollout(flatMenu: boolean, flags: Partial<VecEnvConfig> = {}) {
  const env = new VectorizedChimpEnv({ seeds: [48], burnInDays: 0.02, horizonDays: 0.02, flatMenu,
    includePacket: true, includeTensor: true, includeRulesAction: true, ...flags });
  const rows = [];
  while (!env.allDone) {
    const b = env.collectBatch();
    const a = b.map(({ reqId, numOptions }) => ({ reqId, index: reqId % numOptions }));
    rows.push([b, a]);
    if (b.length) env.applyActions(a);
    else assert.ok(env.allDone);
  }
  return { rows: rows.length, transcript: JSON.stringify([rows, env.collectTerminalRewards(), env.getStats()]),
    world: JSON.stringify(env['worlds'][0].world) };
}

test('untreated world remains byte-identical at tick 120', () => {
  const w = createWorld(48);
  for (let i = 0; i < 120; i++) tickWorld(w);
  assert.equal(digest(JSON.stringify(w)), 'd895653b6fce56e140aaa31c0db94fb2071abd396a8395bb3a32cdc4274d979d');
});

for (const [flat, count, transcript, world] of [
  [false, 99, 'bca2a5af393aca48dc4a1463a459dda29de7f7989cb8282bb525d02e14ae43b3', 'fa43b5ad628143259b1ec78d8f9d26e9e96f17cc78c854ff664d60188e978595'],
  [true, 92, 'ccff107de350136fce231f1a3965dd31229e176242d4c7322473c6d41f867977', '9b2f475b69ffe660300b1ffe6f2c97860961713506b04fdec3e8a5a996387cf4'],
] as const) {
  test(`explicitly disabled ablations preserve every byte (flat=${flat})`, async t => {
    const original = rollout(flat);
    assert.deepEqual(rollout(flat, defaults), original);
    await t.test('pinned transcript and world', { skip: process.version !== 'v22.19.0' && 'digest table recorded on v22.19.0' }, () => {
      assert.equal(original.rows, count);
      assert.equal(digest(original.transcript), transcript);
      assert.equal(digest(original.world), world);
    });
  });
}

test('experiment rejects malformed controls before burn-in', () => {
  for (const value of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER, null, '2', true])
    assert.throws(() => new VectorizedChimpEnv({ seeds: [48], periodicPollingTicks: value as number }));
  for (const flags of [{ noMemory: 1 }, { rulesPolicy: null }, { noEndocrine: 'false' }, { maxBatchSize: 0 },
    { maxTicksPerSweep: -1 }, { seeds: [NaN] }, { horizonDays: 0 }, { burnInDays: -1 },
    { rulesPolicy: true, includeRulesAction: true }, { periodicPollingTicks: 1, batchWindowTicks: 1 }])
    assert.throws(() => new VectorizedChimpEnv({ seeds: [48], ...flags } as VecEnvConfig));
});

const short = { seeds: [48], burnInDays: 7 / 5760, horizonDays: 10 / 5760, maxBatchSize: 1, maxTicksPerSweep: 1 };

test('handoff freezes age membership, skips the dead and isolates treatments across resets', () => {
  const w = createWorld(48), [a, b, dead] = w.chimps;
  a.age = 8; b.age = 7.99; dead.alive = false; dead.controller = 'model';
  const previous = w.modelPolicy;
  setModelControl(w, 8, { noMemory: true, schedule: { kind: 'event' } });
  assert.deepEqual([a.controller, b.controller, dead.controller], ['model', 'rules', 'model']);
  assert.deepEqual(w.modelPolicy, { ...previous, mode: 'lockstep' });
  assert.ok(withholdMemory(w, a) && !withholdMemory(w, b) && !withholdMemory(w, dead));
  assert.doesNotMatch(JSON.stringify(w), /noMemory|periodicPollingTicks/);
  const ordinary = new VectorizedChimpEnv(short);
  assert.equal(rolloutControl(ordinary['worlds'][0].world), undefined);
  const treated = new VectorizedChimpEnv({ ...short, seeds: [7, 48], noMemory: true, periodicPollingTicks: 3 });
  const [beforeReset] = treated.collectBatch();
  treated.reset();
  assert.deepEqual(treated.getStats().map(s => s.seed), [7, 48]);
  const [afterReset] = treated.collectBatch();
  assert.notEqual(afterReset.reqId, beforeReset.reqId);
  assert.throws(() => treated.applyActions([{ reqId: beforeReset.reqId, index: 0 }]), /Unknown or duplicate reqId/);
  treated.applyActions([{ reqId: afterReset.reqId, index: 0 }]);
  assert.equal(rolloutControl(ordinary['worlds'][0].world), undefined);
});

test('endocrine switch wins during burn-in, preserves focal stress and tensor dimensions', () => {
  for (const noEndocrine of [false, true]) {
    const env = new VectorizedChimpEnv({ ...short, noEndocrine, paramOverrides: { endoStates: 1 } });
    const w = env['worlds'][0].world;
    assert.equal(paramsOf(w).endoStates, Number(!noEndocrine));
    assert.equal(rolloutControl(w), undefined);
    const ctx = buildLegalRequest(w, w.chimps[0]).context;
    const t = observeTensor(ctx);
    assert.equal(t.obs.length, 45);
    assert.ok(t.obs.every(Number.isFinite) && t.options.every(o => o.length === 34 && o.every(Number.isFinite)));
    if (noEndocrine) {
      for (const k of ['stress', 'arousal', 'affiliation', 'acute']) assert.ok(!(k in ctx.body!));
      assert.equal(t.obs[13], ctx.focal.stress);
      assert.deepEqual(t.obs.slice(24, 27), [0, 0, 0]);
    } else assert.ok('stress' in ctx.body!);
  }
});

test('noMemory filters personal, joined and known trips before rules, stage grouping, packets and revalidation', () => {
  const env = new VectorizedChimpEnv({ ...short, burnInDays: 0.25 });
  const w = env['worlds'][0].world, c = w.chimps.find(c => c.id === 8)!;
  const pool = resourceEligibleActions(w, c), hidden = pool.filter(k => hiddenFruitTrip(c, k.action, k.targetId));
  const joined = hidden.find(k => (candidateMeta.get(k)?.aux ?? -1) > 0)!;
  assert.ok(joined && hidden.some(k => c.memory.some(m => m.entityId === k.targetId)));
  const before = buildLegalRequest(w, c);
  assert.ok(before.context.own?.doing?.about && before.context.recent.length);
  assert.ok(computeCandidates(w, c, []).some(k => hiddenFruitTrip(c, k.action, k.targetId) && !c.memory.some(m => m.entityId === k.targetId)));
  assert.ok(hiddenFruitTrip(c, c.action, c.targetId));
  setModelControl(w, 8, { noMemory: true, schedule: { kind: 'event' } });
  const memory = JSON.stringify([c.memory, c.episodes]);
  const filtered = computeCandidates(w, c, []);
  assert.ok(!filtered.some(k => hiddenFruitTrip(c, k.action, k.targetId)));
  assert.ok(!filtered.some(k => k.action === 'follow' && k.targetId === candidateMeta.get(joined)?.aux));
  for (const flat of [true, false]) {
    const opts = { flat, phaseMenu: false, drop: (k: { action: string }) => k.action === 'display' };
    const req = buildLegalRequestFromPool(w, c, pool, opts);
    const reversed = pool.map((k, i) => ({ k: copyCandidate(k), i })).reverse().map(({ k, i }) => {
      k.score = i * 3; k.reason = 'ignored'; return k;
    });
    const alternate = buildLegalRequestFromPool(w, c, reversed, opts);
    assert.deepEqual(buildPacketV2(req.context), buildPacketV2(alternate.context));
    assert.deepEqual(observeTensor(req.context), observeTensor(alternate.context));
    assert.equal(req.context.own?.doing?.about, undefined);
    assert.equal(req.context.own?.doing?.action, 'travel');
    for (const k of req.groups?.flat() ?? req.options) {
      assert.ok(!hiddenFruitTrip(c, k.action, k.targetId));
      assert.notEqual(k.action, 'display');
    }
    const first = w.chimps[0], visible = buildLegalRequest(w, first, opts);
    assert.ok(visible.options.some(k => k.action === 'forage'));
    assert.ok(visible.options.some(k => k.action === 'play'));
    assert.ok(!visible.context.recent.length && !('mem' in buildPacketV2(visible.context).state));
    if (!flat) {
      const target = legalTargetRequest(visible, visible.context.resourceKinds!.indexOf('eat_here'))!;
      assert.ok(target.options.some(k => k.targetId === -1));
      assert.ok(target.options.some(k => ix(first).trees.includes(k.targetId)));
      assert.deepEqual(target.context.recent, []);
      assert.ok(!('mem' in buildPacketV2(target.context).state));
    }
  }
  assert.equal(JSON.stringify([c.memory, c.episodes]), memory);
  assert.equal(applyDecision(w, c.id, joined, 'decide', c.decisionVersion), false);
  const old = [...c.position];
  tickWorld(w);
  assert.deepEqual(c.position, old);
  assert.equal(ix(c).rgIntent, undefined);
  assert.ok(resolveByRules(w, c.id));
  assert.ok(!hiddenFruitTrip(c, c.action, c.targetId));
});

test('noMemory retains drinking and heard calls without an unseen crown valuation, even in a supplied pool', () => {
  const env = new VectorizedChimpEnv({ ...short, burnInDays: 0.25 });
  const w = env['worlds'][0].world, c = w.chimps[0], x = ix(c);
  c.thirst = 0.8;
  x.wat!.def = 1000;
  Object.assign(x, { joinCall: 1000010, joinAt: w.time, joinCaller: x.seen[0],
    joinX: c.position[0] + 180, joinZ: c.position[2], jt: 103610 });
  const pool = resourceEligibleActions(w, c);
  const options = (p: typeof pool) => buildLegalRequestFromPool(w, c, p, { flat: true, phaseMenu: false }).options;
  const original = options(pool).find(k => k.targetId === x.joinCall)!;
  assert.ok(original.value?.cropKcal);
  setModelControl(w, 8, { noMemory: true, schedule: { kind: 'event' } });
  for (const candidates of [pool, resourceEligibleActions(w, c)]) {
    const result = options(candidates), caller = result.find(k => k.targetId === x.joinCall)!;
    assert.equal(caller.value?.distM, 180);
    assert.equal(caller.value?.cropKcal, undefined);
    assert.equal(candidateMeta.get(caller)?.bel, undefined);
    assert.ok(result.some(k => k.action === 'drink'));
  }
  assert.ok(candidateMeta.get(original)?.bel);
});

test('rules apply the actual best target even when teacher projection would choose another', () => {
  const env = new VectorizedChimpEnv({ ...short, burnInDays: 0.25 });
  const w = env['worlds'][0].world;
  const c = w.chimps.find(c => {
    if (c.controller !== 'model') return false;
    const r = rulesChoice(w, c)!;
    return !buildLegalRequest(w, c).options.some(k => k.action === r.action && k.targetId === r.targetId);
  })!;
  assert.ok(c);
  c.awaitingDecisionSince = w.time;
  const r = rulesChoice(w, c)!;
  assert.ok(applyRolloutRules(w, c.id, c.decisionVersion));
  assert.deepEqual([c.action, c.targetId, c.decisionSource], [r.action, r.targetId, 'rules']);
  assert.ok(ix(c).rgIntent);
});

test('periodic waits occur after physics, drain split targets, and never step through an open poll', () => {
  const env = new VectorizedChimpEnv({ ...short, periodicPollingTicks: 3 });
  const w = env['worlds'][0].world;
  const times = new Set<number>();
  const seen = new Set<string>();
  let targets = 0;
  while (!env.allDone) {
    const batch = env.collectBatch();
    if (!batch.length) { assert.ok(env.allDone); break; }
    assert.equal(batch.length, 1);
    const row = batch[0], c = w.chimps.find(c => c.id === row.chimpId)!;
    times.add(w.tick);
    assert.equal(ix(c).seenAt, w.time);
    assert.equal(c.awaitingDecisionSince, w.time);
    assert.equal(row.timeH, w.tick * TICK_HOURS);
    assert.throws(() => tickWorld(w), /pending poll/);
    const key = [w.tick, c.id, row.stage].join('/');
    assert.ok(!seen.has(key));
    seen.add(key);
    if (row.stage === 'target') targets++;
    const groups = buildLegalRequest(w, c, { phaseMenu: false }).groups!;
    const index = row.stage === 'kind' ? Math.max(0, groups.findIndex(group => group.length > 1)) : 0;
    env.applyActions([{ reqId: row.reqId, index }]);
    assert.equal(ix(c).rgIntent, undefined);
  }
  assert.deepEqual([...times], [10, 13, 16]);
  assert.equal(w.tick, 17);
  assert.ok(targets > 0);
  assert.equal(env.getStats()[0].decisions + env.getStats()[0].fallbacks, 3 * env.getStats()[0].aliveStart);
});

test('periodic expiry, invalidation, interrupts, mixed controllers and a stale answer', () => {
  const env = new VectorizedChimpEnv({ ...short, minAge: 8, periodicPollingTicks: 3 });
  const w = env['worlds'][0].world, [a, b, c, d] = w.chimps.filter(c => c.controller === 'model');
  ix(a).finished = true;
  ix(b).actEnd = w.time + TICK_HOURS;
  c.action = 'groom'; c.targetId = -1; ix(c).actEnd = w.time + 1;
  d.action = 'rest'; d.targetId = -1; ix(d).actEnd = w.time + 1;
  const juvenile = w.chimps.find(c => c.controller === 'rules')!;
  juvenile.nextDecision = w.time;
  tickWorld(w);
  for (const member of [a, b, c]) {
    assert.equal(member.action, 'rest');
    assert.equal(member.nextDecision, 10 * TICK_HOURS);
    assert.equal(member.awaitingDecisionSince, null);
    assert.equal(ix(member).interId, -1);
  }
  assert.equal(juvenile.awaitingDecisionSince, null);
  interrupt(w, d, 'urgent', true);
  tickWorld(w);
  assert.equal(ix(d).lastIntr, 'urgent');
  assert.equal(ix(d).intr, '');
  assert.equal(ix(d).seenAt, w.time);
  assert.equal(d.nextDecision, ix(d).actEnd);
  assert.equal(d.awaitingDecisionSince, null);
  const version = d.decisionVersion;
  ix(d).finished = true;
  tickWorld(w);
  assert.equal(d.decisionVersion, version + 1);
  assert.equal(d.awaitingDecisionSince, w.time);
  assert.equal(applyDecision(w, d.id, { action: 'rest', targetId: -1 }, 'decide', version), false);
});

test('terminal tick, partial tail and every-tick polling count real rules choices only', () => {
  for (const [period, count] of [[1, 10], [5, 2], [11, 0]]) {
    const env = new VectorizedChimpEnv({ ...short, periodicPollingTicks: period, rulesPolicy: true });
    assert.deepEqual(env.collectBatch(), []);
    assert.ok(env.allDone);
    const [stats] = env.getStats();
    assert.equal(stats.decisions, stats.aliveStart * count);
    assert.equal(stats.fallbacks, 0);
    assert.ok(env.collectTerminalRewards().every(r => Number.isFinite(r.reward)));
  }
});
