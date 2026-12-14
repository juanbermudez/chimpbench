// The WebGPU core that runs without a GPU: device negotiation, the memory ledger and its rows, the frame timer's
// bookkeeping (against a scripted device), and the time-sliced field window swap.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CORE_OPTIONAL, EXTRA_OPTIONAL, REQUIRED_LIMITS, checkLimits, negotiateDevice, planFeatures,
} from '../src/render/webgpu/capability';
import { LEDGER_CAP, chainPixels, coreRows, createGpuLedger, textureBytes } from '../src/render/webgpu/ledger';
import { FRAME_TIMER_BYTES, FRAME_TIMER_RING, TIMER_SCOPES, createFrameTimer, percentile } from '../src/render/webgpu/frame-timer';
import { FIELD_SWAP_BUDGET_MS, createFieldSwap } from '../src/render/webgpu/webgpu-field';

const MiB = 1024 * 1024;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

// ---------------------------------------------------------------------------------------------------------------
// capability.ts

const ALL_FEATURES = [...CORE_OPTIONAL, ...EXTRA_OPTIONAL, 'depth-clip-control', 'float32-filterable', 'bgra8unorm-storage'];
function adapter(opts: { features?: string[]; limits?: Record<string, number>; grant?: (features: string[]) => string[]; reject?: boolean; software?: boolean; deviceLimits?: Record<string, number> } = {}) {
  const calls: (GPUDeviceDescriptor | undefined)[] = [];
  let destroyed = 0;
  const limits = { ...REQUIRED_LIMITS, ...opts.limits };
  const a = {
    features: new Set(opts.features ?? ALL_FEATURES), limits,
    info: { vendor: 'apple', architecture: 'metal-3', isFallbackAdapter: opts.software === true },
    async requestDevice(descriptor?: GPUDeviceDescriptor) {
      calls.push(descriptor);
      if (opts.reject) throw new Error('OperationError: feature refused');
      const asked = [...(descriptor?.requiredFeatures ?? [])] as string[];
      return { features: new Set(opts.grant ? opts.grant(asked) : asked), limits: { ...limits, ...opts.deviceLimits }, destroy() { destroyed++; } } as unknown as GPUDevice;
    },
  };
  return { adapter: a as unknown as GPUAdapter, calls, destroyed: () => destroyed };
}

test('the feature plan is the fixed optional list, in order, limited to what the adapter offers', () => {
  assert.deepEqual([...CORE_OPTIONAL], ['texture-compression-bc', 'texture-compression-etc2', 'texture-compression-astc', 'timestamp-query']);
  assert.deepEqual([...EXTRA_OPTIONAL], ['rg11b10ufloat-renderable']);
  assert.deepEqual(planFeatures(new Set(ALL_FEATURES), true), [...CORE_OPTIONAL, ...EXTRA_OPTIONAL]);
  assert.deepEqual(planFeatures(new Set(ALL_FEATURES), false), [...CORE_OPTIONAL], 'the history variant is opt-in');
  assert.deepEqual(planFeatures(new Set([...ALL_FEATURES].reverse()), true), [...CORE_OPTIONAL, ...EXTRA_OPTIONAL], 'the order does not depend on the adapter');
  // An Apple GPU: no BC. Nothing it lacks is asked for, and nothing outside the list ever is.
  assert.deepEqual(planFeatures(new Set(['texture-compression-etc2', 'texture-compression-astc', 'timestamp-query', 'rg11b10ufloat-renderable', 'shader-f16']), true),
    ['texture-compression-etc2', 'texture-compression-astc', 'timestamp-query', 'rg11b10ufloat-renderable']);
  assert.deepEqual(planFeatures(new Set(), true), []);
});

