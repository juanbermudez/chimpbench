// The WebGPU core that runs without a GPU: device negotiation, the memory ledger and its rows, the frame timer's
// bookkeeping (against a scripted device), the time-sliced field window swap, and the UI picture's scheduling,
// framing and development (against a scripted renderer, held to the WebGL2 picture).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import * as T from 'three/webgpu';
import { PORTRAIT_LAYER, PORTRAIT_SIZE, createPortrait, type PortraitSubject } from '../src/render/creatures/portrait';
import type { LightBridge } from '../src/render/webgpu/env-bridge-stub';
import {
  PORTRAIT_BYTES, PORTRAIT_INTERVAL_MS, PORTRAIT_READBACK_BYTES, PORTRAIT_ROW, createGpuPortrait, developPortrait, framePortrait, portraitLight,
  type PortraitRenderer,
} from '../src/render/webgpu/webgpu-portrait';
import {
  CORE_OPTIONAL, EXTRA_OPTIONAL, REQUIRED_LIMITS, checkLimits, negotiateDevice, planFeatures,
} from '../src/render/webgpu/capability';
import {
  LEDGER_CAP, RELEASED_ROW, UNCLAIMED_ROW, chainPixels, coreRows, createGpuLedger, formatBlock, textureBytes, textureDescriptorBytes,
} from '../src/render/webgpu/ledger';
import { attributeBytes, eachUnread, gpuObjects, threeTextureBytes } from '../src/render/webgpu/gpu-objects';
import { tapDevice } from '../src/render/webgpu/gpu-tap';
import {
  FRAME_TIMER_BYTES, FRAME_TIMER_MARKS, FRAME_TIMER_RING, GPU_LOG_WAITS, POST_SCOPES, TIMER_SCOPES, TIMER_START, createFrameTimer, createGpuLog,
  createTimerFrames, percentile, type FrameTimer, type GpuLog, type TimerScope,
} from '../src/render/webgpu/frame-timer';
import { outputSizes } from '../src/render/env/output';
import { nextWindowOrigin } from '../src/render/webgpu/scene-state';
import { createShaderBuilder } from './helpers/wgsl-build';
import { FIELD_SWAP_BUDGET_MS, bindingTier, collectWarmTargets, createArrival, createFieldSwap, settleSwap, steerSwap, uploadOnChange, warmRoots, type AttributeCache, type NextOrigin } from '../src/render/webgpu/webgpu-field';
import {
  HISTORY_WEIGHT, RGB9E5_MAX, historyBytes, historyWeight, packRGB9E5, previousZBytes, rgb9e5Step, sampleGain, targetBytes, unpackRGB9E5,
} from '../src/render/webgpu/traa';
import {
  BLOOM_LEVELS, EXCESS_BINS, EXPOSURE_BAND, EXPOSURE_RANGE, HISTORY_FIXTURE, METER, METER_BYTES, POST_FIXED_ROWS, SHARPEN_FLOOR, bandGain, bloomSizes,
  compareDisplayCodes, createPost, developedExposure, histogramPercentile, postRows,
} from '../src/render/webgpu/webgpu-post';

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

// What the device makes, reported by the tap (GP-7): a reservation is a forecast, the count is what exists.

test('a row counts the larger of its forecast and what the device holds of it', () => {
  const ledger = createGpuLedger(10_000), short: string[] = [];
  ledger.onShortfall(name => short.push(name));
  assert.ok(ledger.reserve('scene', 1000, 'core'));
  const first = ledger.created('scene', 'core', 600);
  ledger.created('scene', 'core', 300);
  assert.equal(ledger.used(), 1000, 'what exists is inside the forecast');
  const extra = ledger.created('scene', 'core', 400);
  assert.equal(ledger.used(), 1300, 'the device made more than was forecast: it is counted');
  assert.equal(ledger.live(), 1300);
  assert.deepEqual(ledger.table(), [{ name: 'scene', owner: 'core', reserved: 1000, created: 1300 }]);
  ledger.destroyed(extra);
  ledger.destroyed(extra);
  assert.equal(ledger.used(), 1000, 'a ticket is taken off once');
  assert.equal(ledger.live(), 900);
  // Nobody reserved this one: it is a row all the same, and it goes when its last resource does.
  const stray = ledger.created('surprise', 'env', 50);
  assert.equal(ledger.used(), 1050);
  assert.equal(ledger.usedBy('env'), 50);
  ledger.destroyed(stray);
  assert.deepEqual(ledger.table().map(line => line.name), ['scene']);
  assert.deepEqual(short, [], 'under the cap nobody is told');
  ledger.created('scene', 'core', 9500);
  assert.deepEqual(short, ['scene'], 'three cannot be refused in the middle of a draw: the listeners hear instead');
  assert.ok(ledger.used() >= ledger.live());
  assert.throws(() => ledger.created('scene', 'core', -1), RangeError);
  void first;
});

test('a released row counts what is still on the device, then until the frames that could read it are done', () => {
  const ledger = createGpuLedger(10_000);
  ledger.reserve('window', 1000, 'env');
  const big = ledger.created('window', 'env', 700), small = ledger.created('window', 'env', 200);
  ledger.submit(3);
  ledger.release('window');
  assert.equal(ledger.used(), 900, 'the forecast is gone, what exists is not');
  assert.equal(ledger.pending(), 0, 'and nothing waits: a tapped row is fenced as its resources are destroyed');
  assert.deepEqual(ledger.table(), [{ name: RELEASED_ROW, owner: 'env', reserved: 0, created: 900 }]);
  ledger.destroyed(big);
  assert.equal(ledger.used(), 900, 'frame 3 may still read it');
  assert.equal(ledger.pending(), 700);
  assert.equal(ledger.live(), 200);
  ledger.retire(3);
  assert.equal(ledger.used(), 200);
  ledger.destroyed(small);
  assert.equal(ledger.used(), 0, 'nothing in flight: free at once');
  assert.deepEqual(ledger.table(), []);
});

test('a tapped row reserved again is a resize: the old resource is counted beside the new one until it is gone', () => {
  const ledger = createGpuLedger(1000);
  ledger.reserve('scene', 600, 'core');
  const old = ledger.created('scene', 'core', 600);
  assert.equal(ledger.reserve('scene', 500, 'core'), false, '600 on the device and 500 more do not fit in 1000');
  assert.equal(ledger.used(), 600);
  assert.ok(ledger.reserve('scene', 400, 'core'));
  assert.equal(ledger.used(), 600, 'still the old one');
  ledger.created('scene', 'core', 400);
  assert.equal(ledger.used(), 1000, 'both are resident');
  ledger.destroyed(old);
  assert.equal(ledger.used(), 400);
  assert.deepEqual([...ledger.rows()], [['scene', 400]]);
});

test('an object keeps its row while the row is reserved, and a scope names the row of what has none', () => {
  const ledger = createGpuLedger(10_000), shared = {}, mine = {};
  ledger.reserve('window#1', 100, 'env');
  ledger.own('window#1', 'env', shared, null, undefined);
  ledger.reserve('window#2', 100, 'env');
  ledger.own('window#2', 'env', shared, mine);
  assert.deepEqual(ledger.rowOf(shared), { name: 'window#1', owner: 'env' }, 'the window that brought it has it');
  assert.deepEqual(ledger.rowOf(mine), { name: 'window#2', owner: 'env' });
  assert.equal(ledger.rowOf({}), undefined);
  assert.equal(ledger.resident(shared), false);
  const ticket = ledger.created('window#1', 'env', 40, shared);
  assert.equal(ledger.resident(shared), true);
  ledger.release('window#1');
  ledger.own('window#2', 'env', shared);
  assert.deepEqual(ledger.rowOf(shared), { name: 'window#2', owner: 'env' }, 'its row is gone: the next to claim it has it');
  assert.equal(ledger.used(), 140, 'the forecast of window#2 and what window#1 left on the device');
  ledger.destroyed(ticket);
  assert.equal(ledger.resident(shared), false);
  assert.equal(ledger.scope(), null);
  assert.equal(ledger.within('post', 'core', () => ledger.scope()?.name), 'post');
  assert.throws(() => ledger.within('post', 'core', () => { throw new Error('halfway'); }), /halfway/);
  assert.equal(ledger.scope(), null, 'the scope ends with the call, also when it throws');
});

test('rows reserved by name alone and what arrives unclaimed are one thing, counted once', () => {
  // The environment passes reserve by name and say nothing of the objects: what three makes for them is unclaimed.
  const ledger = createGpuLedger(1000);
  assert.ok(ledger.reserve('env:win:1', 300, 'env'));
  assert.ok(ledger.reserve('env:shared', 100, 'env'));
  const first = ledger.created(UNCLAIMED_ROW, 'core', 250);
  assert.equal(ledger.used(), 400, 'what arrived is what was reserved');
  assert.equal(ledger.pooled(), 250);
  assert.deepEqual([ledger.usedBy('env'), ledger.usedBy('core')], [400, 0]);
  ledger.created(UNCLAIMED_ROW, 'core', 250);
  assert.equal(ledger.used(), 500, 'more arrived than was reserved: all of it is counted');
  assert.equal(ledger.pooled(), 400);
  assert.equal(ledger.live(), 500);
  assert.equal(ledger.reserve('env:win:2', 601, 'env'), false, '1001 B of reservations against 500 B that exist: one over');
  assert.ok(ledger.reserve('env:win:2', 600, 'env'));
  assert.equal(ledger.used(), 1000);
  ledger.release('env:win:2');
  ledger.submit(1);
  ledger.release('env:win:1');
  assert.equal(ledger.used(), 500, 'a forecast that leaves takes nothing that exists with it');
  assert.equal(ledger.pending(), 0, 'what it stood for is fenced when the device destroys it');
  ledger.destroyed(first);
  assert.equal(ledger.pending(), 250);
  assert.equal(ledger.used(), 500);
  ledger.retire(1);
  assert.equal(ledger.used(), 250);
  assert.ok(ledger.used() >= ledger.live());
  // A row the device has made something for is not pooled: its own count is known.
  const own = createGpuLedger(1000);
  own.reserve('habitat', 300, 'env');
  own.created('habitat', 'env', 100);
  own.created(UNCLAIMED_ROW, 'core', 80);
  assert.equal(own.used(), 380);
  assert.equal(own.pooled(), 0);
});

test('a forecast that will not come true is trimmed, and what exists is counted whatever the forecast', () => {
  const ledger = createGpuLedger(1000);
  ledger.reserve('habitat', 500, 'env');
  ledger.trim('habitat', 120);
  assert.deepEqual([...ledger.rows()], [['habitat', 380]]);
  assert.equal(ledger.used(), 380);
  ledger.created('habitat', 'env', 400);
  ledger.trim('habitat', 1000);
  assert.equal(ledger.rows().get('habitat'), 0, 'never below nothing');
  assert.equal(ledger.used(), 400);
  ledger.trim('nobody', 10);
  ledger.trim('habitat', -5);
  assert.equal(ledger.used(), 400);
  // Trimming is not a resize: it fits where a smaller reservation of a tapped row would be refused.
  const full = createGpuLedger(1000);
  full.reserve('habitat', 900, 'env');
  full.created('habitat', 'env', 800);
  assert.equal(full.reserve('habitat', 850, 'env'), false, 'as a resize, 800 on the device and 850 more');
  full.trim('habitat', 50);
  assert.equal(full.used(), 850);
});

test('a texture descriptor is counted with every mip, layer and sample, in whole blocks', () => {
  assert.equal(textureDescriptorBytes({ size: [2048, 2048], format: 'rgba8unorm-srgb', mipLevelCount: 6 }), 22_364_160);
  assert.equal(textureDescriptorBytes({ size: { width: 256, height: 256, depthOrArrayLayers: 7 }, format: 'rgba8unorm', mipLevelCount: 9 }), 2_446_668);
  // The shadow map three makes: an RGBA8 target beside the depth it samples, 8 B a texel.
  for (const side of [1024, 2048]) {
    assert.equal(textureDescriptorBytes({ size: [side, side], format: 'rgba8unorm' }) + textureDescriptorBytes({ size: [side, side], format: 'depth24plus' }), side * side * 8);
  }
  assert.equal(textureDescriptorBytes({ size: [176, 176], format: 'rgba16float', sampleCount: 4 }), 991_232);
  assert.equal(textureDescriptorBytes({ size: [10, 10], format: 'astc-6x6-unorm' }), 2 * 2 * 16);
  assert.equal(textureDescriptorBytes({ size: [10, 6], format: 'bc1-rgba-unorm', mipLevelCount: 2 }), 3 * 2 * 8 + 2 * 1 * 8);
  assert.equal(textureDescriptorBytes({ size: [8, 8, 8], format: 'r8unorm', dimension: '3d', mipLevelCount: 2 }), 512 + 64);
  assert.equal(textureDescriptorBytes({ size: [8, 8, 8], format: 'r8unorm', mipLevelCount: 2 }), 8 * (64 + 16), 'layers do not halve');
  assert.equal(textureDescriptorBytes({ size: [4], format: 'r8unorm' }), 4);
  assert.deepEqual(formatBlock('rgb9e5ufloat'), [1, 1, 4]);
  assert.deepEqual(formatBlock('depth32float-stencil8'), [1, 1, 8]);
  assert.deepEqual(formatBlock('etc2-rgba8unorm-srgb'), [4, 4, 16]);
  assert.deepEqual(formatBlock('a-format-of-the-future'), [1, 1, 4], 'unknown counts as four bytes a texel, never as nothing');
});

test('the device tap counts every texture and buffer in the row of what it is made for', () => {
  const ledger = createGpuLedger(1_000_000);
  type Fake = { destroyed: number; destroy(): void };
  const fake = (): Fake => ({ destroyed: 0, destroy() { this.destroyed++; } });
  // The device's own calls live on its prototype, as GPUDevice's do.
  class Device { createTexture(_: GPUTextureDescriptor) { return fake(); } createBuffer(_: GPUBufferDescriptor) { return fake(); } }
  const device = new Device();
  // three's backend, as far as the tap goes: it is handed the object and asks the device.
  const backend = {
    createAttribute(attribute: { array: { byteLength: number } }) { return device.createBuffer({ size: attribute.array.byteLength, usage: 0 }); },
    createTexture(_texture: object) { return device.createTexture({ size: [4, 4], format: 'rgba8unorm', usage: 0 }); },
  };
  const shadow = { name: 'env:shadow-map', owner: 'env' } as const;
  const tap = tapDevice(device as unknown as GPUDevice, ledger, backend, { ShadowMap: shadow });
  // 1. Made for an object that has a row.
  const position = { array: new Float32Array(30) }, texture = {};
  ledger.reserve('habitat', 500, 'env');
  ledger.own('habitat', 'env', position, texture);
  const buffer = backend.createAttribute(position);
  backend.createTexture(texture);
  assert.deepEqual(ledger.table(), [{ name: 'habitat', owner: 'env', reserved: 500, created: 120 + 64 }]);
  assert.equal(ledger.resident(position), true);
  // 2. Made for a wrapper three puts around an array that has a row (an instanced mesh's matrices), and for an
  //    interleaved attribute, whose buffer belongs to its data.
  const matrices = new Float32Array(32), data = { array: new Float32Array(8) };
  ledger.own('habitat', 'env', matrices, data);
  backend.createAttribute({ array: matrices });
  backend.createAttribute({ isInterleavedBufferAttribute: true, data, array: data.array } as unknown as { array: Float32Array });
  assert.equal(ledger.table()[0].created, 184 + 128 + 32);
  assert.equal(ledger.resident(matrices), true);
  assert.equal(ledger.resident(data), true);
  // 3. No object: the row of the code that is running, then the row its label names, then nobody's.
  ledger.within('history', 'core', () => device.createBuffer({ size: 1000, usage: 0 }));
  device.createTexture({ size: [16, 16], format: 'rgba8unorm', usage: 0, label: 'ShadowMap' });
  const loose = device.createBuffer({ size: 48, usage: 0, label: 'bindingBuffer_1' });
  backend.createAttribute({ array: new Float32Array(4) });
  const rows = Object.fromEntries(ledger.table().map(line => [line.name, line.created]));
  assert.deepEqual(rows, { habitat: 344, history: 1000, 'env:shadow-map': 1024, [UNCLAIMED_ROW]: 64 });
  assert.equal(ledger.used(), 500 + 1000 + 1024 + 64);
  assert.equal(ledger.live(), 344 + 1000 + 1024 + 64);
  // 4. Destroyed: off the count, once, and the device's own destroy still runs.
  buffer.destroy();
  buffer.destroy();
  loose.destroy();
  assert.equal(buffer.destroyed, 2);
  assert.equal(ledger.live(), 344 - 120 + 1000 + 1024 + 16);
  assert.equal(ledger.resident(position), false);
  // 5. Disposed, the device and the backend are as they were, and what exists stays counted.
  const createAttribute = backend.createAttribute;
  tap.dispose();
  assert.equal(Object.hasOwn(device, 'createTexture') || Object.hasOwn(device, 'createBuffer'), false);
  assert.notEqual(backend.createAttribute, createAttribute, 'the backend has its own call back');
  const settled = ledger.live();
  device.createBuffer({ size: 4096, usage: 0 });
  assert.equal(ledger.live(), settled);
  // 6. A creation that throws is not counted.
  class Broken extends Device { override createTexture(_: GPUTextureDescriptor): Fake { throw new Error('out of memory'); } }
  const broken = new Broken();
  tapDevice(broken as unknown as GPUDevice, ledger);
  assert.throws(() => broken.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: 0 }), /out of memory/);
  assert.equal(ledger.live(), settled);
});

test('a buffer is sized as three uploads it: narrow integers widened, items and the whole padded to four bytes', () => {
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Float32Array(30), 3)), 120);
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Uint16Array(6), 1)), 24, 'a 16 bit index goes up as 32 bit');
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Uint32Array(6), 1)), 24);
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Uint8Array(8), 4)), 32, 'bytes that are not normalized become 32 bit');
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Uint8Array(9), 3, true)), 12, 'three normalized bytes an item: each padded to four');
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Int16Array(9), 3, true)), 24, 'three normalized shorts an item: six bytes padded to eight');
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Int16Array(8), 4, true)), 16);
  assert.equal(attributeBytes(new THREE.BufferAttribute(new Uint8Array(5), 1, true)), 8, 'the whole is a multiple of four');
  const interleaved = new THREE.InterleavedBuffer(new Float32Array(35), 7);
  assert.equal(attributeBytes(interleaved), 140);
  assert.equal(attributeBytes(new THREE.InterleavedBufferAttribute(interleaved, 3, 0)), 140, 'a view is sized as the buffer it is a view of');
  const storage = new T.StorageBufferAttribute(new Float32Array(30), 3);
  assert.equal(attributeBytes(storage), 160, 'a storage buffer holds a vec3 as a vec4');
});

test('a texture is sized with the levels three asks for, and a window object by object, each once', () => {
  const data = (w: number, h: number) => new THREE.DataTexture(new Uint8Array(w * h * 4), w, h);
  const plain = data(64, 32);
  assert.equal(threeTextureBytes(plain), 64 * 32 * 4, 'one level unless it asks for more');
  const mipped = data(64, 32);
  mipped.generateMipmaps = true;
  assert.equal(threeTextureBytes(mipped), textureBytes(64, 32, 1, 1, 1, 4, 7));
  const half = new THREE.DataTexture(new Uint16Array(16 * 16 * 4), 16, 16, THREE.RGBAFormat, THREE.HalfFloatType);
  assert.equal(threeTextureBytes(half), 16 * 16 * 8);
  const crowns = data(2048, 2048);
  crowns.mipmaps = Array.from({ length: 6 }, () => ({ data: new Uint8Array(0), width: 1, height: 1 })) as unknown as typeof crowns.mipmaps;
  assert.equal(threeTextureBytes(crowns), 22_364_160, 'the levels it carries, not a full chain');
  const compressed = new THREE.CompressedTexture([{ data: new Uint8Array(4096), width: 64, height: 64 }, { data: new Uint8Array(1024), width: 32, height: 32 }] as unknown as THREE.CompressedTextureMipmap[], 64, 64);
  assert.equal(threeTextureBytes(compressed), 5120, 'a compressed texture is what it stores');
  assert.equal(threeTextureBytes(new THREE.Texture()), 0, 'no image yet: nothing');

  // A window: a mesh and an instanced mesh on one geometry, a material with a texture of its own and one in a node graph.
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(36), 3));
  geometry.setAttribute('aObj', new THREE.BufferAttribute(new Float32Array(12), 1));
  geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(18), 1));
  const material = new THREE.MeshBasicMaterial({ map: plain });
  const sampled = data(8, 8);
  const graph = { isNode: true, traverse(visit: (node: object) => void) { visit(this); visit({ isTextureNode: true, value: sampled }); visit({ isTextureNode: true, value: null }); } };
  (material as unknown as { colorNode: object }).colorNode = graph;
  const root = new THREE.Group(), instanced = new THREE.InstancedMesh(geometry, material, 4);
  instanced.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(12), 3);
  root.add(new THREE.Mesh(geometry, material), instanced);
  const extra = data(4, 4);
  const objects = gpuObjects([root] as unknown as T.Object3D[], [extra, null, plain] as unknown as T.Texture[]);
  assert.deepEqual([...objects.values()].sort((a, b) => a - b), [48, 48, 64, 72, 144, 256, 256, 8192]);
  assert.equal(objects.get(geometry.index!), 72, 'the 16 bit index as it is uploaded');
  assert.equal(objects.get(instanced.instanceMatrix.array), 256, 'instance matrices by their array: three uploads a wrapper of its own around it');
  assert.equal(objects.has(instanced.instanceMatrix), false);
  assert.equal(objects.get(sampled), 256, 'a texture the material only samples from a node graph');
  assert.equal(objects.get(plain), 8192, 'once, however many meshes and lists name it');

  // Unread: the geometry is on the device (its positions are) and aObj is not, because no material asked for it.
  const position = geometry.getAttribute('position'), unread: [object, number][] = [];
  eachUnread([root] as unknown as T.Object3D[], object => object === position || object === geometry.index, (buffer, bytes) => unread.push([buffer, bytes]));
  assert.deepEqual(unread, [[geometry.getAttribute('aObj'), 48]]);
  unread.length = 0;
  eachUnread([root] as unknown as T.Object3D[], () => false, (buffer, bytes) => unread.push([buffer, bytes]));
  assert.deepEqual(unread, [], 'a geometry that has not been drawn yet is still expected whole');
});

