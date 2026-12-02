import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { VectorizedChimpEnv } from '../src/rl/vec-env';
import { estimateTokensV2, PACKET_V2_MAX_TOKENS } from '../src/kernel/packet-v2';
import { OBS_DIM, OPT_DIM } from '../src/rl/tensor';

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
    const closed = await rpc({ cmd: 'close' });
    assert.equal(closed.ok, true);
  } finally {
    child.kill();
  }
});