test('every floor is a WebGPU default, and a miss is named', () => {
  assert.deepEqual(REQUIRED_LIMITS, { maxColorAttachments: 4, maxColorAttachmentBytesPerSample: 32, maxSampledTexturesPerShaderStage: 16,
    maxSamplersPerShaderStage: 16, maxStorageBuffersPerShaderStage: 8, maxStorageTexturesPerShaderStage: 4, maxComputeInvocationsPerWorkgroup: 256,
    maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 134217728, maxBufferSize: 268435456 });
  assert.equal(checkLimits(REQUIRED_LIMITS), null);
  assert.equal(checkLimits({ ...REQUIRED_LIMITS, maxTextureDimension2D: 16384 }), null);
  for (const name of Object.keys(REQUIRED_LIMITS) as (keyof typeof REQUIRED_LIMITS)[]) {
    assert.equal(checkLimits({ ...REQUIRED_LIMITS, [name]: REQUIRED_LIMITS[name] - 1 }), `${name} ${REQUIRED_LIMITS[name] - 1} < ${REQUIRED_LIMITS[name]}`);
  }
  assert.match(checkLimits({})!, /maxColorAttachments undefined/);
});

test('negotiation asks for the plan, no limits, and reports what the device really has', async () => {
  const a = adapter();
  const result = await negotiateDevice(a.adapter);
  assert.ok(result.ok);
  assert.deepEqual(a.calls, [{ requiredFeatures: [...CORE_OPTIONAL, ...EXTRA_OPTIONAL] }], 'one request, features only: no limit above the default');
  assert.deepEqual([...result.caps.features], [...CORE_OPTIONAL, ...EXTRA_OPTIONAL], 'device.features equals the planned set');
  assert.deepEqual(result.caps.compression, { bc: true, etc2: true, astc: true });
  assert.ok(result.caps.timestampQuery && result.caps.rg11b10Renderable && !result.caps.fallbackAdapter);
  assert.deepEqual(result.caps.limits, REQUIRED_LIMITS);
  assert.equal(result.caps.description, 'apple metal-3');
  // Caps are read back from the device, not assumed from the request.
  const partial = await negotiateDevice(adapter({ grant: features => features.filter(f => f !== 'timestamp-query') }).adapter);
  assert.ok(partial.ok && !partial.caps.timestampQuery && partial.caps.rg11b10Renderable);
  // No compression family at all is not a rejection.
  const bare = await negotiateDevice(adapter({ features: ['timestamp-query'] }).adapter);
  assert.ok(bare.ok);
  assert.deepEqual(bare.caps.compression, { bc: false, etc2: false, astc: false });
});

test('a refused request is retried once on a fresh adapter with no optional features', async () => {
  const first = adapter({ reject: true }), second = adapter();
  let fresh = 0;
  const result = await negotiateDevice(first.adapter, async () => { fresh++; return second.adapter; });
  assert.ok(result.ok);
  assert.equal(fresh, 1);
  assert.equal(first.calls.length, 1);
  assert.deepEqual(second.calls, [undefined], 'the retry asks for nothing optional');
  assert.deepEqual([...result.caps.features], []);
  assert.ok(!result.caps.timestampQuery, 'so GPU timing is unverified on that device');
  // Both refused, no second adapter, or the second request throws: a reason, never an exception.
  for (const again of [async () => adapter({ reject: true }).adapter, async () => null, async () => { throw new Error('gone'); }]) {
    const failed = await negotiateDevice(adapter({ reject: true }).adapter, again);
    assert.ok(!failed.ok);
    assert.match(failed.reason, /WebGPU device request failed/);
  }
});

test('a software adapter or a missed floor is a reason to stay on WebGL2', async () => {
  const software = adapter({ software: true });
  const s = await negotiateDevice(software.adapter);
  assert.ok(!s.ok && /software/.test(s.reason));
  assert.equal(software.calls.length, 0, 'no device is requested from it');
  const small = await negotiateDevice(adapter({ limits: { maxTextureDimension2D: 4096 } }).adapter);
  assert.ok(!small.ok && /maxTextureDimension2D 4096 < 8192/.test(small.reason));
  // A device granted less than its adapter advertised is destroyed, not used.
  const shrunk = adapter({ deviceLimits: { maxBufferSize: 1024 } });
  const d = await negotiateDevice(shrunk.adapter);
  assert.ok(!d.ok && /maxBufferSize 1024/.test(d.reason));
  assert.equal(shrunk.destroyed(), 1);
});

