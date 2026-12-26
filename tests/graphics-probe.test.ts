import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { frameStats, heroGate } from '../scripts/lib/graphics-probe.mjs';
import { createGpuLog, TIMER_SCOPES, type GpuLogResult } from '../src/render/webgpu/frame-timer.ts';

async function record(tier = 'high') {
  const log = createGpuLog({ status: 'timestamp-query', collect() {}, async fence() {} });
  log.start(51);
  for (const id of [51, 52, 53]) log.opened(id, 'paced', tier);
  const scopes = { scene: 4, taau: .6, present: .25, bloom: tier === 'high' ? .4 : NaN };
  const samples = Float64Array.from(TIMER_SCOPES.map(k => scopes[k as keyof typeof scopes] ?? NaN));
  for (const id of [52, 51, 53]) log.frame(id, 6, tier === 'high' ? 5.25 : 4.85, 2, samples, 0);
  return (await log.stop(53))!;
}

function run(log: GpuLogResult, posted = [51, 52, 53]) {
  const high = log.tier[0] === 'high';
  return {
    graphics: { seed: 48, profile: 'compressed', view: 'close', hour: 10, backend: 'webgpu', device: 'test',
      realEnv: true, timestampQuery: true, fallbackAdapter: false, dpr: 2, canvasW: 2880, canvasH: 1800,
      inW: high ? 1920 : 1440, inH: high ? 1200 : 900, bloom: high },
    gpuFrames: frameStats(log, posted), postIntervalMs: 1000 / (high ? 60 : 120),
    state: { hero: { tick: 840 } }, hero: { tick: 840, playing: false, drawn: 'asset', lod: 3, settled: true },
    batch: { receipts: Array.from({ length: 3 }, () => ({ valid: true, status: 'timestamp-query', frames: 120, meanMs: 6 })), worstMs: 6 },
    gp5: { focalTriangles: 102000, shotTriangles: 204000 },
  };
}

const high = { tier: 'high', runs: 1 };

test('CLI rejects missing, unsupported or misconfigured gate requests before opening a browser', () => {
  const hero = ['--scenarios', 'hero-orbit', '--query', 'backend=webgpu'];
  for (const args of [[], ['--scenarios', 'hero-orbit'], ['--scenarios', 'hero-orbit,other'], [...hero, '--preset', 'smooth'],
    [...hero, '--width', '720'], [...hero, '--runs', '0'], ['--scenarios', 'hero-orbit', '--query', 'backend=webgpu&env=stub']]) {
    const p = spawnSync(process.execPath, ['scripts/perf-probe.mjs', '--gate', ...args], { encoding: 'utf8' });
    assert.equal(p.status, 3, p.stderr);
    assert.match(p.stderr, /gate FAIL/);
  }
});

test('High and Smooth allow unordered GPU completions, unstamped optional scopes and exact GP-5 limits', async () => {
  for (const tier of ['high', 'smooth']) {
    const r = run(await record(tier));
    assert.equal(r.gpuFrames.post.p50, tier === 'high' ? 1.25 : .85);
    assert.deepEqual(r.gpuFrames.raw.serial, [52, 51, 53]);
    assert.equal(heroGate([r], { tier, runs: 1 }).pass, true);
  }
});

test('missing runs, fallback devices, wrong size, cadence, shot and tier never count as a pass', async () => {
  const r = run(await record());
  assert.equal(heroGate(undefined, high).pass, false);
  assert.equal(heroGate([r], { ...high, runs: 2 }).pass, false);
  assert.equal(heroGate([r], { ...high, device: 'different' }).pass, false);
  assert.equal(heroGate([r], { ...high, tier: 'smooth' }).pass, false);
  for (const change of [{ backend: 'webgl2' }, { device: undefined }, { realEnv: false }, { timestampQuery: false },
    { fallbackAdapter: true }, { canvasW: 1440 }, { inH: 900 }, { hour: 12.5 }, { seed: 47 }]) {
    assert.equal(heroGate([{ ...r, graphics: { ...r.graphics, ...change } }], high).pass, false, JSON.stringify(change));
  }
  for (const change of [{ gpuFrames: undefined }, { graphics: undefined }, { hero: undefined }, { postIntervalMs: 33 },
    { batch: null }, { gp5: { focalTriangles: 0, shotTriangles: 0 } }]) {
    assert.equal(heroGate([r, { ...r, ...change }], { ...high, runs: 2 }).pass, false);
  }
});

test('the hero in a coat of hair counts as the hero shot, and only when the selected animal wears it', async () => {
  const r = run(await record()), coat = { drawn: 'procedural', coatTriangles: 71000, heroId: 1, selectedId: 1 };
  const pass = (change: object) => heroGate([{ ...r, hero: { ...r.hero, ...coat, ...change } }], high).pass;
  assert.equal(pass({}), true);
  assert.equal(pass({ heroId: 2 }), false);
  assert.equal(pass({ coatTriangles: 0 }), false);
});

test('reject partial and invalid records even when their remaining percentiles are fast', async () => {
  const g = await record();
  for (const mutate of [
    (x: GpuLogResult) => x.status = 'UNVERIFIED', (x: GpuLogResult) => x.dropped++,
    (x: GpuLogResult) => x.opened++, (x: GpuLogResult) => x.unresolved.push(51),
    (x: GpuLogResult) => x.serial[0] = 51, (x: GpuLogResult) => x.tier[2] = 'smooth',
    (x: GpuLogResult) => x.kind[0] = 'burst', (x: GpuLogResult) => x.ms.pop(),
    (x: GpuLogResult) => x.ms[0] = Infinity, (x: GpuLogResult) => x.busy[1] = NaN,
    (x: GpuLogResult) => x.scopes.present[2] = NaN, (x: GpuLogResult) => x.scopes.taau[0] = -1,
    (x: GpuLogResult) => x.scopes.bloom.pop(), (x: GpuLogResult) => x.scopes.scene[1] = NaN,
  ]) {
    const broken = structuredClone(g);
    mutate(broken);
    assert.equal(heroGate([run(broken)], high).pass, false, String(mutate));
  }
  assert.equal(heroGate([run(g, [51, 53])], high).pass, false);
  assert.equal(heroGate([run(g, [52, 51, 53])], high).pass, false);
});

test('no rounding down over-budget frames, missing batches or hidden invalid later batches', async () => {
  const g = await record();
  g.ms[0] = 11.00001;
  assert.equal(heroGate([run(g)], high).pass, false);
  g.ms[0] = 11;
  const r = run(g);
  assert.equal(heroGate([r], high).pass, true);
  for (const change of [{ valid: false }, { status: 'UNVERIFIED' }, { frames: 119 }, { meanMs: NaN }, { meanMs: 11.01 }]) {
    const broken = structuredClone(r);
    Object.assign(broken.batch.receipts[2], change);
    assert.equal(heroGate([broken], high).pass, false);
  }
  r.batch.receipts.pop();
  assert.equal(heroGate([r], high).pass, false);
});
