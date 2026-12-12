import assert from 'node:assert/strict';
import test from 'node:test';
import { flowSpeed, riffles, stoneDistance } from '../src/render/env/flow';

test('flow bake is deterministic per seed and fords are riffles', () => {
  const lengths = Array.from({ length: 200 }, (_, i) => i * 0.8);
  const a = riffles({ lengths, fords: [60], seed: 3 }), b = riffles({ lengths, fords: [60], seed: 3 }), c = riffles({ lengths, fords: [60], seed: 4 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.ok(a[75] > 0.99, 'the ford at 60 m is a riffle');
  for (const r of a) assert.ok(r >= 0 && r <= 1);
  assert.ok(Math.max(...a) - Math.min(...a) > 0.5, 'pools and riffles alternate');
});

test('speed rises at riffles and falls toward the banks', () => {
  assert.ok(flowSpeed(1, 0) > flowSpeed(0, 0));
  assert.ok(flowSpeed(0.5, 0) > flowSpeed(0.5, 0.9));
});

test('obstacle distance is zero at a stone edge and negative inside', () => {
  const stones = [2, 3, 0.5, 10, 0, 0.4];
  assert.ok(Math.abs(stoneDistance(2.5, 3, stones)) < 1e-9);
  assert.ok(stoneDistance(2, 3, stones) < 0);
  assert.ok(Math.abs(stoneDistance(2, 3, stones) + 0.5) < 1e-9);
});

import * as THREE from 'three';
import { createNeutralRainAtlas, createRainAtlas, rainDrops } from '../src/render/env/textures';

test('rain disks respect the periodic gutter and encode radial directions and phases in linear bytes', () => {
  const drops = rainDrops(95);
  assert.equal(drops.length, 116);
  const delta = (d: number) => Math.min(Math.abs(d), 256 - Math.abs(d));
  const atlas = createRainAtlas(95), bytes = atlas.image.data;
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual(bytes, createRainAtlas(95).image.data);
  assert.notDeepEqual(bytes, createRainAtlas(96).image.data);
  assert.equal(atlas.wrapS, THREE.RepeatWrapping);
  assert.equal(atlas.wrapT, THREE.RepeatWrapping);
  assert.equal(atlas.colorSpace, THREE.NoColorSpace);
  assert.equal(atlas.minFilter, THREE.LinearMipmapLinearFilter);
  assert.equal(atlas.magFilter, THREE.LinearFilter);
  assert.ok(atlas.generateMipmaps && !atlas.flipY && atlas.version === 1);
  const occupied = new Uint8Array(65536);
  for (const [i, a] of drops.entries()) {
    for (const b of drops.slice(i + 1))
      assert.ok(Math.hypot(delta(a.x - b.x), delta(a.y - b.y)) >= a.r + b.r + 2);
    for (let y = Math.floor(a.y - a.r); y < a.y + a.r; y++) for (let x = Math.floor(a.x - a.r); x < a.x + a.r; x++) {
      const dx = x + 0.5 - a.x, dy = y + 0.5 - a.y, d = Math.hypot(dx, dy);
      if (d > a.r) continue;
      const p = ((y + 256) % 256) * 256 + (x + 256) % 256;
      occupied[p]++;
      assert.equal(bytes[p * 4], Math.round((1 - d / a.r) * 255));
      assert.equal(bytes[p * 4 + 1], Math.round(127.5 * (1 + dx / d)));
      assert.equal(bytes[p * 4 + 2], Math.round(127.5 * (1 + dy / d)));
      assert.equal(bytes[p * 4 + 3], Math.round(255 * a.phase));
    }
  }
  const neutral = createNeutralRainAtlas();
  assert.ok(neutral.image.data instanceof Uint8Array);
  assert.deepEqual(Array.from(neutral.image.data), [0, 128, 128, 0]);
  assert.equal(neutral.generateMipmaps, false);
  for (let i = 0; i < occupied.length; i++) if (!occupied[i])
    for (let j = 0; j < 4; j++) assert.equal(bytes[4 * i + j], neutral.image.data[j]);
});

test('four rain bands activate in order and fade through phase wrap without a dry or neutral slope', () => {
  function slope(rain: number, time: number, red: number, green: number) {
    let s = 0, taps = 0;
    for (const [i, rate] of [1, 0.85, 0.93, 1.13].entries()) {
      const w = Math.max(0, Math.min(1, rain * 4 - i));
      if (!w) continue;
      taps++;
      const age = (0.125 + 1.6 * (time * rate + [0, 0.2, 0.45, 0.7][i])) % 1;
      const wave = Math.min(3, Math.max(0, 9 * (age - 1 + red)));
      s += (green - 128) / 127 * 0.35 * red * w * Math.max(0, 0.2 + 0.8 * w - age) * Math.sin(Math.PI * wave);
    }
    return { s, taps };
  }
  for (const rain of [0, 0.25, 0.5, 0.75, 1]) {
    assert.equal(slope(rain, 0, 0, 128).s, 0);
    const { s, taps } = slope(rain, 0, 0.93, 255);
    assert.equal(taps, rain * 4);
    assert.ok(Number.isFinite(s) && Math.abs(s) <= 1.4);
    if (rain === 0) assert.equal(s, 0);
    else assert.ok(Math.abs(s) > 0.01);
    const wrap = 0.875 / 1.6;
    assert.ok(Math.abs(slope(rain, wrap - 1e-7, 0.93, 255).s - slope(rain, wrap + 1e-7, 0.93, 255).s) < 1e-5);
  }
});

test('the ford debug threshold flags the preserved deflection only within stone influence', () => {
  const turn = (near: number) => Math.atan2(near * 1.3, 1 + near * 0.4) * 180 / Math.PI;
  assert.equal(turn(0), 0);
  assert.ok(Math.abs(turn(1) - 42.87890360333855) < 1e-10);
  assert.ok(turn(1) > 20);
  assert.equal(flowSpeed(1, 0) * 1.7, 1.02);
});