// ---------------------------------------------------------------------------------------------------------------
// ledger.ts

test('the ledger caps are 210 MiB in High and 140 MiB in Smooth', () => {
  assert.deepEqual(LEDGER_CAP, { high: 220_200_960, smooth: 146_800_640 });
  assert.equal(LEDGER_CAP.high, 210 * MiB);
  assert.equal(LEDGER_CAP.smooth, 140 * MiB);
  assert.throws(() => createGpuLedger(0), RangeError);
});

test('a reservation comes before the resource and is refused past the cap', () => {
  const ledger = createGpuLedger(1000), short: [string, number][] = [];
  const stop = ledger.onShortfall((name, bytes) => short.push([name, bytes]));
  assert.ok(ledger.reserve('scene', 600, 'core'));
  assert.ok(ledger.reserve('hero', 300, 'char'));
  assert.ok(ledger.reserve('hero', 300, 'char'), 'reserving the same row again changes nothing');
  assert.equal(ledger.used(), 900);
  assert.equal(ledger.reserve('window', 101, 'env'), false, 'one byte over: refused');
  assert.deepEqual(short, [['window', 101]]);
  assert.equal(ledger.used(), 900, 'a refused row holds nothing');
  assert.ok(ledger.reserve('window', 100, 'env'), 'exactly at the cap fits');
  assert.deepEqual([ledger.usedBy('core'), ledger.usedBy('char'), ledger.usedBy('env')], [600, 300, 100]);
  assert.deepEqual([...ledger.rows()], [['scene', 600], ['hero', 300], ['window', 100]]);
  stop();
  ledger.reserve('more', 1, 'core');
  assert.equal(short.length, 1, 'a removed listener hears nothing');
  assert.throws(() => ledger.reserve('bad', -1, 'core'), RangeError);
  assert.throws(() => ledger.reserve('bad', 1.5, 'core'), RangeError);
});

test('released bytes return only after the last frame submitted with them has finished', () => {
  const ledger = createGpuLedger(1000);
  ledger.reserve('a', 400, 'core');
  ledger.release('a');
  assert.equal(ledger.used(), 0, 'nothing was submitted: nothing can still read it');
  ledger.reserve('a', 400, 'core');
  ledger.submit(7);
  ledger.release('a');
  assert.equal(ledger.used(), 400, 'frame 7 may still read it');
  assert.equal(ledger.pending(), 400);
  assert.equal(ledger.rows().has('a'), false, 'it is no longer a live row');
  assert.equal(ledger.reserve('b', 700, 'core'), false, 'and its bytes cannot be reused yet');
  ledger.retire(6);
  assert.equal(ledger.used(), 400);
  ledger.retire(7);
  assert.equal(ledger.used(), 0);
  assert.equal(ledger.pending(), 0);
  assert.ok(ledger.reserve('b', 700, 'core'));
  // A resize holds both sizes until the old texture's frames are done.
  ledger.submit(8);
  assert.ok(ledger.reserve('b', 200, 'core'));
  assert.equal(ledger.used(), 900);
  assert.equal(ledger.rows().get('b'), 200);
  assert.equal(ledger.reserve('b', 400, 'core'), false, 'the grown size does not fit beside the two still counted');
  assert.equal(ledger.rows().get('b'), 200, 'a refused resize keeps the row as it was');
  ledger.retire(8);
  assert.equal(ledger.used(), 200);
  // Retiring ahead of what was submitted frees nothing that has not been submitted yet.
  ledger.retire(100);
  ledger.submit(9);
  ledger.release('b');
  assert.equal(ledger.used(), 200);
  ledger.retire(9);
  assert.equal(ledger.used(), 0);
  // A tier change moves the cap for later reservations only.
  ledger.reserve('c', 900, 'core');
  ledger.setCap(500);
  assert.equal(ledger.capBytes, 500);
  assert.equal(ledger.used(), 900);
  assert.equal(ledger.reserve('d', 1, 'core'), false);
});