// ---------------------------------------------------------------------------------------------------------------
// frame-timer.ts, against a scripted device that behaves like a tile-based GPU: a pass records the times the test
// plans for it (by default the moment its encoder is submitted), and a pass that does no work records nothing, so
// its queries keep what an older frame left in them.

type Stamp = { beginningOfPassWriteIndex?: number; endOfPassWriteIndex?: number };
function timerDevice(features: string[] = ['timestamp-query'], autoMap = true) {
  let queries = new BigUint64Array(0);
  const state = { ns: 1_000_000n, submits: 0, created: 0, destroyed: 0, passes: 0, queries: 0 };
  // Readbacks on their way, oldest first (autoMap off): call one to let it land, or its refuse() to fail it.
  const maps: ((() => void) & { refuse(): void })[] = [];
  let planned: [bigint, bigint] | null = null;
  const after = (ms: number) => state.ns + BigInt(Math.round(ms * 1e6));
  type Buffer = { data: ArrayBuffer };
  const device = {
    features: new Set(features),
    createQuerySet({ count }: { count: number }) {
      state.created++; state.queries = count; queries = new BigUint64Array(count);
      return { destroy() { state.destroyed++; } };
    },
    createShaderModule: () => ({}),
    createComputePipeline: () => ({}),
    createBuffer({ size }: { size: number }) {
      state.created++;
      const data = new ArrayBuffer(size);
      // As on a real device: only the range that was mapped can be read, and the default range is the whole buffer.
      let mapped: [number, number] | null = null;
      return { data,
        mapAsync(_mode: number, offset = 0, length = size - offset) {
          const done = () => { mapped = [offset, length]; };
          return autoMap ? Promise.resolve().then(done)
            : new Promise<void>((resolve, reject) => maps.push(Object.assign(() => { done(); resolve(); }, { refuse: () => reject(new Error('map refused')) })));
        },
        getMappedRange(offset = 0, length = size - offset) {
          if (!mapped || offset < mapped[0] || offset + length > mapped[0] + mapped[1]) throw new Error(`getMappedRange(${offset}, ${length}) outside the mapped range`);
          return data.slice(offset, offset + length);
        },
        unmap() { mapped = null; }, destroy() { state.destroyed++; } };
    },
    createCommandEncoder() {
      const ops: (() => void)[] = [];
      const begin = (d: { timestampWrites?: Stamp }) => {
        const stamp = d.timestampWrites ? { ...d.timestampWrites } : null, plan = planned;
        planned = null; state.passes++;
        let worked = false;
        ops.push(() => {
          if (!stamp || !worked) return;
          const [start, end] = plan ?? [state.ns, state.ns];
          if (stamp.beginningOfPassWriteIndex !== undefined) queries[stamp.beginningOfPassWriteIndex] = start;
          if (stamp.endOfPassWriteIndex !== undefined) queries[stamp.endOfPassWriteIndex] = end;
        });
        return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() { worked = true; }, draw() { worked = true; }, end() {} };
      };
      return {
        beginComputePass: begin, beginRenderPass: begin,
        resolveQuerySet(_set: unknown, first: number, count: number, to: Buffer, offset: number) {
          if (offset % 256 !== 0) throw new Error(`resolveQuerySet offset ${offset} is not a multiple of 256`);
          if (first + count > queries.length) throw new Error(`resolveQuerySet reads past the set: ${first} + ${count}`);
          ops.push(() => new BigUint64Array(to.data, offset, count).set(queries.subarray(first, first + count)));
        },
        copyBufferToBuffer(from: Buffer, fromAt: number, to: Buffer, toAt: number, size: number) {
          ops.push(() => new Uint8Array(to.data, toAt, size).set(new Uint8Array(from.data, fromAt, size)));
        },
        finish: () => ops,
      };
    },
    queue: { submit(buffers: (() => void)[][]) { state.submits++; for (const ops of buffers) for (const op of ops) op(); } },
  };
  const ms = (value: number) => { state.ns += BigInt(Math.round(value * 1e6)); };
  /** The next pass begun records these times (ms from now on the test's clock) instead of the submit time. */
  const plan = (start: number, end: number) => { planned = [after(start), after(end)]; };
  /** One pass of the caller's, carrying `stamp`, on `encoder`. */
  const pass = (encoder: GPUCommandEncoder, stamp: GPURenderPassTimestampWrites | undefined, compute: boolean, work = true) => {
    const p = compute ? encoder.beginComputePass({ timestampWrites: stamp }) : encoder.beginRenderPass({ colorAttachments: [], timestampWrites: stamp });
    if (work) { if (compute) (p as GPUComputePassEncoder).dispatchWorkgroups(1); else (p as GPURenderPassEncoder).draw(3); }
    p.end();
  };
  /** A whole frame of one scene pass that takes `length` ms, submitted and closed; the clock then moves past it. */
  const frame = (timer: FrameTimer, serial: number, length: number) => {
    timer.begin(serial);
    const encoder = device.createCommandEncoder() as unknown as GPUCommandEncoder;
    plan(0, length); pass(encoder, timer.stamp('scene', serial, true), false);
    device.queue.submit([encoder.finish() as unknown as (() => void)[]]);
    ms(length + 1);
    timer.end(serial);
  };
  return { device: device as unknown as GPUDevice, state, ms, maps, plan, pass, frame };
}
const scopeAt = (name: TimerScope) => TIMER_SCOPES.indexOf(name);
const near = (got: number, want: number, what: string) => assert.ok(Math.abs(got - want) < 1e-9, `${what}: ${got}, want ${want}`);

test('without timestamp queries the timer does nothing and says UNVERIFIED', () => {
  for (const device of [null, undefined, timerDevice([]).device]) {
    const timer = createFrameTimer(device);
    assert.equal(timer.supported, false);
    assert.equal(timer.status, 'UNVERIFIED');
    timer.begin(1);
    assert.equal(timer.stamp('taau', 1), undefined, 'a pass begins without a mark');
    timer.end(1);
    assert.equal(timer.drain(createTimerFrames(4)), 0);
    timer.dispose();
  }
  const d = timerDevice([]);
  createFrameTimer(d.device);
  assert.equal(d.state.created, 0, 'no query set or buffer is created');
});

test('a frame runs from the start of its first pass to its latest mark, and a pass is charged the time it adds', async () => {
  const d = timerDevice(), ledger = createGpuLedger(MiB);
  const timer = createFrameTimer(d.device, ledger);
  assert.ok(timer.supported);
  assert.equal(timer.status, 'timestamp-query');
  assert.equal(ledger.rows().get('frame-timer'), FRAME_TIMER_BYTES, 'reserved before the query set exists');
  assert.equal(FRAME_TIMER_BYTES, 64 * 64 * 8 + 64 * 8 + 4 * 64 * 8, 'the query set, one frame of resolved marks, four readback buffers');
  assert.equal(d.state.queries, 4096, 'the most queries one set may hold: 64 frames of 64 marks');
  assert.deepEqual([FRAME_TIMER_RING, FRAME_TIMER_MARKS], [240, 64]);
  assert.deepEqual([...TIMER_SCOPES], ['env', 'shadow', 'scene', 'skin', 'taau', 'exposure', 'bloom', 'present']);
  assert.deepEqual([...POST_SCOPES], ['taau', 'exposure', 'bloom', 'present']);
  const out = createTimerFrames(8), before = d.state.submits;
  const submit = (encoder: GPUCommandEncoder) => d.device.queue.submit([encoder.finish()]);

  // One frame as a tile-based GPU runs it, in three submissions handed over back to back: the environment's compute,
  // then the shadow map and the scene, then the post chain. The scene's vertex work starts while the shadow map is
  // still drawing. The meter reads only the scene, so it starts the moment the scene is done; the resolve's pixels
  // and the depth copy then run side by side.
  timer.begin(41);
  assert.equal(d.state.submits, before, 'opening a frame submits nothing: no marker runs ahead of the frame\'s own work');
  const first = d.device.createCommandEncoder();
  d.plan(0, 0.4); d.pass(first, timer.stamp('env', 41, true), true);
  submit(first);
  const second = d.device.createCommandEncoder();
  d.plan(0.4, 1.9); d.pass(second, timer.stamp('shadow', 41, true), false);
  d.plan(0.5, 5.2); d.pass(second, timer.stamp('scene', 41, true), false);
  submit(second);
  const third = d.device.createCommandEncoder();
  const exposure = timer.stamp('exposure', 41, true)!;
  d.plan(5.2, 5.27); d.pass(third, exposure, true);
  const taau = timer.stamp('taau', 41)!;
  d.plan(0.6, 6.0); d.pass(third, taau, false);
  d.plan(5.27, 5.5); d.pass(third, timer.stamp('taau', 41, true), true);
  d.plan(0.6, 6.22); d.pass(third, timer.stamp('bloom', 41), false);
  d.plan(0.6, 6.58); d.pass(third, timer.stamp('present', 41), false);
  submit(third);
  assert.deepEqual(Object.keys(taau), ['querySet', 'endOfPassWriteIndex'], 'a post render pass is timed by its end: its start is its vertex work, long before its pixels');
  assert.deepEqual(Object.keys(exposure), ['querySet', 'beginningOfPassWriteIndex', 'endOfPassWriteIndex'], 'a compute pass by both ends');
  d.ms(7);
  assert.equal(timer.end(41), undefined, 'end returns at once: nothing in a frame waits for the GPU');
  assert.equal(d.state.submits, before + 4, 'the timer submits one thing for a frame: the resolve of its marks, after its last pass');
  assert.equal(timer.stamp('bloom', 41), undefined, 'a closed frame takes no more marks');
  assert.equal(timer.drain(out), 0, 'the result is not there in the same task');
  await tick();
  assert.equal(timer.drain(out), 1);
  assert.equal(out.serial[0], 41);
  near(out.ms[0], 6.58, 'the whole frame, the start of its first pass to its latest mark');
  near(out.busy[0], 6.58, 'no gap: every submission was there when the one before it finished');
  assert.deepEqual([out.start[0], out.end[0]], [0, out.ms[0]], 'times count from the timer\'s first mark');
  assert.ok(Number.isNaN(out.scopes[scopeAt('skin')]), 'a scope that was not stamped has no value');
  // scene: the 3.3 ms after the shadow map. taau: the resolve moved the latest mark from 5.5 to 6.0, after the depth
  // copy had moved it from 5.27 to 5.5.
  for (const [name, want] of [['env', 0.4], ['shadow', 1.5], ['scene', 3.3], ['exposure', 0.07], ['taau', 0.73], ['bloom', 0.22], ['present', 0.36]] as const) {
    near(out.scopes[scopeAt(name)], want, name);
  }
  near(POST_SCOPES.reduce((sum, name) => sum + out.scopes[scopeAt(name)], 0), 6.58 - 5.2, 'the post scopes add up to the chain, never to more');
  assert.equal(timer.drain(out), 0, 'a result is handed out once');

  // Three's own schedule: the scene pass is begun first and claims its marks first, the shadow map is drawn inside it
  // and submitted at once, and the scene follows 2.5 ms later, when the CPU is done encoding it. Passes are charged in
  // the order they ended, and the wait shows as a gap.
  timer.begin(42);
  const scene = d.device.createCommandEncoder(), inner = d.device.createCommandEncoder(), post = d.device.createCommandEncoder();
  const sceneMarks = timer.stamp('scene', 42, true), shadowMarks = timer.stamp('shadow', 42, true);
  d.plan(0, 1.5); d.pass(inner, shadowMarks, false);
  submit(inner);
  d.plan(4, 8); d.pass(scene, sceneMarks, false);
  submit(scene);
  d.plan(4, 8.5); d.pass(post, timer.stamp('present', 42), false);
  submit(post);
  d.ms(9);
  timer.end(42);
  await tick();
  assert.equal(timer.drain(out), 1);
  near(out.ms[0], 8.5, 'frame');
  near(out.busy[0], 6, 'busy');
  near(out.ms[0] - out.busy[0], 2.5, 'the gap: the GPU had nothing of this frame to run');
  for (const [name, want] of [['shadow', 1.5], ['scene', 4], ['present', 0.5]] as const) near(out.scopes[scopeAt(name)], want, name);
  near(out.start[0], 7, 'start on the timer\'s clock');
  near(out.end[0], 15.5, 'end on the timer\'s clock');

  // Marks for a serial that was never opened, and a frame that stamped nothing: no time is made up for either.
  assert.equal(timer.stamp('taau', 99), undefined);
  timer.end(99);
  timer.begin(43); d.ms(3); timer.end(43);
  await tick();
  assert.equal(timer.drain(out), 0);
  assert.equal(timer.dropped, 0, 'and neither is a lost measurement');
  // A stamped pass that does no work records nothing: its scope stays empty and the frame starts at the next pass.
  timer.begin(44);
  const idle = d.device.createCommandEncoder();
  d.pass(idle, timer.stamp('skin', 44, true), true, false);
  d.plan(0.2, 2.5); d.pass(idle, timer.stamp('scene', 44, true), false);
  submit(idle);
  d.ms(3);
  timer.end(44);
  await tick();
  assert.equal(timer.drain(out), 1);
  assert.ok(Number.isNaN(out.scopes[scopeAt('skin')]), `skin ${out.scopes[scopeAt('skin')]}`);
  near(out.scopes[scopeAt('scene')], 2.3, 'scene');
  near(out.ms[0], 2.3, 'frame');
  // A frame whose first work is stamped at its end alone has no start: it is counted as lost, not reported short.
  timer.begin(45);
  const blind = d.device.createCommandEncoder();
  d.plan(0, 2.5); d.pass(blind, timer.stamp('present', 45), false);
  submit(blind);
  d.ms(3);
  timer.end(45);
  await tick();
  assert.equal(timer.drain(out), 0);
  assert.equal(timer.dropped, 1);
  timer.dispose();
  assert.equal(ledger.used(), 0);
  assert.equal(d.state.destroyed, d.state.created, 'every GPU object is destroyed');
});

test('the timer keeps the marks of the frame that resolved last, in the order its passes were encoded', async () => {
  const d = timerDevice(), timer = createFrameTimer(d.device);
  assert.equal(createFrameTimer(null).last.serial, -1, 'no clock, no marks');
  assert.equal(timer.last.serial, -1, 'nothing has resolved yet');
  // One submission: the shadow map, a pass that does no work, the scene 2.5 ms after the shadow map ended, the present.
  timer.begin(7);
  const encoder = d.device.createCommandEncoder();
  d.plan(0, 1.5); d.pass(encoder, timer.stamp('shadow', 7, true), false);
  d.pass(encoder, timer.stamp('skin', 7, true), true, false);
  d.plan(4, 8); d.pass(encoder, timer.stamp('scene', 7, true), false);
  d.plan(4, 8.5); d.pass(encoder, timer.stamp('present', 7), false);
  d.device.queue.submit([encoder.finish()]);
  d.ms(9);
  timer.end(7);
  await tick();
  const { serial, marks, kinds, at } = timer.last;
  assert.deepEqual([serial, marks], [7, 7]);
  assert.deepEqual([...kinds.subarray(0, marks)], [TIMER_START, scopeAt('shadow'), TIMER_START, scopeAt('skin'), TIMER_START, scopeAt('scene'), scopeAt('present')]);
  // In ms from the frame's first mark: where the GPU had nothing to run shows between one pass's end and the next start.
  assert.deepEqual([...at.subarray(0, marks)].map(v => Math.round(v * 1e6) / 1e6), [0, 1.5, NaN, NaN, 4, 8, 8.5]);
  // A frame that cannot be measured (its only pass has no start) leaves the last good one in place.
  timer.begin(8);
  const blind = d.device.createCommandEncoder();
  d.plan(0, 2.5); d.pass(blind, timer.stamp('present', 8), false);
  d.device.queue.submit([blind.finish()]);
  d.ms(3);
  timer.end(8);
  await tick();
  assert.deepEqual([timer.dropped, timer.last.serial], [1, 7]);
});

test('the timer keeps the last 240 frames and counts the ones it cannot measure', async () => {
  const d = timerDevice();
  const timer = createFrameTimer(d.device);
  for (let serial = 1; serial <= 300; serial++) { d.frame(timer, serial, serial / 100); await tick(); }
  const out = createTimerFrames(400);
  assert.equal(timer.drain(out), 240);
  assert.deepEqual([out.serial[0], out.serial[239]], [61, 300], 'the oldest 60 fell off the ring');
  near(out.ms[239], 3, 'the last frame');
  assert.equal(percentile(out.ms, 240, 0.5), out.ms[119], 'nearest rank on the sorted prefix');
  near(percentile(out.ms, 240, 0.95), 2.88, 'p95 of 0.61..3.00 ms is the 228th value');
  assert.ok(Number.isNaN(percentile(out.ms, 0, 0.5)));
  assert.equal(timer.dropped, 0);

  // The queries of a frame are reused 64 frames later. A pass that does no work leaves the old frame's marks in its
  // queries, and those are not this frame's: they are older than the last frame that resolved.
  timer.begin(301);
  const stale = d.device.createCommandEncoder();
  d.pass(stale, timer.stamp('env', 301, true), true, false);
  d.plan(0.5, 2); d.pass(stale, timer.stamp('scene', 301, true), false);
  d.device.queue.submit([stale.finish()]);
  d.ms(3);
  timer.end(301);
  await tick();
  assert.equal(timer.drain(out), 1);
  near(out.ms[0], 1.5, 'the frame starts at its own first mark');
  assert.ok(Number.isNaN(out.scopes[scopeAt('env')]), 'and the idle pass is charged nothing');

  // A scope stamped twice is the sum of its stretches.
  timer.begin(500);
  const twice = d.device.createCommandEncoder();
  d.plan(1, 1.1); d.pass(twice, timer.stamp('skin', 500, true), true);
  d.plan(1.1, 1.6); d.pass(twice, timer.stamp('taau', 500, true), true);
  d.plan(1.6, 1.8); d.pass(twice, timer.stamp('skin', 500, true), true);
  d.device.queue.submit([twice.finish()]);
  d.ms(3);
  timer.end(500);
  await tick();
  assert.equal(timer.drain(out), 1);
  near(out.scopes[scopeAt('skin')], 0.3, 'skin');
  near(out.scopes[scopeAt('taau')], 0.5, 'taau');
  // A frame holds 64 marks: 32 passes stamped at both ends. One pass more goes without, and the frame is not
  // measured, because the pass that went without may have been its last.
  timer.begin(501);
  const full = d.device.createCommandEncoder();
  for (let i = 0; i < 32; i++) d.pass(full, timer.stamp('skin', 501, true), true);
  assert.equal(timer.stamp('present', 501, true), undefined);
  assert.equal(timer.stamp('present', 501), undefined);
  d.device.queue.submit([full.finish()]);
  d.ms(1);
  timer.end(501);
  await tick();
  assert.equal(timer.drain(out), 0);
  assert.equal(timer.dropped, 1);

  // Readbacks that have not come back: four buffers, so the fifth frame in a row is not measured.
  const slow = timerDevice(['timestamp-query'], false), held = createFrameTimer(slow.device);
  for (let serial = 1; serial <= 5; serial++) slow.frame(held, serial, 1);
  assert.equal(held.dropped, 1);
  for (const map of slow.maps) map();
  await tick();
  assert.equal(held.drain(out), 4);
  assert.deepEqual([...out.serial.subarray(0, 4)], [1, 2, 3, 4]);

  // A clock that starts over (a device reset) costs one frame: no negative time, no huge one, and measuring goes on.
  const back = timerDevice(), rewound = createFrameTimer(back.device);
  back.ms(50);
  back.frame(rewound, 1, 2);
  await tick();
  back.state.ns = 100n;
  back.frame(rewound, 2, 2);
  await tick();
  back.frame(rewound, 3, 2);
  await tick();
  assert.equal(rewound.drain(out), 2);
  assert.deepEqual([out.serial[0], out.serial[1], out.ms[0], out.ms[1]], [1, 3, 2, 2]);
  assert.equal(rewound.dropped, 1);
  // A span past one second is a stall, not a frame time.
  back.frame(rewound, 4, 1500);
  await tick();
  back.frame(rewound, 5, 2);
  await tick();
  assert.equal(rewound.drain(out), 1);
  assert.equal(out.serial[0], 5);
  assert.equal(rewound.dropped, 2);
});

// --- A frame's busy time is the union of its passes' stretches (the reviewed table: span / busy / gap).

/** One frame of passes [start, end] in ms from now, each stamped at both ends. Reads it back. */
async function stretches(d: ReturnType<typeof timerDevice>, timer: FrameTimer, serial: number, passes: [TimerScope, number, number][]) {
  const out = createTimerFrames(1);
  timer.begin(serial);
  const encoder = d.device.createCommandEncoder();
  for (const [name, start, end] of passes) { d.plan(start, end); d.pass(encoder, timer.stamp(name, serial, true), name === 'env'); }
  d.device.queue.submit([encoder.finish()]);
  d.ms(10);
  timer.end(serial);
  await tick();
  assert.equal(timer.drain(out), 1, `frame ${serial} resolved`);
  let sum = 0;
  for (let j = 0; j < TIMER_SCOPES.length; j++) if (!Number.isNaN(out.scopes[j])) sum += out.scopes[j];
  near(sum, out.busy[0], `frame ${serial}: the scopes add up to the busy time`);
  return { span: out.ms[0], busy: out.busy[0], gap: out.ms[0] - out.busy[0], scope: (name: TimerScope) => out.scopes[scopeAt(name)] };
}

