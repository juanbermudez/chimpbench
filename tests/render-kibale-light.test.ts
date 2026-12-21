/// <reference types="node" />
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assetUrls } from '../src/render/assets/urls.generated';
import { blendKibaleBounce, readKibaleLight } from '../src/render/webgpu/kibale-light';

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