test('texture sizes and the core rows are the formulas of the memory table', () => {
  assert.equal(textureBytes(1920, 1200, 1, 1, 1, 8, 1), 18_432_000, 'one rgba16float attachment at 1920×1200');
  assert.equal(textureBytes(1024, 1024, 1, 4, 4, 16, 11), 1_398_128, 'a 1024² block-compressed layer with mips, 8 bpp');
  assert.equal(textureBytes(1024, 1024, 2, 4, 4, 16, 11), 2_796_256);
  assert.equal(textureBytes(5, 5, 1, 4, 4, 16, 1), 64, 'partial blocks round up');
  assert.equal(chainPixels(960, 600, 5), 767_280, '960×600, 480×300, 240×150, 120×75, 60×38');
  assert.deepEqual(coreRows(1920, 1200, 2880, 1800, false), {
    scene: 46_080_000, history: 41_472_000, previousZ: 4_608_000, temporalCore: 92_160_000, hiZ: 3_069_120, bloom: 1_534_800, metering: 272,
  });
  assert.deepEqual(coreRows(1440, 900, 2880, 1800, true), {
    scene: 25_920_000, history: 41_472_000, previousZ: 2_592_000, temporalCore: 69_984_000, hiZ: 0, bloom: 0, metering: 272,
  });
  // Both tiers leave room under their caps for the environment and the characters.
  const high = coreRows(1920, 1200, 2880, 1800, false), smooth = coreRows(1440, 900, 2880, 1800, true);
  assert.ok(high.temporalCore + high.hiZ + high.bloom + high.metering < LEDGER_CAP.high / 2);
  assert.ok(smooth.temporalCore + smooth.metering < LEDGER_CAP.smooth / 2);
});

// ---------------------------------------------------------------------------------------------------------------
// frame-timer.ts, against a device that records timestamps from a clock the test moves.

function timerDevice(features: string[] = ['timestamp-query'], autoMap = true) {
  const queries = new BigUint64Array(FRAME_TIMER_RING * 8);
  const state = { ns: 1_000_000n, submits: 0, created: 0, destroyed: 0 };
  const maps: (() => void)[] = [];
  type Buffer = { data: ArrayBuffer };
  const device = {
    features: new Set(features),
    createQuerySet() { state.created++; return { destroy() { state.destroyed++; } }; },
    createBuffer({ size }: { size: number }) {
      state.created++;
      const data = new ArrayBuffer(size);
      return { data, mapAsync() { return autoMap ? Promise.resolve() : new Promise<void>(resolve => maps.push(resolve)); },
        getMappedRange: () => data, unmap() {}, destroy() { state.destroyed++; } };
    },
    createCommandEncoder() {
      const ops: (() => void)[] = [];
      return {
        beginComputePass(d: { timestampWrites: { beginningOfPassWriteIndex: number } }) {
          const index = d.timestampWrites.beginningOfPassWriteIndex;
          ops.push(() => { queries[index] = state.ns; });
          return { end() {} };
        },
        resolveQuerySet(_set: unknown, first: number, count: number, to: Buffer, offset: number) {
          ops.push(() => new BigUint64Array(to.data, offset, count).set(queries.subarray(first, first + count)));
        },
        copyBufferToBuffer(from: Buffer, at: number, to: Buffer, toAt: number, size: number) {
          ops.push(() => new Uint8Array(to.data, toAt, size).set(new Uint8Array(from.data, at, size)));
        },
        finish: () => ops,
      };
    },
    queue: { submit(buffers: (() => void)[][]) { state.submits++; for (const ops of buffers) for (const op of ops) op(); } },
  };
  const ms = (value: number) => { state.ns += BigInt(Math.round(value * 1e6)); };
  return { device: device as unknown as GPUDevice, state, ms, maps };
}