test('a pass that runs across two others fills the time between them: [0,1] [4,5] [0,6] is 6 ms busy with no gap', async () => {
  const d = timerDevice(), timer = createFrameTimer(d.device);
  const f = await stretches(d, timer, 1, [['shadow', 0, 1], ['skin', 4, 5], ['scene', 0, 6]]);
  near(f.span, 6, 'span'); near(f.busy, 6, 'busy'); near(f.gap, 0, 'gap');
  // Each stretch is charged once, to the pass that ends first on it: the long pass gets what the others leave.
  near(f.scope('shadow'), 1, 'shadow'); near(f.scope('skin'), 1, 'skin'); near(f.scope('scene'), 4, 'scene');
  // The same when the long pass is encoded first, when two passes overlap in part, and when one lies inside another.
  const first = await stretches(d, timer, 2, [['scene', 0, 6], ['shadow', 0, 1], ['skin', 4, 5]]);
  near(first.busy, 6, 'busy, long pass first'); near(first.gap, 0, 'gap, long pass first');
  const partly = await stretches(d, timer, 3, [['shadow', 0, 3], ['scene', 2, 5]]);
  near(partly.busy, 5, 'two passes that overlap by 1 ms'); near(partly.scope('shadow'), 3, 'shadow'); near(partly.scope('scene'), 2, 'scene');
  const inside = await stretches(d, timer, 4, [['scene', 0, 6], ['skin', 1, 2]]);
  near(inside.busy, 6, 'a pass inside another'); near(inside.scope('skin'), 1, 'skin'); near(inside.scope('scene'), 5, 'scene');
  timer.dispose();
});

test('passes that only touch leave the time between the others idle: [0,1] [4,5] [5,6] is 3 ms busy and 3 ms gap', async () => {
  const d = timerDevice(), timer = createFrameTimer(d.device);
  const f = await stretches(d, timer, 1, [['shadow', 0, 1], ['skin', 4, 5], ['scene', 5, 6]]);
  near(f.span, 6, 'span'); near(f.busy, 3, 'busy'); near(f.gap, 3, 'gap');
  for (const name of ['shadow', 'skin', 'scene'] as const) near(f.scope(name), 1, name);
  timer.dispose();
});

test('a pass of no length at a positive clock is a frame of 0 ms, 0 ms busy', async () => {
  const d = timerDevice(), timer = createFrameTimer(d.device);
  d.ms(250);
  const f = await stretches(d, timer, 1, [['scene', 0, 0]]);
  assert.deepEqual([f.span, f.busy, f.gap, f.scope('scene')], [0, 0, 0, 0]);
  assert.equal(timer.dropped, 0, 'measured, not dropped');
  assert.deepEqual(timer.droppedBy, { span: 0, noOpen: 0, short: 0, poolFull: 0, mapFail: 0 });
  timer.dispose();
});

test('W2-PERF S4: FrameTimer.droppedBy classifies span, noOpen, short, poolFull, and mapFail without changing default pool', async () => {
  const d = timerDevice(['timestamp-query'], false), timer = createFrameTimer(d.device);
  // 1. mapFail
  d.frame(timer, 1, 2);
  d.maps.splice(0)[0].refuse(); await tick();
  // 2. poolFull (5 frames with default pool = 4)
  for (let s = 2; s <= 6; s++) d.frame(timer, s, 2);
  for (const done of d.maps.splice(0)) done();
  await tick();
  // 3. noOpen (pass stamped at end only -> opened === false)
  timer.begin(7);
  {
    const enc = d.device.createCommandEncoder();
    d.plan(0, 2); d.pass(enc, timer.stamp('present', 7, false), false);
    d.device.queue.submit([enc.finish()]);
  }
  d.ms(3); timer.end(7);
  d.maps.splice(0)[0](); await tick();
  // 4. span (> 1000 ms)
  d.frame(timer, 8, 1200);
  d.maps.splice(0)[0](); await tick();
  // 5. short (> FRAME_TIMER_MARKS)
  timer.begin(9);
  for (let i = 0; i <= FRAME_TIMER_MARKS; i++) timer.stamp('scene', 9, false);
  timer.end(9);

  assert.equal(timer.dropped, 5);
  assert.deepEqual(timer.droppedBy, { span: 1, noOpen: 1, short: 1, poolFull: 1, mapFail: 1 });
  timer.dispose();
});

// --- The probe's record of GPU frames (createGpuLog), on the real timer with readbacks the test lets land.

function logRig() {
  const d = timerDevice(['timestamp-query'], false), timer = createFrameTimer(d.device);
  const out = createTimerFrames(FRAME_TIMER_RING), lost = new Uint32Array(64), S = TIMER_SCOPES.length;
  // What stop() does while it waits: `onWait` runs once, at the first wait; readbacks land unless `land` is false.
  const hooks = { onWait: null as (() => void) | null, land: true, waits: 0 };
  /** The readbacks that are on their way land. */
  const land = async () => { for (const done of d.maps.splice(0)) done(); await tick(); };
  // The scene's collector: what came back goes to the record by serial, and so does what the timer dropped.
  const log: GpuLog = createGpuLog({
    status: timer.status,
    collect() {
      const n = timer.drain(out);
      for (let i = 0; i < n; i++) log.frame(out.serial[i], out.ms[i], out.busy[i], NaN, out.scopes, i * S);
      for (let n = timer.drainDropped(lost), i = 0; i < n; i++) log.lost(lost[i]);
    },
    fence: () => Promise.resolve(),
    async wait() {
      hooks.waits++;
      const hook = hooks.onWait;
      hooks.onWait = null;
      hook?.();
      if (hooks.land) await land(); else await tick();
    },
  });
  let serial = 0;
  /** A timed frame of `length` ms handed over as the scene does it: counted in the record, then drawn. */
  const submit = (length = 2, kind = 'paced') => { log.opened(++serial, kind, 'high'); d.frame(timer, serial, length); return serial; };
  /** A frame the timer cannot measure: its only mark is the end of a pass. */
  const blind = (kind = 'paced') => {
    log.opened(++serial, kind, 'high');
    timer.begin(serial);
    const encoder = d.device.createCommandEncoder();
    d.plan(0, 2); d.pass(encoder, timer.stamp('present', serial), false);
    d.device.queue.submit([encoder.finish()]);
    d.ms(3);
    timer.end(serial);
    return serial;
  };
  return { d, timer, log, hooks, land, submit, blind, serial: () => serial };
}
const counts = (r: { opened: number; timed: number; dropped: number }) => [r.opened, r.timed, r.dropped];
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

test('GPU record row 1: an interval with no frame reads 0 / 0 / 0', async () => {
  const r = logRig();
  assert.equal(await r.log.stop(0), null, 'nothing was started');
  r.log.start(1);
  const got = (await r.log.stop(r.serial()))!;
  assert.deepEqual(counts(got), [0, 0, 0]);
  assert.deepEqual([got.serial, got.unresolved, got.by, got.status], [[], [], {}, 'timestamp-query']);
  assert.equal(r.hooks.waits, 0, 'and there is nothing to wait for');
});

for (const [row, hz] of [[2, 60], [3, 120]] as const) {
  test(`GPU record row ${row}: ${hz} frames at 1000/${hz} ms and one more during the drain read ${hz} / ${hz} / 0`, async () => {
    const r = logRig(), length = 1000 / hz;
    r.log.start(1);
    for (let i = 1; i < hz; i++) { r.submit(length); await r.land(); }
    // The last frame of the record is still on the GPU when it closes, and the app hands over another while stop() waits.
    r.submit(length);
    r.hooks.onWait = () => { r.submit(length); };
    const got = (await r.log.stop(r.serial()))!;
    assert.equal(r.serial(), hz + 1, 'the later frame was handed over');
    assert.deepEqual(counts(got), [hz, hz, 0]);
    assert.deepEqual([got.from, got.to], [1, hz]);
    assert.deepEqual(got.serial, upTo(hz), `serials 1 to ${hz}, and not the later one`);
    assert.equal(got.opened - got.timed - got.dropped, 0, 'missing');
    assert.deepEqual(got.unresolved, []);
    assert.deepEqual(got.by, { paced: { opened: hz, timed: hz, dropped: 0 } });
    assert.equal(got.ms.every(ms => Math.abs(ms - length) < 1e-5), true, `every frame is ${length} ms`);
    assert.deepEqual([got.tier.length, got.kind.length, got.busy.length, got.cpu.length, got.scopes.scene.length], [hz, hz, hz, hz, hz]);
  });
}

test('GPU record rows 4 and 5: the first stop() fixes the record, and every later one returns the same result', async () => {
  const r = logRig();
  r.log.start(1);
  r.submit();
  const first = r.log.stop(r.serial());
  // Row 5: a frame handed over after stop(), and stop() again before anything has come back.
  r.submit();
  const again = r.log.stop(r.serial());
  assert.equal(again, first, 'the record that is closing, not a second one');
  const got = (await first)!;
  assert.deepEqual([got.from, got.to], [1, 1], 'the upper bound is the serial of the first stop()');
  assert.deepEqual(counts(got), [1, 1, 0]);
  assert.deepEqual(got.serial, [1], 'serial 2 is no part of it');
  // Row 4: after it has completed, and whatever is handed over since.
  r.submit(); await r.land();
  assert.equal(await r.log.stop(r.serial()), got, 'the same result, not null');
  assert.deepEqual(counts(got), [1, 1, 0]);
  // A new start() opens a new record.
  r.log.start(r.serial() + 1);
  r.submit();
  const next = (await r.log.stop(r.serial()))!;
  assert.notEqual(next, got);
  assert.deepEqual([counts(next), next.serial], [[1, 1, 0], [4]]);
});

test('GPU record row 6: a record that is still closing keeps its frame when the next record starts', async () => {
  const r = logRig();
  r.log.start(1);
  r.submit();
  const first = r.log.stop(r.serial());
  r.log.start(r.serial() + 1);
  r.submit();
  const second = r.log.stop(r.serial());
  assert.notEqual(second, first);
  const [a, b] = [(await first)!, (await second)!];
  assert.deepEqual([counts(a), a.serial, a.unresolved], [[1, 1, 0], [1], []]);
  assert.deepEqual([counts(b), b.serial, b.unresolved], [[1, 1, 0], [2], []]);
});

test('GPU record row 6 with the maps back in reverse: each record keeps its own frame and nothing is dropped', async () => {
  const r = logRig();
  r.hooks.land = false;
  r.log.start(1);
  r.submit();
  const first = r.log.stop(r.serial());
  r.log.start(r.serial() + 1);
  r.submit();
  // The second frame's readback lands at the first look, the first frame's at the look after.
  const [one, two] = r.d.maps.splice(0);
  r.hooks.onWait = () => { two(); r.hooks.onWait = one; };
  const second = r.log.stop(r.serial());
  const [a, b] = [(await first)!, (await second)!];
  assert.deepEqual([counts(a), a.serial, a.unresolved], [[1, 1, 0], [1], []]);
  assert.deepEqual([counts(b), b.serial, b.unresolved], [[1, 1, 0], [2], []]);
  assert.equal(r.timer.dropped, 0);
  assert.equal(a.ms.concat(b.ms).every(ms => Math.abs(ms - 2) < 1e-5), true, 'both are the 2 ms they took');
});

test('readbacks are read in the order their frames were submitted, whatever order their maps come back in', async () => {
  const d = timerDevice(['timestamp-query'], false), timer = createFrameTimer(d.device), out = createTimerFrames(FRAME_TIMER_RING);
  for (const serial of [1, 2, 3]) d.frame(timer, serial, 2);
  const [one, two, three] = d.maps.splice(0);
  three(); await tick();
  two(); await tick();
  assert.equal(timer.drain(out), 0, 'the oldest is still on its way: the two behind it wait, mapped');
  one(); await tick();
  assert.equal(timer.drain(out), 3);
  assert.deepEqual([[...out.serial.subarray(0, 3)], [...out.ms.subarray(0, 3)].map(ms => Math.round(ms * 1e5) / 1e5), timer.dropped], [[1, 2, 3], [2, 2, 2], 0]);
  assert.equal(timer.last.serial, 3);
  timer.dispose();
});

test('a readback whose map fails is dropped by itself: the ones behind it are read, and the ones ahead are not held up', async () => {
  const d = timerDevice(['timestamp-query'], false), timer = createFrameTimer(d.device), out = createTimerFrames(FRAME_TIMER_RING), lost = new Uint32Array(8);
  const read = () => { const n = timer.drain(out); return [...out.serial.subarray(0, n)]; };
  for (const serial of [1, 2, 3]) d.frame(timer, serial, 2);
  const [one, two, three] = d.maps.splice(0);
  // The middle one fails first, then the newest lands: nothing is read or dropped ahead of the oldest.
  two.refuse(); await tick();
  three(); await tick();
  assert.deepEqual([read(), timer.dropped], [[], 0]);
  one(); await tick();
  assert.deepEqual([read(), timer.dropped, timer.drainDropped(lost), lost[0]], [[1, 3], 1, 1, 2]);
  // The oldest fails: the one behind it is read as soon as it lands.
  for (const serial of [4, 5]) d.frame(timer, serial, 2);
  const [four, five] = d.maps.splice(0);
  four.refuse(); await tick();
  five(); await tick();
  assert.deepEqual([read(), timer.dropped, timer.drainDropped(lost), lost[0]], [[5], 2, 1, 4]);
  // All four buffers are free again.
  for (const serial of [6, 7, 8, 9]) d.frame(timer, serial, 2);
  assert.equal(d.maps.length, 4);
  for (const done of d.maps.splice(0)) done();
  await tick();
  assert.deepEqual([read(), timer.dropped], [[6, 7, 8, 9], 2]);
  timer.dispose();
});

// Fix D of the R3 audit: no timer is returned from a construction that throws, so nothing could dispose of its parts.
test('a frame timer that cannot be built destroys what it had made, once, and gives its row back', () => {
  function rig(fail: 'nothing' | 'query set' | 'second readback') {
    type Made = { what: string; destroyed: number; destroy(): void };
    const made: Made[] = [];
    const resource = (what: string) => { const r: Made = { what, destroyed: 0, destroy() { r.destroyed++; } }; made.push(r); return r; };
    let buffers = 0;
    // Its creators live on the prototype, as GPUDevice's do, so the tap counts what is made.
    class Device {
      features = new Set(['timestamp-query']);
      createTexture(_: GPUTextureDescriptor) { return resource('texture'); }
      createQuerySet() { if (fail === 'query set') throw new Error('query set refused'); return resource('query set'); }
      // The resolve buffer, then the four readbacks.
      createBuffer(_: GPUBufferDescriptor) { if (++buffers === 3 && fail === 'second readback') throw new Error('buffer refused'); return resource('buffer'); }
    }
    const device = new Device() as unknown as GPUDevice, ledger = createGpuLedger(MiB);
    tapDevice(device, ledger);
    return { ledger, made, create: () => createFrameTimer(device, ledger) };
  }
  const first = rig('query set');
  assert.throws(first.create, /query set refused/);
  assert.deepEqual([first.ledger.used(), first.ledger.live(), first.ledger.rows().size, first.made.length], [0, 0, 0, 0]);
  const midway = rig('second readback');
  assert.throws(midway.create, /buffer refused/);
  assert.deepEqual(midway.made.map(r => `${r.what} ${r.destroyed}`), ['query set 1', 'buffer 1', 'buffer 1'], 'the query set, the resolve buffer and the first readback');
  assert.deepEqual([midway.ledger.used(), midway.ledger.live(), midway.ledger.rows().size], [0, 0, 0]);
  // And one that is built holds its row until it is disposed, and destroys each part once however often that is.
  const whole = rig('nothing'), timer = whole.create();
  assert.deepEqual([timer.supported, whole.ledger.used(), whole.ledger.live(), whole.made.length], [true, FRAME_TIMER_BYTES, 5 * 512, 6]);
  timer.dispose(); timer.dispose();
  assert.deepEqual(whole.made.map(r => r.destroyed), [1, 1, 1, 1, 1, 1]);
  assert.deepEqual([whole.ledger.used(), whole.ledger.live()], [0, 0]);
});

test('GPU record row 7: frames dropped after an empty record closed leave it at 0 / 0 / 0', async () => {
  const r = logRig();
  r.log.start(1);
  const closing = r.log.stop(r.serial());
  // Five frames before any readback has landed: the timer reads four back at once and drops the fifth.
  for (let i = 0; i < 5; i++) r.submit();
  assert.equal(r.timer.dropped, 1);
  const got = (await closing)!;
  assert.deepEqual(counts(got), [0, 0, 0]);
  assert.deepEqual([got.serial, got.unresolved], [[], []]);
  await r.land();
  // Nor does that drop reach the record that is opened next.
  r.log.start(r.serial() + 1);
  r.submit();
  const next = (await r.log.stop(r.serial()))!;
  assert.deepEqual(counts(next), [1, 1, 0]);
});

test('GPU record row 8: a frame dropped after stop() is not charged to the four the record is waiting for', async () => {
  const r = logRig();
  r.log.start(1);
  for (let i = 0; i < 4; i++) r.submit();
  const closing = r.log.stop(r.serial());
  r.submit();
  assert.equal(r.timer.dropped, 1, 'the fifth had no readback left');
  const got = (await closing)!;
  assert.deepEqual(counts(got), [4, 4, 0]);
  assert.deepEqual([got.serial, got.unresolved], [[1, 2, 3, 4], []]);
});

test('a GPU record counts its own losses by kind and names what never came back', async () => {
  const r = logRig();
  r.log.start(1);
  r.submit(2, 'burst'); await r.land();
  r.blind(); await r.land();
  assert.equal(r.timer.dropped, 1, 'a frame without a start cannot be measured');
  // The third frame's readback never lands: stop() looks GPU_LOG_WAITS times and then says so.
  r.submit();
  r.hooks.land = false;
  const got = (await r.log.stop(r.serial()))!;
  assert.equal(r.hooks.waits, GPU_LOG_WAITS);
  assert.deepEqual(counts(got), [3, 1, 1]);
  assert.deepEqual(got.by, { burst: { opened: 1, timed: 1, dropped: 0 }, paced: { opened: 2, timed: 0, dropped: 1 } });
  assert.deepEqual([got.serial, got.kind, got.unresolved], [[1], ['burst'], [3]]);
  // Its late arrival changes nothing in a result that was already given.
  await r.land();
  assert.deepEqual(counts((await r.log.stop(r.serial()))!), [3, 1, 1]);
});

// ---------------------------------------------------------------------------------------------------------------
// webgpu-field.ts

interface Win { id: string; quality?: string }
function swapRig(opts: { buildSteps?: number; mountSteps?: number; stepMs?: number; bytes?: number; bytesOf?: (win: Win) => number; cap?: number; vacate?: boolean } = {}) {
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
    now: () => clock.t, bytes: win => opts.bytesOf?.(win) ?? opts.bytes ?? 0, evict: () => { log.push('evict'); }, discard: win => { log.push(`discard ${win.id}`); },
    ...(opts.vacate ? { vacate: () => { log.push('vacate'); } } : {}),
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
  assert.equal(frames, 4, '7 build steps and 3 mount steps of 0.5 ms, four per 2 ms frame, and the warm-up starts in a frame of its own');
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
  assert.equal(smoothFrames, 6);
  // A compile that fails still shows the window.
  s.warms[0].reject(new Error('lost'));
  await tick();
  assert.deepEqual(s.swap.step(1), { id: '0,0' });
});

test('the longest step is kept per phase, so a slice that overruns names whose step it was', async () => {
  const clock = { t: 0 };
  // A window whose own generator has one long step, a binding in short steps, and a warm-up that works before it waits.
  function* build(): Generator<void, Win, void> { clock.t += 0.4; yield; clock.t += 8.6; yield; clock.t += 0.3; return { id: 'w' }; }
  function* mount(): Generator<void, void, void> { clock.t += 0.7; yield; clock.t += 0.2; }
  const swap = createFieldSwap<Win>(build, mount, () => { clock.t += 3; return Promise.resolve(); }, null, { now: () => clock.t });
  assert.deepEqual(swap.longestStepMs, { build: 0, reserve: 0, mount: 0, warm: 0 });
  swap.request(0, 0);
  let frames = 0;
  for (; frames < 20 && swap.step(FIELD_SWAP_BUDGET_MS.high) === null; frames++) await tick();
  assert.ok(frames > 0 && frames < 20, `handed over (${frames} frames)`);
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  assert.ok(near(swap.longestStepMs.build, 8.6), `the generator's long step: ${swap.longestStepMs.build}`);
  // What the warm-up did before it first waited is a step of its own, in a slice of its own: no binding step carries it.
  assert.ok(near(swap.longestStepMs.mount, 0.7), `binding: ${swap.longestStepMs.mount}`);
  assert.ok(near(swap.longestStepMs.warm, 3), `the start of the warm-up: ${swap.longestStepMs.warm}`);
  assert.equal(swap.longestStepMs.reserve, 0);
  assert.ok(near(swap.maxSliceMs, 8.6));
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
  // Cancelled while compiling: the compile goes on, so the window lives until it has settled. Then it is disposed,
  // and it is never handed over.
  r.swap.request(300, 0);
  assert.equal(r.log.includes('discard 200,0'), false, 'not while its compile is running');
  assert.equal(r.swap.draining, true);
  r.warms[0].resolve();
  await tick();
  assert.equal(r.log.includes('discard 200,0'), true, 'disposed once the compile has settled');
  assert.equal(r.swap.draining, false);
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
  // A cancelled swap gives its reservation back: one that was compiling, when the compile has settled.
  r.swap.request(200, 0);
  while (!r.warms[1]) r.swap.step(2);
  assert.equal(r.ledger!.rows().get('field-window#3'), 600);
  r.swap.cancel();
  assert.equal(r.ledger!.rows().has('field-window#3'), true, 'kept while the compile runs');
  r.warms[1].resolve();
  await tick();
  assert.equal(r.ledger!.rows().has('field-window#3'), false);
});

