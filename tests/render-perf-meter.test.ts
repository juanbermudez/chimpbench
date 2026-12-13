/// <reference types="node" />
import { gpuQueueStats } from '../src/render/env/output';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  createGpuFenceMeter, measureGpuBatchMean, perf, perfDump, perfFrame, perfReset,
  probeDisjointTimer, validateProportionality,
} from '../src/perf';

function fences(t: TestContext) {
  const original = globalThis.MessageChannel;
  const clock = { now: 0 };
  t.mock.method(performance, 'now', () => clock.now);
  let pending = 0, closed = 0;
  const receive = { onmessage: null as (() => void) | null, close() { closed++; } };
  globalThis.MessageChannel = class {
    port1 = receive;
    port2 = { postMessage() { pending++; }, close() { closed++; } };
  } as unknown as typeof MessageChannel;
  const created: object[] = [], deleted: object[] = [], waited: object[] = [];
  const results: number[] = [];
  const gl = {
    SYNC_GPU_COMMANDS_COMPLETE: 1, ALREADY_SIGNALED: 2, CONDITION_SATISFIED: 3, TIMEOUT_EXPIRED: 4, WAIT_FAILED: 5,
    lost: false, failInsert: false, flushes: 0,
    isContextLost() { return this.lost; },
    fenceSync(condition: number, flags: number) {
      assert.equal(condition, this.SYNC_GPU_COMMANDS_COMPLETE);
      assert.equal(flags, 0);
      if (this.failInsert) return null;
      const sync = { id: created.length };
      created.push(sync);
      return sync;
    },
    flush() { this.flushes++; },
    clientWaitSync(sync: object, flags: number, timeout: number) {
      assert.equal(flags, 0);
      assert.equal(timeout, 0);
      waited.push(sync);
      return results.shift() ?? this.TIMEOUT_EXPIRED;
    },
    deleteSync(sync: object) { deleted.push(sync); },
  };
  const wasOn = perf.on;
  perf.on = true;
  perfReset();
  const meter = createGpuFenceMeter(gl as unknown as WebGL2RenderingContext);
  t.after(() => {
    meter.dispose();
    globalThis.MessageChannel = original;
    perf.on = wasOn;
    perfReset();
    assert.equal(closed, 2);
    assert.deepEqual(deleted, created);
  });
  return {
    gl, meter, created, deleted, waited,
    submit() { meter.beginFrame(); meter.endFrame(); },
    poll(at: number, ...statuses: number[]) {
      assert.equal(pending, 1);
      pending--;
      clock.now = at;
      results.push(...statuses);
      receive.onmessage!();
      assert.equal(results.length, 0);
    },
    idle() { assert.equal(pending, 0); },
  };
}

test('cold fences stay unmeasured and timeouts repost one non-blocking poll', t => {
  const f = fences(t);
  f.submit();
  assert.equal(f.waited.length, 0);
  f.poll(1, f.gl.TIMEOUT_EXPIRED);
  f.poll(2, f.gl.ALREADY_SIGNALED);
  f.idle();
  f.submit();
  f.poll(20, f.gl.CONDITION_SATISFIED);
  f.idle();
  assert.deepEqual(f.waited, [f.created[0], f.created[0], f.created[1]]);
  assert.equal(f.gl.flushes, 2);
  assert.deepEqual(perfDump().gpuqSamples, []);
});

test('overlapping fences preserve raw deltas separately from the rAF sum', t => {
  const f = fences(t);
  f.submit(); f.submit(); f.submit(); f.submit();
  f.poll(3, f.gl.ALREADY_SIGNALED, f.gl.TIMEOUT_EXPIRED);
  f.poll(7, f.gl.CONDITION_SATISFIED, f.gl.TIMEOUT_EXPIRED);
  f.poll(9, f.gl.ALREADY_SIGNALED, f.gl.CONDITION_SATISFIED);
  f.idle();
  perfFrame(16);
  const dump = perfDump();
  assert.deepEqual(dump.gpuqSamples, [4, 2, 0]);
  assert.deepEqual(dump.data[dump.phases.indexOf('gpuq')], [6]);
  assert.equal(f.deleted.length, 4);
  perfReset();
  assert.deepEqual(perfDump().gpuqSamples, []);
});

test('reset drops in-flight work, and a backwards clock cannot produce a negative interval', t => {
  const f = fences(t);
  f.submit(); f.submit();
  f.poll(3, f.gl.CONDITION_SATISFIED);
  perfReset();
  f.submit(); f.submit();
  f.poll(7, f.gl.CONDITION_SATISFIED);
  f.poll(6, f.gl.ALREADY_SIGNALED);
  assert.deepEqual(perfDump().gpuqSamples, [0]);
});