test('without timestamp queries the timer does nothing and says UNVERIFIED', () => {
  for (const device of [null, undefined, timerDevice([]).device]) {
    const timer = createFrameTimer(device);
    assert.equal(timer.supported, false);
    assert.equal(timer.status, 'UNVERIFIED');
    timer.begin(1); timer.scope('taau', 1); timer.end(1);
    assert.equal(timer.drain(new Float64Array(4), new Uint32Array(4)), 0);
    timer.dispose();
  }
  const d = timerDevice([]);
  createFrameTimer(d.device);
  assert.equal(d.state.created, 0, 'no query set or buffer is created');
});

test('a frame is one range from its first mark to its last, and each scope runs to the next mark', async () => {
  const d = timerDevice(), ledger = createGpuLedger(MiB);
  const timer = createFrameTimer(d.device, ledger);
  assert.ok(timer.supported);
  assert.equal(timer.status, 'timestamp-query');
  assert.equal(ledger.rows().get('frame-timer'), FRAME_TIMER_BYTES, 'reserved before the query set exists');
  assert.equal(FRAME_TIMER_RING, 240);
  timer.begin(41);
  d.ms(5.2);                      // shadows, depth, lighting
  timer.scope('taau', 41); d.ms(0.8);
  timer.scope('exposure', 41); d.ms(0.07);
  timer.scope('bloom', 41); d.ms(0.22);
  timer.scope('present', 41); d.ms(0.36);
  assert.equal(timer.end(41), undefined, 'end returns at once: nothing in a frame waits for the GPU');
  const ms = new Float64Array(8), serials = new Uint32Array(8), scopes = new Float64Array(8 * TIMER_SCOPES.length);
  assert.equal(timer.drain(ms, serials, scopes), 0, 'the result is not there in the same task');
  await tick();
  assert.equal(timer.drain(ms, serials, scopes), 1);
  assert.equal(serials[0], 41);
  assert.ok(Math.abs(ms[0] - 6.65) < 1e-9, `whole frame ${ms[0]}`);
  assert.deepEqual([...TIMER_SCOPES], ['skin', 'taau', 'exposure', 'bloom', 'present']);
  assert.ok(Number.isNaN(scopes[0]), 'a scope that was not marked has no value');
  for (const [i, want] of [[1, 0.8], [2, 0.07], [3, 0.22], [4, 0.36]]) assert.ok(Math.abs(scopes[i] - want) < 1e-9, `${TIMER_SCOPES[i]} ${scopes[i]}`);
  assert.equal(timer.drain(ms, serials), 0, 'a result is handed out once');
  // A frame with no scopes, and marks for a serial that was never begun.
  timer.scope('taau', 99); timer.end(99);
  timer.begin(42); d.ms(3); timer.end(42);
  await tick();
  assert.equal(timer.drain(ms, serials), 1);
  assert.deepEqual([serials[0], ms[0]], [42, 3]);
  assert.equal(timer.dropped, 0);
  timer.dispose();
  assert.equal(ledger.used(), 0);
  assert.equal(d.state.destroyed, d.state.created, 'every GPU object is destroyed');
});