test('two windows that can never fit together take turns: the one on screen leaves first, and the cap is never passed', async () => {
  const r = swapRig({ bytes: 600, cap: 1000, vacate: true }), ledger = r.ledger!;
  let peak = 0;
  const step = () => { const out = r.swap.step(2); peak = Math.max(peak, ledger.used()); return out; };
  r.swap.adopt({ id: 'first' });
  ledger.submit(1);
  assert.equal(r.swap.vacates, 0);
  r.swap.request(100, 0);
  for (let i = 0; i < 6; i++) assert.equal(step(), null);
  assert.deepEqual(r.log.filter(l => l !== 'build 100,0 closed'), ['evict', 'vacate'], 'caches first, then the window on screen, and nothing bound yet');
  assert.equal(r.swap.vacates, 1);
  assert.ok(r.swap.held, 'a frame that drew the old window is still on the GPU');
  assert.equal(ledger.rows().size, 0, 'no window row is live');
  assert.equal(ledger.pending(), 600);
  assert.equal(ledger.used(), 600);
  for (let i = 0; i < 4; i++) assert.equal(step(), null);
  assert.deepEqual(r.log.filter(l => l !== 'build 100,0 closed'), ['evict', 'vacate'], 'asked once, and still nothing bound');
  // The frame finishes: the old window's bytes are back and the new one takes them.
  ledger.retire(1);
  while (!r.warms.length) assert.equal(step(), null);
  assert.equal(r.swap.held, false);
  assert.equal(ledger.rows().get('field-window#2'), 600);
  assert.ok(r.log.indexOf('mount 100,0') > r.log.indexOf('vacate'));
  r.warms[0].resolve();
  await tick();
  assert.deepEqual(step(), { id: '100,0' });
  assert.deepEqual([...ledger.rows()], [['field-window#2', 600]]);
  assert.equal(ledger.used(), 600);
  assert.equal(peak, 600, 'one window at a time');

  // No frame in flight: the bytes come back at once and the swap never holds.
  const idle = swapRig({ bytes: 600, cap: 1000, vacate: true });
  idle.swap.adopt({ id: 'first' });
  idle.swap.request(100, 0);
  let held = false;
  while (!idle.warms.length) { idle.swap.step(2); held ||= idle.swap.held; }
  assert.equal(held, false);
  assert.equal(idle.swap.vacates, 1);
  assert.deepEqual([...idle.ledger!.rows()], [['field-window#2', 600]]);
});

test('the window on screen stays when waiting is enough, and when the next one would not fit even alone', async () => {
  // Bytes already on their way back make room for both: the swap waits for them.
  const wait = swapRig({ bytes: 600, cap: 1300, vacate: true });
  wait.swap.adopt({ id: 'first' });
  assert.ok(wait.ledger!.reserve('other', 400, 'core'), 'reserved');
  wait.ledger!.submit(1);
  wait.ledger!.release('other');
  wait.swap.request(100, 0);
  for (let i = 0; i < 6; i++) wait.swap.step(2);
  assert.ok(wait.swap.held);
  assert.equal(wait.swap.vacates, 0);
  assert.ok(!wait.log.includes('vacate'), 'the old window stays on screen');
  wait.ledger!.retire(1);
  while (!wait.warms.length) wait.swap.step(2);
  assert.equal(wait.ledger!.used(), 1200, 'both windows resident while the new one is prepared');

  // The next window is larger than the room the old one would leave: taking the old one off would show nothing for good.
  const big = swapRig({ bytesOf: win => win.id === 'first' ? 300 : 600, cap: 1000, vacate: true });
  big.swap.adopt({ id: 'first' });
  assert.ok(big.ledger!.reserve('other', 500, 'core'), 'reserved');
  big.swap.request(100, 0);
  for (let i = 0; i < 8; i++) big.swap.step(2);
  assert.ok(big.swap.held);
  assert.equal(big.swap.vacates, 0);
  assert.deepEqual(big.log.filter(l => l !== 'build 100,0 closed'), ['evict']);
  assert.equal(big.ledger!.rows().get('field-window#1'), 300);
  // Room appears: both fit, and the old one is released at the handover as usual.
  big.ledger!.release('other');
  while (!big.warms.length) big.swap.step(2);
  assert.equal(big.swap.vacates, 0);
  assert.equal(big.ledger!.used(), 900);
  big.warms[0].resolve();
  await tick();
  assert.deepEqual(big.swap.step(2), { id: '100,0' });
  assert.deepEqual([...big.ledger!.rows()], [['field-window#2', 600]]);
});

test('a swap that is redirected after the window left starts over with nothing on screen', async () => {
  const r = swapRig({ bytes: 600, cap: 1000, vacate: true }), ledger = r.ledger!;
  r.swap.adopt({ id: 'first' });
  ledger.submit(1);
  r.swap.request(100, 0);
  for (let i = 0; i < 6; i++) r.swap.step(2);
  assert.equal(r.swap.vacates, 1);
  r.swap.request(200, 0);
  assert.ok(r.log.includes('discard 100,0'), 'the window that never reached the GPU is dropped');
  assert.equal(ledger.rows().size, 0);
  ledger.retire(1);
  assert.equal(ledger.used(), 0);
  while (!r.warms.length) r.swap.step(2);
  assert.equal(r.swap.vacates, 1, 'nothing is on screen to take off a second time');
  r.warms[0].resolve();
  await tick();
  assert.deepEqual(r.swap.step(2), { id: '200,0' });
  assert.deepEqual([...ledger.rows()], [['field-window#2', 600]]);
  // The next swap finds a window on screen again and releases it at its own handover.
  ledger.setCap(1300);
  r.swap.request(300, 0);
  while (r.warms.length < 2) r.swap.step(2);
  r.warms[1].resolve();
  await tick();
  assert.deepEqual(r.swap.step(2), { id: '300,0' });
  assert.deepEqual([...ledger.rows()], [['field-window#3', 600]]);
});

test('W2-PERF S3 R1: compileHeadroom holds across vacate and pending-ticket retirement without breaching cap', async () => {
  type TicketWin = { id: string; row: string; ticket: number };
  async function runCase(cap: number, compileHeadroom: number) {
    const ledger = createGpuLedger(cap);
    const shortfalls: string[] = [];
    ledger.onShortfall(row => { shortfalls.push(row); });
    const wins = new Map<string, TicketWin>();
    let warmCount = 0;
    let peakUsed = 0;
    let maxOverCap = 0;
    const warmTickets: number[] = [];
    const track = () => {
      const u = ledger.used();
      if (u > peakUsed) peakUsed = u;
      if (u > ledger.capBytes) maxOverCap = Math.max(maxOverCap, u - ledger.capBytes);
    };
    let activeWin: TicketWin | null = null;
    function* build(x: number, z: number): Generator<void, TicketWin, void> {
      yield;
      const w: TicketWin = { id: `${x},${z}`, row: '', ticket: -1 };
      wins.set(w.id, w);
      return w;
    }
    function* mount(): Generator<void, void, void> { yield; }
    const swap = createFieldSwap<TicketWin>(
      build,
      mount,
      async w => {
        warmCount++;
        // Simulate 2.5 MB of transient/pipeline compile allocations on the device during warm.
        if (compileHeadroom > 0) {
          warmTickets.push(ledger.created(w.row, 'env', compileHeadroom));
          track();
        }
      },
      ledger,
      {
        bytes: () => 4_000_000,
        claimed: (w, row) => {
          w.row = row;
          if (w.id === 'first') w.ticket = ledger.created(row, 'env', 4_000_000);
          track();
        },
        vacate: () => {
          if (activeWin && activeWin.ticket >= 0) {
            ledger.destroyed(activeWin.ticket);
            activeWin.ticket = -1;
          }
          activeWin = null;
          track();
        },
        discard: w => {
          if (w.ticket >= 0) { ledger.destroyed(w.ticket); w.ticket = -1; }
          track();
        },
        compileHeadroom,
      },
    );
    const first: TicketWin = { id: 'first', row: '', ticket: -1 };
    swap.adopt(first);
    activeWin = first;
    ledger.submit(1);
    swap.request(100, 0);

    // Step before fence retirement of serial 1.
    let beforeRetire: TicketWin | null = null;
    for (let i = 0; i < 16 && !beforeRetire; i++) {
      beforeRetire = swap.step(4);
      await tick();
      track();
    }
    const vacatesBefore = swap.vacates;
    const warmBefore = warmCount;
    const heldBefore = swap.held;
    const overCapBefore = maxOverCap;

    // Retire serial 1 and step to completion when incoming + headroom fits.
    ledger.retire(1);
    track();
    let landed = beforeRetire;
    for (let i = 0; i < 16 && !landed; i++) {
      landed = swap.step(4);
      await tick();
      track();
    }

    // Tear down all created resources cleanly and verify 0 B residual.
    for (const t of warmTickets) ledger.destroyed(t);
    if (first.ticket >= 0) { ledger.destroyed(first.ticket); first.ticket = -1; }
    swap.cancel();
    for (const row of [...ledger.rows().keys()]) ledger.release(row);
    ledger.submit(2);
    ledger.retire(2);
    assert.equal(ledger.used(), 0, `cap=${cap}: teardown must reach 0 B`);
    assert.equal(ledger.live(), 0, `cap=${cap}: teardown live must reach 0 B`);
    assert.equal(ledger.pending(), 0, `cap=${cap}: teardown pending must reach 0 B`);

    return { vacatesBefore, warmBefore, heldBefore, overCapBefore, warmCount, landed, peakUsed, maxOverCap, shortfalls };
  }

  // Exact fit for both windows + 2.5 MB headroom: 0 vacates, 0 over cap, 0 shortfalls.
  const exact = await runCase(10_500_000, 2_500_000);
  assert.deepEqual([exact.vacatesBefore, exact.warmCount, exact.maxOverCap, exact.shortfalls.length], [0, 1, 0, 0]);
  assert.equal(exact.landed?.id, '100,0');

  // 1 B below exact fit (10,499,999), 9,000,000, and 7,000,000:
  // MUST vacate window 1, hold until serial 1 retires (0 warms / 0 over cap before retire), then warm ONCE & hand over.
  for (const cap of [10_499_999, 9_000_000, 7_000_000]) {
    const r = await runCase(cap, 2_500_000);
    assert.equal(r.vacatesBefore, 1, `cap=${cap}: vacates outgoing window`);
    assert.equal(r.warmBefore, 0, `cap=${cap}: must NOT warm while outgoing ticket is pending`);
    assert.equal(r.heldBefore, true, `cap=${cap}: holds before fence retirement`);
    assert.equal(r.overCapBefore, 0, `cap=${cap}: 0 B over cap before retirement`);
    assert.equal(r.warmCount, 1, `cap=${cap}: warms exactly once after retirement`);
    assert.equal(r.landed?.id, '100,0', `cap=${cap}: hands over cleanly after retirement`);
    assert.equal(r.maxOverCap, 0, `cap=${cap}: 0 B over cap overall`);
    assert.deepEqual(r.shortfalls, [], `cap=${cap}: 0 shortfalls`);
  }

  // 1 B below single window + headroom (6,499,999): never vacates a usable window if incoming + headroom cannot fit alone.
  const tooTight = await runCase(6_499_999, 2_500_000);
  assert.deepEqual([tooTight.vacatesBefore, tooTight.warmCount, tooTight.maxOverCap, tooTight.landed], [0, 0, 0, null]);

  // Default 0 headroom at 8,000,000 preserves legacy two-window fit with 0 vacates.
  const zeroHeadroom = await runCase(8_000_000, 0);
  assert.deepEqual([zeroHeadroom.vacatesBefore, zeroHeadroom.warmCount, zeroHeadroom.maxOverCap], [0, 1, 0]);
  assert.equal(zeroHeadroom.landed?.id, '100,0');
});

// --- A cancelled warm-up. The compile is three roots, each waiting on the test as three's compileAsync waits on the
// GPU process; what it touches of a window is written down with the state the window is in at that moment.

interface Kit { id: string; disposed: boolean; row: string }
function warmRig(cap = 1000) {
  const base = createGpuLedger(cap), released: string[] = [], touched: string[] = [], discarded: string[] = [];
  const ledger: typeof base = Object.assign(Object.create(base), { release(name: string) { released.push(name); base.release(name); } });
  const gates: { win: Kit; root: string; resolve(): void; reject(e: Error): void }[] = [];
  const touch = (win: Kit, what: string) => { touched.push(`${win.id} ${what} disposed=${win.disposed} row=${base.rows().has(win.row)}`); };
  async function compile(win: Kit, root: string) {
    touch(win, root);
    await new Promise<void>((resolve, reject) => { gates.push({ win, root, resolve, reject }); });
    // What three does after its wait: bindings and pipelines against the window's own resources.
    touch(win, `${root} done`);
  }
  function* build(x: number, z: number): Generator<void, Kit, void> { yield; return { id: `${x},${z}`, disposed: false, row: '' }; }
  function* mount(): Generator<void, void, void> { yield; }
  const swap = createFieldSwap<Kit>(build, mount, (win, cancelled) => warmRoots(['terrain', 'vegetation', 'water'], root => compile(win, root), cancelled), ledger, {
    bytes: () => 100, claimed: (win, row) => { win.row = row; },
    discard: win => { assert.equal(win.disposed, false, `${win.id} is disposed once`); win.disposed = true; discarded.push(win.id); },
  });
  swap.adopt({ id: 'A', disposed: false, row: '' });
  base.submit(1);
  /** Steps the swap until `n` compiles are waiting. */
  const until = (n: number) => { for (let i = 0; gates.length < n; i++) { assert.equal(i < 50, true, 'the swap reached its warm-up'); swap.step(2); } };
  const of = (id: string) => touched.filter(t => t.startsWith(id));
  return { swap, ledger: base, released, touched, discarded, gates, until, of };
}
const B_TERRAIN_ONLY = ['100,0 terrain disposed=false row=true', '100,0 terrain done disposed=false row=true'];

test('redirected while its first root compiles, a window starts no other root and is disposed when that compile settles', async () => {
  const r = warmRig();
  r.swap.request(100, 0);
  r.until(1);
  // B to C.
  r.swap.request(200, 0);
  assert.equal(r.swap.draining, true, 'B is still compiling');
  assert.deepEqual([r.discarded, r.released], [[], []], 'nothing of B is disposed or released meanwhile');
  assert.equal(r.ledger.rows().get('field-window#2'), 100, 'B keeps its row');
  // C is prepared beside it.
  r.until(2);
  assert.equal(r.gates[1].win.id, '200,0');
  assert.equal(r.ledger.used(), 300, 'A, B and C');
  r.gates[0].resolve();
  await tick();
  assert.deepEqual(r.of('100,0'), B_TERRAIN_ONLY, 'vegetation and water never start, and nothing is touched after disposal');
  assert.deepEqual([r.discarded, r.released], [['100,0'], ['field-window#2']], 'disposed once, released once');
  assert.equal(r.swap.draining, false);
  assert.deepEqual([r.ledger.used(), r.ledger.pending()], [300, 100], 'released behind the fence of the frame in flight');
  // Only C is handed over.
  assert.equal(r.swap.step(2), null);
  for (const at of [1, 2, 3]) { r.gates[at].resolve(); await tick(); }
  assert.equal(r.swap.step(2)?.id, '200,0');
  assert.deepEqual(r.of('200,0').length, 6, 'C compiled its three roots');
  assert.deepEqual([r.discarded, r.released], [['100,0'], ['field-window#2', 'field-window#1']], 'and A was released at the handover');
  r.ledger.retire(1);
  assert.equal(r.ledger.used(), 100);
});

test('cancelled for a tier downgrade, a compiling window holds the cap and the targets until its compile settles', async () => {
  const r = warmRig();
  r.swap.request(100, 0);
  r.until(1);
  // What the scene does on the way down, every frame until it may go on.
  r.swap.cancel();
  assert.deepEqual([r.swap.pending, r.swap.draining], [false, true], 'nothing is being prepared, and the scene may not go on yet');
  r.swap.cancel();
  assert.equal(r.swap.step(2), null);
  assert.deepEqual([r.discarded, r.released], [[], []]);
  assert.equal(r.ledger.rows().get('field-window#2'), 100);
  r.gates[0].resolve();
  await tick();
  assert.equal(r.swap.draining, false);
  assert.deepEqual(r.of('100,0'), B_TERRAIN_ONLY);
  assert.equal(r.gates.length, 1, 'vegetation and water never start');
  assert.deepEqual([r.discarded, r.released], [['100,0'], ['field-window#2']]);
  // The cap comes down only when the frames that could still read B are done.
  assert.deepEqual([r.ledger.used(), r.ledger.pending()], [200, 100]);
  r.ledger.retire(1);
  assert.deepEqual([r.ledger.used(), r.ledger.pending()], [100, 0]);
});

test('a scene that ends while a window compiles is torn down after the compile has settled and the window is disposed', async () => {
  const r = warmRig(), order: string[] = [];
  await r.swap.drained();
  r.swap.request(100, 0);
  r.until(1);
  r.swap.cancel();
  void r.swap.drained().then(() => { order.push(`torn down, B disposed=${r.gates[0].win.disposed}`); });
  void r.swap.drained().then(() => { order.push('second waiter'); });
  await tick();
  assert.deepEqual(order, [], 'the renderer and the device outlive the compile');
  r.gates[0].resolve();
  await tick();
  assert.deepEqual(order, ['torn down, B disposed=true', 'second waiter']);
  assert.deepEqual(r.of('100,0'), B_TERRAIN_ONLY);
  assert.deepEqual([r.discarded, r.released], [['100,0'], ['field-window#2']]);
  await r.swap.drained();
});

test('a cancelled compile that rejects is settled all the same: no other root, one disposal, one release', async () => {
  const r = warmRig();
  r.swap.request(100, 0);
  r.until(1);
  r.swap.request(200, 0);
  r.gates[0].reject(new Error('device lost'));
  await tick();
  assert.deepEqual(r.of('100,0'), ['100,0 terrain disposed=false row=true'], 'nothing after the failure');
  assert.deepEqual([r.discarded, r.released], [['100,0'], ['field-window#2']]);
  assert.equal(r.swap.draining, false);
  // Cancelled between two roots: the one under way finishes, the last never starts.
  r.until(2);
  r.gates[1].resolve();
  await tick();
  assert.equal(r.gates[2].root, 'vegetation');
  r.swap.cancel();
  r.gates[2].resolve();
  await tick();
  assert.deepEqual(r.of('200,0').map(t => t.split(' ')[1]), ['terrain', 'terrain', 'vegetation', 'vegetation'], 'no water');
  assert.equal(r.of('200,0').every(t => t.includes('disposed=false row=true')), true, 'never touched after disposal');
  assert.deepEqual([r.discarded, r.released], [['100,0', '200,0'], ['field-window#2', 'field-window#3']]);
  // A warm-up that throws before it waits is a failed compile like any other: the window is still shown.
  const thrown = createFieldSwap<Win>(function* () { return { id: 'w' }; }, function* () {}, () => { throw new Error('no renderer'); }, null);
  thrown.request(0, 0);
  let got: Win | null = null;
  for (let i = 0; i < 10 && !got; i++) { got = thrown.step(2); await tick(); }
  assert.deepEqual(got, { id: 'w' });
});

// --- Uploads follow changes (webgpu-field.ts, uploadOnChange), against three's own attribute cache. Its backend is
// stood in for, and keeps three things apart. `registered` is every attribute handed to createAttribute: three does
// that once for each attribute object it has not seen, and for a view of a buffer that already exists it creates and
// sends nothing. `sent` is every attribute handed to updateAttribute, each of which is one write to the GPU buffer
// the attribute is in (for a view, the buffer all the views of its data share). `dropped` is every object the
// backend is told to forget, which for a buffer is what lets createAttribute make it again.
const VERTEX = 1; // AttributeType.VERTEX, three/src/renderers/common/Constants.js
type Cache = AttributeCache & { delete(attribute: object): unknown };
async function uploadRig(gated: boolean) {
  const path = 'three/src/renderers/common/Attributes.js';
  const { default: Attributes } = await import(path) as { default: new (backend: object, info: object) => Cache };
  // `counted.n` is how many attributes three has entered in its statistics, which it does when it registers one.
  const sent: object[] = [], registered: object[] = [], dropped: object[] = [], counted = { n: 0, fail: false };
  const cache = new Attributes(
    { createAttribute: (a: object) => registered.push(a), updateAttribute: (a: object) => sent.push(a), destroyAttribute() {}, delete: (o: object) => dropped.push(o) },
    { createAttribute() { counted.n++; }, destroyAttribute() { if (counted.fail) throw new Error('info'); } });
  if (gated) uploadOnChange(cache);
  /** One pass drawing the attribute: three updates it once for each render object that uses it. */
  const pass = (attribute: object) => cache.update(attribute, VERTEX);
  return { sent, registered, dropped, counted, pass, cache };
}
const stream = (usage: T.Usage) => new T.InstancedBufferAttribute(new Float32Array(32), 16).setUsage(usage);
const sharedBuffer = () => new T.InstancedInterleavedBuffer(new Float32Array(32), 16, 1).setUsage(T.DynamicDrawUsage);
const viewsOf = (buffer: T.InterleavedBuffer) => [0, 4, 8, 12].map(offset => new T.InterleavedBufferAttribute(buffer, 4, offset));

