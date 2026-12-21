/// <reference types="node" />
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as T from 'three/webgpu';
import { createDefaultAssets, gpuBytesOf } from '../src/render/assets';
import { assetUrls } from '../src/render/assets/urls.generated';
import { createEnvState, createSharedUniforms, Owner, type EnvFrame } from '../src/render/env/shared';
import { createAssetPump } from '../src/render/shared-scene-controller';
import { blendKibaleBounce, readKibaleLight } from '../src/render/webgpu/kibale-light';
import { createWebGPUSky } from '../src/render/webgpu/webgpu-sky';

const load = (id: string) => Uint8Array.from(readFileSync(new URL(assetUrls[id]))).buffer;
const ambient = load('kibale/kibale-ambient-v1');
const metadata = load('kibale/kibale-lighting');
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;
const light = readKibaleLight(ambient, metadata);
const luma = ([r, g, b]: readonly number[]) => .2126 * r + .7152 * g + .0722 * b;

test('the shipped SH gives cool open sky and warm reflected forest light at equal luminance', () => {
  assert.ok(light);
  assert.equal(light.maxMix, .3);
  for (const [actual, expected] of [
    [light.open, [.85919, .99644, 1.44993]],
    [light.forest, [1.17185, .99269, .56642]],
  ] as const) {
    assert.ok(Math.abs(luma(actual) - 1) < 1e-12);
    actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < .00001));
  }
});

test('cover interpolates the two bounce colours within the live light budget', () => {
  assert.ok(light);
  const base = [.23, .51, .62] as const;
  const open = blendKibaleBounce(base, light, 0, 1);
  const forest = blendKibaleBounce(base, light, 1, 1);
  const mid = blendKibaleBounce(base, light, .5, 1);
  const half = blendKibaleBounce(base, light, 1, .5);
  for (const rgb of [open, forest, mid, half]) assert.ok(Math.abs(luma(rgb) - luma(base)) < 1e-12);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(open[i] - (.7 * base[i] + .3 * light.open[i] * luma(base))) < 1e-12);
    assert.ok(Math.abs(forest[i] - (.7 * base[i] + .3 * light.forest[i] * luma(base))) < 1e-12);
    assert.ok(Math.abs(mid[i] - (forest[i] + open[i]) / 2) < 1e-12);
    assert.ok(Math.abs(half[i] - (forest[i] + base[i]) / 2) < 1e-12);
  }
  assert.deepEqual(blendKibaleBounce(base, light, -1, 2), open);
  assert.deepEqual(blendKibaleBounce(base, light, 2, 1), forest);
  assert.deepEqual(blendKibaleBounce(base, light, 1, 0), base);
  assert.deepEqual(blendKibaleBounce(base, null, 1, 1), base);
  assert.deepEqual(blendKibaleBounce([0, 0, 0], light, 1, 1), [0, 0, 0]);
});

test('a missing, corrupt or mismatched pair leaves the procedural light intact', () => {
  for (const data of [null, ambient.slice(0, -1), new ArrayBuffer(ambient.byteLength)]) {
    assert.equal(readKibaleLight(data, metadata), null);
  }
  for (const offset of [0, 4, 8, 12, 16, 16 + 27 * 4, 16 + (ambient.byteLength - 16) / 2 + 8]) {
    const broken = ambient.slice(0);
    new DataView(broken).setFloat32(offset, NaN, true);
    assert.equal(readKibaleLight(broken, metadata), null);
  }
  const info = JSON.parse(new TextDecoder().decode(metadata));
  const [forest, open] = info.fields;
  for (const data of [null, encode(null), metadata.slice(1), encode({}), encode({ ...info, orientation: 'ru' }),
    encode({ ...info, fields: [open, forest] }), encode({ ...info, fields: [{ ...forest, removed: 0 }, open] }),
    encode({ ...info, fields: [forest, { ...open, originalScale: 1 }] })]) {
    assert.equal(readKibaleLight(ambient, data), null);
  }
  assert.equal(readKibaleLight(ambient, encode({ ...info, maxMix: .1 }))?.maxMix, .1);
  assert.equal(readKibaleLight(ambient, encode({ ...info, maxMix: 1 }))?.maxMix, .3);
});