test('the timer keeps the last 240 frames and counts the ones it cannot read back', async () => {
  const d = timerDevice();
  const timer = createFrameTimer(d.device);
  for (let serial = 1; serial <= 300; serial++) { timer.begin(serial); d.ms(serial / 100); timer.end(serial); await tick(); }
  const ms = new Float64Array(400), serials = new Uint32Array(400);
  assert.equal(timer.drain(ms, serials), 240);
  assert.deepEqual([serials[0], serials[239]], [61, 300], 'the oldest 60 fell off the ring');
  assert.ok(Math.abs(ms[239] - 3) < 1e-9);
  assert.equal(percentile(ms, 240, 0.5), ms[119], 'nearest rank on the sorted prefix');
  assert.ok(Math.abs(percentile(ms, 240, 0.95) - 2.88) < 1e-9, 'p95 of 0.61..3.00 ms is the 228th value');
  assert.ok(Number.isNaN(percentile(ms, 0, 0.5)));
  // A scope marked twice is the sum of its stretches; a seventh scope mark does not fit and is counted.
  timer.begin(500); d.ms(1);
  timer.scope('skin', 500); d.ms(0.1); timer.scope('taau', 500); d.ms(0.5); timer.scope('skin', 500); d.ms(0.2);
  timer.scope('exposure', 500); timer.scope('bloom', 500); timer.scope('present', 500);
  timer.scope('present', 500);
  timer.end(500);
  await tick();
  const scopes = new Float64Array(TIMER_SCOPES.length);
  assert.equal(timer.drain(ms, serials, scopes), 1);
  assert.ok(Math.abs(scopes[0] - 0.3) < 1e-9, `skin ${scopes[0]}`);
  assert.equal(timer.dropped, 1);
  // Readbacks that have not come back: four buffers, so the fifth frame in a row is not measured.
  const slow = timerDevice(['timestamp-query'], false), held = createFrameTimer(slow.device);
  for (let serial = 1; serial <= 5; serial++) { held.begin(serial); slow.ms(1); held.end(serial); }
  assert.equal(held.dropped, 1);
  for (const map of slow.maps) map();
  await tick();
  assert.equal(held.drain(ms, serials), 4);
  // A clock that runs backwards (a device reset) drops the frame instead of reporting a negative time.
  const back = timerDevice(), rewound = createFrameTimer(back.device);
  rewound.begin(1); back.state.ns -= 500n; rewound.end(1);
  await tick();
  assert.equal(rewound.drain(ms, serials), 0);
  assert.equal(rewound.dropped, 1);
});

// ---------------------------------------------------------------------------------------------------------------
// webgpu-field.ts

interface Win { id: string }
function swapRig(opts: { buildSteps?: number; mountSteps?: number; stepMs?: number; bytes?: number; cap?: number } = {}) {
  const log: string[] = [], clock = { t: 0 };
  const warms: { win: Win; resolve(): void; reject(e: Error): void }[] = [];
  const ledger = opts.cap ? createGpuLedger(opts.cap) : null;
  const stepMs = opts.stepMs ?? 0.5;
  function* build(x: number, z: number): Generator<void, Win, void> {
    try {
      for (let i = 0; i < (opts.buildSteps ?? 6); i++) { clock.t += stepMs; yield; }
      clock.t += stepMs;
      return { id: `${x},${z}` };
    } finally { log.push(`build ${x},${z} closed`); }
  }
  function* mount(win: Win): Generator<void, void, void> {
    log.push(`mount ${win.id}`);
    for (let i = 0; i < (opts.mountSteps ?? 2); i++) { clock.t += stepMs; yield; }
  }
  const swap = createFieldSwap<Win>(build, mount, win => new Promise<void>((resolve, reject) => { log.push(`warm ${win.id}`); warms.push({ win, resolve, reject }); }), ledger, {
    now: () => clock.t, bytes: () => opts.bytes ?? 0, evict: () => { log.push('evict'); }, discard: win => { log.push(`discard ${win.id}`); },
  });
  return { swap, log, clock, warms, ledger };
}