test('three sends a dynamic attribute again on every pass that draws it: the reason for uploadOnChange', async () => {
  const { sent, pass } = await uploadRig(false), a = stream(T.DynamicDrawUsage);
  for (let i = 0; i < 4; i++) pass(a);
  // The first pass creates it. If this ever reads 0, three uploads on change by itself and the gate can go.
  assert.equal(sent.length, 3);
});

test('a dynamic attribute nobody changed is sent by no pass after the one that created it', async () => {
  const { sent, registered, pass } = await uploadRig(true), a = stream(T.DynamicDrawUsage);
  for (let i = 0; i < 4; i++) pass(a);
  assert.deepEqual([registered.length, sent.length], [1, 0]);
});

test('a dynamic attribute marked changed is sent once, by the next pass that draws it', async () => {
  const { sent, pass } = await uploadRig(true), a = stream(T.DynamicDrawUsage);
  pass(a);
  a.needsUpdate = true;
  for (let i = 0; i < 3; i++) pass(a);
  a.needsUpdate = true;
  pass(a); pass(a);
  assert.deepEqual(sent, [a, a]);
});

test('the views of an instance buffer share its one GPU buffer: each is registered, and a change is written once', async () => {
  const { sent, registered, pass } = await uploadRig(true);
  const buffer = sharedBuffer(), views = viewsOf(buffer);
  for (let i = 0; i < 3; i++) for (const view of views) pass(view);
  assert.deepEqual([registered, sent], [views, []], 'four registrations, of which three makes one buffer, and no write');
  buffer.needsUpdate = true;
  for (let i = 0; i < 3; i++) for (const view of views) pass(view);
  assert.deepEqual(sent, [views[0]], 'one write for the change, by the first view drawn, and none by the other three');
  buffer.needsUpdate = true;
  for (let i = 0; i < 3; i++) for (const view of [...views].reverse()) pass(view);
  assert.deepEqual(sent, [views[0], views[3]], 'whichever view is drawn first writes the next change');
});

test('a view first drawn after its buffer changed is registered and written on that draw, and not again', async () => {
  const { sent, registered, pass } = await uploadRig(true);
  const buffer = sharedBuffer(), a = viewsOf(buffer), b = viewsOf(buffer);
  for (const view of a) pass(view);
  buffer.needsUpdate = true;
  // The views of a second graph, before the first is drawn again: three stamps them with the buffer's version and
  // sends nothing, because the buffer exists.
  for (const view of b) pass(view);
  assert.deepEqual([registered, sent], [[...a, ...b], [b[0]]], 'eight registrations and the one write the change is owed');
  for (let i = 0; i < 3; i++) { for (const view of a) pass(view); for (const view of b) pass(view); }
  assert.deepEqual(sent, [b[0]], 'neither graph writes that version again');
  // A view that arrives with nothing owed is registered and writes nothing.
  const c = viewsOf(buffer);
  for (const view of c) pass(view);
  assert.deepEqual([registered.length, sent.length], [12, 1]);
});

test('a write that fails is still owed: nothing is recorded as sent until three has sent it', async () => {
  const path = 'three/src/renderers/common/Attributes.js';
  const { default: Attributes } = await import(path) as { default: new (backend: object, info: object) => Cache };
  let fail = true, writes = 0;
  const cache = new Attributes({ createAttribute() {}, updateAttribute() { if (fail) throw new Error('device lost'); writes++; }, destroyAttribute() {} },
    { createAttribute() {}, destroyAttribute() {} });
  uploadOnChange(cache);
  const buffer = sharedBuffer(), a = viewsOf(buffer), b = viewsOf(buffer);
  cache.update(a[0], VERTEX);
  buffer.needsUpdate = true;
  assert.throws(() => cache.update(a[0], VERTEX), /device lost/, 'a view three knows');
  assert.throws(() => cache.update(b[0], VERTEX), /device lost/, 'a view on its first draw');
  assert.deepEqual([cache.get(a[0]).version, cache.get(b[0]).version], [0, 0], "three's records do not claim the version either");
  fail = false;
  cache.update(b[0], VERTEX); cache.update(a[0], VERTEX); cache.update(b[1], VERTEX);
  assert.equal(writes, 1);
});

test('destroying a view destroys the buffer its data is in: the next draw has it made again, and writes nothing', async () => {
  const { sent, registered, dropped, counted, pass, cache } = await uploadRig(true);
  const buffer = sharedBuffer(), [a, b] = viewsOf(buffer), other = sharedBuffer(), [o] = viewsOf(other);
  pass(a); pass(b); pass(o);
  cache.delete(b);
  assert.deepEqual(dropped, [], 'three still reads what it keeps for the buffer if another view is deleted');
  pass(a); pass(a); pass(o);
  assert.deepEqual([dropped, registered, counted.n, sent], [[buffer], [a, b, o, a], 3, []],
    'forgotten once and made again through a view three knows, which is not counted a second time; the other buffer is left alone');
  pass(b); pass(b);
  assert.deepEqual([dropped.length, registered, counted.n, sent], [1, [a, b, o, a, b], 4, []], 'the deleted view is registered again, as new');
  buffer.needsUpdate = true;
  pass(b); pass(a);
  assert.deepEqual(sent, [b], 'and from then on a change is one write');
  // A view three has no record of, deleted: nothing was destroyed for it, and nothing is made again.
  const [, , c] = viewsOf(buffer);
  assert.equal(cache.delete(c), null);
  pass(a); pass(c);
  assert.deepEqual([dropped.length, registered.length, sent.length], [1, 6, 1], 'only the new view is registered');
});

test('a deletion that throws after the buffer is gone still has it made again', async () => {
  const { sent, registered, dropped, counted, pass, cache } = await uploadRig(true);
  const buffer = sharedBuffer(), [a, b] = viewsOf(buffer);
  pass(a); pass(b);
  counted.fail = true;
  assert.throws(() => cache.delete(b), /info/, "three's statistics fail, after the backend destroyed the buffer");
  pass(a); pass(a);
  assert.deepEqual([dropped, registered, sent], [[buffer], [a, b, a], []]);
});

test('a cache with no backend to make a buffer has the destroyed one made again by registering the view anew', async () => {
  // Not three's cache: the least a cache is, which registers an attribute it has no version for and sends any other.
  const records = new WeakMap<object, { version?: number }>(), log: string[] = [];
  let fail = false;
  const cache: Cache = {
    get(attribute) { let record = records.get(attribute); if (!record) records.set(attribute, record = {}); return record; },
    update(attribute) {
      const record = cache.get(attribute);
      if (fail) throw new Error('out of memory');
      log.push(record.version === undefined ? 'register' : 'send');
      record.version = attribute.data!.version;
    },
    delete(attribute) { return records.delete(attribute) ? {} : null; },
  };
  uploadOnChange(cache);
  const buffer = sharedBuffer(), [a, b] = viewsOf(buffer);
  cache.update(a, VERTEX); cache.update(b, VERTEX);
  buffer.needsUpdate = true;
  cache.update(a, VERTEX);
  assert.deepEqual(log, ['register', 'register', 'send']);
  cache.delete(b);
  fail = true;
  assert.throws(() => cache.update(a, VERTEX), /out of memory/);
  assert.equal(cache.get(a).version, 1, 'the record is as it was, and the buffer is still owed');
  fail = false;
  cache.update(a, VERTEX); cache.update(a, VERTEX); cache.update(b, VERTEX);
  assert.deepEqual(log.slice(3), ['register', 'register'], 'the known view anew, which makes the buffer, then the deleted view; nothing is sent');
});

test('an attribute that is not dynamic is sent as three sends it: when its version moves', async () => {
  const { sent, registered, pass } = await uploadRig(true), a = stream(T.StaticDrawUsage);
  pass(a); pass(a);
  a.needsUpdate = true;
  pass(a); pass(a);
  assert.deepEqual([registered.length, sent], [1, [a]]);
  // Views of a buffer that is not dynamic too: three sends it for each view whose record is behind.
  const buffer = sharedBuffer().setUsage(T.StaticDrawUsage), views = viewsOf(buffer);
  for (const view of views) pass(view);
  buffer.needsUpdate = true;
  for (let i = 0; i < 2; i++) for (const view of views) pass(view);
  assert.deepEqual(sent, [a, ...views]);
});

// --- The same, with nothing of three stood in for but the device: three's node builder, geometries, attribute cache,
// WebGPU backend and its attribute utilities (r186), over a device whose buffers are plain memory. A buffer made
// mapped is filled as three fills it and queue.writeBuffer copies bytes, so what a draw would read is `floats`.
// An instanced mesh of 2,048 has matrices too large for a uniform buffer (65,536 B), and three then puts them in one
// interleaved buffer for the mesh and makes four views of it for each graph it builds.
// three's statistics and the listener its geometries put on a geometry are its own too: disposing the mesh's geometry
// deletes the geometry's attributes and every view the graphs made, as it does for a render object.
type Scripted = { bytes: ArrayBuffer; destroyed: boolean };
type Graph = { views: T.InterleavedBufferAttribute[]; draw(): void };
type Statistics = { render: { calls: number }; memory: { attributes: number; geometries: number } };
type GeometryCache = { updateAttribute(a: object, type: number): void; initGeometry(renderObject: object): void; _geometryDisposeListeners: Map<object, () => void> };
async function sharedRig(gated: boolean) {
  const common = 'three/src/renderers/common/';
  const { default: Attributes } = await import(common + 'Attributes.js') as { default: new (backend: object, info: object) => Cache & { has(attribute: object): boolean } };
  const { default: Geometries } = await import(common + 'Geometries.js') as { default: new (attributes: object, info: object) => GeometryCache };
  const { default: Info } = await import(common + 'Info.js') as { default: new () => Statistics };
  const scope = globalThis as { GPUBufferUsage?: object }, had = scope.GPUBufferUsage;
  scope.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, STORAGE: 128, INDIRECT: 256 };
  const shaders = createShaderBuilder(), backend = shaders.renderer.backend as unknown as { device: object; get(o: object): { buffer?: Scripted } };
  const writes: Scripted[] = [], created: Scripted[] = [], state = { refusals: 0 };
  Object.assign(backend.device, {
    createBuffer({ size }: { size: number }): object {
      if (state.refusals > 0) { state.refusals--; throw new Error('out of memory'); }
      const buffer = { bytes: new ArrayBuffer(size), destroyed: false, getMappedRange: () => buffer.bytes, unmap() {}, destroy() { buffer.destroyed = true; } };
      created.push(buffer);
      return buffer;
    },
    // A device rejects a write to a destroyed buffer. Here that throws, so no test passes over one.
    queue: { writeBuffer(buffer: Scripted, at: number, data: Float32Array, from = 0, count = data.length - from) {
      if (buffer.destroyed) throw new Error('write to a destroyed buffer');
      writes.push(buffer);
      new Uint8Array(buffer.bytes, at).set(new Uint8Array(data.buffer, data.byteOffset + from * data.BYTES_PER_ELEMENT, count * data.BYTES_PER_ELEMENT));
    } },
  });
  const info = new Info();
  const cache = new Attributes(backend, info), geometries = new Geometries(cache, info);
  if (gated) uploadOnChange(cache);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const mesh = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshBasicNodeMaterial(), 2048);
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  scene.add(mesh);
  // Every attribute a graph here draws, as a render object of the mesh would list them.
  const drawn = new Set<object>();
  geometries.initGeometry({ geometry: mesh.geometry, getAttributes: () => [...drawn] });
  const listener = geometries._geometryDisposeListeners.get(mesh.geometry)!;
  type Built = {
    scene: T.Scene; material: T.Material; camera: T.Camera; context: { material: T.Material }; build(): void;
    updateBeforeNodes: { eventType?: string; updateBefore(frame: object): void }[];
    getAttributesArray(): { name: string; node?: { attribute?: T.InterleavedBufferAttribute } }[];
  };
  /** A graph for the mesh with a material of its own: what a second pipeline on one mesh is. */
  function graph(): Graph {
    mesh.material = new T.MeshBasicNodeMaterial();
    const builder = new T.WGSLNodeBuilder(mesh, shaders.renderer) as unknown as Built;
    builder.scene = scene; builder.material = mesh.material; builder.camera = camera; builder.context.material = mesh.material;
    builder.build();
    const attributes = builder.getAttributesArray().map(a => a.node?.attribute ?? mesh.geometry.getAttribute(a.name));
    for (const attribute of attributes) drawn.add(attribute);
    // three carries the matrices' version and update ranges to their buffer before the frame (Instance.js).
    const before = builder.updateBeforeNodes.filter(node => node.eventType === 'beforeFrame');
    const views = attributes.filter((a): a is T.InterleavedBufferAttribute => (a as T.InterleavedBufferAttribute).isInterleavedBufferAttribute === true && a.array === mesh.instanceMatrix.array);
    return { views, draw() { for (const node of before) node.updateBefore({}); info.render.calls++; for (const a of attributes) geometries.updateAttribute(a, VERTEX); } };
  }
  /** Marks element 5 of the first matrix changed, as a writer here does. */
  function write(value: number) {
    mesh.instanceMatrix.array[5] = value;
    mesh.instanceMatrix.addUpdateRange(0, 16);
    mesh.instanceMatrix.needsUpdate = true;
  }
  const matrices = (buffer: Scripted) => buffer.bytes.byteLength === mesh.instanceMatrix.array.byteLength;
  /** The buffer three keeps for the matrices: undefined when it has none. */
  const held = (g: Graph) => backend.get(g.views[0].data).buffer;
  return {
    cache, graph, write, held, state,
    /** Element 5 as the GPU buffer of the matrices has it. */
    floats: (g: Graph) => new Float32Array(held(g)!.bytes)[5],
    /** Writes so far to a buffer of the matrices, and how many such buffers were made. */
    written: () => writes.filter(matrices).length,
    made: () => created.filter(matrices).length,
    /** three's books: attributes in its statistics, attributes its cache has a record of, geometries, and listeners. */
    books: () => [info.memory.attributes, [...drawn].filter(attribute => cache.has(attribute)).length, info.memory.geometries,
      geometries._geometryDisposeListeners.size + Number(mesh.geometry.hasEventListener('dispose', listener as never))],
    /** Disposes the mesh's geometry: three deletes its attributes and every view drawn with it. */
    tearDown() { mesh.geometry.dispose(); },
    dispose() { shaders.dispose(); if (!had) delete scope.GPUBufferUsage; },
  };
}

test('three r186 registers a new view of a buffer that exists without sending the buffer: a second graph draws old matrices once', async t => {
  const r = await sharedRig(false);
  t.after(r.dispose);
  const a = r.graph();
  a.draw();
  r.write(22);
  const b = r.graph();
  assert.deepEqual([b.views.length, b.views[0] !== a.views[0], b.views[0].data === a.views[0].data], [4, true, true], 'new views of the same buffer');
  b.draw();
  // If this ever reads 22, three sends on registration and the gate's second update for a new view can go.
  assert.deepEqual([r.floats(b), r.written()], [1, 0], 'its first draw');
  b.draw();
  assert.equal(r.floats(b), 22, 'three alone recovers on the next draw, by sending every dynamic buffer on every draw');
});

test('a second graph on a mesh whose matrices changed draws the new matrices on its first draw, and one write serves both graphs', async t => {
  const r = await sharedRig(true);
  t.after(r.dispose);
  const a = r.graph();
  a.draw(); a.draw();
  assert.deepEqual([a.views.length, r.floats(a), r.written()], [4, 1, 0], 'made mapped, holding the identity, and never written');
  r.write(22);
  // Before A is drawn again a second graph is built on the mesh: new views of the buffer A's views are in.
  const b = r.graph();
  assert.deepEqual([b.views.length, b.views[0] !== a.views[0], b.views[0].data === a.views[0].data], [4, true, true], 'new views of the same buffer');
  b.draw();
  assert.deepEqual([r.floats(b), r.written()], [22, 1], 'its first draw');
  for (let i = 0; i < 16; i++) b.draw();
  a.draw(); b.draw(); a.draw();
  assert.deepEqual([r.floats(b), r.written()], [22, 1], 'nothing changed: neither graph writes again');
  r.write(33);
  a.draw();
  assert.deepEqual([r.floats(a), r.written()], [33, 2], 'the next change, by the graph drawn first');
  for (let i = 0; i < 4; i++) { b.draw(); a.draw(); }
  assert.equal(r.written(), 2, 'and not again by the other');
  r.write(44);
  b.draw(); a.draw(); b.draw();
  assert.deepEqual([r.floats(a), r.written()], [44, 3]);
  // A third graph with nothing owed is registered and writes nothing.
  const c = r.graph();
  c.draw(); c.draw();
  assert.deepEqual([c.views[0].data === a.views[0].data, r.written()], [true, 3]);
  assert.equal(r.made(), 1, 'one buffer throughout');
});

// Deleting a view destroys the buffer under every view of its data, and three r186 keeps the destroyed buffer: left to
// itself it makes none for a later view, and the gate's own send would go to the dead one. Three graphs are drawn on
// matrices that hold 44, views are deleted, and whichever view is drawn next must find a new buffer holding 44, made
// mapped and so without a write.
async function destroyedRig(t: { after(fn: () => void): void }) {
  const r = await sharedRig(true);
  t.after(r.dispose);
  const a = r.graph(), b = r.graph(), c = r.graph();
  for (const g of [a, b, c]) g.draw();
  r.write(44);
  for (const g of [a, b, c]) g.draw();
  const dead = r.held(a)!;
  assert.deepEqual([r.floats(a), r.written(), r.made(), dead.destroyed], [44, 1, 1, false]);
  /** After the first draw since the deletion: a new buffer, the bytes of now, no write; then steady, then one change. */
  function remade(graphs: Graph[], value = 44, buffers = 2) {
    const [first] = graphs, live = r.held(first)!;
    assert.deepEqual([live !== dead, live.destroyed, dead.destroyed, r.floats(first), r.written(), r.made()], [true, false, true, value, 1, buffers], 'the first draw after the deletion');
    assert.deepEqual([first.views[0].data.updateRanges.length, r.cache.get(first.views[0]).version], [0, first.views[0].data.version],
      "what was waiting to be sent is in the new buffer, and three's record of the view says so");
    for (let i = 0; i < 16; i++) for (const g of graphs) g.draw();
    assert.deepEqual([r.held(first) === live, r.written(), r.made()], [true, 1, buffers], '16 passes of every graph with nothing changed');
    r.write(55);
    for (const g of graphs) g.draw();
    assert.deepEqual([r.floats(first), r.written(), r.made()], [55, 2, buffers], 'the next change is one write');
  }
  return { r, a, b, c, dead, remade };
}

test('after a view is deleted, a view three still knows has the buffer made again on its next draw', async t => {
  const { r, a, b, c, dead, remade } = await destroyedRig(t);
  assert.notEqual(r.cache.delete(c.views[0]), null);
  assert.deepEqual([dead.destroyed, r.held(a) === dead], [true, true], 'three destroyed the shared buffer and still keeps it');
  a.draw();
  const f = r.graph();
  remade([a, b, c, f]);
});

test('after a view is deleted, a graph built afterwards has the buffer made again by its first draw', async t => {
  const { r, a, b, c, remade } = await destroyedRig(t);
  r.cache.delete(c.views[0]);
  const f = r.graph();
  f.draw();
  remade([f, a, b, c]);
});

test('after a view is deleted, the deleted view itself has the buffer made again when it is drawn', async t => {
  const { r, a, b, c, remade } = await destroyedRig(t);
  r.cache.delete(c.views[0]);
  // The deleted view is the first of the graph's matrix views to come up.
  c.draw();
  const f = r.graph();
  remade([c, a, b, f]);
});

test('views deleted one after another before any draw leave one buffer to make again', async t => {
  const { r, a, b, c, dead, remade } = await destroyedRig(t);
  // Each real deletion reads the buffer three keeps for the data, so it is not dropped at a deletion.
  for (const view of [c.views[0], c.views[1], b.views[3], ...a.views]) assert.notEqual(r.cache.delete(view), null);
  assert.equal(r.cache.delete(c.views[0]), null, 'already deleted');
  assert.equal(r.held(a), dead);
  // A has no view left that three knows, B has three.
  a.draw(); b.draw();
  const f = r.graph();
  remade([a, b, c, f]);
});

for (const first of ['a view three knows', 'a new graph'] as const) test(`a buffer that cannot be made again at the first draw after a deletion (${first}) is made at the next, and the dead one is never written`, async t => {
  const { r, a, b, c, dead, remade } = await destroyedRig(t);
  r.cache.delete(c.views[0]);
  // A change that was not drawn yet: its range waits on the buffer until the buffer exists.
  r.write(50);
  const g = first === 'a new graph' ? r.graph() : a;
  r.state.refusals = 1;
  assert.throws(() => g.draw(), /out of memory/);
  assert.deepEqual([r.held(a), r.written(), r.made(), r.cache.get(a.views[0]).version, r.cache.get(g.views[0]).version, a.views[0].data.updateRanges.length],
    [undefined, 1, 1, 1, first === 'a new graph' ? undefined : 1, 1], 'no buffer, no write, and the records and the range as they were');
  assert.throws(() => { r.state.refusals = 1; b.draw(); }, /out of memory/, 'another view meets the same refusal');
  g.draw();
  assert.equal(dead.destroyed, true);
  remade(g === a ? [a, b, c, r.graph()] : [g, a, b, c], 50);
});