test('overflow deletes the oldest syncs and dispose closes both ports exactly once', t => {
  const f = fences(t);
  for (let i = 0; i < 100; i++) f.submit();
  assert.ok(f.deleted.length > 0);
  assert.ok(f.deleted.length < f.created.length);
  assert.equal(f.deleted[0], f.created[0]);
  f.meter.dispose();
  f.meter.dispose();
  f.submit();
  assert.equal(f.created.length, 100);
  assert.equal(f.deleted.length, 100);
});

test('WAIT_FAILED, null fences and context loss clear pending syncs and break the timing chain', t => {
  const f = fences(t);
  f.submit(); f.submit(); f.submit();
  f.poll(1, f.gl.ALREADY_SIGNALED, f.gl.WAIT_FAILED);
  f.idle();
  assert.equal(f.deleted.length, 3);
  f.submit();
  f.gl.failInsert = true;
  f.submit();
  assert.equal(f.deleted.length, 4);
  f.gl.failInsert = false;
  f.submit();
  f.gl.lost = true;
  f.poll(2);
  f.idle();
  assert.equal(f.deleted.length, 5);
  f.gl.lost = false;
  f.submit();
  f.poll(4, f.gl.ALREADY_SIGNALED);
  assert.deepEqual(perfDump().gpuqSamples, []);
});

test('batch renders synchronously and includes exactly one final 1x1 RGBA drain in the mean', async t => {
  let now = 10, frames = 0, drains = 0;
  t.mock.method(performance, 'now', () => now);
  const gl = {
    RGBA: 1, UNSIGNED_BYTE: 2, NO_ERROR: 0, isContextLost: () => false,
    getError() { now++; return 0; },
    readPixels(...args: unknown[]) {
      assert.equal(frames, 4);
      assert.deepEqual(args, [0, 0, 1, 1, 1, 2, new Uint8Array(4)]);
      drains++;
      now += 2;
    },
  };
  const result = await measureGpuBatchMean(gl as unknown as WebGL2RenderingContext, () => { frames++; now++; }, 4);
  assert.equal(drains, 1);
  assert.deepEqual(result, { frames: 4, totalMs: 6, meanMs: 1.5, valid: true });
});

test('batch rejects invalid counts and reports GL errors, lost contexts and thrown drains as invalid', async () => {
  const gl = {
    NO_ERROR: 0, readPixels() {}, getError: () => 1, isContextLost: () => false,
  };
  const run = (n?: number) => measureGpuBatchMean(gl as unknown as WebGL2RenderingContext, () => {}, n);
  await assert.rejects(run(0), RangeError);
  const result = await run();
  assert.equal(result.frames, 240);
  assert.equal(result.valid, false);
  gl.getError = () => 0;
  gl.isContextLost = () => true;
  assert.equal((await run(1)).valid, false);
  gl.isContextLost = () => false;
  gl.readPixels = () => { throw new Error('read failed'); };
  assert.equal((await run(1)).valid, false);
});

test('timer query support requires the WebGL2 extension and a non-disjoint clock', () => {
  const ext = { GPU_DISJOINT_EXT: 42 };
  const probe = (available: boolean, disjoint: boolean) => probeDisjointTimer({
    getExtension(name: string) {
      assert.equal(name, 'EXT_disjoint_timer_query_webgl2');
      return available ? ext : null;
    },
    getParameter(key: number) { assert.ok(available); assert.equal(key, 42); return disjoint; },
  } as unknown as WebGL2RenderingContext);
  const ok = probe(true, false);
  assert.equal(ok.supported, true);
  assert.equal(ok.ext, ext);
  const absent = probe(false, false);
  assert.equal(absent.supported, false);
  assert.equal(absent.ext, null);
  const invalid = probe(true, true);
  assert.equal(invalid.supported, false);
  assert.match(invalid.note, /disjoint/i);
});

test('proportionality requires a measurable baseline and at least 25% growth', () => {
  assert.equal(validateProportionality(0.25, 1), false);
  assert.equal(validateProportionality(4, 4.99), false);
  assert.equal(validateProportionality(4, 5), true);
  assert.equal(validateProportionality(4, Infinity), false);
  assert.equal(validateProportionality(NaN, 5), false);
});

test('queue diagnostics count live fences, including zero-time samples, without sorting the recording', () => {
  assert.deepEqual(gpuQueueStats([]), { n: 0, mean: null, p95: null });
  const samples = [4, 2, 0];
  assert.deepEqual(gpuQueueStats(samples), { n: 3, mean: 2, p95: 4 });
  assert.deepEqual(samples, [4, 2, 0]);
  assert.equal(gpuQueueStats(Array.from({ length: 21 }, (_, i) => i)).p95, 19);
});