test('a window swap advances a slice per frame and hands the window over exactly once', async () => {
  assert.deepEqual(FIELD_SWAP_BUDGET_MS, { high: 2.0, smooth: 1.0 });
  const r = swapRig();
  assert.equal(r.swap.pending, false);
  assert.equal(r.swap.step(2), null, 'nothing to do');
  r.swap.request(3850, 0);
  assert.ok(r.swap.pending);
  let frames = 0, got: Win | null = null;
  while (!r.warms.length) {
    const before = r.clock.t;
    assert.equal(r.swap.step(FIELD_SWAP_BUDGET_MS.high), null);
    assert.ok(r.clock.t - before <= 2 + 0.5, `a slice stops at the first step past the budget (${r.clock.t - before} ms)`);
    frames++;
    assert.ok(frames < 20);
  }
  assert.equal(frames, 3, '7 build steps and 3 mount steps of 0.5 ms, four per 2 ms frame');
  assert.equal(r.swap.step(2), null, 'compiling: nothing to slice, and not ready');
  assert.ok(r.swap.pending);
  r.warms[0].resolve();
  await tick();
  got = r.swap.step(2);
  assert.deepEqual(got, { id: '3850,0' });
  assert.equal(r.swap.pending, false);
  assert.equal(r.swap.step(2), null, 'handed over once');
  assert.ok(r.swap.maxSliceMs <= 0.5 + 1e-9);
  // Smooth: half the budget, twice the frames.
  const s = swapRig();
  s.swap.request(0, 0);
  let smoothFrames = 0;
  while (!s.warms.length) { s.swap.step(FIELD_SWAP_BUDGET_MS.smooth); smoothFrames++; }
  assert.equal(smoothFrames, 5);
  // A compile that fails still shows the window.
  s.warms[0].reject(new Error('lost'));
  await tick();
  assert.deepEqual(s.swap.step(1), { id: '0,0' });
});

test('a newer request cancels the swap in flight; the same request does not restart it', async () => {
  const r = swapRig();
  r.swap.request(100, 0);
  r.swap.step(1);
  r.swap.request(100, 0);
  assert.deepEqual([...r.log], [], 'asking for the same origin again changes nothing');
  r.swap.request(200, 0);
  assert.deepEqual([...r.log], ['build 100,0 closed'], 'the half-built window is abandoned');
  while (!r.warms.length) r.swap.step(2);
  // Cancelled while compiling: the built window is disposed, and its late compile is ignored.
  r.swap.request(300, 0);
  assert.ok(r.log.includes('discard 200,0'));
  r.warms[0].resolve();
  await tick();
  while (r.warms.length < 2) assert.equal(r.swap.step(2), null);
  r.warms[1].resolve();
  await tick();
  assert.deepEqual(r.swap.step(2), { id: '300,0' });
  r.swap.request(400, 0);
  r.swap.cancel();
  assert.equal(r.swap.pending, false);
  assert.equal(r.swap.step(2), null);
});

test('the new window is reserved before it is bound, and a swap that does not fit waits', async () => {
  const r = swapRig({ bytes: 600, cap: 1000 });
  r.swap.adopt({ id: 'first' });
  assert.equal(r.ledger!.rows().get('field-window#1'), 600);
  r.ledger!.submit(1);
  r.swap.request(100, 0);
  for (let i = 0; i < 6; i++) r.swap.step(2);
  assert.ok(r.swap.held, 'two windows do not fit: the swap holds');
  assert.ok(r.swap.pending);
  assert.deepEqual(r.log.filter(l => l !== 'build 100,0 closed'), ['evict'], 'evict ran once, and nothing was bound');
  for (let i = 0; i < 4; i++) r.swap.step(2);
  assert.equal(r.log.filter(l => l === 'evict').length, 1);
  // Room appears (a tier change, or caches freed): the swap goes on.
  r.ledger!.setCap(1300);
  while (!r.warms.length) r.swap.step(2);
  assert.equal(r.swap.held, false);
  assert.equal(r.ledger!.used(), 1200, 'both windows are counted while the new one is prepared');
  assert.ok(r.log.indexOf('mount 100,0') > r.log.indexOf('evict'));
  r.warms[0].resolve();
  await tick();
  assert.deepEqual(r.swap.step(2), { id: '100,0' });
  assert.deepEqual([...r.ledger!.rows().keys()], ['field-window#2'], 'the old window is released at the handover');
  assert.equal(r.ledger!.used(), 1200, 'and still counted until the frames that drew it are done');
  r.ledger!.retire(1);
  assert.equal(r.ledger!.used(), 600);
  // A cancelled swap gives its reservation back.
  r.swap.request(200, 0);
  while (!r.warms[1]) r.swap.step(2);
  assert.equal(r.ledger!.rows().get('field-window#3'), 600);
  r.swap.cancel();
  assert.equal(r.ledger!.rows().has('field-window#3'), false);
});