// A buffer that could not be made again leaves three with none for the data. A teardown may come before any draw
// retries (the scene leaves WebGPU when a frame throws), and three r186 reads that buffer to destroy it for every
// view it deletes: left alone it throws there, with the view's record gone and its statistics, the remaining views
// and the geometry's listener all left behind.
for (const first of ['a view three knows', 'a new graph'] as const) test(`a geometry disposed after a buffer could not be made again (${first}) is disposed whole: nothing throws and three's books close`, async t => {
  const { r, a, c, dead } = await destroyedRig(t);
  assert.deepEqual(r.books(), [14, 14, 1, 2], 'the position, the normal and twelve views; one geometry; its listener, which three keeps in two places');
  r.cache.delete(c.views[0]);
  r.write(50);
  const g = first === 'a new graph' ? r.graph() : a;
  r.state.refusals = 1;
  assert.throws(() => g.draw(), /out of memory/);
  assert.equal(r.held(a), undefined, 'three keeps no buffer for the matrices');
  r.tearDown();
  assert.deepEqual([r.books(), r.written(), r.made(), dead.destroyed], [[0, 0, 0, 0], 1, 1, true]);
});

test('a view deleted after a buffer could not be made again is deleted cleanly, and a view that is left still has the buffer made', async t => {
  const { r, a, b, c, remade } = await destroyedRig(t);
  r.cache.delete(c.views[0]);
  r.write(50);
  r.state.refusals = 1;
  assert.throws(() => a.draw(), /out of memory/);
  const before = r.books();
  assert.notEqual(r.cache.delete(b.views[0]), null, 'three had a record of it, and deletes it without a buffer to destroy');
  assert.deepEqual([r.books(), r.held(a), a.views[0].data.updateRanges.length, r.cache.get(a.views[0]).version],
    [[before[0] - 1, before[1] - 1, 1, 2], undefined, 1, 1], 'one attribute fewer in the books; the change still waits on a buffer');
  a.draw();
  remade([a, b, c, r.graph()], 50);
  r.tearDown();
  assert.deepEqual(r.books(), [0, 0, 0, 0]);
});

test('the backend is left to destroy every buffer but the one it does not have: its own errors pass, on its own receiver', async () => {
  const path = 'three/src/renderers/common/Attributes.js';
  const { default: Attributes } = await import(path) as { default: new (backend: object, info: object) => Cache };
  const kept = new WeakMap<object, { buffer?: object }>(), log: string[] = [];
  let refuse = false;
  const name = (o: object) => (o as { name: string }).name;
  const backend = {
    get(o: object) { let entry = kept.get(o); if (!entry) kept.set(o, entry = {}); return entry; },
    delete(o: object) { log.push(`drop ${name(o)}`); kept.delete(o); },
    createAttribute(a: { data?: object }) { if (refuse) throw new Error('out of memory'); backend.get(a.data ?? a).buffer ??= {}; },
    updateAttribute() {},
    // As three: the buffer of the data is read and destroyed, with no check that there is one.
    destroyAttribute(this: object, a: { data?: object }) {
      assert.equal(this, backend, 'called on the backend');
      const { buffer } = backend.get(a.data ?? a) as { buffer: object };
      log.push(`destroy ${name(a.data ?? a)} ${Object.keys(buffer).length}`);
      backend.delete(a);
    },
  };
  const cache = new Attributes(backend, { createAttribute() {}, destroyAttribute() {} });
  uploadOnChange(cache);
  const named = <A extends object>(o: A, as: string) => Object.assign(o, { name: as });
  const buffer = named(sharedBuffer(), 'buffer'), [a, b, c] = viewsOf(buffer).map((view, i) => named(view, 'abc'[i]));
  const fixed = named(sharedBuffer().setUsage(T.StaticDrawUsage), 'fixed'), [s] = viewsOf(fixed).map(view => named(view, 's'));
  for (const view of [a, b, c]) cache.update(view, VERTEX);
  cache.delete(c);
  refuse = true;
  assert.throws(() => cache.update(a, VERTEX), /out of memory/);
  assert.throws(() => cache.update(s, VERTEX), /out of memory/);
  assert.deepEqual(log, ['destroy buffer 0', 'drop c', 'drop buffer']);
  // The marked data with no buffer: only what is kept for the view is dropped.
  cache.delete(b);
  assert.deepEqual(log.slice(3), ['drop b']);
  // Data the gate does not follow, with no buffer either: three's own failure is three's to report.
  assert.throws(() => cache.delete(s), TypeError);
  refuse = false;
  cache.update(a, VERTEX);
  cache.delete(a);
  assert.deepEqual(log.slice(4), ['drop buffer', 'destroy buffer 0', 'drop a'], 'made again, and then destroyed by the backend as any buffer is');
});

test('deleting a view three never saw destroys nothing: the buffer stays, and nothing is written or made', async t => {
  const { r, a, b, c, dead } = await destroyedRig(t);
  const g = r.graph();
  assert.equal(r.cache.delete(g.views[0]), null);
  for (let i = 0; i < 4; i++) for (const graph of [a, b, c, g]) graph.draw();
  assert.deepEqual([r.held(a) === dead, dead.destroyed, r.floats(a), r.written(), r.made()], [true, false, 44, 1, 1]);
  r.write(55);
  for (const graph of [g, a, b, c]) graph.draw();
  assert.deepEqual([r.floats(a), r.written(), r.made()], [55, 2, 1]);
});

// --- The camera's intent, as the scene runs it each frame (scene-webgpu.ts, update): steerSwap with the scene's own
// rule for where a window belongs (scene-state.ts), one slice of the swap, and the commit.

function cameraRig(opts: { bytes?: number; cap?: number } = {}) {
  const log: string[] = [], warms: { win: Win; resolve(): void }[] = [], committed: string[] = [];
  const ledger = opts.cap ? createGpuLedger(opts.cap) : null;
  const state = { shown: [0, 0] as [number, number], vacant: false, smooth: false, quality: 'high' as 'low' | 'medium' | 'high' };
  const handed: Win[] = [];
  function* build(x: number, z: number): Generator<void, Win, void> { log.push(`build ${x},${z} ${bindingTier(state.smooth, state.quality)}`); yield; return { id: `${x},${z}` }; }
  // The stand-in binds a window to the quality of the moment (env-bridge-stub.ts, bind).
  function* mount(win: Win): Generator<void, void, void> { win.quality = state.quality; yield; }
  const swap = createFieldSwap<Win>(build, mount, win => new Promise<void>(resolve => { warms.push({ win, resolve }); }), ledger, {
    bytes: () => opts.bytes ?? 0, discard: win => { log.push(`discard ${win.id}`); }, vacate: () => { log.push('vacate'); state.vacant = true; } });
  swap.adopt({ id: '0,0' });
  const wants: NextOrigin = (origin, x, z, out) => nextWindowOrigin(origin, x, z, 4000, out);
  /** One frame with the focus at (x, z). */
  function frame(x: number, z: number) {
    steerSwap(swap, state.shown, state.vacant, x, z, wants, bindingTier(state.smooth, state.quality));
    if (state.vacant) assert.equal(swap.pending, true, 'with nothing on screen a window is always on its way');
    const win = swap.step(2);
    if (!win) return;
    committed.push(win.id); handed.push(win);
    state.shown = win.id.split(',').map(Number) as [number, number];
    state.vacant = false;
  }
  /** Frames at (x, z) until `n` warm-ups have started. */
  const until = (n: number, x: number, z: number) => { for (let i = 0; warms.length < n; i++) { assert.equal(i < 50, true, 'the swap reached its warm-up'); frame(x, z); } };
  const builds = () => log.filter(l => l.startsWith('build'));
  return { swap, log, warms, committed, handed, ledger, state, frame, until, builds };
}

test('a focus that returns to the window on screen cancels the window it had left for: A, B, back to A', async () => {
  const r = cameraRig();
  r.frame(10, 0);
  assert.equal(r.swap.pending, false, 'at home in A: nothing is prepared');
  r.until(1, 100, 0);
  assert.deepEqual(r.swap.target, [96, 0], 'B, where the focus went');
  // Back in A while B compiles.
  r.frame(0, 0);
  assert.deepEqual([r.swap.pending, r.swap.target], [false, null], 'B is cancelled');
  r.warms[0].resolve();
  await tick();
  for (let i = 0; i < 5; i++) r.frame(0, 0);
  assert.deepEqual(r.committed, [], 'B is never handed over');
  assert.deepEqual(r.log, ['build 96,0 high', 'discard 96,0'], 'and A is not asked for again: it never left');
  // Even a window that is ready is not handed over once the focus is back.
  r.until(2, 100, 0);
  r.warms[1].resolve();
  await tick();
  r.frame(0, 0);
  assert.deepEqual(r.committed, []);
  assert.deepEqual(r.log.slice(2), ['build 96,0 high', 'discard 96,0']);
  // A focus that stays away gets its window, and is then at home in it.
  r.until(3, 100, 0);
  r.warms[2].resolve();
  await tick();
  r.frame(100, 0);
  assert.deepEqual([r.committed, r.state.shown], [['96,0'], [96, 0]]);
  r.frame(100, 0);
  assert.equal(r.swap.pending, false);
});

test('with the window gone to make room, the swap still follows the camera: vacated A, B, then C', async () => {
  const r = cameraRig({ bytes: 600, cap: 1000 }), ledger = r.ledger!;
  ledger.submit(1);
  for (let i = 0; !r.state.vacant; i++) { assert.equal(i < 20, true, 'A leaves: the two do not fit'); r.frame(100, 0); }
  assert.deepEqual(r.swap.target, [96, 0]);
  // The focus wanders but is at home in B: B stays the one on its way.
  r.frame(110, 0); r.frame(90, 0);
  assert.deepEqual(r.builds(), ['build 96,0 high']);
  // It goes on to C. Nothing is on screen, and nothing is drawn: the swap is redirected all the same.
  r.frame(300, 0);
  assert.deepEqual(r.swap.target, [304, 0]);
  assert.equal(r.log.includes('discard 96,0'), true, 'B goes');
  ledger.retire(1);
  r.until(1, 300, 0);
  assert.equal(r.warms[0].win.id, '304,0');
  r.warms[0].resolve();
  await tick();
  r.frame(300, 0);
  assert.deepEqual([r.committed, r.state.vacant, r.swap.vacates], [['304,0'], false, 1]);
  assert.equal(ledger.used(), 600);

  // Again, redirected while the window on its way compiles: D keeps its row until its compile settles, E waits for
  // the room, and the scene is never without a window coming.
  ledger.submit(2);
  for (let i = 0; !r.state.vacant; i++) { assert.equal(i < 20, true, 'C leaves'); r.frame(600, 0); }
  ledger.retire(2);
  r.until(2, 600, 0);
  assert.equal(r.warms[1].win.id, '608,0');
  r.frame(900, 0);
  assert.deepEqual([r.swap.target, r.swap.draining], [[896, 0], true]);
  for (let i = 0; i < 5; i++) r.frame(900, 0);
  assert.deepEqual([r.swap.held, ledger.used()], [true, 600], 'E waits: D is still counted');
  r.warms[1].resolve();
  await tick();
  r.until(3, 900, 0);
  r.warms[2].resolve();
  await tick();
  r.frame(900, 0);
  assert.deepEqual(r.committed, ['304,0', '896,0']);
  assert.equal(r.log.filter(l => l === 'discard 608,0').length, 1);
  assert.equal(ledger.used() <= 1000, true, 'the cap is never passed');
});

test('with the window gone, a focus that comes home has its window built again, and a tier change starts the swap over', async () => {
  const r = cameraRig({ bytes: 600, cap: 1000 }), ledger = r.ledger!;
  ledger.submit(1);
  for (let i = 0; !r.state.vacant; i++) { assert.equal(i < 20, true, 'A leaves'); r.frame(100, 0); }
  ledger.retire(1);
  // Back where A was: A is no longer on the GPU, so it is the window to build.
  r.frame(0, 0);
  assert.deepEqual(r.swap.target, [0, 0]);
  // The tier changes while it is prepared: a window bound for the old tier is not handed over.
  r.until(1, 0, 0);
  r.state.smooth = true;
  r.frame(0, 0);
  assert.deepEqual(r.builds(), ['build 96,0 high', 'build 0,0 high', 'build 0,0 smooth high']);
  r.warms[0].resolve();
  await tick();
  r.frame(0, 0);
  assert.deepEqual(r.committed, [], 'the one bound for High is disposed, not shown');
  r.until(2, 0, 0);
  r.warms[1].resolve();
  await tick();
  r.frame(0, 0);
  assert.deepEqual([r.committed, r.state.vacant], [['0,0'], false]);
  assert.equal(r.log.filter(l => l === 'discard 0,0').length, 1);
});

// Fix B of the R3 audit. Under Smooth the picture's size does not follow the quality, so nothing else restarts a swap
// when the quality changes: the key has to.
for (const vacated of [false, true]) test(`under Smooth, a quality that changes while a window compiles starts it over${vacated ? ', with the window gone too' : ''}: Medium is handed over, not High`, async () => {
  const r = vacated ? cameraRig({ bytes: 600, cap: 1000 }) : cameraRig();
  r.state.smooth = true;
  if (vacated) {
    r.ledger!.submit(1);
    for (let i = 0; !r.state.vacant; i++) { assert.equal(i < 20, true, 'A leaves'); r.frame(100, 0); }
    r.ledger!.retire(1);
  }
  r.until(1, 100, 0);
  assert.equal(r.warms[0].win.quality, 'high', 'B is bound for High and compiling');
  r.state.quality = 'medium';
  r.frame(100, 0);
  assert.deepEqual(r.builds(), ['build 96,0 smooth high', 'build 96,0 smooth medium']);
  r.warms[0].resolve();
  await tick();
  r.frame(100, 0);
  assert.deepEqual(r.handed, [], 'the window bound for High is not handed over');
  r.until(2, 100, 0);
  r.warms[1].resolve();
  await tick();
  r.frame(100, 0);
  assert.deepEqual([r.handed, r.state.vacant], [[{ id: '96,0', quality: 'medium' }], false]);
  assert.equal(r.log.filter(l => l === 'discard 96,0').length, 1, 'and the High one is disposed, once');
});

test('the swap is keyed by the Smooth switch and the quality together, with one string per pair', () => {
  const keys = [false, true].flatMap(smooth => (['low', 'medium', 'high'] as const).map(quality => bindingTier(smooth, quality)));
  assert.deepEqual(keys, ['low', 'medium', 'high', 'smooth low', 'smooth medium', 'smooth high']);
});

// --- The scene's targets while a window compiles (scene-webgpu.ts, applySize). Fix A of the R3 audit: three goes on
// compiling a warm-up against the scene targets after its own waits, and RenderTarget.setSize disposes the
// attachments. With room under the cap nothing used to stop a tier change or a resize from doing that mid-compile.

/**
 * applySize as the scene orders it (the swap is settled before anything is sized), over the scene's own sizes and a
 * render target of three's. `seen.disposals` counts the times its attachments were thrown away.
 */
async function sizeRig() {
  const { GPU_INTERNAL_RATIO, GPU_SMOOTH_RATIO } = await import('../src/render/webgpu/scene-webgpu');
  const r = warmRig(), target = new T.RenderTarget(1, 1, { count: 2, type: T.HalfFloatType });
  const seen = { disposals: 0 }, applied: string[] = [];
  target.addEventListener('dispose', () => { seen.disposals++; });
  const asked = { css: 1440, smooth: false, quality: 'high' as 'low' | 'medium' | 'high' };
  let dirty = true;
  function applySize() {
    if (!settleSwap(r.swap)) return false;
    const sizes = outputSizes(asked.css, 900, 2, asked.smooth ? GPU_SMOOTH_RATIO : GPU_INTERNAL_RATIO[asked.quality]);
    target.setSize(sizes.internalW, sizes.internalH);
    applied.push(`${bindingTier(asked.smooth, asked.quality)} ${sizes.internalW}x${sizes.internalH}`);
    dirty = false;
    return true;
  }
  /** A frame of the scene: the sizes first, and nothing else while they wait. Then the camera's swap, towards B. */
  const frame = () => { if (dirty && !applySize()) return; r.swap.request(100, 0, bindingTier(asked.smooth, asked.quality)); r.swap.step(2); };
  const ask = (change: Partial<typeof asked>) => { Object.assign(asked, change); dirty = true; };
  /** Frames until `n` compiles are waiting. */
  const until = (n: number) => { for (let i = 0; r.gates.length < n; i++) { assert.equal(i < 50, true, 'the swap reached its warm-up'); frame(); } };
  return { ...r, target, seen, applied, frame, ask, until };
}

for (const [name, first, change, was, now] of [
  ['High to Medium', {}, { quality: 'medium' }, 'high 1920x1200', 'medium 1560x1080'],
  ['Smooth to High', { smooth: true }, { smooth: false }, 'smooth high 1440x900', 'high 1733x1200'],
  ['a resize within High, 1440 to 1380 wide', {}, { css: 1380 }, 'high 1920x1200', 'high 1733x1200'],
] as const) test(`a window compiling when the picture changes (${name}) keeps the targets it is compiled against until it settles`, async () => {
  const r = await sizeRig();
  r.ask(first);
  r.until(1);
  const sized = r.seen.disposals;
  assert.deepEqual([r.applied, r.ledger.used(), r.ledger.capBytes], [[was], 200, 1000], 'B compiles its first root with room to spare under the cap');
  r.ask(change);
  for (let i = 0; i < 3; i++) r.frame();
  assert.deepEqual([r.swap.pending, r.swap.draining], [false, true], 'B is cancelled and still compiling');
  assert.deepEqual([r.seen.disposals - sized, r.applied, `${r.target.width}x${r.target.height}`], [0, [was], was.split(' ').pop()], 'no attachment is disposed, and the tier and the sizes are as they were');
  assert.deepEqual([r.discarded, r.gates.length], [[], 1], 'B is whole, and nothing else has started');
  // What is asked changes again during the wait: what is applied in the end is what is asked then.
  r.ask({ css: 1300 });
  r.frame();
  assert.equal(r.seen.disposals - sized, 0);
  r.gates[0].resolve();
  await tick();
  assert.deepEqual([r.of('100,0'), r.discarded, r.seen.disposals - sized], [B_TERRAIN_ONLY, ['100,0'], 0], 'B was whole to the end of its compile, and is disposed before anything is sized');
  r.frame();
  assert.deepEqual([r.applied, r.seen.disposals - sized], [[was, now], 1]);
  // And B is prepared again, for the new picture.
  r.until(2);
  assert.equal(r.gates[1].win.id, '100,0');
});