test('the WebGPU sky publishes complete pairs at frame boundaries without changing sun, weather or exposure', async t => {
  const owner = new Owner();
  t.after(() => owner.dispose());
  const noise = owner.own(new T.Texture());
  function makeSky() {
    const u = createSharedUniforms(noise, noise);
    const sky = createWebGPUSky(new T.Scene(), u, owner);
    return { sky, u, rig: sky.rig };
  }
  const base = makeSky(), active = makeSky();
  const bounce = active.u.uCanopyBounce.value, top = active.rig.hemi.color;
  const frame: EnvFrame = { dt: 1 / 60, elapsed: 0, env: createEnvState(), camera: new T.PerspectiveCamera(),
    target: new T.Vector3(), mode: 'close', quality: 'high', weatherLayer: true, pixelWorld: .01 };
  function step(perspective = true) {
    frame.elapsed += frame.dt;
    base.sky.update(frame, perspective);
    active.sky.update(frame, perspective);
    assert.equal(active.rig.hemi.color, top);
    assert.equal(active.rig.canopyBounce, bounce);
    assert.equal(active.rig.hemi.intensity, base.rig.hemi.intensity);
    assert.equal(bounce.w, base.rig.canopyBounce.w);
    assert.ok(Math.abs(luma(top.toArray()) - luma(base.rig.hemi.color.toArray())) < 1e-12);
    assert.ok(Math.abs(luma(bounce.toArray()) - 1) < 1e-12);
    assert.deepEqual(active.u.uKeyDir.value, base.u.uKeyDir.value);
    assert.deepEqual(active.u.uKeyColor.value, base.u.uKeyColor.value);
    assert.equal(active.rig.exposure, base.rig.exposure);
    assert.equal(active.rig.wetDay, base.rig.wetDay);
    assert.deepEqual(active.rig.fogColor, base.rig.fogColor);
    return bounce.x - base.rig.canopyBounce.x;
  }
  let corrupt = false;
  const assets = owner.own(createDefaultAssets(null, { bc: false, astc: false, etc2: false }, null, {
    io: {
      now: () => 0,
      async load(url) {
        if (corrupt && url === assetUrls['kibale/kibale-lighting']) return new ArrayBuffer(metadata.byteLength);
        return Uint8Array.from(readFileSync(new URL(url))).buffer;
      },
      async decode(kind, bytes) { assert.equal(kind, 'bin'); return bytes; },
      gpuBytes: gpuBytesOf, upload() {}, discard() {},
    },
  }));
  const pump = createAssetPump(assets);
  active.sky.bindKibaleLight(assets);
  assert.equal(step(), 0);
  assert.equal(assets.stats().loadedBytes, 0);
  pump.presented();
  async function drain() {
    for (let i = 0; i < 10 && assets.stats().pending; i++) {
      await Promise.resolve();
      pump.begin();
      if (assets.stats().pending) assert.equal(step(), 0);
    }
    assert.equal(assets.stats().pending, 0);
  }
  await drain();
  assert.equal(assets.stats().residentBytes, 0);
  assert.deepEqual(top, base.rig.hemi.color);
  const first = step();
  assert.ok(first > 0);
  assert.notDeepEqual(top, base.rig.hemi.color);
  for (let i = 0; i < 60; i++) step();
  const settled = step();
  assert.ok(first < settled);
  assert.equal(step(), settled);
  assert.ok(top.b > base.rig.hemi.color.b);
  frame.env.rain = .9;
  frame.env.cloud = .98;
  assert.ok(step() > 0);
  assert.equal(bounce.w, .08);
  step(false);
  assert.equal(bounce.w, 0);
  frame.env.night = 1;
  frame.env.daylight = 0;
  assert.equal(step(), 0);
  assert.deepEqual(top, base.rig.hemi.color);
  frame.env.night = 0;
  frame.env.daylight = 1;
  assert.equal(step(), settled);
  active.sky.bindKibaleLight(null);
  assert.equal(step(), 0);
  assert.deepEqual(top, base.rig.hemi.color);
  active.sky.bindKibaleLight(assets);
  assert.ok(step() > 0);
  assets.release('kibale/kibale-lighting');
  assert.equal(step(), 0);
  corrupt = true;
  assets.request('kibale/kibale-lighting', 1);
  await drain();
  assert.equal(step(), 0);
  assert.deepEqual(top, base.rig.hemi.color);
});