test('the scene settles the swap before it sizes anything, sizes nothing anywhere else, and keys the swap by what binds a window', () => {
  // The scene itself needs a GPU. This holds its wiring to the rig above.
  const source = readFileSync(new URL('../src/render/webgpu/scene-webgpu.ts', import.meta.url), 'utf8');
  const from = source.indexOf('function applySize(): boolean {'), to = source.indexOf('const observer = new ResizeObserver(resize);');
  assert.equal(from > 0 && to > from, true, 'applySize is where it was');
  const statements = source.slice(from, to).split('\n').slice(1).map(line => line.trim()).filter(line => line !== '' && !line.startsWith('//'));
  assert.equal(statements[0], 'if (!settleSwap(swap)) return false;');
  // And the swap is keyed by what its binding reads.
  assert.match(source, /yield\* stub\.bind\(win, quality, /);
  assert.match(source, /steerSwap\(swap!, win\.origin, windowOff, rig\.target\.x, rig\.target\.z, wantsOrigin, bindingTier\(smooth, quality\)\);/);
  // The cap, the environment's tier, the scene slot, the post chain's targets and the canvas.
  for (const call of ['ledger.setCap(', '.setTier(smooth)', 'setTier?.(smooth)', 'sceneRT.setSize(', 'post!.resize(', 'renderer!.setSize(', ' vacateTargets();']) {
    const at: number[] = [];
    for (let i = source.indexOf(call); i >= 0; i = source.indexOf(call, i + 1)) at.push(i);
    assert.equal(at.length > 0 && at.every(i => i > from && i < to), true, `${call} is called in applySize only`);
  }
});

// --- A committed window's hidden frames and the cut they owe (createArrival).

test('from the last hidden fence until a shown frame has gone out, the cut stays owed and no batch or burst may replay', async () => {
  type Thing = { layers: { mask: number } };
  const things: Thing[] = Array.from({ length: 31 }, (_, i) => ({ layers: { mask: i === 30 ? 2 : 1 } }));
  const arrival = createArrival<Thing>(5), drawn = () => things.filter(o => o.layers.mask !== 0).length;
  // An ordinary frame owes its own cut only until it is out.
  arrival.frame(true, false);
  assert.deepEqual([arrival.cut, arrival.reset, arrival.settled], [true, true, false]);
  arrival.shown();
  arrival.frame(false, false);
  assert.deepEqual([arrival.cut, arrival.reset], [false, false]);
  arrival.shown();
  assert.equal(arrival.settled, true);

  // A window is committed: five frames that are not shown, each waiting for the GPU to finish the one before.
  arrival.start(things, () => 1);
  assert.equal(drawn(), 0);
  const shares: number[] = [];
  for (let i = 0; i < 5; i++) {
    assert.equal(arrival.hidden, true, `frame ${i + 1} is not shown`);
    // The commit cuts, and the history's key changes with the window, on the first of them.
    arrival.frame(i === 0, i === 0);
    assert.deepEqual([arrival.cut, arrival.reset], [false, i === 0], 'a frame that is not shown cuts nothing');
    arrival.reveal();
    shares.push(drawn());
    let finish!: () => void;
    arrival.revealed(3 + i, new Promise<void>(resolve => { finish = resolve; }));
    assert.deepEqual([arrival.busy, arrival.settled], [true, false]);
    finish();
    await tick();
    assert.equal(arrival.busy, false);
  }
  assert.deepEqual(shares, [0, 8, 16, 24, 31], 'none of the window, then a quarter more each frame');
  assert.equal(things[30].layers.mask, 2, 'every object is back on its own layers');
  assert.deepEqual(arrival.stats, { frames: 5, longestMs: 7 });

  // Right after the last hidden fence: nothing is arriving, the cut is owed. The scene's batchMean and burst both
  // return at `!arrival.settled`, so neither may run, and asking changes nothing.
  assert.deepEqual([arrival.hidden, arrival.owed, arrival.settled], [false, true, false]);
  assert.deepEqual([arrival.hidden, arrival.owed, arrival.settled], [false, true, false], 'still owed');
  // A shown frame whose post chain did not go out leaves it owed, and the next one cuts again.
  arrival.frame(false, false);
  assert.deepEqual([arrival.cut, arrival.reset, arrival.settled], [true, true, false]);
  arrival.frame(false, false);
  assert.deepEqual([arrival.cut, arrival.reset, arrival.settled], [true, true, false]);
  // One shown frame through the post chain: replay may go on, and the frame after does not cut.
  arrival.shown();
  assert.deepEqual([arrival.owed, arrival.settled], [false, true]);
  arrival.frame(false, false);
  assert.deepEqual([arrival.cut, arrival.reset], [false, false]);

  // A window that leaves while it arrives gets its objects back at once; what was owed stays owed.
  arrival.shown();
  arrival.start(things, () => 1);
  arrival.frame(true, true);
  arrival.reveal();
  arrival.cancel();
  assert.deepEqual([drawn(), arrival.hidden, arrival.settled], [31, false, false]);
});

test('the scene replays only a settled arrival, and marks it shown only when the post chain went out', () => {
  // The scene itself needs a GPU. This holds its wiring to the unit above: both replay entries refuse on the same
  // state, and nothing but a presented frame clears it.
  const source = readFileSync(new URL('../src/render/webgpu/scene-webgpu.ts', import.meta.url), 'utf8');
  const guard = (name: string) => source.slice(source.indexOf(`async function ${name}(`)).split('\n')[1];
  for (const name of ['batchMean', 'burst']) assert.match(guard(name), /^\s*if \(.*\|\| !arrival\.settled \|\|.*\) return (null|false);$/, name);
  assert.deepEqual(source.match(/arrival\.shown\(\)/g), ['arrival.shown()'], 'one place clears what is owed');
  assert.match(source, /if \(present\(reset, PACED, !hidden, !hidden\)\) arrival\.shown\(\);/);
});

// --- Temporal resolve and post chain: the parts that need no device.

test('RGB9E5 words keep nine bits of the largest channel, clamp at the top and never go negative', () => {
  const out = [0, 0, 0];
  for (const [r, g, b] of [[1, 1, 1], [0.18, 0.18, 0.18], [6.1e-5, 3.05e-5, 1.5e-5], [1000, 0.5, 0.25], [0.7, 1.9, 0.2], [2 ** -16, 0, 0]]) {
    unpackRGB9E5(packRGB9E5(r, g, b), out);
    const step = 2 ** Math.floor(Math.log2(Math.max(r, g, b))) / 256;
    for (const [i, v] of [r, g, b].entries()) assert.ok(Math.abs(out[i] - v) <= step / 2 + 1e-12, `${[r, g, b]} channel ${i}: ${out[i]}`);
  }
  // Powers of two and their small multiples are exact.
  assert.deepEqual(unpackRGB9E5(packRGB9E5(2, 0.5, 0.25)), [2, 0.5, 0.25]);
  assert.deepEqual(unpackRGB9E5(packRGB9E5(-1, Number.NaN, 0)), [0, 0, 0]);
  assert.deepEqual(unpackRGB9E5(packRGB9E5(1e9, 1e9, 1e9)), [RGB9E5_MAX, RGB9E5_MAX, RGB9E5_MAX]);
  // A mantissa that rounds up to 512 moves to the next exponent instead of spilling into the next channel.
  assert.deepEqual(unpackRGB9E5(packRGB9E5(511.9 / 512, 0, 0)), [1, 0, 0]);
  assert.equal(packRGB9E5(0, 0, 0) & 0x7ffffff, 0);
});

test('history and previous-depth bytes: the contract totals at 2880 wide, and no padded rows at any width', () => {
  assert.equal(historyBytes(2880, 1800), 41_472_000);
  // Two tight buffers of one word per pixel: an uneven width is not rounded up to 64 pixels.
  assert.equal(historyBytes(2874, 1799), 41_362_608);
  assert.equal(historyBytes(1, 1), 8);
  assert.equal(previousZBytes(1920, 1200), 4_608_000);
  assert.equal(previousZBytes(1440, 900), 2_592_000);
  assert.equal(previousZBytes(1921, 3), 961 * 3 * 4);
  assert.equal(targetBytes(1920, 1200, 2880, 1800).total, 92_160_000);
  assert.equal(targetBytes(1440, 900, 2880, 1800).total, 69_984_000);
});

test('the post chain reserves the rows the memory table lists', () => {
  const high = postRows('rgb9e5', 1920, 1200, 2880, 1800, true), core = coreRows(1920, 1200, 2880, 1800, false);
  assert.deepEqual(high, { history: core.history, 'previous-z': core.previousZ, bloom: core.bloom });
  assert.equal(high.bloom, 1_534_800);
  const smooth = postRows('rgb9e5', 1440, 900, 2880, 1800, false), smoothCore = coreRows(1440, 900, 2880, 1800, true);
  assert.deepEqual(smooth, { history: smoothCore.history, 'previous-z': smoothCore.previousZ, bloom: 0 });
  // The measured variant costs the same bytes; the reference costs twice the history and is never shipped.
  assert.equal(postRows('rg11b10', 1920, 1200, 2880, 1800, true).history, high.history);
  assert.equal(postRows('fp16', 1920, 1200, 2880, 1800, true).history, high.history * 2);
  // At an uneven size too, the reference and the ledger's table are the bytes the chain reserves and creates.
  const uneven = postRows('rgb9e5', 1917, 1199, 2874, 1799, true), unevenCore = coreRows(1917, 1199, 2874, 1799, false);
  assert.deepEqual(uneven, { history: unevenCore.history, 'previous-z': unevenCore.previousZ, bloom: unevenCore.bloom });
  assert.deepEqual([uneven.history, uneven['previous-z'], uneven.bloom], [41_362_608, 4_599_364, 1_528_568]);
  assert.equal(targetBytes(1917, 1199, 2874, 1799).history, uneven.history);
  assert.equal(POST_FIXED_ROWS.metering, core.metering);
  assert.equal(METER_BYTES, 272);
  assert.deepEqual(bloomSizes(1920, 1200), [[480, 300], [240, 150], [120, 75], [60, 38], [30, 19]]);
  assert.equal(bloomSizes(1920, 1200).length, BLOOM_LEVELS);
  assert.equal(bloomSizes(1920, 1200).reduce((sum, [w, h]) => sum + w * h * 8, 0), high.bloom);
});

test('a post chain that cannot be set up gives back every row and destroys what it made', async () => {
  // A device as far as the chain's setup goes. Its creators live on the prototype, as GPUDevice's do, so the tap
  // counts what is made.
  function rig(cap: number, failPipelines = false) {
    type Made = { destroyed: number; destroy(): void; createView(): object };
    const made: Made[] = [];
    const resource = () => { const r: Made = { destroyed: 0, destroy() { r.destroyed++; }, createView: () => ({}) }; made.push(r); return r; };
    const pipeline = () => ({ getBindGroupLayout: () => ({}) });
    class Device {
      features = new Set<string>();
      queue = { writeBuffer() {}, submit() {} };
      createTexture(_: GPUTextureDescriptor) { return resource(); }
      createBuffer(_: GPUBufferDescriptor) { return resource(); }
      createSampler() { return {}; }
      createShaderModule() { return {}; }
      createBindGroup() { return {}; }
      createComputePipelineAsync() { return failPipelines ? Promise.reject(new Error('pipeline refused')) : Promise.resolve(pipeline()); }
      createRenderPipelineAsync() { return Promise.resolve(pipeline()); }
    }
    const device = new Device() as unknown as GPUDevice, ledger = createGpuLedger(cap);
    tapDevice(device, ledger);
    return { device, ledger, made, create: () => createPost(device, ledger, null, { format: 'bgra8unorm', kind: 'rgb9e5' }) };
  }
  assert.deepEqual(POST_FIXED_ROWS, { metering: 272, 'post-uniforms': 224, 'post-black': 8 });
  // 300 B: the meter's 272 B are reserved, the uniforms' 224 B are refused.
  const tight = rig(300);
  await assert.rejects(tight.create(), /No GPU memory for post-uniforms/);
  assert.deepEqual([tight.ledger.used(), tight.ledger.live(), tight.made.length], [0, 0, 0]);
  assert.equal(tight.ledger.rows().size, 0);
  // A pipeline that fails after the rows are reserved and the three resources exist.
  const broken = rig(MiB, true);
  await assert.rejects(broken.create(), /pipeline refused/);
  assert.deepEqual([broken.ledger.used(), broken.ledger.live()], [0, 0]);
  assert.deepEqual(broken.made.map(r => r.destroyed), [1, 1, 1], 'the uniforms, the meter and the black texture');
  assert.equal(broken.ledger.rows().size, 0);
  // And a setup that succeeds holds exactly those rows until it is disposed.
  const whole = rig(MiB), post = await whole.create();
  assert.deepEqual([whole.ledger.used(), whole.ledger.live(), whole.made.length], [504, 504, 3]);
  post.dispose();
  assert.deepEqual([whole.ledger.used(), whole.ledger.live()], [0, 0]);
});

test('the metered gain is 1 inside the comfort band and brings a frame back to its edge outside, within its limits', () => {
  const [lo, hi] = EXPOSURE_BAND.day, near = (got: number, want: number, what: string) => assert.ok(Math.abs(got - want) < 1e-9, `${what}: ${got}, not ${want}`);
  // The WebGL2 renderer's reference views by day, close and strategy: shown as the environment exposed them.
  for (const lum of [lo, 0.014, 0.023, 0.05, 0.07, hi]) assert.equal(bandGain(lum, lo, hi), 1, `daylight at ${lum}`);
  near(bandGain(0.006, lo, hi), 2, 'a canopy at dusk comes up to the floor');
  near(bandGain(0.00868, lo, hi), 0.012 / 0.00868, 'the hero shot as the WebGL2 renderer meters it');
  near(bandGain(0.88, lo, hi), 0.625, 'a blown frame comes down to the ceiling');
  // One stop down and a stop and a half up, at most.
  assert.deepEqual([...EXPOSURE_RANGE], [0.5, 2.83]);
  assert.equal(bandGain(METER.floor, lo, hi), 2.83, 'black');
  assert.equal(bandGain(40, lo, hi), 0.5, 'a frame of sun');
  // Night stays night: what the day band would lift, the night band leaves alone.
  for (const lum of [0.008, 0.010]) {
    assert.ok(bandGain(lum, lo, hi) >= 1.2, `by day ${lum} is lifted`);
    assert.equal(bandGain(lum, ...EXPOSURE_BAND.night), 1, `at night ${lum} is not`);
  }
  assert.ok(EXPOSURE_BAND.night[0] < lo && EXPOSURE_BAND.night[1] === hi, 'only the floor drops at night');
  // Black is inside the histogram: the luminance added before the log is its darkest bin.
  assert.ok(Math.log2(METER.floor) > METER.minEV && Math.log2(METER.floor) < METER.minEV + (METER.maxEV - METER.minEV) / METER.bins * 3);
});

test('the picture is developed at the sky exposure, opened up by a flash and trimmed at night under the Neutral curve', () => {
  assert.equal(developedExposure(1.45, 0, 0), 1.45, 'the exposure alone');
  assert.ok(Math.abs(developedExposure(1.45, 1, 0) - 1.45 * 1.6) < 1e-12, 'a full flash opens it up by six tenths');
  assert.ok(Math.abs(developedExposure(3, 0, 1) - 3 * 0.85) < 1e-12, 'Neutral, a perspective view, full night');
  assert.ok(Math.abs(developedExposure(2, 0.5, 0.5) - 2 * 1.3 * 0.925) < 1e-12, 'both at once');
});

test('the fresh sample weighs 1 - HISTORY_WEIGHT on average at any upscale, more near the pixel centre', () => {
  for (const scale of [1, 1.5, 2]) {
    const gain = sampleGain(scale, scale), n = 200;
    let sum = 0;
    // The sample lies anywhere within half an internal pixel of the output pixel's centre, in output pixels.
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const dx = ((i + 0.5) / n - 0.5) * scale, dy = ((j + 0.5) / n - 0.5) * scale;
      sum += 1 - historyWeight(dx, dy, gain, 0);
    }
    assert.ok(Math.abs(sum / (n * n) - (1 - HISTORY_WEIGHT)) < 2e-3, `scale ${scale}: ${sum / (n * n)}`);
    assert.ok(historyWeight(0, 0, gain, 0) < historyWeight(scale / 2, scale / 2, gain, 0), `scale ${scale}: centre counts more`);
  }
  assert.equal(historyWeight(0.3, 0.1, sampleGain(1.5, 1.5), 1), 0);
});

test('an added plateau is a run the reference does not have, where the reference moves by two codes', () => {
  const W = 64, row = (code: (x: number) => number) => {
    const a = new Uint8Array(W * 4);
    for (let x = 0; x < W; x++) { const c = code(x); a[x * 4] = a[x * 4 + 1] = a[x * 4 + 2] = c; a[x * 4 + 3] = 255; }
    return a;
  };
  const ramp = row(x => 100 + (x >> 2));                       // one code every four pixels
  const histogram = new Float64Array(256);
  // The reference against itself: nothing.
  assert.deepEqual(compareDisplayCodes(ramp, ramp, W, 1, histogram), { plateaus: 0, longest: 0, runs: 0 });
  assert.equal(histogram[0], W);
  // Every step one pixel late: the runs are the reference's own length, so nothing is added.
  const late = row(x => 100 + ((x - 1) >> 2));
  assert.equal(compareDisplayCodes(late, ramp, W, 1, new Float64Array(256)).plateaus, 0);
  // A run two pixels longer than the reference's (one early, one late) is within the limit; it is still listed.
  const slack = row(x => (x >= 19 && x < 25 ? 105 : 100 + (x >> 2)));
  assert.deepEqual(compareDisplayCodes(slack, ramp, W, 1, new Float64Array(256)), { plateaus: 0, longest: 0, runs: 1 });
  // History stuck on one code for 24 pixels while the reference climbs six codes: 20 pixels more than its own steps.
  const stuck = row(x => (x >= 20 && x < 44 ? 107 : 100 + (x >> 2)));
  const errors = new Float64Array(256);
  assert.deepEqual(compareDisplayCodes(stuck, ramp, W, 1, errors), { plateaus: 1, longest: 20, runs: 1 });
  // The stuck code is two above the reference where the run starts and three below it where it ends.
  assert.equal(histogramPercentile(errors, 1), 3);
  assert.equal(histogramPercentile(errors, 0.5), 0);
  // A long flat run where the reference is flat too is the picture, not banding.
  const flat = row(() => 50);
  assert.deepEqual(compareDisplayCodes(flat, flat, W, 1, new Float64Array(256)), { plateaus: 0, longest: 0, runs: 0 });
  assert.equal(HISTORY_FIXTURE.plateau, 4);
});

test('runs are counted by how much longer they are than the reference\'s own, and apart for the rows asked for', () => {
  const W = 64, H = 2, frame = (code: (x: number, y: number) => number) => {
    const a = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; a[i] = a[i + 1] = a[i + 2] = code(x, y); a[i + 3] = 255; }
    return a;
  };
  const ramp = frame(x => 100 + (x >> 2));
  // Row 0: one run of six pixels where the reference's longest is four. Row 1: 24 pixels on one code.
  const picture = frame((x, y) => (y === 0 ? (x >= 19 && x < 25 ? 105 : 100 + (x >> 2)) : (x >= 20 && x < 44 ? 107 : 100 + (x >> 2))));
  const excess = new Float64Array(EXCESS_BINS), inside = { excess: new Float64Array(EXCESS_BINS), has: (y: number) => y === 0 };
  assert.deepEqual(compareDisplayCodes(picture, ramp, W, H, new Float64Array(256), HISTORY_FIXTURE.plateau, excess, inside), { plateaus: 1, longest: 20, runs: 2 });
  // Two pixels longer, and twenty: the last bin holds everything from EXCESS_BINS - 1 up.
  assert.deepEqual([...excess], [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual([...inside.excess], [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  // Counting how close a picture came does not change what is a plateau.
  assert.deepEqual(compareDisplayCodes(picture, ramp, W, H, new Float64Array(256)), { plateaus: 1, longest: 20, runs: 2 });
});

test('the history gate runs the full-quality and the Smooth resolve scale with the limits it always had', () => {
  assert.deepEqual(HISTORY_FIXTURE.scales, [1.5, 2]);
  assert.deepEqual([HISTORY_FIXTURE.p99, HISTORY_FIXTURE.plateau, HISTORY_FIXTURE.edge], [2, 4, 3]);
  // Band edges are looked at apart, never left out: the rows next to them are a small part of each band.
  assert.ok(HISTORY_FIXTURE.edge * 2 * HISTORY_FIXTURE.bands.length < HISTORY_FIXTURE.height / 8, 'most rows are away from a band edge');
});

test('one step of RGB9E5 is what separates two stored values of a pixel, set by its brightest channel', () => {
  const stored = [0, 0, 0];
  for (const peak of [2 ** -20, 2 ** -16, 0.0003, 0.02, 0.18, 0.5, 0.75, 1, 1.5, 37, 4000]) {
    const word = packRGB9E5(peak, peak * 0.4, peak * 0.07), step = rgb9e5Step(peak);
    assert.equal(2 ** ((word >>> 27) - 24), step, `the exponent stored for a peak of ${peak}`);
    unpackRGB9E5(word, stored);
    for (const c of stored) assert.ok(Number.isInteger(c / step), `${c} is a whole number of steps of ${step}`);
    assert.ok(Math.abs(stored[0] - peak) <= step / 2, `a peak of ${peak} is stored within half a step`);
    // 256 to 511 steps to the brightest channel while the exponent lasts, fewer below it.
    assert.ok(peak < 2 ** -16 ? stored[0] / step < 256 : stored[0] / step >= 256 && stored[0] / step <= 511, `${stored[0] / step} steps for a peak of ${peak}`);
  }
  // Within half a step of the top of an octave the peak rounds up into the next one, whose step is twice as large.
  const top = 1 - 2 ** -12;
  assert.equal(2 ** ((packRGB9E5(top, 0, 0) >>> 27) - 24), 2 * rgb9e5Step(top));
  assert.equal(rgb9e5Step(0), 2 ** -24);
  assert.equal(rgb9e5Step(Number.NaN), 2 ** -24);
  assert.equal(rgb9e5Step(RGB9E5_MAX), 2 ** 7);
  // Sharpening leaves three of them alone (webgpu-post.ts SHARPEN_FLOOR): the fixture's plateau gate rests on it.
  assert.equal(SHARPEN_FLOOR, 3);
});

// ---------------------------------------------------------------------------------------------------------------
// webgpu-portrait.ts

const PN = PORTRAIT_SIZE;
/** A canvas as far as a picture needs one: its size, its hidden flag, and the bytes last put into it. */
function fakeCanvas() {
  const canvas = { width: 0, height: 0, hidden: true, dataset: {} as Record<string, string>, put: null as Uint8ClampedArray | null,
    getContext: () => ({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData: (image: { data: Uint8ClampedArray }) => { canvas.put = image.data.slice(); },
    }) };
  return canvas;
}
const asCanvas = (c: ReturnType<typeof fakeCanvas>) => c as unknown as HTMLCanvasElement;
/** A deterministic picture, top row first: an animal (dark fur, a lighter face, a soft edge) on nothing. */
function picture(x: number, y: number): [number, number, number, number] {
  const dx = (x - 88) / 70, dy = (y - 96) / 80, d = Math.hypot(dx, dy);
  const cover = Math.min(1, Math.max(0, (1 - d) * 12));
  const face = Math.max(0, 1 - Math.hypot((x - 92) / 26, (y - 80) / 30));
  const grain = ((x * 73 + y * 151) % 17) / 17;
  return [(0.02 + 0.5 * face + 0.01 * grain) * cover, (0.018 + 0.36 * face + 0.008 * grain) * cover, (0.016 + 0.27 * face) * cover, cover];
}
const subjectOf = (out: PortraitSubject) => {
  out.head.set(31.2, 4.7, -12.9); out.face.set(0.36, -0.48, 0.8).normalize(); out.size = 0.83;
  // Any upright not along the face, made square to it.
  out.up.set(0.1, 1, 0.2).addScaledVector(out.face, -out.face.dot(new THREE.Vector3(0.1, 1, 0.2))).normalize();
  return true;
};

test('the picture reserves its target and its copy: 2,004,864 B, read back in 192-texel rows', () => {
  assert.equal(PORTRAIT_ROW, 192, '176 half-float texels are 1,408 B, padded to 1,536');
  assert.equal(PORTRAIT_READBACK_BYTES, 175 * 1536 + 1408);
  // Four colour samples, the resolved colour and four depth samples a pixel, and the copy.
  assert.equal(PORTRAIT_BYTES, 176 * 176 * (32 + 8 + 16) + 270_208);
  assert.equal(PORTRAIT_BYTES, 2_004_864);
  assert.equal(PORTRAIT_INTERVAL_MS, 100);
});

test('the picture is framed and developed as the WebGL2 picture is', async () => {
  // The WebGL2 picture, driven with a scripted renderer: the camera it draws with and the bytes it paints.
  const N = PN, half = new Uint16Array(N * N * 4), padded = new Uint16Array(PORTRAIT_READBACK_BYTES / 2).fill(0x7bff);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const texel = picture(x, y).map(v => THREE.DataUtils.toHalfFloat(v));
    half.set(texel, ((N - 1 - y) * N + x) * 4);   // GL rows run bottom-up
    padded.set(texel, (y * PORTRAIT_ROW + x) * 4);  // a copy out of a texture: top row first, rows padded
  }
  let drawn: THREE.PerspectiveCamera | null = null;
  const gl = {
    autoClear: true, getRenderTarget: () => null, getClearAlpha: () => 1, getClearColor: () => {}, setRenderTarget() {}, setClearColor() {}, clear() {},
    render(_: THREE.Scene, camera: THREE.PerspectiveCamera) { drawn = camera.clone(); },
    readRenderTargetPixelsAsync: async (...a: unknown[]) => { (a[5] as Uint16Array).set(half); },
  };
  const reference = createPortrait(gl as unknown as THREE.WebGLRenderer, new THREE.Scene(), []);
  const old = fakeCanvas();
  reference.request(7, asCanvas(old));
  reference.render({ portrait: (_id, out) => subjectOf(out) });
  await tick();
  assert.ok(drawn && old.put && !old.hidden, 'the WebGL2 picture was taken');
  const want = drawn as THREE.PerspectiveCamera;

  const subject: PortraitSubject = { head: new THREE.Vector3(), face: new THREE.Vector3(), up: new THREE.Vector3(), size: 1 };
  subjectOf(subject);
  const camera = new T.PerspectiveCamera(want.fov, 1, want.near, want.far);
  framePortrait(subject, camera);
  assert.ok(camera.position.distanceTo(want.position) < 1e-9, 'the same place');
  assert.ok(camera.quaternion.angleTo(want.quaternion) < 1e-9, 'the same direction, the head upright');
  // An arm's length: a frame 0.52 body sizes tall at 26 degrees.
  assert.ok(Math.abs(camera.position.distanceTo(subject.head) - 0.52 * 0.83 * 0.5 / Math.tan(13 * Math.PI / 180) * Math.hypot(1, 0.08)) < 1e-9);

  const out = new Uint8ClampedArray(N * N * 4), lin = new Float32Array(N * N * 4), lum = new Float32Array(N * N);
  assert.equal(developPortrait(padded, PORTRAIT_ROW, out, lin, lum), true);
  assert.deepEqual(out, old.put, 'byte for byte the WebGL2 picture');
  // Fur stays dark, the face keeps its lightness, the outside stays clear.
  const at = (x: number, y: number) => [...out.subarray((y * N + x) * 4, (y * N + x) * 4 + 4)];
  assert.ok(at(92, 80)[0] > 150 && at(40, 120)[0] < 110 && at(92, 80)[3] === 255, `face ${at(92, 80)}, fur ${at(40, 120)}`);
  assert.deepEqual(at(2, 2), [0, 0, 0, 0]);

  // Too little of the animal in frame is not a picture: under 3% of the pixels covered.
  const sliver = new Uint16Array(padded.length);
  for (let y = 0; y < 20; y++) for (let x = 0; x < 40; x++) sliver.set([0x3c00, 0x3c00, 0x3c00, 0x3c00], (y * PORTRAIT_ROW + x) * 4);
  assert.equal(developPortrait(sliver, PORTRAIT_ROW, out, lin, lum), false);
});

/** A renderer that records what the picture asks of it, with promises the test settles. */
function scriptedRenderer(scene: T.Scene, shadows: T.LightShadow[]) {
  const main = new T.RenderTarget(4, 4);
  const log: string[] = [], draws: { target: unknown; mask: number; background: unknown; auto: boolean[]; stale: boolean[]; clear: [number, number] }[] = [];
  let target: T.RenderTarget | null = main, color = 0x336699, alpha = 1;
  let compiled: { resolve(): void; reject(e: unknown): void } | null = null, read: { resolve(v: Uint16Array): void; reject(e: unknown): void } | null = null;
  const seen = (camera: T.Camera) => draws.push({ target, mask: camera.layers.mask, background: scene.background, auto: shadows.map(s => s.autoUpdate),
    stale: shadows.map(s => s.needsUpdate), clear: [color, alpha] });
  const renderer = {
    getRenderTarget: () => target, setRenderTarget: (t: T.RenderTarget | null) => { target = t; },
    getClearColor: (c: T.Color) => c.setHex(color), getClearAlpha: () => alpha,
    setClearColor: (c: T.Color | number, a = 1) => { color = typeof c === 'number' ? c : c.getHex(); alpha = a; },
    render: (_: T.Scene, camera: T.Camera) => { log.push('render'); seen(camera); },
    compileAsync: (_: T.Object3D, camera: T.Camera) => { log.push('compile'); seen(camera); return new Promise<void>((resolve, reject) => { compiled = { resolve, reject }; }); },
    readRenderTargetPixelsAsync: (t: T.RenderTarget, x: number, y: number, w: number, h: number) => {
      log.push(`read ${t.width}x${t.height} ${x},${y} ${w}x${h}`);
      return new Promise<Uint16Array>((resolve, reject) => { read = { resolve, reject }; });
    },
  };
  return { renderer: renderer as unknown as PortraitRenderer, main, log, draws, state: () => ({ target, color, alpha }),
    compiled: () => compiled!, read: () => read! };
}
function portraitStage(reserve: (bytes: number) => boolean = () => true) {
  const scene = new T.Scene();
  scene.background = new T.Color(0x123456);
  const mesh = new T.Mesh(new T.BufferGeometry(), new T.MeshBasicMaterial());
  mesh.name = 'chimp-portrait';
  scene.add(mesh);
  const shadow = new T.DirectionalLight().shadow;
  shadow.autoUpdate = true; shadow.needsUpdate = true;
  const gpu = scriptedRenderer(scene, [shadow]);
  const bound: T.Mesh[] = [], asked: number[] = [];
  let bindable = true, drawable = true;
  const portrait = createGpuPortrait({ renderer: gpu.renderer, scene, shadows: [shadow],
    bind: m => { bound.push(m); return bindable; }, reserve: bytes => { asked.push(bytes); return reserve(bytes); } });
  const source = { portrait: (_id: number, out: PortraitSubject) => drawable && subjectOf(out) };
  const pixels = new Uint16Array(PORTRAIT_READBACK_BYTES / 2);
  for (let y = 0; y < PN; y++) for (let x = 0; x < PN; x++) pixels.set(picture(x, y).map(v => THREE.DataUtils.toHalfFloat(v)), (y * PORTRAIT_ROW + x) * 4);
  return { scene, mesh, shadow, gpu, portrait, source, pixels, bound, asked, set: (b: boolean, d: boolean) => { bindable = b; drawable = d; } };
}

test('a picture waits for its pipeline, is drawn into its own target, and leaves the renderer as it found it', async () => {
  const s = portraitStage(), canvas = fakeCanvas();
  assert.ok(s.portrait.request(3, asCanvas(canvas)));
  assert.equal(s.portrait.target, null, 'nothing exists before the scene offers a frame');
  s.portrait.render(s.source, 1000, true);
  // First: reserved, bound, and the pipeline asked for with the renderer aimed at the picture. No draw yet.
  assert.deepEqual(s.asked, [PORTRAIT_BYTES]);
  assert.deepEqual(s.bound, [s.mesh]);
  assert.deepEqual(s.gpu.log, ['compile']);
  const target = s.portrait.target!;
  assert.deepEqual([target.width, target.height, target.samples, target.texture.type, target.texture.name, target.depthBuffer, target.stencilBuffer],
    [176, 176, 4, T.HalfFloatType, 'output', true, false]);
  assert.ok(!target.storeMultisampledColorBuffer && !target.storeMultisampledDepthBuffer, 'only the resolved colour outlives the pass');
  assert.equal(s.portrait.camera.layers.mask, 1 << PORTRAIT_LAYER, 'the camera sees the portrait layer alone');
  const during = s.gpu.draws[0];
  assert.deepEqual([during.target, during.mask, during.background, during.auto, during.stale, during.clear], [target, 1 << PORTRAIT_LAYER, null, [false], [false], [0, 0]]);
  // And afterwards everything is back: the scene's target, its clear colour, its background, the shadow's flags.
  const restored = () => assert.deepEqual([s.gpu.state(), s.scene.background, s.shadow.autoUpdate, s.shadow.needsUpdate],
    [{ target: s.gpu.main, color: 0x336699, alpha: 1 }, new T.Color(0x123456), true, true]);
  restored();
  // Frames pass while the pipeline is built: nothing is drawn.
  s.portrait.render(s.source, 1016, true);
  assert.deepEqual(s.gpu.log, ['compile']);
  s.gpu.compiled().resolve();
  await tick();
  s.portrait.render(s.source, 1033, true);
  assert.deepEqual(s.gpu.log, ['compile', 'render', 'read 176x176 0,0 176x176']);
  assert.deepEqual([s.gpu.draws[1].target, s.gpu.draws[1].auto, s.gpu.draws[1].stale, s.gpu.draws[1].clear], [target, [false], [false], [0, 0]], 'the shadow map is not drawn again for the picture');
  restored();
  assert.equal(canvas.hidden, true, 'not shown until the pixels are back');
  s.gpu.read().resolve(s.pixels);
  await tick();
  assert.deepEqual([canvas.hidden, canvas.dataset.chimp, canvas.width, canvas.height, s.portrait.stats.taken, s.portrait.stats.failed], [false, '3', 176, 176, 1, 0]);
  const out = new Uint8ClampedArray(PN * PN * 4);
  developPortrait(s.pixels, PORTRAIT_ROW, out, new Float32Array(PN * PN * 4), new Float32Array(PN * PN));
  assert.deepEqual(canvas.put, out);
  assert.deepEqual(s.asked, [PORTRAIT_BYTES], 'reserved once');
});

test('at most one picture in 100 ms, none while one is on its way back, and never on a busy frame', async () => {
  const s = portraitStage(), canvas = fakeCanvas(), other = fakeCanvas();
  const draws = () => s.gpu.log.filter(l => l === 'render').length;
  s.portrait.request(1, asCanvas(canvas));
  // A frame with a swap slice or an upload takes no picture, and does not start its pipeline either.
  s.portrait.render(s.source, 0, false);
  assert.deepEqual(s.gpu.log, []);
  s.portrait.render(s.source, 16, true);
  s.gpu.compiled().resolve();
  await tick();
  s.portrait.render(s.source, 33, false);
  assert.equal(draws(), 0, 'busy frame');
  s.portrait.render(s.source, 50, true);
  assert.equal(draws(), 1);
  // The next request waits for the copy that is out, however long it takes.
  s.portrait.request(1, asCanvas(canvas));
  s.portrait.render(s.source, 400, true);
  assert.equal(draws(), 1, 'a readback is out');
  s.gpu.read().resolve(s.pixels);
  await tick();
  s.portrait.render(s.source, 100, true);
  assert.equal(draws(), 1, '50 ms after the last picture');
  s.portrait.render(s.source, 149, true);
  assert.equal(draws(), 1, '99 ms after it');
  s.portrait.render(s.source, 150, false);
  assert.equal(draws(), 1, 'due, on a busy frame');
  s.portrait.render(s.source, 166, true);
  assert.equal(draws(), 2, 'the first quiet frame after 100 ms');
  s.gpu.read().resolve(s.pixels);
  await tick();
  // The latest request wins.
  s.portrait.request(1, asCanvas(canvas));
  s.portrait.request(2, asCanvas(other));
  s.portrait.render(s.source, 400, true);
  s.gpu.read().resolve(s.pixels);
  await tick();
  assert.deepEqual([canvas.dataset.chimp, other.dataset.chimp, s.portrait.stats.taken], ['1', '2', 3]);
  // No request, no work.
  s.portrait.render(s.source, 900, true);
  assert.equal(draws(), 3);
});

test('a picture that cannot be taken hides the canvas: no memory, no animal, a refused buffer, a failed copy', async () => {
  let grant = false;
  const s = portraitStage(() => grant), canvas = fakeCanvas();
  canvas.hidden = false;
  s.portrait.request(4, asCanvas(canvas));
  s.portrait.render(s.source, 0, true);
  assert.deepEqual([canvas.hidden, s.portrait.stats.refused, s.portrait.target, s.gpu.log.length], [true, 1, null, 0], 'the ledger refused the target');
  // Asked again with the next request.
  grant = true;
  for (const [bindable, drawable] of [[true, false], [false, true]] as const) {
    s.set(bindable, drawable);
    canvas.hidden = false;
    s.portrait.request(4, asCanvas(canvas));
    s.portrait.render(s.source, 1000, true);
    assert.equal(canvas.hidden, true, drawable ? 'its buffer was refused' : 'the animal is not drawn');
    assert.equal(s.gpu.log.length, 0);
  }
  assert.equal(s.asked.length, 2, 'the target is reserved once it fits');
  s.set(true, true);
  s.portrait.request(4, asCanvas(canvas));
  s.portrait.render(s.source, 2000, true);
  s.gpu.compiled().resolve();
  await tick();
  s.portrait.render(s.source, 2016, true);
  const failed = s.portrait.stats.failed;
  s.gpu.read().reject(new Error('device lost'));
  await tick();
  assert.equal(s.portrait.stats.failed, failed + 1);
  // The copy that failed does not hold the next picture back.
  s.portrait.request(4, asCanvas(canvas));
  s.portrait.render(s.source, 3000, true);
  s.gpu.read().resolve(s.pixels);
  await tick();
  assert.deepEqual([canvas.hidden, s.portrait.stats.taken], [false, 1]);

  // After dispose: no request is taken and a copy that arrives late paints nothing.
  s.portrait.request(4, asCanvas(canvas));
  s.portrait.render(s.source, 4000, true);
  const late = s.gpu.read();
  canvas.put = null;
  s.portrait.dispose();
  late.resolve(s.pixels);
  await tick();
  assert.deepEqual([canvas.put, s.portrait.request(4, asCanvas(canvas)), s.portrait.target, s.portrait.redraw()], [null, false, null, false]);
});

test('a new body mesh or material gets its pipeline before its first picture; the probe redraws the last one', async () => {
  const s = portraitStage(), canvas = fakeCanvas();
  assert.equal(s.portrait.redraw(), false, 'nothing to draw again yet');
  const take = async (now: number) => {
    s.portrait.request(5, asCanvas(canvas));
    s.portrait.render(s.source, now, true);
    if (s.gpu.log.at(-1) === 'compile') { s.gpu.compiled().resolve(); await tick(); s.portrait.render(s.source, now + 16, true); }
    s.gpu.read().resolve(s.pixels);
    await tick();
  };
  await take(0);
  await take(1000);
  assert.deepEqual(s.gpu.log.filter(l => l !== 'render' && !l.startsWith('read')), ['compile'], 'the same mesh again: no second build');
  // A finer level arrived: the layer gave the instance a new geometry.
  s.mesh.geometry = new T.BufferGeometry();
  await take(2000);
  s.mesh.material = new T.MeshBasicMaterial();
  await take(3000);
  assert.equal(s.gpu.log.filter(l => l === 'compile').length, 3);
  assert.equal(s.portrait.stats.taken, 4);
  const before = s.gpu.log.length;
  assert.equal(s.portrait.redraw(), true);
  assert.deepEqual(s.gpu.log.slice(before), ['render'], 'the pass alone, no copy');
});

test('the picture is lit as its own view: no screen occlusion, no air, the rest of the bridge as it is', () => {
  const calls: string[] = [];
  const node = (name: string) => ({ name }) as unknown as T.Node<'vec3'>;
  const bridge: LightBridge = {
    keyDir: node('dir'), keyRadiance: node('radiance'),
    keyVisibility: (p, n) => { calls.push(`visibility ${(p as unknown as { name: string }).name} ${(n as unknown as { name: string }).name}`); return node('v') as unknown as T.Node<'float'>; },
    occlusion: () => { calls.push('occlusion'); return node('o') as unknown as T.Node<'vec4'>; },
    irradiance: (_p, d) => { calls.push(`irradiance ${(d as unknown as { name: string }).name}`); return node('i'); },
    reflection: (_r, k) => { calls.push(`reflection ${(k as unknown as { name: string }).name}`); return node('r'); },
    air: () => { calls.push('air'); return node('a') as unknown as T.Node<'vec4'>; },
  };
  const light = portraitLight(bridge);
  assert.equal(light.keyDir, bridge.keyDir);
  assert.equal(light.keyRadiance, bridge.keyRadiance);
  light.keyVisibility(node('p'), node('n')); light.irradiance(node('p'), node('up')); light.reflection(node('r'), node('rough') as unknown as T.Node<'float'>);
  const occlusion = light.occlusion() as unknown as { isNode?: boolean }, air = light.air(node('p')) as unknown as { isNode?: boolean };
  assert.deepEqual(calls, ['visibility p n', 'irradiance up', 'reflection rough'], 'the main view\'s occlusion and air are never asked');
  assert.ok(occlusion.isNode && air.isNode);
});

test('W2-PERF-S5-R1: collectWarmTargets and warmRoots warm distinct geometries sharing a pooled material while deduplicating (material, geometry) pairs', async () => {
  const pooledMat = new T.MeshStandardNodeMaterial();
  const geoFar = new T.BufferGeometry();
  const geoNear = new T.BufferGeometry();
  const geoShadow = new T.BufferGeometry();
  const geoHidden = new T.BufferGeometry();

  const farGround = new T.Mesh(geoFar, pooledMat);
  farGround.name = 'far-ground';
  const ground = new T.Mesh(geoNear, pooledMat);
  ground.name = 'ground';
  const groundDup = new T.Mesh(geoNear, pooledMat);
  groundDup.name = 'ground-duplicate';
  const shadowOnly = new T.Mesh(geoShadow, pooledMat);
  shadowOnly.userData.shadowOnly = true;
  const hidden = new T.Mesh(geoHidden, pooledMat);
  hidden.layers.mask = 0;

  const root: T.Object3D = new T.Group();
  root.add(farGround, ground, groundDup, shadowOnly, hidden);

  // Even after a material pool hit where far-ground and ground share the exact same material identity,
  // both geometries must be selected once each while true (material, geometry) duplicates deduplicate.
  const targets = collectWarmTargets([root]);
  assert.deepEqual(targets, [farGround, ground]);

  const compiledGeos: T.BufferGeometry[] = [];
  let yields = 0;
  await warmRoots(
    targets,
    async leaf => { compiledGeos.push((leaf as T.Mesh).geometry); },
    () => false,
    async () => { yields++; await tick(); },
  );
  assert.deepEqual(compiledGeos, [geoFar, geoNear], 'both far-ground and ground geometries warm exactly once');
  assert.equal(yields, 2, 'macrotask yield runs between warm targets');

  // Cancellation stops warming remaining (material, geometry) pairs.
  const cancelledGeos: T.BufferGeometry[] = [];
  let cancel = false;
  await warmRoots(
    targets,
    async leaf => {
      cancelledGeos.push((leaf as T.Mesh).geometry);
      cancel = true;
    },
    () => cancel,
    async () => { await tick(); },
  );
  assert.deepEqual(cancelledGeos, [geoFar], 'cancellation halts remaining warm targets');

  pooledMat.dispose();
  geoFar.dispose();
  geoNear.dispose();
  geoShadow.dispose();
  geoHidden.dispose();
});

test('W2-PERF-S6: 2-FMA viewZ formula matches full invProj * vec4(ndc, d, 1) across jittered perspective and orthographic projections', () => {
  const persp = new T.PerspectiveCamera(48, 16 / 10, 0.12, 420);
  (persp as T.PerspectiveCamera & { coordinateSystem: number; _reversedDepth: boolean }).coordinateSystem = T.WebGPUCoordinateSystem;
  (persp as T.PerspectiveCamera & { coordinateSystem: number; _reversedDepth: boolean })._reversedDepth = true;
  persp.updateProjectionMatrix();
  // Apply realistic sub-pixel projection jitter (elements[8], elements[9]).
  persp.projectionMatrix.elements[8] = 0.00041;
  persp.projectionMatrix.elements[9] = -0.00063;
  persp.projectionMatrixInverse.copy(persp.projectionMatrix).invert();

  const ortho = new T.OrthographicCamera(-95, 95, 60, -60, 0.5, 650);
  (ortho as T.OrthographicCamera & { coordinateSystem: number; _reversedDepth: boolean }).coordinateSystem = T.WebGPUCoordinateSystem;
  (ortho as T.OrthographicCamera & { coordinateSystem: number; _reversedDepth: boolean })._reversedDepth = true;
  ortho.updateProjectionMatrix();
  ortho.projectionMatrixInverse.copy(ortho.projectionMatrix).invert();

  const fastViewZ = (m: Float32Array | number[], d: number) => {
    if (d <= 0) return 65000;
    const z = -(m[10] * d + m[14]) / (m[11] * d + m[15]);
    return Math.min(65000, Math.max(0, z));
  };
  const fullViewZ = (m: Float32Array | number[], d: number, u: number, v: number) => {
    if (d <= 0) return 65000;
    const x = u * 2 - 1, y = 1 - v * 2;
    const vz = m[2] * x + m[6] * y + m[10] * d + m[14];
    const vw = m[3] * x + m[7] * y + m[11] * d + m[15];
    return Math.min(65000, Math.max(0, -vz / vw));
  };

  for (const [label, cam] of [['jittered-persp', persp], ['ortho', ortho]] as const) {
    const e = cam.projectionMatrixInverse.elements;
    assert.ok(Math.abs(e[2]) < 1e-12 && Math.abs(e[3]) < 1e-12 && Math.abs(e[6]) < 1e-12 && Math.abs(e[7]) < 1e-12,
      `${label}: invProj[0..1].zw must be zero`);
    for (const d of [0, 1e-6, 0.001, 0.05, 0.25, 0.5, 0.9, 1.0]) {
      for (const [u, v] of [[0, 0], [0.25, 0.75], [0.5, 0.5], [1, 1]] as const) {
        const fast = fastViewZ(e, d);
        const full = fullViewZ(e, d, u, v);
        assert.ok(Math.abs(fast - full) <= 1e-11, `${label} d=${d} uv=(${u},${v}): fast=${fast} full=${full}`);
      }
    }
  }
});
